// VK Видео Live. Без входа чат читает локальный сервер (server/vk.js).
// После входа через VK — официальный DevAPI и WebSocket на Centrifugo.
// Документация: https://dev.live.vkvideo.ru/docs/pubsub/websocket

import { FatalError, keepAlive, socketSession } from '../net.js';
import { runLocal } from './local.js';

const API_URL = 'https://apidev.live.vkvideo.ru';
const SOCKET_URL = 'wss://pubsub-dev.live.vkvideo.ru/connection/websocket?format=json&cf_protocol_version=v2';
const HISTORY_LIMIT = 50;

// Площадка отдаёт номер цвета, но саму палитру не публикует, поэтому цвета свои.
const NICK_COLORS = [
    '#ff8f7a', '#f5b85c', '#d9cf5a', '#9fd46b', '#63d6a4', '#5fd0dc',
    '#7dbcff', '#a7a8ff', '#cf9bff', '#f29be0', '#ff9bb3', '#c9b79c',
];

export function vkNickColor(index) {
    return NICK_COLORS[Math.abs(index ?? 0) % NICK_COLORS.length];
}

export function parseVkChannel(input) {
    const match = input.trim().match(/^(?:(?:https?:\/\/)?(?:www\.)?live\.vk(?:video\.ru|play\.live)\/|@)?([\w.-]{2,64})(?:[/?#].*)?$/i);
    return match ? match[1] : null;
}

function partFrom({ text, link, mention, smile }) {
    if (text) return { type: 'text', text: text.content };
    if (link) return { type: 'link', text: link.content || link.url, url: link.url };
    if (mention) return { type: 'mention', text: `@${(mention.nick ?? '').replace(/^@/, '')}` };
    if (smile) return { type: 'emote', text: smile.name, url: smile.medium_url || smile.small_url };
    return null;
}

export function normalizeVk({ id, author, created_at: createdAt, parts }, history = false) {
    const roles = [];
    if (author.is_owner) roles.push('автор канала');
    else if (author.is_moderator) roles.push('модератор');
    return {
        platform: 'vk',
        id: String(id),
        authorId: String(author.id),
        author: author.nick,
        color: vkNickColor(author.nick_color),
        roles,
        parts: parts.map(partFrom).filter(Boolean),
        note: null,
        time: createdAt * 1000,
        history,
    };
}

export function runVk({ channel, token, expiresAt }, hooks, signal) {
    const { onMessage, onStatus, onHandle } = hooks;
    const slug = parseVkChannel(channel);
    if (!slug) {
        onStatus('error', 'проверьте имя канала');
        return Promise.resolve();
    }
    onHandle?.(`@${slug}`);
    if (!token || (expiresAt && expiresAt * 1000 < Date.now())) {
        return runLocal('/chat/vk', slug, hooks, signal, 'войдите через VK в настройках');
    }

    async function api(path, params = {}) {
        const response = await fetch(`${API_URL}${path}?${new URLSearchParams(params)}`, {
            headers: { Authorization: `Bearer ${token}` },
            signal,
        });
        if (response.ok) return (await response.json()).data;
        if (response.status === 401) throw new FatalError('VK не принял вход, войдите заново');
        if (response.status === 403) throw new FatalError('VK не дал доступ к чату канала');
        if (path === '/v1/channel' && [400, 404].includes(response.status)) {
            throw new FatalError(`канал ${slug} не найден`);
        }
        throw new Error(`ошибка VK ${response.status}`);
    }

    async function loadHistory() {
        const { chat_messages: messages = [] } = await api('/v1/chat/messages', {
            channel_url: slug,
            limit: HISTORY_LIMIT,
        });
        messages
            .filter((message) => !message.is_private)
            .sort((a, b) => a.created_at - b.created_at)
            .forEach((message) => onMessage(normalizeVk(message, true)));
    }

    return keepAlive(async () => {
        onStatus('connecting', 'подключение');
        const { channel: info } = await api('/v1/channel', { channel_url: slug });
        const chatChannel = info.web_socket_channels.chat;
        const [connection, subscription] = await Promise.all([
            api('/v1/websocket/token'),
            // Токен подписки нужен только закрытым каналам: для открытых его может не быть.
            api('/v1/websocket/subscription_token', { channels: chatChannel }).catch(() => ({})),
        ]);
        const subscriptionToken = subscription.channel_tokens
            ?.find((entry) => entry.channel === chatChannel)?.token;

        await socketSession(SOCKET_URL, {
            signal,
            idleMs: 20_000,
            onOpen(session) {
                session.send(JSON.stringify({ id: 1, connect: { token: connection.token, name: 'js' } }));
            },
            onText(data, session) {
                for (const line of data.split('\n')) {
                    if (line) handle(JSON.parse(line), session);
                }
            },
        });

        function handle(frame, session) {
            if (frame.error) {
                session.fail(new Error(`VK: ${frame.error.message}`));
            } else if (frame.connect) {
                if (frame.connect.ping) session.setIdle((frame.connect.ping + 15) * 1000);
                session.send(JSON.stringify({
                    id: 2,
                    subscribe: { channel: chatChannel, ...(subscriptionToken && { token: subscriptionToken }) },
                }));
            } else if (frame.id === 2) {
                onStatus('online', 'подключён');
                // После подписки, чтобы между историей и живыми сообщениями не было дыры.
                // Повторы лента отсеет по id.
                loadHistory().catch(() => {});
            } else if (frame.push) {
                const event = frame.push.pub?.data;
                if (event?.type === 'channel_chat_message_send') onMessage(normalizeVk(event.data.chat_message));
            } else if (Object.keys(frame).length === 0) {
                session.send('{}'); // пинг сервера, ждёт такой же ответ
            }
        }
    }, onStatus, signal);
}
