// Приложение: окно с лентой и тот же локальный сервер внутри. Пока оно открыто, работает и лента для OBS.

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, session, shell } from 'electron';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOnFreePort } from '../server/server.js';

// Обычно порт один и тот же: к нему привязана ссылка для OBS. Запасные идут по порядку,
// чтобы при занятом 5173 адрес тоже не менялся от запуска к запуску. 0 — любой свободный.
const PORTS = [Number(process.env.PORT) || 5173, 17173, 27173, 37173, 0];

// На Mac без меню не работают ⌘C, ⌘V и ⌘Q. Стандартное меню Electron английское и со ссылками на его сайт.
const MAC_MENU = [
    {
        label: 'YuniChat',
        submenu: [
            { role: 'about', label: 'О приложении YuniChat' },
            { type: 'separator' },
            { role: 'hide', label: 'Скрыть YuniChat' },
            { role: 'hideOthers', label: 'Скрыть остальные' },
            { role: 'unhide', label: 'Показать все' },
            { type: 'separator' },
            { role: 'quit', label: 'Завершить YuniChat' },
        ],
    },
    {
        label: 'Правка',
        submenu: [
            { role: 'undo', label: 'Отменить' },
            { role: 'redo', label: 'Повторить' },
            { type: 'separator' },
            { role: 'cut', label: 'Вырезать' },
            { role: 'copy', label: 'Скопировать' },
            { role: 'paste', label: 'Вставить' },
            { role: 'selectAll', label: 'Выбрать все' },
        ],
    },
    {
        label: 'Окно',
        role: 'window',
        submenu: [
            { role: 'minimize', label: 'Свернуть' },
            { role: 'close', label: 'Закрыть' },
        ],
    },
];

let win = null;
let pageUrl = '';

function openWindow() {
    win = new BrowserWindow({
        width: 480,
        height: 800,
        minWidth: 360,
        minHeight: 400,
        title: 'YuniChat',
        // На Windows и Mac иконка вшита в программу, на Linux её нужно указать окну.
        ...(process.platform === 'linux' && app.isPackaged && { icon: join(process.resourcesPath, 'icon.png') }),
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#141218' : '#fef7ff',
        webPreferences: {
            preload: fileURLToPath(new URL('preload.cjs', import.meta.url)),
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    // Ссылки из чата открываются в обычном браузере, а не в окне приложения.
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    // Само окно уходит со страницы только на вход через VK. Перетащенный файл его не подменит.
    win.webContents.on('will-navigate', (event) => {
        if (!event.url.startsWith(pageUrl) && !event.url.startsWith('https:')) event.preventDefault();
    });
    win.on('closed', () => { win = null; });
    win.loadURL(pageUrl);
}

/** Настройки лежат в файле, а не в хранилище страницы: оно привязано к порту и при его смене оказалось бы пустым. */
function keepSettings() {
    const path = join(app.getPath('userData'), 'settings.json');
    // В этом же окне открывается вход через VK, чужой странице настройки не отдаём.
    const isOurs = (event) => event.senderFrame?.url.startsWith(pageUrl) ?? false;
    const read = () => {
        try {
            return readFileSync(path, 'utf8');
        } catch {
            return null; // первый запуск, файла ещё нет
        }
    };
    const write = (text) => {
        try {
            // Через временный файл: при сбое посреди записи старые настройки уцелеют.
            writeFileSync(`${path}.new`, String(text));
            renameSync(`${path}.new`, path);
        } catch (error) {
            dialog.showErrorBox('Настройки не сохранились', error.message);
        }
    };
    // returnValue присваивается ровно один раз: первое же значение сразу уходит странице.
    ipcMain.on('settings:load', (event) => { event.returnValue = isOurs(event) ? read() : null; });
    ipcMain.on('settings:save', (event, text) => {
        if (isOurs(event)) write(text);
        event.returnValue = null;
    });
}

function limitPermissions() {
    // Странице нужен только буфер обмена, для кнопки «Скопировать ссылку для OBS».
    const isAllowed = (permission) => permission === 'clipboard-sanitized-write';
    session.defaultSession.setPermissionRequestHandler((_, permission, callback) => callback(isAllowed(permission)));
    session.defaultSession.setPermissionCheckHandler((_, permission) => isAllowed(permission));
}

// Тот же идентификатор, что у ярлыков установщика: иначе на панели задач Windows значок раздвоится.
app.setAppUserModelId('local.yuni-chat');
app.setPath('userData', join(app.getPath('appData'), 'YuniChat'));
// Название приложения площадкам знать незачем.
app.userAgentFallback = app.userAgentFallback.replace(new RegExp(` ${app.getName()}/\\S+`), '');

if (app.requestSingleInstanceLock()) {
    // Повторный запуск не открывает вторую копию, а выводит вперёд окно уже работающей.
    app.on('second-instance', () => {
        if (!win) return;
        if (win.isMinimized()) win.restore();
        win.show();
        app.focus({ steal: true }); // на Mac без этого не вернётся приложение, скрытое через ⌘H
    });
    app.on('activate', () => { if (!win && pageUrl) openWindow(); });
    app.on('window-all-closed', () => app.quit());

    // Не await: событие ready ждёт, пока этот файл выполнится до конца.
    app.whenReady().then(async () => {
        Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate(MAC_MENU) : null);
        // При запуске из исходников на Mac в Dock иначе стоит иконка самого Electron.
        if (process.platform === 'darwin' && !app.isPackaged) {
            app.dock.setIcon(fileURLToPath(new URL('../../build/icon-mac.png', import.meta.url)));
        }
        limitPermissions();
        keepSettings();
        try {
            const { port } = await startOnFreePort(PORTS);
            pageUrl = `http://localhost:${port}/`;
        } catch (error) {
            dialog.showErrorBox('YuniChat не запустился', `Не нашлось свободного порта.\n\n${error.message}`);
            app.quit();
            return;
        }
        openWindow();
    });
} else {
    app.quit();
}
