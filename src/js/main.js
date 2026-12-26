import { Feed } from './feed.js';
import { loadSettings, obsLink, saveSettings, settingsFromHash } from './settings.js';
import { createStatuses } from './statuses.js';
import { readVkLogin, vkLoginUrl } from './vk-auth.js';
import { runKick } from './adapters/kick.js';
import { runTwitch } from './adapters/twitch.js';
import { runVk } from './adapters/vk.js';
import { runYouTube } from './adapters/youtube.js';

// Новая площадка — это ещё одна строка здесь, адаптер в js/adapters и поля в форме.
const PLATFORMS = [
    { key: 'twitch', run: runTwitch, isFilled: (config) => config.channel !== '' },
    { key: 'vk', run: runVk, isFilled: (config) => config.channel !== '' },
    { key: 'youtube', run: runYouTube, isFilled: (config) => config.target !== '' },
    { key: 'kick', run: runKick, isFilled: (config) => config.channel !== '' },
];

const $ = (id) => document.getElementById(id);
const pageUrl = location.origin + location.pathname;
const USUAL_PORT = '5173';
const isObs = new URLSearchParams(location.search).has('obs');
document.documentElement.classList.toggle('obs', isObs);

const feed = new Feed($('feed'), {
    limit: isObs ? 50 : 300,
    hideDeleted: isObs,
    onUnread(count) {
        $('feed-new').hidden = count === 0;
        $('feed-new-text').textContent = `Новые сообщения: ${count}`;
    },
});
$('feed-new').addEventListener('click', () => feed.scrollToEnd());
$('feed').addEventListener('scroll', () => {
    $('bar').classList.toggle('is-scrolled', $('feed').scrollTop > 0);
}, { passive: true });

let settings = (isObs && settingsFromHash(location.hash)) || loadSettings();
let running = null;

const filledPlatforms = () => PLATFORMS.filter(({ key, isFilled }) => isFilled(settings[key]));

function connect() {
    running?.abort();
    running = new AbortController();
    const { signal } = running;
    feed.clear();

    const active = filledPlatforms();
    const updateStatus = createStatuses($('statuses'), active.map(({ key }) => key), (handle) => {
        $('title').textContent = handle ?? 'YuniChat';
    });
    const states = new Map(active.map(({ key }) => [key, 'connecting']));
    let hasMessages = false;
    const updateHint = () => {
        let hint = 'Ждём первых сообщений';
        if (hasMessages) hint = '';
        else if (!active.length) hint = 'Здесь появятся сообщения из чатов Twitch, YouTube, Kick и\u00a0VK\u00a0Видео\u00a0Live';
        else if ([...states.values()].every((state) => state === 'error')) hint = 'Ни один чат не подключился. Причина указана вверху страницы';
        $('feed-hint').textContent = hint;
        $('feed-empty').hidden = hint === '';
        $('add-channels').hidden = active.length > 0;
    };
    updateHint();

    for (const { key, run } of active) {
        run(settings[key], {
            onMessage(message) {
                if (signal.aborted) return;
                if (!hasMessages) {
                    hasMessages = true;
                    updateHint();
                }
                feed.add(message);
            },
            onDelete(target) {
                if (!signal.aborted) feed.remove(target);
            },
            onStatus(state, text) {
                if (signal.aborted) return;
                // Зрителям стрима подробности сбоя ни к чему, стример увидит их в окне приложения.
                updateStatus(key, { state, text: isObs && state !== 'waiting' ? '?' : text });
                states.set(key, state);
                updateHint();
            },
            onHandle(handle) {
                if (!signal.aborted) updateStatus(key, { handle });
            },
            onViewers(viewers) {
                if (!signal.aborted) updateStatus(key, { viewers });
            },
        }, signal);
    }
    return active.length;
}

/** Пока каналов нет, курсор сразу в первом поле. Иначе фокус ставит сам <dialog>, и клавиатура телефона не выскакивает. */
function openSettings() {
    $('settings').showModal();
    if (!filledPlatforms().length) $('twitch-channel').focus();
}

