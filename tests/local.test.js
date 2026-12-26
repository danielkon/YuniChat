import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { runVk } from '../src/js/adapters/vk.js';
import { runYouTube } from '../src/js/adapters/youtube.js';
import { normalizeVkSite, watchVk } from '../src/server/vk.js';
import { handleAction, normalizeYouTubeSite, parseChatPage, parseViewers, watchYouTube } from '../src/server/youtube.js';
import { json, recorder, until } from './helpers.js';

const real = { fetch: globalThis.fetch, EventSource: globalThis.EventSource };
afterEach(() => Object.assign(globalThis, real));

class FakeSource extends EventTarget {
    static last;
    readyState = 1;
    constructor(url) { super(); this.url = url; FakeSource.last = this; }
    emit(type, data) { this.dispatchEvent(Object.assign(new Event(type), { data: JSON.stringify(data) })); }
    close() { this.readyState = 2; }
}

test('без входа и с истёкшим входом страница берёт чат у локального сервера', async () => {
    globalThis.EventSource = FakeSource;
    const { log, hooks } = recorder();
    const { signal } = new AbortController();
    runVk({ channel: 'https://live.vkvideo.ru/chan', token: 'T', expiresAt: 1 }, hooks, signal);
    assert.equal(FakeSource.last.url, '/chat/vk?target=chan');
    const done = runYouTube({ target: '@name', apiKey: '' }, hooks, signal);
    assert.equal(FakeSource.last.url, '/chat/youtube?target=%40name');
    FakeSource.last.emit('chat', { id: '1' });
    FakeSource.last.emit('delete', { id: '1' });
    FakeSource.last.emit('status', { state: 'error', text: 'канал не найден' });
    await done;
    assert.equal(FakeSource.last.readyState, 2);
    assert.deepEqual([log.messages.length, log.deleted.length, log.statuses.at(-1)[1]], [1, 1, 'канал не найден']);
});

test('страница без сервера просит официальный доступ', async () => {
    globalThis.EventSource = FakeSource;
    const { log, hooks } = recorder();
    const done = runYouTube({ target: '@name', apiKey: '' }, hooks, new AbortController().signal);
    FakeSource.last.readyState = 2;
    FakeSource.last.onerror();
    await done;
    assert.deepEqual(log.statuses.at(-1), ['error', 'укажите ключ API в настройках']);
});

const vkMessage = (id, extra = {}) => ({
    id, createdAt: 1_700_000_000 + id, isPrivate: false, isDeleted: false, parent: null,
    author: { id: 5, displayName: 'Аня', nickColor: 3, isOwner: false, isChatModerator: true },
    data: [
        { type: 'text', modificator: '', content: '["Привет ","unstyled",[]]' },
        { type: 'smile', name: 'улыбка', mediumUrl: 'https://img/1.webp' },
        { type: 'text', modificator: 'BLOCK_END', content: '' },
    ],
    ...extra,
});

test('VK без входа: части, ответ на сообщение', () => {
    const parts = (message) => normalizeVkSite(message).parts.map((part) => [part.type, part.text]);
    assert.deepEqual(parts(vkMessage(1)), [['text', 'Привет '], ['emote', 'улыбка']]);
    assert.deepEqual(parts(vkMessage(1, { parent: { author: { displayName: 'Боб' } } }))[0], ['mention', '@Боб']);
});

const text = (value) => ({ type: 'text', modificator: '', content: JSON.stringify([value, 'unstyled', []]) });
const mention = (id, displayName) => ({ type: 'mention', id, displayName, nickColor: '7' });
const chatBot = { id: 12529926, displayName: 'ChatBot', nickColor: 1, badges: [{ achievement: { type: 'blog_control', name: 'internal_chatbot' } }] };

