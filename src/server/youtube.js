// YouTube без ключа: те же адреса, что использует всплывающее окно чата на сайте.
// Они не документированы и могут измениться. Официальный способ — js/adapters/youtube.js.

import { FatalError, keepAlive, sleep, watchViewers } from '../js/net.js';
import { parseYouTubeTarget } from '../js/adapters/youtube.js';
import { request } from './http.js';

const SITE_URL = 'https://www.youtube.com';
const POLL_MS = 2_500;
const VIEWERS_MS = 15_000;
const RECHECK_MS = 60_000;

const ROLE_BY_ICON = { OWNER: 'автор канала', MODERATOR: 'модератор' };

function plain(text) {
    return text?.simpleText ?? text?.runs?.map((run) => run.text ?? '').join('') ?? '';
}

function linkUrl(endpoint) {
    const url = endpoint?.urlEndpoint?.url;
    if (!url) return null;
    // Внешние ссылки завёрнуты в youtube.com/redirect?q=адрес
    const parsed = new URL(url, SITE_URL);
    return parsed.pathname === '/redirect' ? parsed.searchParams.get('q') : parsed.href;
}

function partFrom({ text, emoji, navigationEndpoint }) {
    if (emoji) {
        if (!emoji.isCustomEmoji) return { type: 'text', text: emoji.emojiId };
        return { type: 'emote', text: emoji.shortcuts?.[0] ?? '', url: emoji.image.thumbnails.at(-1).url.replace(/=w\d+-h\d+/, '=w72-h72') };
    }
    const url = linkUrl(navigationEndpoint);
    return url ? { type: 'link', text, url } : { type: 'text', text };
}

const NOTES = {
    liveChatTextMessageRenderer: () => null,
    liveChatPaidMessageRenderer: (r) => `Суперчат ${plain(r.purchaseAmountText)}`,
    liveChatPaidStickerRenderer: (r) => `Суперстикер ${plain(r.purchaseAmountText)}`,
    liveChatMembershipItemRenderer: (r) => plain(r.headerPrimaryText) || plain(r.headerSubtext) || 'Новый спонсор',
    liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: (r) => plain(r.header.liveChatSponsorshipsHeaderRenderer.primaryText),
    liveChatSponsorshipsGiftRedemptionAnnouncementRenderer: () => 'Спонсорство в подарок',
};

export function normalizeYouTubeSite(item, history = false) {
    const [type, renderer] = Object.entries(item)[0] ?? [];
    if (!NOTES[type]) return null;
    // У подаренного спонсорства имя и значки лежат во вложенной шапке.
    const person = renderer.header?.liveChatSponsorshipsHeaderRenderer ?? renderer;
    const roles = (person.authorBadges ?? []).map(({ liveChatAuthorBadgeRenderer: badge }) => (
        badge.customThumbnail ? 'спонсор' : ROLE_BY_ICON[badge.icon?.iconType]
    )).filter(Boolean);
    return {
        platform: 'youtube',
        id: renderer.id,
        authorId: renderer.authorExternalChannelId,
        author: plain(person.authorName),
        color: null,
        roles,
        parts: (renderer.message?.runs ?? []).map(partFrom),
        note: NOTES[type](renderer),
        time: Number(renderer.timestampUsec) / 1000,
        history,
    };
}

export function handleAction(action, { onMessage, onDelete }, history) {
    const item = action.addChatItemAction?.item ?? action.replaceChatItemAction?.replacementItem;
    if (item) {
        const message = normalizeYouTubeSite(item, history);
        if (message) onMessage(message);
        return;
    }
    const one = action.removeChatItemAction ?? action.markChatItemAsDeletedAction;
    const all = action.removeChatItemByAuthorAction ?? action.markChatItemsByAuthorAsDeletedAction;
    if (one) onDelete({ platform: 'youtube', id: one.targetItemId });
    else if (all) onDelete({ platform: 'youtube', authorId: all.externalChannelId });
}

/** Достаёт из страницы чата версию клиента и ссылку на полный чат, а не на «Интересные сообщения». */
export function parseChatPage(html) {
    const json = html.match(/ytInitialData"?\]?\s*=\s*(\{.*?\});\s*<\/script>/s)?.[1];
    const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1];
    if (!json || !clientVersion) throw new Error('YouTube изменил страницу чата');
    const chat = JSON.parse(json).contents?.liveChatRenderer;
    if (!chat) return null;
    const filters = chat.header?.liveChatHeaderRenderer?.viewSelector?.sortFilterSubMenuRenderer?.subMenuItems;
    const continuation = filters?.at(-1)?.continuation?.reloadContinuationData?.continuation
        ?? nextContinuation(chat);
    return continuation ? { clientVersion, continuation } : null;
}

