import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { runTwitch } from '../src/js/adapters/twitch.js';
import { watchViewers } from '../src/js/net.js';
import { describe, orderByViewers, topHandle } from '../src/js/statuses.js';
import { FakeSocket, json, recorder, until } from './helpers.js';
import { runVk } from '../src/js/adapters/vk.js';
import { runYouTube } from '../src/js/adapters/youtube.js';
import { watchYouTube } from '../src/server/youtube.js';

const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
afterEach(() => Object.assign(globalThis, real));

test('счётчик: один сбой не сбрасывает число, три подряд сбрасывают, после связи число возвращается', async () => {
    const answers = [10, null, new Error(), 11, new Error(), new Error(), new Error(), new Error(), 12];
    const seen = [];
    const stop = new AbortController();
    await watchViewers(async () => {
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
    }, 1, (count) => {
        seen.push(count);
        if (count === 12) stop.abort();
    }, stop.signal);
    assert.deepEqual(seen, [10, null, 11, undefined, 12]);
});

test('без onViewers запросов нет', async () => {
    let calls = 0;
    await watchViewers(async () => { calls += 1; }, 1, undefined, new AbortController().signal);
    assert.equal(calls, 0);
});

test('Twitch: зрители спрашиваются после входа в чат, «is offline» значит не в эфире', async () => {
    globalThis.WebSocket = FakeSocket;
    for (const [answer, expected] of [['740', 740], ['chan is offline', null]]) {
        const urls = [];
        globalThis.fetch = async (url) => { urls.push(url); return new Response(answer); };
        const { log, hooks } = recorder();
        const viewers = [];
        const stop = new AbortController();
        const done = runTwitch({ channel: 'chan' }, { ...hooks, onViewers: (count) => viewers.push(count) }, stop.signal);
        const socket = FakeSocket.instances.at(-1);
        await until(() => socket.sent.length === 3);
        assert.equal(urls.length, 0);
        socket.receive('@room-id=1 :tmi.twitch.tv ROOMSTATE #chan');
        socket.receive('@slow=5 :tmi.twitch.tv ROOMSTATE #chan');
        await until(() => viewers.length === 1);
        stop.abort();
        await done;
        assert.deepEqual([viewers, urls.filter((url) => url.includes('decapi'))], [[expected], ['https://decapi.me/twitch/viewercount/chan']]);
        assert.equal(log.statuses.at(-1)[0], 'online');
    }
});

test('порядок площадок: по убыванию зрителей, без числа в конце', () => {
    const entry = (key, viewers, state = 'online') => ({ key, viewers, state });
    assert.deepEqual(orderByViewers([entry('twitch', 766), entry('vk', 914), entry('youtube', 3433)]), ['youtube', 'vk', 'twitch']);
    assert.deepEqual(orderByViewers([entry('twitch', null), entry('vk', 0), entry('youtube', 3433, 'connecting')]), ['vk', 'twitch', 'youtube']);
    assert.deepEqual(orderByViewers([entry('twitch', 5), entry('vk', 5), entry('youtube')]), ['twitch', 'vk', 'youtube']);
});

test('подпись площадки: число, знак вопроса, не в эфире, причина сбоя', () => {
    const text = (viewers, state = 'online') => describe({ state, viewers, text: 'подключён' }).text;
    assert.deepEqual([text(766), text(0), text(undefined), text(null)], ['766', '0', '?', 'не в эфире']);
    assert.equal(describe({ state: 'online', viewers: 3421 }).hint.replace(/\s/g, ' '), '3 421 зритель');
    assert.equal(describe({ state: 'connecting', viewers: 766, text: 'нет связи' }).text, 'нет связи');
});

test('заголовок: хендл самой просматриваемой площадки, без чисел его нет', () => {
    const entry = (key, viewers, handle, state = 'online') => ({ key, viewers, handle, state });
    const twitch = entry('twitch', 766, '@ixbt_games');
    assert.equal(topHandle([twitch, entry('vk', 914, '@ixbtgames')]), '@ixbtgames');
    assert.equal(topHandle([twitch, entry('vk', 914, '@ixbtgames', 'connecting')]), '@ixbt_games');
    assert.equal(topHandle([twitch, entry('youtube', 3433, null)]), null);
    assert.equal(topHandle([entry('twitch', undefined, '@a'), entry('vk', null, '@b')]), null);
    assert.equal(topHandle([]), null);
});

