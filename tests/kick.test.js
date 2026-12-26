import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeKick, normalizeKickEvent, parseKickChannel, runKick } from '../src/js/adapters/kick.js';
import { FakeSocket, json, recorder, until } from './helpers.js';

const real = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };
afterEach(() => { Object.assign(globalThis, real); FakeSocket.instances = []; });

const sender = { id: 7, username: 'Ann', identity: { color: '#FFA600', badges: [{ type: 'moderator' }, { type: 'sub_gifter' }] } };
const chat = (id, content, extra) => ({ id, content, type: 'message', created_at: '2026-12-26T18:41:41+00:00', sender, ...extra });
const packet = (event, data, channel) => JSON.stringify({ event, channel, data: JSON.stringify(data) });

/** Kick на заглушках: канал eray, чат 20. Возвращает список запрошенных адресов. */
function fakeKick(answers = {}) {
    const urls = [];
    globalThis.WebSocket = FakeSocket;
    globalThis.fetch = async (url) => {
        urls.push(String(url));
        const path = new URL(url).pathname;
        if (path in answers) return answers[path]();
        if (path.endsWith('/chat/connection')) return json({ data: { connections: [{ provider: 'pusher', credentials: { app_key: 'key', cluster: 'us2' } }] } });
        if (path.endsWith('/messages')) return json({ data: { messages: [chat('h2', 'позже'), chat('h1', 'раньше')] } });
        if (path.endsWith('/livestream')) return json({ data: { viewers: 42 } });
        if (path.endsWith('/channels/eray')) return json({ id: 10, slug: 'eray', chatroom: { id: 20 } });
        return json({}, 404);
    };
    return urls;
}

test('имя канала из разных форм записи', () => {
    for (const input of ['Eray', '@eray', 'kick.com/eray', 'https://kick.com/eray?x=1', 'https://www.kick.com/popout/eray/chat']) {
        assert.equal(parseKickChannel(input), 'eray', input);
    }
    assert.equal(parseKickChannel('tal-da-santos'), 'tal-da-santos');
    assert.equal(parseKickChannel('https://twitch.tv/eray'), null);
    assert.equal(parseKickChannel('два слова'), null);
});

test('сообщение: роли, смайлы, ссылка, ответ, продление подписки', () => {
    const message = normalizeKick(chat('1', 'го [emote:37226:KEKW] https://a.ru/x'));
    assert.deepEqual(message.roles, ['модератор']);
    assert.equal(message.color, '#FFA600');
    assert.equal(message.time, Date.parse('2026-12-26T18:41:41Z'));
    assert.deepEqual(message.parts.map((part) => [part.type, part.text]), [['text', 'го '], ['emote', 'KEKW'], ['text', ' '], ['link', 'https://a.ru/x']]);
    assert.equal(message.parts[1].url, 'https://files.kick.com/emotes/37226/fullsize');

    const original = { original_sender: { username: 'Bob' } };
    for (const metadata of [original, JSON.stringify(original)]) {
        assert.deepEqual(normalizeKick(chat('2', 'да', { type: 'reply', metadata })).parts[0], { type: 'mention', text: '@Bob' });
    }
    assert.equal(normalizeKick(chat('3', 'ура', { type: 'celebration', metadata: { celebration: { total_months: 5 } } })).note, 'Продление подписки, месяцев: 5');
    assert.equal(normalizeKick(chat('4', 'x', { metadata: 'не json' })).note, null);
});

test('подписки, подарки, рейд, Kicks', () => {
    assert.equal(normalizeKickEvent('App\\Events\\SubscriptionEvent', { username: 'Bob', months: 1 }).note, 'Новая подписка');
    assert.equal(normalizeKickEvent('App\\Events\\SubscriptionEvent', { username: 'Bob', months: 3 }), null);
    const gift = { gifter_username: 'Bob', gifted_usernames: ['a', 'b'], gifted_total: 150, chunk_details: { chunk_index: 0 } };
    assert.equal(normalizeKickEvent('GiftedSubscriptionsEvent', gift).note, 'Подарочные подписки: 150');
    assert.equal(normalizeKickEvent('GiftedSubscriptionsEvent', { ...gift, chunk_details: { chunk_index: 1 } }), null);
    assert.equal(normalizeKickEvent('App\\Events\\StreamHostedEvent', { user: { id: 1, username: 'Bob' }, message: { numberOfViewers: 30 } }).note, 'Рейд, зрителей: 30');
    assert.equal(normalizeKickEvent('KicksGifted', { sender, gift: { amount: 100, name: 'Rage' }, message: 'привет' }).note, 'Kicks: 100, Rage');
    assert.equal(normalizeKickEvent('App\\Events\\PollUpdateEvent', {}), null);
});