function nextContinuation(chat) {
    return Object.values(chat.continuations?.[0] ?? {})[0]?.continuation ?? null;
}

/** undefined, если автор скрыл число зрителей. */
export function parseViewers({ actions = [] }) {
    const counter = actions.find((action) => action.updateViewershipAction)
        ?.updateViewershipAction.viewCount?.videoViewCountRenderer;
    return counter?.isLive && counter.viewCount ? Number(counter.originalViewCount) : undefined;
}

/**
 * userAgent — браузер, открывший страницу. Незнакомой программе YouTube вместо чата
 * показывает просьбу обновить браузер.
 */
export function watchYouTube(target, hooks, signal, userAgent = '') {
    const { onStatus, onHandle, onViewers } = hooks;
    const parsed = parseYouTubeTarget(target);
    if (!parsed) {
        onStatus('error', 'проверьте ссылку на эфир или канал');
        return Promise.resolve();
    }

    async function load(path, options = {}) {
        const headers = { ...options.headers, 'User-Agent': userAgent };
        const response = await request(`${SITE_URL}${path}`, signal, { ...options, headers });
        if (response.status === 404) throw new FatalError('канал не найден');
        if (!response.ok) throw new Error(`ошибка YouTube ${response.status}`);
        return response;
    }

    async function findVideoId() {
        if (parsed.videoId) return parsed.videoId;
        const path = parsed.handle ?? parsed.legacyPath ?? `channel/${parsed.channelId}`;
        // Если эфир идёт, страница канала /live ссылается на видео, иначе на сам канал.
        const html = await (await load(`/${encodeURI(path)}/live`)).text();
        return html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/)?.[1] ?? null;
    }

    async function call(method, clientVersion, body) {
        const context = { client: { clientName: 'WEB', clientVersion, hl: 'ru' } };
        const response = await load(`/youtubei/v1/${method}?prettyPrint=false`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ context, ...body }),
        });
        return response.json();
    }

    /** Хендл автора из oEmbed. null, если его нет или автор запретил встраивать видео. */
    async function readHandle(videoId) {
        const url = `${SITE_URL}/watch?v=${videoId}`;
        try {
            const { author_url: authorUrl } = await (await load(`/oembed?${new URLSearchParams({ format: 'json', url })}`)).json();
            return decodeURIComponent(authorUrl.match(/\/(@[^/?#]+)$/)[1]);
        } catch {
            return null;
        }
    }

    async function readChat({ clientVersion, continuation }) {
        for (let first = true; continuation && !signal.aborted; first = false) {
            const answer = await call('live_chat/get_live_chat', clientVersion, { continuation });
            const chat = answer.continuationContents?.liveChatContinuation;
            if (!chat) return; // эфир закончился
            if (first) onStatus('online', 'подключён');
            for (const action of chat.actions ?? []) handleAction(action, hooks, first);
            continuation = nextContinuation(chat);
            await sleep(POLL_MS, signal);
        }
    }

    return keepAlive(async () => {
        onStatus('connecting', 'ищу эфир');
        while (!signal.aborted) {
            const videoId = await findVideoId();
            const chat = videoId && parseChatPage(await (await load(`/live_chat?is_popout=1&v=${videoId}`)).text());
            if (chat) {
                // Счётчик привязан к эфиру: чат закончился — перестаём спрашивать.
                const ended = new AbortController();
                let handle = parsed.handle ?? null; // из настроек страница знает его сама
                const readViewers = async () => {
                    const [metadata, found] = await Promise.all([
                        call('updated_metadata', chat.clientVersion, { videoId }),
                        handle ?? readHandle(videoId),
                    ]);
                    if (found && !handle) onHandle?.(found);
                    handle = found;
                    return parseViewers(metadata);
                };
                watchViewers(readViewers, VIEWERS_MS, onViewers, AbortSignal.any([signal, ended.signal]));
                try {
                    await readChat(chat);
                } finally {
                    ended.abort();
                }
            }
            if (signal.aborted) return;
            onStatus('waiting', 'не в эфире');
            await sleep(RECHECK_MS, signal);
        }
    }, onStatus, signal);
}
