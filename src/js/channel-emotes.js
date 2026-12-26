// Смайлы 7TV, BTTV и FFZ. Стример добавляет их к каналу через эти сервисы, а в чате они приходят обычным словом.
// Списки берутся на лету при подключении к каналу и обновляются, пока чат открыт.

import { sleep } from './net.js';

const REFRESH_MS = 10 * 60_000;
const TIMEOUT_MS = 20_000;

const seventvSet = (set) => (set?.emotes ?? []).map(({ name, flags, data }) => ({
    name,
    url: `https:${data.host.url}/2x.webp`,
    overlay: Boolean(flags & 1), // смайл-накладка: рисуется поверх предыдущего
}));
const bttvList = (list) => (list ?? []).map(({ id, code }) => ({ name: code, url: `https://cdn.betterttv.net/emote/${id}/2x` }));
const ffzSets = (sets) => sets.flatMap(({ emoticons }) => emoticons).map(({ name, urls, animated }) => {
    const sizes = animated ?? urls;
    return { name, url: sizes[2] ?? sizes[1] };
});

/** Откуда брать списки: [адрес, разбор ответа]. При совпадении имён побеждает тот, что ниже: канал важнее общих. */
function sources(platform, userId) {
    const seventv = [
        ['https://7tv.io/v3/emote-sets/global', seventvSet],
        [`https://7tv.io/v3/users/${platform}/${userId}`, ({ emote_set: set }) => seventvSet(set)],
    ];
    if (platform !== 'twitch') return seventv;
    return [
        ['https://api.frankerfacez.com/v1/set/global', ({ default_sets: ids, sets }) => ffzSets(ids.map((id) => sets[id]).filter(Boolean))],
        ['https://api.betterttv.net/3/cached/emotes/global', bttvList],
        seventv[0],
        [`https://api.frankerfacez.com/v1/room/id/${userId}`, ({ sets }) => ffzSets(Object.values(sets))],
        [`https://api.betterttv.net/3/cached/users/twitch/${userId}`, ({ channelEmotes, sharedEmotes }) => [...bttvList(channelEmotes), ...bttvList(sharedEmotes)]],
        seventv[1],
    ];
}

/** Заменяет в тексте слова из emotes (имя → смайл) картинками. Пробелы сохраняются. */
export function replaceWords(parts, emotes) {
    if (!emotes.size) return parts;
    const result = [];
    const addText = (text) => {
        if (result.at(-1)?.type === 'text') result.at(-1).text += text;
        else if (text) result.push({ type: 'text', text });
    };
    for (const part of parts) {
        if (part.type !== 'text') {
            result.push(part);
            continue;
        }
        for (const word of part.text.split(/(\s+)/)) {
            const emote = emotes.get(word);
            if (!emote) {
                addText(word);
                continue;
            }
            // Накладка ложится на смайл перед ней, пробел между ними не нужен.
            const last = result.at(-1);
            if (emote.overlay && last?.type === 'text' && !last.text.trim() && result.at(-2)?.type === 'emote') result.pop();
            result.push({ type: 'emote', text: word, url: emote.url, overlay: emote.overlay && result.at(-1)?.type === 'emote' });
        }
    }
    return result;
}

/**
 * Следит за смайлами канала, пока не остановят через signal. Сбой любого сервиса чату не мешает:
 * остаётся прошлый список, а без него слово так и показывается словом.
 */
export function watchChannelEmotes(platform, userId, signal) {
    const lists = new Map();
    let emotes = new Map();

    async function load([url, parse]) {
        try {
            const response = await fetch(url, {
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
            });
            if (response.ok) lists.set(url, parse(await response.json()));
            else if (response.status === 404) lists.set(url, []); // канал сервисом не пользуется
        } catch { /* попробуем при следующем обновлении */ }
    }

    async function refresh() {
        const all = sources(platform, userId);
        await Promise.all(all.map(load));
        emotes = new Map(all.flatMap(([url]) => (lists.get(url) ?? []).map((emote) => [emote.name, emote])));
    }

    const ready = refresh();
    (async () => {
        await ready;
        while (!signal.aborted) {
            await sleep(REFRESH_MS, signal);
            if (!signal.aborted) await refresh();
        }
    })();

    return {
        ready,
        apply: (message) => ({ ...message, parts: replaceWords(message.parts, emotes) }),
    };
}