test('VK: сообщение ChatBot о зрителе показывается событием зрителя', () => {
    const event = (...data) => normalizeVkSite(vkMessage(1, { author: chatBot, data }));
    const reward = event(mention(9, 'Иван'), text('получает награду: Медаль за 99999\n'), { type: 'text', modificator: 'BLOCK_END', content: '' });
    assert.deepEqual([reward.author, reward.authorId, reward.note, reward.parts], ['Иван', '9', 'Получает награду: Медаль за 99999', []]);
    assert.equal(
        event(mention(9, 'Иван'), text('дарит подписку уровня Плюс на 1 месяц пользователю'), mention(10, 'Аня')).note,
        'Дарит подписку уровня Плюс на 1 месяц пользователю @Аня',
    );
    for (const data of [[text('Подпишись, поддержи канал!')], [mention(9, 'Иван'), text(', вот ссылка')]]) {
        assert.deepEqual([event(...data).author, event(...data).note], ['ChatBot', null]);
    }
    const viewer = normalizeVkSite(vkMessage(1, { data: [mention(9, 'Иван'), text('оформил подписку')] }));
    assert.deepEqual([viewer.author, viewer.note, viewer.parts.map((part) => part.text).join('')], ['Аня', null, '@Иван оформил подписку']);
});

test('VK: выделенное сообщение, новый участник, платный подписчик', () => {
    assert.equal(normalizeVkSite(vkMessage(1, { styles: ['marked'] })).note, 'Выделенное сообщение');
    assert.equal(normalizeVkSite(vkMessage(1, { flags: { isFirstMessage: true } })).note, 'Новый участник чата');
    const badges = [{ achievement: { type: 'subscription', name: 'subscription_12' } }, { achievement: null }];
    assert.deepEqual(normalizeVkSite(vkMessage(1, { author: { id: 5, displayName: 'Аня', badges } })).roles, ['подписчик']);
});

test('VK без входа: история, новые, удалённые, без повторов', async () => {
    const pages = [[vkMessage(2), vkMessage(1)], [vkMessage(3), vkMessage(2, { isDeleted: true }), vkMessage(1)]];
    globalThis.fetch = async () => json({ data: pages.length > 1 ? pages.shift() : structuredClone(pages[0]) });
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = watchVk('chan', hooks, stop.signal);
    await until(() => log.messages.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 2600));
    stop.abort();
    await done;
    assert.deepEqual(log.messages.map((message) => [message.id, message.history]), [['1', true], ['2', true], ['3', false]]);
    assert.deepEqual(log.deleted, [{ platform: 'vk', id: '2' }]);
});

const author = { id: 'm1', authorName: { simpleText: '@zritel' }, authorExternalChannelId: 'UC1', timestampUsec: '1700000000000000' };

test('YouTube без ключа: эмодзи, ссылка, роль, суперчат, удаления', () => {
    const message = normalizeYouTubeSite({ liveChatTextMessageRenderer: {
        ...author,
        authorBadges: [{ liveChatAuthorBadgeRenderer: { icon: { iconType: 'MODERATOR' } } }, { liveChatAuthorBadgeRenderer: { customThumbnail: {} } }],
        message: { runs: [
            { text: 'Привет ' }, { emoji: { emojiId: '😀' } },
            { emoji: { isCustomEmoji: true, shortcuts: [':hi:'], image: { thumbnails: [{ url: 'https://img/s' }, { url: 'https://img/l' }] } } },
            { text: 'a.ru', navigationEndpoint: { urlEndpoint: { url: 'https://www.youtube.com/redirect?q=https%3A%2F%2Fa.ru%2F' } } },
        ] },
    } });
    assert.deepEqual(message.roles, ['модератор', 'спонсор']);
    assert.deepEqual(message.parts.map((part) => [part.type, part.text, part.url]), [
        ['text', 'Привет ', undefined], ['text', '😀', undefined], ['emote', ':hi:', 'https://img/l'], ['link', 'a.ru', 'https://a.ru/'],
    ]);
    assert.equal(normalizeYouTubeSite({ liveChatPaidMessageRenderer: { ...author, purchaseAmountText: { simpleText: '10,00 CA$' } } }).note, 'Суперчат 10,00 CA$');
    assert.equal(normalizeYouTubeSite({ liveChatSponsorshipsGiftRedemptionAnnouncementRenderer: { ...author, message: { runs: [{ text: 'от Боба' }] } } }).note, 'Спонсорство в подарок');
    assert.equal(normalizeYouTubeSite({ liveChatPlaceholderItemRenderer: { id: 'x' } }), null);
    const { log, hooks } = recorder();
    handleAction({ removeChatItemAction: { targetItemId: 'm1' } }, hooks, false);
    handleAction({ removeChatItemByAuthorAction: { externalChannelId: 'UC1' } }, hooks, false);
    handleAction({ addLiveChatTickerItemAction: {} }, hooks, false);
    assert.deepEqual(log.deleted, [{ platform: 'youtube', id: 'm1' }, { platform: 'youtube', authorId: 'UC1' }]);
});