/** Крестик, Esc и нажатие на затемнение закрывают окно. Esc и возврат фокуса на бургер даёт сам <dialog>. */
function setUpDrawer() {
    const drawer = $('settings');
    $('settings-open').addEventListener('click', openSettings);
    $('add-channels').addEventListener('click', openSettings);
    $('settings-close').addEventListener('click', () => drawer.close());
    drawer.addEventListener('close', () => say(''));

    // Нажать и отпустить нужно на затемнении: выделение текста, законченное за краем окна, его не закрывает.
    const isOutside = (event) => event.target === drawer && event.clientX > drawer.getBoundingClientRect().right;
    let pressedOutside = false;
    drawer.addEventListener('pointerdown', (event) => { pressedOutside = isOutside(event); });
    drawer.addEventListener('click', (event) => {
        if (pressedOutside && isOutside(event)) drawer.close();
    });
}

function fillForm() {
    for (const input of $('settings-form').querySelectorAll('input')) {
        const [platform, field] = input.name.split('.');
        input.value = settings[platform][field];
    }
    const { token, expiresAt } = settings.vk;
    let state = 'Вход не выполнен';
    if (token && expiresAt && expiresAt * 1000 < Date.now()) state = 'Вход истёк';
    else if (token) {
        state = expiresAt
            ? `Вход действует до ${new Date(expiresAt * 1000).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })}`
            : 'Вход выполнен';
    }
    $('vk-state').textContent = state;
}

function readForm() {
    for (const input of $('settings-form').querySelectorAll('input')) {
        const [platform, field] = input.name.split('.');
        settings[platform][field] = input.value.trim();
    }
    saveSettings(settings);
}

let sayTimer;

/** Снекбар внизу окна. Без hideAfter остаётся, пока окно не закроют: ошибку нужно успеть прочитать. */
function say(text, hideAfter = 0) {
    clearTimeout(sayTimer);
    $('form-message').textContent = text;
    if (hideAfter) sayTimer = setTimeout(() => say(''), hideAfter);
}

function showClientError(text) {
    $('vk-client-error').textContent = text;
    $('vk-client').setAttribute('aria-invalid', String(text !== ''));
}

function setUpSettings() {
    $('vk-redirect').textContent = pageUrl;
    // Приложение само берёт другой порт, если обычный занят, и старая ссылка в OBS перестаёт работать.
    $('obs-moved').hidden = !globalThis.appSettings || location.port === USUAL_PORT;
    $('obs-port').textContent = location.port;
    setUpDrawer();

    $('settings-form').addEventListener('submit', (event) => {
        event.preventDefault();
        readForm();
        say('');
        if (connect()) $('settings').close();
    });

    $('vk-client').addEventListener('input', () => showClientError(''));
    $('vk-login').addEventListener('click', () => {
        readForm();
        if (!settings.vk.clientId) {
            showClientError('Сначала укажите ID приложения');
            $('vk-client').focus();
            return;
        }
        location.assign(vkLoginUrl(settings.vk.clientId, pageUrl));
    });

    $('obs-copy').addEventListener('click', async () => {
        readForm();
        try {
            await navigator.clipboard.writeText(obsLink(settings, pageUrl));
            say('Ссылка скопирована. Вставьте её в OBS: Источники → Браузер', 6000);
        } catch {
            say('Браузер не дал скопировать ссылку. Разрешите доступ к буферу обмена');
        }
    });

    const login = readVkLogin(location);
    if (login) {
        // Токен не должен остаться в адресной строке и истории.
        history.replaceState(null, '', pageUrl);
        if (login.error) say(login.error);
        else {
            Object.assign(settings.vk, login);
            saveSettings(settings);
        }
    }
    fillForm();
    return login;
}

const login = isObs ? null : setUpSettings();
const connected = connect();
if (!isObs && (!connected || login)) openSettings();
