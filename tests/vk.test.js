import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVk, parseVkChannel, runVk } from '../src/js/adapters/vk.js';
import { FakeSocket, json, recorder, until } from './helpers.js';

const real = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };
afterEach(() => { Object.assign(globalThis, real); FakeSocket.instances = []; });

const chatMessage = (id, extra = {}) => ({
    id, created_at: 1_700_000_000 + id, is_private: false,
    author: { id: 5, nick: 'Аня', nick_color: 3, is_owner: false, is_moderator: true, badges: [], roles: [] },
    parts: [
        { text: { content: 'Привет ' } }, { mention: { id: 1, nick: 'Боб' } },
        { smile: { name: 'улыбка', medium_url: 'https://img/1.png' } }, { link: { content: 'a.ru', url: 'https://a.ru' } },
    ],
    ...extra,
});

function mockApi(overrides = {}) {
    const calls = [];
    globalThis.fetch = async (url, options) => {
        const { pathname, searchParams } = new URL(url);
        calls.push({ pathname, params: Object.fromEntries(searchParams), auth: options.headers.Authorization });
        if (overrides[pathname]) return overrides[pathname]();
        return json({ data: {
            '/v1/channel': { channel: { web_socket_channels: { chat: 'channel-chat:1' } } },
            '/v1/websocket/token': { token: 'conn' },
            '/v1/websocket/subscription_token': { channel_tokens: [{ channel: 'channel-chat:1', token: 'sub' }] },
            '/v1/chat/messages': { chat_messages: [chatMessage(2), chatMessage(1), chatMessage(3, { is_private: true })] },
        }[pathname] });
    };
    return calls;
}

test('имя канала', () => {
    assert.equal(parseVkChannel('danzito'), 'danzito');
    assert.equal(parseVkChannel('https://live.vkvideo.ru/danzito?x=1'), 'danzito');
    assert.equal(parseVkChannel('https://twitch.tv/danzito'), null);
});

test('сообщение', () => {
    const message = normalizeVk(chatMessage(1));
    assert.deepEqual(message.roles, ['модератор']);
    assert.deepEqual(message.parts.map((part) => [part.type, part.text]), [
        ['text', 'Привет '], ['mention', '@Боб'], ['emote', 'улыбка'], ['link', 'a.ru'],
    ]);
    assert.equal(message.time, 1_700_000_001_000);
});

test('полный сеанс: токены, подписка, история по времени, пинг, живое сообщение', async () => {
    const calls = mockApi();
    globalThis.WebSocket = FakeSocket;
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = runVk({ channel: 'chan', token: 'T', expiresAt: 0 }, hooks, stop.signal);
    await until(() => FakeSocket.instances[0]?.sent.length);
    const socket = FakeSocket.instances[0];
    assert.deepEqual(JSON.parse(socket.sent[0]), { id: 1, connect: { token: 'conn', name: 'js' } });
    socket.receive('{"id":1,"connect":{"client":"c","ping":25,"pong":true}}');
    assert.deepEqual(JSON.parse(socket.sent[1]), { id: 2, subscribe: { channel: 'channel-chat:1', token: 'sub' } });
    socket.receive('{"id":2,"subscribe":{}}');
    await until(() => log.messages.length === 2);
    assert.deepEqual(log.messages.map((message) => [message.id, message.history]), [['1', true], ['2', true]]);
    socket.receive('{}');
    assert.equal(socket.sent[2], '{}');
    const push = JSON.stringify({ push: { channel: 'channel-chat:1', pub: { data: { type: 'channel_chat_message_send', data: { chat_message: chatMessage(4) } } } } });
    socket.receive(`${push}\n{"push":{"channel":"channel-chat:1","pub":{"data":{"type":"other","data":{}}}}}`);
    assert.equal(log.messages.at(-1).id, '4');
    assert.equal(log.messages.at(-1).history, false);
    assert.ok(calls.every((call) => call.auth === 'Bearer T'));
    stop.abort();
    await done;
});

test('отказ VK не повторяется', async () => {
    const { log, hooks } = recorder();
    mockApi({ '/v1/channel': () => json({ error: 'unauthorized' }, 401) });
    await runVk({ channel: 'chan', token: 'T', expiresAt: 0 }, hooks, new AbortController().signal);
    assert.deepEqual(log.statuses.at(-1), ['error', 'VK не принял вход, войдите заново']);
});
