import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startOnFreePort, startServer } from '../src/server/server.js';

const occupy = (address) => new Promise((resolve) => {
    const server = createServer((_, response) => response.end('чужая программа'));
    server.listen(0, address, () => resolve(server));
});

test('сервер отвечает на обоих адресах localhost и отдаёт только файлы страницы', async () => {
    const { port, close } = await startServer(0);
    for (const host of ['127.0.0.1', '[::1]']) {
        assert.match(await (await fetch(`http://${host}:${port}/`)).text(), /<title>YuniChat<\/title>/);
    }
    for (const path of ['package.json', 'electron/main.js', 'js/..%2fpackage.json']) {
        assert.equal((await fetch(`http://localhost:${port}/${path}`)).status, 404);
    }
    close();
});

test('страница берёт шрифт у себя, и все его файлы на месте', async () => {
    const { port, close } = await startServer(0);
    const load = (path) => fetch(`http://localhost:${port}/${path}`);
    assert.doesNotMatch(await (await load('')).text(), /<link[^>]+href="https?:/);
    const files = [...(await (await load('css/fonts.css')).text()).matchAll(/url\(\.\.\/([^)]+)\)/g)].map(([, file]) => file);
    assert.equal(files.length, 9);
    for (const file of files) {
        const response = await load(file);
        assert.equal(response.headers.get('content-type'), 'font/woff2');
        assert.equal(Buffer.from(await response.arrayBuffer()).toString('latin1', 0, 4), 'wOF2');
    }
    close();
});

test('занятый порт пропускается, даже если занят только один из адресов localhost', async () => {
    for (const address of ['127.0.0.1', '::1']) {
        const alien = await occupy(address);
        const { port: busy } = alien.address();
        await assert.rejects(startServer(busy), { code: 'EADDRINUSE' });
        const { port, close } = await startOnFreePort([busy, 0]);
        assert.notEqual(port, busy);
        assert.equal((await fetch(`http://localhost:${port}/`)).status, 200);
        await assert.rejects(startOnFreePort([busy, busy]), { code: 'EADDRINUSE' });
        close();
        alien.close();
        alien.closeAllConnections();
    }
});