test('YouTube без ключа: берётся полный чат, конец эфира не ошибка', async () => {
    const page = (contents) => `<script>window["ytInitialData"] = ${JSON.stringify({ contents })};</script>"INNERTUBE_CLIENT_VERSION":"2.1"`;
    const filter = (continuation) => ({ continuation: { reloadContinuationData: { continuation } } });
    const live = page({ liveChatRenderer: { header: { liveChatHeaderRenderer: { viewSelector: { sortFilterSubMenuRenderer: { subMenuItems: [filter('top'), filter('all')] } } } } } });
    assert.deepEqual(parseChatPage(live), { clientVersion: '2.1', continuation: 'all' });
    assert.equal(parseChatPage(page({ messageRenderer: {} })), null);
    assert.throws(() => parseChatPage('<html>'), /изменил страницу/);

    globalThis.fetch = async (url) => (url.includes('get_live_chat') ? json({}) : new Response(live));
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = watchYouTube('https://youtu.be/dQw4w9WgXcQ', hooks, stop.signal);
    await until(() => log.statuses.at(-1)?.[0] === 'waiting');
    stop.abort();
    await done;
});

test('зрители VK: число в эфире, null вне эфира, чат при этом работает', async () => {
    for (const [stream, expected] of [[{ isOnline: true, count: { viewers: 905 } }, 905], [{ isOnline: false, count: { viewers: 0 } }, null]]) {
        globalThis.fetch = async (url) => json(url.includes('/chat?') ? { data: [vkMessage(1)] } : stream);
        const { log, hooks } = recorder();
        const viewers = [];
        const stop = new AbortController();
        const done = watchVk('chan', { ...hooks, onViewers: (count) => viewers.push(count) }, stop.signal);
        await until(() => viewers.length === 1);
        stop.abort();
        await done;
        assert.deepEqual([viewers, log.messages.length], [[expected], 1]);
    }
});

test('зрители YouTube: точное число, скрытое число не превращается в ноль', () => {
    const answer = (renderer) => ({ actions: [{ updateTitleAction: {} }, { updateViewershipAction: { viewCount: { videoViewCountRenderer: renderer } } }] });
    assert.equal(parseViewers(answer({ isLive: true, viewCount: { simpleText: '3 330' }, originalViewCount: '3330' })), 3330);
    assert.equal(parseViewers(answer({ isLive: true, originalViewCount: '0' })), undefined);
    assert.equal(parseViewers({}), undefined);
});

test('страница просит у локального сервера зрителей и передаёт их дальше', async () => {
    globalThis.EventSource = FakeSource;
    const { hooks } = recorder();
    const viewers = [];
    const stop = new AbortController();
    const done = runVk({ channel: 'chan', token: '' }, { ...hooks, onViewers: (count) => viewers.push(count) }, stop.signal);
    assert.equal(FakeSource.last.url, '/chat/vk?target=chan&viewers=1');
    FakeSource.last.emit('viewers', { count: 12 });
    FakeSource.last.emit('viewers', { count: null });
    FakeSource.last.emit('viewers', { count: undefined });
    stop.abort();
    await done;
    assert.deepEqual(viewers, [12, null, undefined]);
});

test('YouTube по каналу: эфира нет — ждёт, чат обычного видео не ищет', async () => {
    const urls = [];
    globalThis.fetch = async (url) => {
        urls.push(url);
        return new Response('<link rel="canonical" href="https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv">');
    };
    const { log, hooks } = recorder();
    const stop = new AbortController();
    const done = watchYouTube('https://www.youtube.com/c/name', hooks, stop.signal);
    await until(() => log.statuses.at(-1)?.[0] === 'waiting');
    stop.abort();
    await done;
    assert.deepEqual([urls, log.statuses.at(-1)[1]], [['https://www.youtube.com/c/name/live'], 'не в эфире']);
});
