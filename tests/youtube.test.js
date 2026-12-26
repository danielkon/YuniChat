import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeYouTube, parseYouTubeTarget, runYouTube, youTubeError } from '../src/js/adapters/youtube.js';
import { json, recorder, until } from './helpers.js';
import { FatalError } from '../src/js/net.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const item = (id, type = 'textMessageEvent', extra = {}) => ({
    id,
    snippet: { type, publishedAt: '2026-12-26T10:00:00Z', textMessageDetails: type === 'textMessageEvent' ? { messageText: `текст "${id}" {}` } : undefined, ...extra },
    authorDetails: { channelId: 'UC1', displayName: 'Зритель', isChatOwner: false, isChatModerator: false, isChatSponsor: true },
});

test('адрес эфира или канала', () => {
    const video = { videoId: 'dQw4w9WgXcQ' };
    for (const input of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1', 'https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ?si=1', 'https://studio.youtube.com/video/dQw4w9WgXcQ/livestreaming']) {
        assert.deepEqual(parseYouTubeTarget(input), video, input);
    }
    assert.deepEqual(parseYouTubeTarget('@канал'), { handle: '@канал' });
    assert.deepEqual(parseYouTubeTarget('канал'), { handle: '@канал' });
    assert.deepEqual(parseYouTubeTarget(' Technoblade '), { handle: '@Technoblade' }, 'имя из 11 знаков — не id видео');
    assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/@name/live'), { handle: '@name' });
    assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv'), { channelId: 'UCabcdefghijklmnopqrstuv' });
    assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/@IXBTGames'), { handle: '@IXBTGames' });
    assert.deepEqual(parseYouTubeTarget('youtube.com/@name/streams?view=1'), { handle: '@name' });
    assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/c/name/videos'), { legacyPath: 'c/name' });
    assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/user/name'), { legacyPath: 'user/name' });
    assert.equal(parseYouTubeTarget('https://twitch.tv/name'), null);
});

test('суперчат и служебное событие', () => {
    const chat = normalizeYouTube(item('s', 'superChatEvent', { superChatDetails: { amountDisplayString: '500 ₽', userComment: 'держи' } }));
    assert.equal(chat.note, 'Суперчат 500 ₽');
    assert.equal(chat.parts[0].text, 'держи');
    assert.deepEqual(chat.roles, ['спонсор']);
    assert.equal(normalizeYouTube(item('p', 'pollEvent')), null);
});

test('причины ошибок', () => {
    assert.ok(youTubeError(403, { error: { errors: [{ reason: 'quotaExceeded' }] } }) instanceof FatalError);
    assert.equal(youTubeError(400, { error: { message: 'API key not valid. Please pass a valid API key.' } }).message, 'ключ API не подходит');
    assert.equal(youTubeError(403, { error: { errors: [{ reason: 'liveChatEnded' }] } }).chatGone, true);
    assert.ok(!(youTubeError(500, null) instanceof FatalError));
});

test('канал → эфир → поток, порезанный посреди символов, → следующая страница', async () => {
    const urls = [];
    const pages = [
        [{ nextPageToken: 'p1', items: [item('1'), item('2')] }, { nextPageToken: 'p2', items: [item('3')] }],
        [{ nextPageToken: 'p3', items: [item('4'), { id: '1', snippet: { type: 'tombstone' } }] }],
    ];
    globalThis.fetch = async (input, { signal }) => {
        const url = new URL(input);
        urls.push(url);
        const path = url.pathname.replace('/youtube/v3', '');
        if (path === '/channels') return json({ items: [{ id: 'UCx' }] });
        if (path === '/search') return json({ items: [{ id: { videoId: 'vid' } }] });
        if (path === '/videos') return json({ items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] });
        const page = pages.shift();
        if (!page) return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('стоп'))); });
        const bytes = new TextEncoder().encode(JSON.stringify(page, null, 1));
        return new Response(new ReadableStream({
            start(controller) {
                for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
                controller.close();
            },
        }));
    };
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = runYouTube({ target: '@name', apiKey: 'K' }, hooks, stop.signal);
    await until(() => log.deleted.length);
    assert.deepEqual(log.messages.map((message) => [message.id, message.history]), [['1', true], ['2', true], ['3', false], ['4', false]]);
    assert.equal(log.messages[0].parts[0].text, 'текст "1" {}');
    assert.deepEqual(log.deleted, [{ platform: 'youtube', id: '1' }]);
    const streams = urls.filter((url) => url.pathname.endsWith('/stream'));
    assert.deepEqual(streams.slice(0, 2).map((url) => url.searchParams.get('pageToken')), [null, 'p2']);
    assert.ok(urls.every((url) => url.searchParams.get('key') === 'K'));
    stop.abort();
    await done;
});

test('эфира нет — ждём, а не считаем ошибкой', async () => {
    globalThis.fetch = async () => json({ items: [{ liveStreamingDetails: {} }] });
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = runYouTube({ target: 'https://youtu.be/dQw4w9WgXcQ', apiKey: 'K' }, hooks, stop.signal);
    await until(() => log.statuses.at(-1)?.[0] === 'waiting');
    assert.equal(log.statuses.at(-1)[1], 'эфира нет, проверю через 1 мин');
    stop.abort();
    await done;
});
