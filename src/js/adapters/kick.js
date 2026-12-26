// Kick: чтение чата прямо со страницы, без входа и ключей, так же, как его читает гость на сайте.
// Адреса не документированы и могут измениться. Официально Kick шлёт чат только на публичный адрес в интернете.

import { FatalError, keepAlive, sleep, socketSession, watchViewers } from '../net.js';
import { textParts } from '../message.js';
import { watchChannelEmotes } from '../channel-emotes.js';

const CHANNEL_URL = 'https://kick.com/api/v2/channels';
const CONNECTION_URL = 'https://web.kick.com/api/v1/realtime/channels';
const VIEWERS_MS = 15_000;
const IDLE_MS = 15_000;
const TIMEOUT_MS = 15_000;
const EMOTES_WAIT_MS = 2_000;

const ROLE_NAMES = {
    broadcaster: 'автор канала',
    moderator: 'модератор',
    vip: 'VIP',
    og: 'OG',
    founder: 'основатель',
    subscriber: 'подписчик',
};

export function parseKickChannel(input) {
    const match = input.trim().match(/^(?:(?:https?:\/\/)?(?:www\.|m\.)?kick\.com\/(?:popout\/)?|@)?([\w-]{1,50})(?:[/?#].*)?$/i);
    return match ? match[1].toLowerCase() : null;
}

/** Смайлы Kick лежат прямо в тексте: [emote:37226:KEKW]. */
function partsWithEmotes(text) {
    const parts = [];
    let last = 0;
    for (const match of text.matchAll(/\[emote:(\d+):([^\]]*)\]/g)) {
        parts.push(...textParts(text.slice(last, match.index)));
        parts.push({ type: 'emote', text: match[2] || 'смайл', url: `https://files.kick.com/emotes/${match[1]}/fullsize` });
        last = match.index + match[0].length;
    }
    parts.push(...textParts(text.slice(last)));
    return parts;
}

/** В истории metadata приходит строкой, в живом чате объектом. */
function readMetadata(metadata) {
    if (typeof metadata !== 'string') return metadata ?? {};
    try {
        return JSON.parse(metadata) ?? {};
    } catch {
        return {};
    }
}

export function normalizeKick({ id, content, type, created_at: createdAt, sender, metadata }, history = false) {
    const { original_sender: repliedTo, celebration } = readMetadata(metadata);
    const parts = partsWithEmotes(content ?? '');
    if (type === 'reply' && repliedTo?.username) {
        parts.unshift({ type: 'mention', text: `@${repliedTo.username}` }, { type: 'text', text: ' ' });
    }
    const months = celebration?.total_months;
    return {
        platform: 'kick',
        id: String(id),
        authorId: String(sender.id),
        author: sender.username,
        color: sender.identity?.color || null,
        roles: (sender.identity?.badges ?? []).map((badge) => ROLE_NAMES[badge.type]).filter(Boolean),
        parts,
        note: type === 'celebration' ? `Продление подписки${months ? `, месяцев: ${months}` : ''}` : null,
        time: Date.parse(createdAt) || Date.now(),
        history,
    };
}

let eventNumber = 0;

/** Подписка, подарок, рейд: у этих событий своего сообщения в чате нет. */
export function normalizeKickEvent(event, data) {
    const show = (user, note, text = '') => ({
        platform: 'kick',
        id: `event-${Date.now()}-${eventNumber += 1}`,
        authorId: String(user.id ?? ''),
        author: user.username || 'Аноним',
        color: null,
        roles: [],
        parts: textParts(text),
        note,
        time: Date.now(),
        history: false,
    });
    if (event === 'App\\Events\\SubscriptionEvent') {
        // О продлении Kick присылает ещё и обычное сообщение, второй раз его не показываем.
        return data.months > 1 ? null : show({ username: data.username }, 'Новая подписка', data.custom_message ?? '');
    }
    if (event === 'GiftedSubscriptionsEvent') {
        // Большой подарок приходит частями, общее число есть в каждой.
        if (data.chunk_details?.chunk_index > 0) return null;
        return show({ username: data.gifter_username }, `Подарочные подписки: ${data.gifted_total ?? data.gifted_usernames.length}`);
    }
    if (event === 'App\\Events\\StreamHostedEvent') return show(data.user, `Рейд, зрителей: ${data.message.numberOfViewers}`);
    if (event === 'KicksGifted') return show(data.sender, `Kicks: ${data.gift.amount}, ${data.gift.name}`, data.message ?? '');
    return null;
}

function request(url, signal, options) {
    return fetch(url, {
        ...options,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
}

async function readJson(response) {
    if (!response.ok) throw new Error(`ошибка Kick ${response.status}`);
    return response.json();
}

/** В адресе канала бывает дефис там, где в нике подчёркивание: tal_da_santos живёт на kick.com/tal-da-santos. */
async function findChannel(name, signal) {
    for (const slug of new Set([name, name.replaceAll('_', '-')])) {
        const response = await request(`${CHANNEL_URL}/${slug}`, signal);
        if (response.status !== 404) return readJson(response);
    }
    throw new FatalError(`канал ${name} не найден`);
}

/** Куда подключаться, Kick говорит сам: ключ время от времени меняется. */
async function socketUrl(channelId, signal) {
    const { data } = await readJson(await request(`${CONNECTION_URL}/${channelId}/chat/connection`, signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            client: { id: crypto.randomUUID(), type: 'web' },
            capabilities: { accepted_providers: [{ provider: 'pusher' }] },
        }),
    }));
    const pusher = data?.connections?.find(({ provider }) => provider === 'pusher')?.credentials;
    if (!pusher?.app_key || !/^[\w-]+$/.test(pusher.cluster)) throw new FatalError('Kick сменил способ подключения к чату');
    return `wss://ws-${pusher.cluster}.pusher.com/app/${encodeURIComponent(pusher.app_key)}?protocol=7&client=js&version=8.4.0&flash=false`;
}

export function runKick({ channel }, { onMessage, onDelete, onStatus, onHandle, onViewers }, signal) {
    const name = parseKickChannel(channel);
    if (!name) {
        onStatus('error', 'проверьте имя канала');
        return Promise.resolve();
    }
    onHandle?.(`@${name}`);
    let found;
    let emotes;
    let everJoined = false;
    const show = (message) => onMessage(emotes ? emotes.apply(message) : message);

    async function readViewers() {
        const { data } = await readJson(await request(`${CHANNEL_URL}/${found.slug}/livestream`, signal));
        return data ? data.viewers : null;
    }

    /** История нужна только для контекста: без неё чат всё равно работает. */
    async function showHistory() {
        try {
            const { data } = await readJson(await request(`${CHANNEL_URL}/${found.id}/messages`, signal));
            // Сообщения из истории показываются один раз, поэтому даём смайлам время загрузиться.
            if (emotes) await Promise.race([emotes.ready, sleep(EMOTES_WAIT_MS, signal)]);
            for (const message of data.messages.reverse()) show(normalizeKick(message, true));
        } catch { /* покажем только новые */ }
    }

    return keepAlive(async () => {
        onStatus('connecting', 'подключение');
        found ??= await findChannel(name, signal);
        if (found.user_id) emotes ??= watchChannelEmotes('kick', found.user_id, signal);
        const url = await socketUrl(found.id, signal);
        if (!everJoined) await showHistory();
        if (signal.aborted) return;

        const mainChannel = `chatrooms.${found.chatroom.id}.v2`;
        const channels = [mainChannel, `chatrooms.${found.chatroom.id}`, `chatroom_${found.chatroom.id}`, `channel_${found.id}`];
        await socketSession(url, {
            signal,
            idleMs: IDLE_MS,
            ping: '{"event":"pusher:ping","data":{}}',
            onText(text, session) {
                const { event, channel: source, data } = JSON.parse(text);
                handle(event, source, typeof data === 'string' && data ? JSON.parse(data) : data, session);
            },
        });

        function handle(event, source, data, session) {
            if (event === 'pusher:connection_established') {
                for (const id of channels) session.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: '', channel: id } }));
            } else if (event === 'pusher:ping') session.send('{"event":"pusher:pong","data":{}}');
            else if (event === 'pusher:error') session.fail(new Error('Kick разорвал соединение'));
            else if (event === 'pusher_internal:subscription_succeeded') {
                if (source !== mainChannel) return;
                if (!everJoined) watchViewers(readViewers, VIEWERS_MS, onViewers, signal);
                everJoined = true;
                onStatus('online', 'подключён');
            } else if (event === 'App\\Events\\ChatMessageEvent') show(normalizeKick(data));
            else if (event === 'App\\Events\\MessageDeletedEvent') onDelete({ platform: 'kick', id: String(data.message.id) });
            else if (event === 'App\\Events\\UserBannedEvent') onDelete({ platform: 'kick', authorId: String(data.user.id) });
            else if (event === 'App\\Events\\ChatroomClearEvent') onDelete({ platform: 'kick' });
            else {
                const message = normalizeKickEvent(event, data);
                if (message) show(message);
            }
        }
    }, onStatus, signal);
}