test('хендл берётся из имени или ссылки на канал', () => {
    globalThis.EventSource = class extends EventTarget { close() {} };
    globalThis.WebSocket = FakeSocket;
    const { hooks } = recorder();
    const handles = [];
    const stop = new AbortController();
    const all = { ...hooks, onHandle: (handle) => handles.push(handle) };
    runTwitch({ channel: 'https://www.twitch.tv/ixbt_games' }, all, stop.signal);
    runVk({ channel: 'https://live.vkvideo.ru/ixbtgames', token: '' }, all, stop.signal);
    runYouTube({ target: '@IXBTGames', apiKey: '' }, all, stop.signal);
    runYouTube({ target: 'https://www.youtube.com/@%D0%98%D0%BC%D1%8F/live', apiKey: '' }, all, stop.signal);
    runYouTube({ target: 'https://www.youtube.com/watch?v=AGN6fPbCGKg', apiKey: '' }, all, stop.signal);
    stop.abort();
    assert.deepEqual(handles, ['@ixbt_games', '@ixbtgames', '@IXBTGames', '@Имя']);
});

test('YouTube: хендл приходит один раз, запрет встраивания не мешает числу', async () => {
    const page = `<script>window["ytInitialData"] = ${JSON.stringify({ contents: { liveChatRenderer: { continuations: [{ x: { continuation: 'c' } }] } } })};</script>"INNERTUBE_CLIENT_VERSION":"2.1"`;
    const metadata = { actions: [{ updateViewershipAction: { viewCount: { videoViewCountRenderer: { isLive: true, viewCount: {}, originalViewCount: '7' } } } }] };
    for (const [oembed, expected] of [[() => json({ author_url: 'https://www.youtube.com/@%D0%98%D0%BC%D1%8F' }), ['@Имя']], [() => new Response('Unauthorized', { status: 401 }), []]]) {
        globalThis.fetch = async (url) => {
            if (url.includes('/oembed')) return oembed();
            if (url.includes('updated_metadata')) return json(metadata);
            if (url.includes('get_live_chat')) return json({ continuationContents: { liveChatContinuation: { continuations: [{ x: { continuation: 'c' } }] } } });
            return new Response(page);
        };
        const { log, hooks } = recorder();
        const handles = [];
        const viewers = [];
        const stop = new AbortController();
        const done = watchYouTube('https://youtu.be/AGN6fPbCGKg', { ...hooks, onHandle: (h) => handles.push(h), onViewers: (n) => viewers.push(n) }, stop.signal);
        await until(() => viewers.length === 1 && log.statuses.at(-1)[0] === 'online');
        stop.abort();
        await done;
        assert.deepEqual([handles, viewers], [expected, [7]]);
    }
});

test('YouTube: если в настройках @канал, хендл у площадки не спрашивается', async () => {
    const urls = [];
    const chat = `<script>window["ytInitialData"] = ${JSON.stringify({ contents: { liveChatRenderer: { continuations: [{ x: { continuation: 'c' } }] } } })};</script>"INNERTUBE_CLIENT_VERSION":"2.1"`;
    globalThis.fetch = async (url) => {
        urls.push(url);
        if (url.includes('/youtubei/')) return json({ continuationContents: { liveChatContinuation: {} } });
        return new Response(url.endsWith('/live') ? '<link rel="canonical" href="https://www.youtube.com/watch?v=AGN6fPbCGKg">' : chat);
    };
    const { hooks } = recorder();
    const viewers = [];
    const stop = new AbortController();
    const done = watchYouTube('@name', { ...hooks, onViewers: (n) => viewers.push(n) }, stop.signal);
    await until(() => viewers.length === 1 || urls.some((url) => url.includes('updated_metadata')));
    stop.abort();
    await done;
    assert.equal(urls.some((url) => url.includes('oembed')), false);
});
