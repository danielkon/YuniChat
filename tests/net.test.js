// Поведение на плохой связи. Время поддельное: тест сам проматывает секунды.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { runTwitch } from '../src/js/adapters/twitch.js';
import { keepAlive, socketSession } from '../src/js/net.js';
import { FakeSocket, recorder } from './helpers.js';

const realSocket = globalThis.WebSocket;
const events = new EventTarget();
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function pass(seconds) {
    for (let i = 0; i < seconds; i += 1) {
        mock.timers.tick(1000);
        await settle();
    }
}

beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    globalThis.WebSocket = FakeSocket;
    globalThis.addEventListener = events.addEventListener.bind(events);
    globalThis.removeEventListener = events.removeEventListener.bind(events);
});
afterEach(() => {
    mock.timers.reset();
    globalThis.WebSocket = realSocket;
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
    FakeSocket.instances = [];
});

function session(options) {
    const outcome = { text: 'открыто' };
    socketSession('wss://chat', { signal: new AbortController().signal, idleMs: 15_000, onText() {}, ...options })
        .then(() => { outcome.text = 'закрыто'; }, (error) => { outcome.text = error.message; });
    return { outcome, socket: FakeSocket.instances.at(-1) };
}

test('тихий чат держится, пока сервер отвечает на пинг, и закрывается, когда перестал', async () => {
    const { outcome, socket } = session({ ping: 'ping' });
    await settle();
    for (let i = 1; i <= 5; i += 1) {
        await pass(15);
        assert.equal(socket.sent.length, i);
        await pass(9);
        socket.receive('pong');
    }
    assert.equal(outcome.text, 'открыто');
    await pass(24);
    assert.equal(outcome.text, 'открыто');
    await pass(1);
    assert.equal(outcome.text, 'сервер не отвечает');
    assert.equal(socket.readyState, 3);
});

test('зависшее подключение и сеанс без пинга закрываются сразу после тишины', async () => {
    const hanging = session({ ping: 'ping' });
    await settle();
    hanging.socket.readyState = 0;
    const plain = session({});
    await pass(15);
    assert.deepEqual([hanging.outcome.text, plain.outcome.text], ['сервер не отвечает', 'сервер не отвечает']);
    assert.deepEqual(hanging.socket.sent, []);
});

test('сеть пропала — чат узнаёт сразу, вернулась — подключается без ожидания', async () => {
    const { log, hooks } = recorder();
    const stop = new AbortController();
    let attempts = 0;
    let broken = true;
    const done = keepAlive(async () => {
        attempts += 1;
        if (broken) throw new TypeError('fetch failed');
        await socketSession('wss://chat', { signal: stop.signal, idleMs: 15_000, onText() {} });
    }, hooks.onStatus, stop.signal);
    await pass(40);
    assert.deepEqual(log.statuses.at(-1), ['connecting', 'нет связи, повтор через 30 с']);
    const before = attempts;
    broken = false;
    events.dispatchEvent(new Event('online'));
    await settle();
    assert.equal(attempts, before + 1);
    events.dispatchEvent(new Event('offline'));
    await settle();
    assert.deepEqual(log.statuses.at(-1), ['connecting', 'нет связи, повтор через 1 с']);
    stop.abort();
    await done;
});

test('Twitch: молчание сервера — повод повторять, а не «канал не найден»', async () => {
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = runTwitch({ channel: 'chan' }, hooks, stop.signal);
    await pass(120);
    assert.ok(FakeSocket.instances.length > 4);
    assert.ok(log.statuses.every(([state]) => state === 'connecting'));
    assert.ok(log.statuses.some(([, text]) => text.startsWith('Twitch не отвечает, повтор через')));
    // Связь наладилась: ближайшая попытка доходит до чата.
    const tried = FakeSocket.instances.length;
    while (FakeSocket.instances.length === tried) await pass(1);
    FakeSocket.instances.at(-1).receive(':tmi.twitch.tv 001 justinfan1 :Welcome\r\n:tmi.twitch.tv ROOMSTATE #chan\r\n');
    assert.deepEqual(log.statuses.at(-1), ['online', 'подключён']);
    stop.abort();
    await done;
});

test('Twitch: сам отвечает, а канал молчит три раза подряд — такого канала нет', async () => {
    const { log, hooks } = recorder();
    const done = runTwitch({ channel: 'chan' }, hooks, new AbortController().signal);
    for (let i = 1; i <= 3; i += 1) {
        await settle();
        assert.equal(FakeSocket.instances.length, i);
        FakeSocket.instances.at(-1).receive(':tmi.twitch.tv 001 justinfan1 :Welcome\r\n');
        await pass(10);
        if (i < 3) {
            assert.match(log.statuses.at(-1)[1], /^канал chan не отвечает, повтор через/);
            await pass(i);
        }
    }
    await done;
    assert.deepEqual(log.statuses.at(-1), ['error', 'канал chan не найден']);
});
