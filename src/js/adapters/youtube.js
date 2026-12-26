// YouTube. Без ключа чат читает локальный сервер (server/youtube.js).
// С ключом API — официальный Data API v3, для открытых чатов вход не нужен.
// Документация: https://developers.google.com/youtube/v3/live/docs/liveChatMessages/streamList
//
// Квота 10 000 единиц в день. Одно потоковое соединение живёт около 10 секунд и стоит 5 единиц,
// то есть непрерывно хватает примерно на 5,5 часа. Если сообщений не было, перед следующим
// соединением делаем паузу: тихий чат тратит квоту медленнее.

import { FatalError, createJsonSplitter, keepAlive, sleep } from '../net.js';
import { textParts } from '../message.js';
import { runLocal } from './local.js';

const API_URL = 'https://youtube.googleapis.com/youtube/v3';
const QUIET_PAUSE_MS = 5_000;
const VIDEO_RECHECK_MS = 60_000;
// Поиск эфира по каналу ограничен отдельно: 100 запросов в день.
const CHANNEL_RECHECK_MS = 15 * 60_000;

/** Кириллица в скопированной ссылке приходит в виде %D0%98… */
function decode(text) {
    try {
        return decodeURIComponent(text);
    } catch {
        return text;
    }
}

/**
 * Понимает имя канала с собачкой и без неё, ссылку на канал в любом виде и ссылку на эфир.
 * Слово без ссылки всегда считается именем: id видео от имени из 11 знаков не отличить.
 */
