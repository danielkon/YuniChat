import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTwitch, parseIrc, parseTwitchChannel, runTwitch } from '../src/js/adapters/twitch.js';
import { FakeSocket, recorder, until } from './helpers.js';

const realSocket = globalThis.WebSocket;
afterEach(() => { globalThis.WebSocket = realSocket; FakeSocket.instances = []; });

test('имя канала из разных форм записи', () => {
    for (const input of ['Lirik', '@lirik', '#lirik', 'twitch.tv/lirik', 'https://www.twitch.tv/lirik?x=1', 'https://www.twitch.tv/popout/lirik/chat']) {
        assert.equal(parseTwitchChannel(input), 'lirik', input);
    }
    assert.equal(parseTwitchChannel('https://youtube.com/@lirik'), null);
    assert.equal(parseTwitchChannel('два слова'), null);
});

test('сообщение: теги, роли, смайлы после эмодзи', () => {
    const message = normalizeTwitch(parseIrc('@badges=moderator/1,subscriber/12;color=#2E8B57;display-name=Ann;emotes=25:2-6,15-19/1:8-9;id=abc;tmi-sent-ts=1700000000000;user-id=7 :ann!ann@ann.tmi.twitch.tv PRIVMSG #chan :😀 Kappa :) go: Kappa https://a.ru/x.'));
    assert.deepEqual(message.roles, ['модератор', 'подписчик']);
    assert.equal(message.author, 'Ann');
    assert.equal(message.time, 1700000000000);
    assert.deepEqual(message.parts.map((part) => [part.type, part.text]), [
        ['text', '😀 '], ['emote', 'Kappa'], ['text', ' '], ['emote', ':)'], ['text', ' go: '], ['emote', 'Kappa'],
        ['text', ' '], ['link', 'https://a.ru/x'], ['text', '.'],
    ]);
});

test('подписка, битсы и /me', () => {
    const sub = normalizeTwitch(parseIrc('@id=1;login=bob;display-name=;system-msg=bob\\ssubscribed\\:\\sok;user-id=9 :tmi.twitch.tv USERNOTICE #chan'));
    assert.equal(sub.note, 'bob subscribed; ok');
    assert.equal(sub.author, 'bob');
    assert.deepEqual(sub.parts, []);
    assert.equal(normalizeTwitch(parseIrc('@bits=100;id=2 :b!b@b PRIVMSG #chan :cheer100')).note, 'Битсы: 100');
    assert.equal(normalizeTwitch(parseIrc('@msg-id=highlighted-message;id=3 :b!b@b PRIVMSG #chan :hi')).note, 'Выделенное сообщение');
    assert.equal(normalizeTwitch(parseIrc('@custom-reward-id=r1;id=4 :b!b@b PRIVMSG #chan :hi')).note, 'Награда за баллы канала');
    assert.equal(normalizeTwitch(parseIrc('@id=3 :b!b@b PRIVMSG #chan :\u0001ACTION машет\u0001')).parts[0].text, 'машет');
});

test('подключение, ответ на пинг, удаления, остановка', async () => {
    globalThis.WebSocket = FakeSocket;
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = runTwitch({ channel: 'chan' }, hooks, stop.signal);
    const socket = FakeSocket.instances[0];
    await until(() => socket.sent.includes('JOIN #chan'));
    socket.receive('@room-id=1 :tmi.twitch.tv ROOMSTATE #chan\r\nPING :tmi.twitch.tv\r\n');
    socket.receive('@target-msg-id=m1 :tmi.twitch.tv CLEARMSG #chan :x\r\n@target-user-id=5 :tmi.twitch.tv CLEARCHAT #chan :bob\r\n:tmi.twitch.tv CLEARCHAT #chan\r\n');
    assert.deepEqual(log.statuses.at(-1), ['online', 'подключён']);
    assert.ok(socket.sent.includes('PONG :tmi.twitch.tv'));
    assert.deepEqual(log.deleted, [
        { platform: 'twitch', id: 'm1' }, { platform: 'twitch', authorId: '5' }, { platform: 'twitch', authorId: undefined },
    ]);
    stop.abort();
    await done;
    assert.equal(socket.readyState, 3);
});

test('после обрыва подключается снова', async () => {
    globalThis.WebSocket = FakeSocket;
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = runTwitch({ channel: 'chan' }, hooks, stop.signal);
    await until(() => FakeSocket.instances[0].sent.length);
    FakeSocket.instances[0].close();
    await until(() => FakeSocket.instances.length === 2);
    assert.ok(log.statuses.some(([, text]) => text.includes('повтор через 1 с')));
    stop.abort();
    await done;
});
