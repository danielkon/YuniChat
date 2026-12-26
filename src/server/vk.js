// VK Видео Live без входа: тот же открытый адрес, с которого историю чата берёт сайт.
// Он не документирован и может измениться. Официальный способ — js/adapters/vk.js.

import { FatalError, keepAlive, sleep, watchViewers } from '../js/net.js';
import { parseVkChannel, vkNickColor } from '../js/adapters/vk.js';
import { request } from './http.js';

const API_URL = 'https://api.live.vkvideo.ru/v1/blog';
const POLL_MS = 2_500;
const VIEWERS_MS = 15_000;
const PAGE_SIZE = 100;

/** Текст и ссылки приходят строкой вида ["текст","unstyled",[]]. */
function blockText(content) {
    try {
        return JSON.parse(content)[0] ?? '';
    } catch {
        return content ?? '';
    }
}

function partFrom(block) {
    if (block.type === 'text') {
        const text = block.modificator === 'BLOCK_END' ? ' ' : blockText(block.content);
        return text ? { type: 'text', text } : null;
    }
    if (block.type === 'link') return { type: 'link', text: blockText(block.content) || block.url, url: block.url };
    if (block.type === 'mention') return { type: 'mention', text: `@${block.displayName}` };
    if (block.type === 'smile') return { type: 'emote', text: block.name, url: block.mediumUrl };
    return null;
}

/** Имя зрителя и текст за ним VK присылает без пробела: сайт раздвигает их стилями. */
function spaceAfterMentions(parts) {
    parts.forEach((part, index) => {
        if (part.type === 'text' && parts[index - 1]?.type === 'mention' && !/^[\s\p{P}]/u.test(part.text)) part.text = ` ${part.text}`;
        else if (part.type === 'mention' && parts[index - 1]?.type === 'text' && !/\s$/.test(parts[index - 1].text)) parts[index - 1].text += ' ';
    });
}

const hasBadge = (author, test) => (author.badges ?? []).some(({ achievement }) => achievement && test(achievement));

/**
 * О подписках, подарках, наградах за баллы и новых зрителях в чат пишет ChatBot, и начинает с имени зрителя:
 * «Имя» «оформил подписку…». Показываем это событием зрителя, словами самого VK: так не теряются и незнакомые виды.
 */
function botEvent(author, [mention, text], parts) {
    if (mention?.type !== 'mention' || text?.type !== 'text') return null;
    if (!hasBadge(author, ({ name }) => name === 'internal_chatbot')) return null;
    const words = blockText(text.content).trim();
    if (!/^\p{L}/u.test(words)) return null; // «Имя, ответ» — это ответ на команду, а не событие
    const note = parts.slice(1).map((part) => part.text).join('').trim();
    return {
        authorId: String(mention.id),
        author: mention.displayName,
        color: vkNickColor(Number(mention.nickColor)),
        roles: [],
        parts: [],
        note: note[0].toUpperCase() + note.slice(1),
    };
}

export function normalizeVkSite({ id, author, createdAt, parent, data, styles, flags }, history = false) {
    const parts = data.map(partFrom).filter(Boolean);
    while (parts.at(-1)?.type === 'text' && !parts.at(-1).text.trim()) parts.pop();
    spaceAfterMentions(parts);
    if (parent && parts[0]?.type !== 'mention') {
        parts.unshift({ type: 'mention', text: `@${parent.author.displayName}` }, { type: 'text', text: ' ' });
    }
    const roles = [];
    if (author.isOwner) roles.push('автор канала');
    else if (author.isChatModerator || author.isChannelModerator) roles.push('модератор');
    if (hasBadge(author, ({ type }) => type === 'subscription')) roles.push('подписчик');
    let note = null;
    if (styles?.includes('marked')) note = 'Выделенное сообщение';
    else if (flags?.isFirstMessage) note = 'Новый участник чата';
    return {
        platform: 'vk',
        id: String(id),
        authorId: String(author.id),
        author: author.displayName,
        color: vkNickColor(author.nickColor),
        roles,
        parts,
        note,
        time: createdAt * 1000,
        history,
        ...botEvent(author, data, parts),
    };
}

export function watchVk(target, { onMessage, onDelete, onStatus, onViewers }, signal) {
    const slug = parseVkChannel(target);
    if (!slug) {
        onStatus('error', 'проверьте имя канала');
        return Promise.resolve();
    }
    const streamUrl = `${API_URL}/${encodeURIComponent(slug)}/public_video_stream`;
    let countsViewers = false;
    const sent = new Map(); // id → удалено ли; порядок вставки, старые выбрасываем

    async function readViewers() {
        const response = await request(streamUrl, signal);
        if (!response.ok) throw new Error(`ошибка VK ${response.status}`);
        const { isOnline, count } = await response.json();
        return isOnline ? count.viewers : null;
    }

    return keepAlive(async () => {
        onStatus('connecting', 'подключение');
        for (let first = true; !signal.aborted; first = false) {
            const response = await request(`${streamUrl}/chat?limit=${PAGE_SIZE}`, signal);
            if (response.status === 404) throw new FatalError(`канал ${slug} не найден`);
            if (response.status === 429) throw new Error('VK временно ограничил запросы');
            if (!response.ok) throw new Error(`ошибка VK ${response.status}`);
            const { data } = await response.json();
            const history = sent.size === 0;
            for (const message of data.reverse()) {
                if (message.isPrivate) continue;
                const wasDeleted = sent.get(message.id);
                sent.set(message.id, message.isDeleted);
                if (wasDeleted === undefined && !message.isDeleted) onMessage(normalizeVkSite(message, history));
                else if (wasDeleted === false && message.isDeleted) onDelete({ platform: 'vk', id: String(message.id) });
            }
            for (const id of sent.keys()) {
                if (sent.size <= PAGE_SIZE * 5) break;
                sent.delete(id);
            }
            if (first) onStatus('online', 'подключён');
            if (!countsViewers) {
                countsViewers = true;
                watchViewers(readViewers, VIEWERS_MS, onViewers, signal);
            }
            await sleep(POLL_MS, signal);
        }
    }, onStatus, signal);
}