test('подключение: история, живые сообщения, удаления, зрители, остановка', async () => {
    fakeKick();
    const { log, hooks } = recorder();
    const viewers = [];
    const stop = new AbortController();
    const done = runKick({ channel: 'kick.com/eray' }, { ...hooks, onViewers: (count) => viewers.push(count) }, stop.signal);
    await until(() => FakeSocket.instances.length);
    const [socket] = FakeSocket.instances;
    assert.match(socket.url, /^wss:\/\/ws-us2\.pusher\.com\/app\/key\?/);
    assert.deepEqual(log.messages.map(({ id, history }) => [id, history]), [['h1', true], ['h2', true]]);

    await until(() => socket.readyState === 1);
    socket.receive(packet('pusher:connection_established', { socket_id: '1' }));
    assert.equal(socket.sent.length, 4);
    socket.receive(packet('pusher_internal:subscription_succeeded', {}, 'chatrooms.20.v2'));
    socket.receive(JSON.stringify({ event: 'pusher:ping', data: {} }));
    assert.match(socket.sent.at(-1), /pusher:pong/);
    assert.deepEqual(log.statuses.at(-1), ['online', 'подключён']);

    socket.receive(packet('App\\Events\\ChatMessageEvent', chat('m1', 'привет'), 'chatrooms.20.v2'));
    assert.equal(log.messages.at(-1).id, 'm1');
    socket.receive(packet('App\\Events\\MessageDeletedEvent', { id: 'x', message: { id: 'm1' } }));
    socket.receive(packet('App\\Events\\UserBannedEvent', { user: { id: 7 } }));
    socket.receive(packet('App\\Events\\ChatroomClearEvent', {}));
    assert.deepEqual(log.deleted, [{ platform: 'kick', id: 'm1' }, { platform: 'kick', authorId: '7' }, { platform: 'kick' }]);
    await until(() => viewers.length);
    assert.deepEqual(viewers, [42]);
    stop.abort();
    await done;
    assert.equal(socket.readyState, 3);
});

test('после обрыва берёт адрес заново, история не повторяется', async () => {
    const urls = fakeKick();
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = runKick({ channel: 'eray' }, hooks, stop.signal);
    await until(() => FakeSocket.instances[0]?.readyState === 1);
    FakeSocket.instances[0].receive(packet('pusher_internal:subscription_succeeded', {}, 'chatrooms.20.v2'));
    FakeSocket.instances[0].receive(packet('pusher:error', { code: 4001 }));
    await until(() => FakeSocket.instances.length === 2);
    assert.equal(urls.filter((url) => url.endsWith('/chat/connection')).length, 2);
    assert.equal(log.messages.length, 2);
    stop.abort();
    await done;
});

test('ник с подчёркиванием ищется и через дефис, несуществующий канал и новый способ связи дают понятную ошибку', async () => {
    const urls = fakeKick({ '/api/v2/channels/a-b': () => json({ id: 10, slug: 'a-b', chatroom: { id: 20 } }) });
    const stop = new AbortController();
    const done = runKick({ channel: 'a_b' }, recorder().hooks, stop.signal);
    await until(() => FakeSocket.instances.length);
    assert.ok(urls[1].endsWith('/a-b'));
    stop.abort();
    await done;

    const missing = recorder();
    await runKick({ channel: 'nobody' }, missing.hooks, new AbortController().signal);
    assert.deepEqual(missing.log.statuses.at(-1), ['error', 'канал nobody не найден']);

    fakeKick({ '/api/v1/realtime/channels/10/chat/connection': () => json({ data: { connections: [] } }) });
    const changed = recorder();
    await runKick({ channel: 'eray' }, changed.hooks, new AbortController().signal);
    assert.deepEqual(changed.log.statuses.at(-1), ['error', 'Kick сменил способ подключения к чату']);
});
