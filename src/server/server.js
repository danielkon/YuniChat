// Локальный сервер: отдаёт страницу и читает чаты YouTube и VK Видео Live без входа и ключей.
// Браузеру эти площадки отвечать чужой странице не разрешают, серверу разрешение не нужно.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchVk } from './vk.js';
import { watchYouTube } from './youtube.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HEARTBEAT_MS = 20_000;

const PUBLIC_PATHS = /^\/(index\.html|(css|js|img|fonts)\/[\w/-]+\.(css|js|svg|woff2))$/;
const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8',
    '.woff2': 'font/woff2',
};
const CHATS = { '/chat/vk': watchVk, '/chat/youtube': watchYouTube };

/** Держит соединение открытым и пишет в него события чата (Server-Sent Events). */
function streamChat(watch, target, withViewers, userAgent, response) {
    const stop = new AbortController();
    const send = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    const heartbeat = setInterval(() => response.write(':\n\n'), HEARTBEAT_MS);
    response.on('close', () => {
        clearInterval(heartbeat);
        stop.abort();
    });
    watch(target, {
        onMessage: (message) => send('chat', message),
        onDelete: (deleted) => send('delete', deleted),
        onStatus: (state, text) => send('status', { state, text }),
        onHandle: (handle) => send('handle', handle),
        onViewers: withViewers ? (count) => send('viewers', { count }) : undefined,
    }, stop.signal, userAgent).finally(() => response.end());
}

async function handle(request, response) {
    const { pathname, searchParams } = new URL(request.url, 'http://localhost');
    if (CHATS[pathname]) {
        streamChat(CHATS[pathname], searchParams.get('target') ?? '', searchParams.has('viewers'), request.headers['user-agent'], response);
        return;
    }
    const path = pathname === '/' ? '/index.html' : pathname;
    try {
        if (!PUBLIC_PATHS.test(path)) throw new Error('нет такого файла');
        const body = await readFile(join(ROOT, normalize(path)));
        response.writeHead(200, { 'Content-Type': TYPES[extname(path)], 'Cache-Control': 'no-cache' });
        response.end(body);
    } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Не найдено');
    }
}

function listen(port, address) {
    return new Promise((resolve, reject) => {
        const server = createServer(handle);
        server.once('error', reject);
        server.listen(port, address, () => resolve(server));
    });
}

/**
 * Запускает сервер и возвращает { port, close }. Он доступен только программам на этом же компьютере.
 * localhost — это сразу два адреса, IPv4 и IPv6. Порт нужен на обоих, иначе на втором может ответить чужая программа.
 */
export async function startServer(port) {
    const servers = [await listen(port, '127.0.0.1')];
    const { port: actual } = servers[0].address();
    try {
        servers.push(await listen(actual, '::1'));
    } catch (error) {
        if (error.code === 'EADDRINUSE' || error.code === 'EACCES') {
            servers[0].close();
            throw error;
        }
        // IPv6 на компьютере выключен, хватит и первого адреса.
    }
    return {
        port: actual,
        close: () => servers.forEach((server) => {
            server.close();
            server.closeAllConnections();
        }),
    };
}

/** Берёт первый свободный порт из списка. 0 значит «любой свободный». */
export async function startOnFreePort(ports) {
    let lastError;
    for (const port of ports) {
        try {
            return await startServer(port);
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError;
}