export function parseYouTubeTarget(input) {
    const value = input.trim();
    const video = value.match(/(?:[?&]v=|youtu\.be\/|\/(?:live|shorts|embed|video)\/)([\w-]{11})(?![\w-])/);
    if (video) return { videoId: video[1] };
    const channel = value.match(/(?:^|\/channel\/)(UC[\w-]{22})(?![\w-])/);
    if (channel) return { channelId: channel[1] };
    const legacy = value.match(/youtube\.com\/((?:c|user)\/[^\s/?#]+)/i);
    if (legacy) return { legacyPath: decode(legacy[1]) };
    const handle = value.match(/(?:^|youtube\.com\/)@([^\s/?#]+)/i) ?? value.match(/^([^\s/?#:]+)$/);
    if (handle) return { handle: `@${decode(handle[1])}` };
    return null;
}

const EVENT_NOTES = {
    superChatEvent: (s) => `Суперчат ${s.superChatDetails.amountDisplayString}`,
    superStickerEvent: (s) => `Суперстикер ${s.superStickerDetails.amountDisplayString}`,
    newSponsorEvent: () => 'Новый спонсор',
    memberMilestoneChatEvent: () => 'Юбилей спонсорства',
    membershipGiftingEvent: () => 'Подаренное спонсорство',
    giftEvent: () => 'Подарок',
};

export function normalizeYouTube({ id, snippet, authorDetails }, history = false) {
    const isText = snippet.type === 'textMessageEvent';
    if (!isText && !EVENT_NOTES[snippet.type]) return null;
    const details = snippet.superChatDetails ?? snippet.memberMilestoneChatDetails;
    const text = snippet.textMessageDetails?.messageText
        || details?.userComment
        || snippet.superStickerDetails?.superStickerMetadata?.altText
        || snippet.displayMessage
        || '';
    const roles = [];
    if (authorDetails.isChatOwner) roles.push('автор канала');
    if (authorDetails.isChatModerator) roles.push('модератор');
    if (authorDetails.isChatSponsor) roles.push('спонсор');
    return {
        platform: 'youtube',
        id,
        authorId: authorDetails.channelId,
        author: authorDetails.displayName,
        color: null,
        roles,
        parts: textParts(text),
        note: isText ? null : EVENT_NOTES[snippet.type](snippet),
        time: Date.parse(snippet.publishedAt),
        history,
    };
}

/** Превращает ответ с ошибкой в понятную причину. */
export function youTubeError(status, body) {
    const error = body?.error ?? {};
    const reasons = [error.status, ...(error.errors ?? []).map((e) => e.reason), ...(error.details ?? []).map((d) => d.reason)];
    const has = (...names) => names.some((name) => reasons.includes(name));
    if (has('quotaExceeded', 'dailyLimitExceeded')) {
        return new FatalError('дневная квота YouTube кончилась, обновится в 10–11 утра по Москве');
    }
    if (has('API_KEY_INVALID') || /API key not valid/i.test(error.message)) return new FatalError('ключ API не подходит');
    if (has('API_KEY_HTTP_REFERRER_BLOCKED')) return new FatalError('ключ API не разрешён для адреса этой страницы');
    if (has('accessNotConfigured', 'SERVICE_DISABLED', 'API_KEY_SERVICE_BLOCKED')) {
        return new FatalError('включите YouTube Data API v3 для этого ключа');
    }
    const result = new Error(`ошибка YouTube ${status}`);
    // Чат закончился, закрыт или пропал: надо заново искать эфир, а не повторять запрос.
    result.chatGone = has('liveChatEnded', 'liveChatNotFound', 'liveChatDisabled');
    return result;
}

export function runYouTube({ target, apiKey }, hooks, signal) {
    const { onMessage, onDelete, onStatus, onHandle } = hooks;
    const parsed = parseYouTubeTarget(target);
    if (!parsed) {
        onStatus('error', 'проверьте ссылку на эфир или канал');
        return Promise.resolve();
    }
    // По ссылке на эфир хендл не виден, его пришлёт локальный сервер.
    if (parsed.handle) onHandle?.(parsed.handle);
    if (!apiKey) return runLocal('/chat/youtube', target, hooks, signal, 'укажите ключ API в настройках');

    if (parsed.legacyPath) {
        onStatus('error', 'с ключом API укажите имя канала');
        return Promise.resolve();
    }

    async function request(path, params) {
        const response = await fetch(`${API_URL}${path}?${new URLSearchParams({ ...params, key: apiKey })}`, { signal });
        if (response.ok) return response;
        throw youTubeError(response.status, await response.json().catch(() => null));
    }
    const api = async (path, params) => (await request(path, params)).json();

    // После обрыва связи возвращаемся к тому же эфиру и не тратим поиск повторно.
    let currentVideoId = parsed.videoId ?? null;

    async function findVideoId() {
        if (currentVideoId) return currentVideoId;
        if (!parsed.channelId) {
            const { items = [] } = await api('/channels', { part: 'id', forHandle: parsed.handle });
            if (!items.length) throw new FatalError(`канал ${parsed.handle} не найден`);
            parsed.channelId = items[0].id;
        }
        const { items = [] } = await api('/search', {
            part: 'id', channelId: parsed.channelId, eventType: 'live', type: 'video', maxResults: 1,
        });
        currentVideoId = items[0]?.id.videoId ?? null;
        return currentVideoId;
    }

    async function findChatId() {
        const videoId = await findVideoId();
        if (!videoId) return null;
        const { items = [] } = await api('/videos', { part: 'liveStreamingDetails', id: videoId });
        if (!items.length) throw new FatalError('видео не найдено');
        return items[0].liveStreamingDetails?.activeLiveChatId ?? null;
    }

    function handleItem(item, history) {
        const { type, userBannedDetails } = item.snippet;
        if (type === 'tombstone') {
            onDelete({ platform: 'youtube', id: item.id });
        } else if (type === 'userBannedEvent') {
            onDelete({ platform: 'youtube', authorId: userBannedDetails.bannedUserDetails.channelId });
        } else {
            const message = normalizeYouTube(item, history);
            if (message) onMessage(message);
        }
    }

    async function readChat(chatId) {
        let pageToken = '';
        while (!signal.aborted) {
            const response = await request('/liveChat/messages/stream', {
                part: 'id,snippet,authorDetails', liveChatId: chatId, hl: 'ru', ...(pageToken && { pageToken }),
            });
            onStatus('online', 'подключён');
            const split = createJsonSplitter();
            const decoder = new TextDecoder();
            const reader = response.body.getReader();
            let received = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                for (const page of split(decoder.decode(value, { stream: true }))) {
                    if (page.error) throw youTubeError(page.error.code, page);
                    // Первый ответ без pageToken приносит недавнюю историю.
                    const history = pageToken === '';
                    pageToken = page.nextPageToken || pageToken;
                    received += page.items?.length ?? 0;
                    page.items?.forEach((item) => handleItem(item, history));
                    if (page.offlineAt) return;
                }
            }
            if (!received) await sleep(QUIET_PAUSE_MS, signal);
        }
    }

    return keepAlive(async () => {
        onStatus('connecting', 'ищу эфир');
        for (;;) {
            const chatId = await findChatId();
            if (chatId) {
                try {
                    await readChat(chatId);
                } catch (error) {
                    if (!error.chatGone) throw error;
                }
            }
            if (signal.aborted) return;
            currentVideoId = parsed.videoId ?? null;
            const pause = parsed.videoId ? VIDEO_RECHECK_MS : CHANNEL_RECHECK_MS;
            onStatus('waiting', `эфира нет, проверю через ${pause / 60_000} мин`);
            await sleep(pause, signal);
            if (signal.aborted) return;
        }
    }, onStatus, signal);
}
