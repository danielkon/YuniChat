// Twitch: чтение чата через официальный IRC поверх WebSocket.
// Вход анонимный (ник justinfan…), поэтому не нужны ни приложение, ни токен.

import { FatalError, keepAlive, socketSession, watchViewers } from '../net.js';
import { textParts } from '../message.js';
import { watchChannelEmotes } from '../channel-emotes.js';

const SOCKET_URL = 'wss://irc-ws.chat.twitch.tv:443';
// Сам Twitch число зрителей без входа не отдаёт. DecAPI — сторонний открытый сервис для чат-ботов.
const VIEWERS_URL = 'https://decapi.me/twitch/viewercount/';
const VIEWERS_MS = 30_000;
const IDLE_MS = 15_000;
const JOIN_TIMEOUT_MS = 10_000;
const JOIN_ATTEMPTS = 3;

const ROLE_NAMES = {
    broadcaster: 'автор канала',
    moderator: 'модератор',
    vip: 'VIP',
    subscriber: 'подписчик',
};

export function parseTwitchChannel(input) {
    const match = input.trim().match(/^(?:(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/(?:popout\/)?|[@#])?(\w{2,25})(?:[/?#].*)?$/i);
    return match ? match[1].toLowerCase() : null;
}

const TAG_ESCAPES = { ':': ';', s: ' ', r: '\r', n: '\n', '\\': '\\' };

export function parseIrc(line) {
    let rest = line;
    const tags = {};
    let prefix = '';
    if (rest.startsWith('@')) {
        const end = rest.indexOf(' ');
        for (const pair of rest.slice(1, end).split(';')) {
            const eq = pair.indexOf('=');
            tags[pair.slice(0, eq)] = pair.slice(eq + 1).replace(/\\(.)/g, (_, char) => TAG_ESCAPES[char] ?? char);
        }
        rest = rest.slice(end + 1);
    }
    if (rest.startsWith(':')) {
        const end = rest.indexOf(' ');
        prefix = rest.slice(1, end);
        rest = rest.slice(end + 1);
    }
    const colon = rest.indexOf(' :');
    const params = (colon < 0 ? rest : rest.slice(0, colon)).split(' ');
    if (colon >= 0) params.push(rest.slice(colon + 2));
    return { tags, prefix, command: params.shift(), params };
}

/** Позиции смайлов Twitch считает в символах Юникода, а не в единицах UTF-16. */
function partsWithEmotes(text, emotesTag) {
    if (!emotesTag) return textParts(text);
    const chars = Array.from(text);
    const ranges = emotesTag.split('/').flatMap((entry) => {
        const colon = entry.lastIndexOf(':');
        const id = entry.slice(0, colon);
        return entry.slice(colon + 1).split(',').map((range) => {
            const [start, end] = range.split('-').map(Number);
            return { id, start, end };
        });
    }).sort((a, b) => a.start - b.start);

    const parts = [];
    let last = 0;
    for (const { id, start, end } of ranges) {
        parts.push(...textParts(chars.slice(last, start).join('')));
        parts.push({
            type: 'emote',
            text: chars.slice(start, end + 1).join(''),
            url: `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/2.0`,
        });
        last = end + 1;
    }
    parts.push(...textParts(chars.slice(last).join('')));
    return parts;
}

export function normalizeTwitch({ tags, prefix, command, params }) {
    const isEvent = command === 'USERNOTICE';
    const login = isEvent ? tags.login : prefix.split('!')[0];
    const text = (params[1] ?? '').replace(/^\u0001ACTION (.*)\u0001$/s, '$1');
    let note = null;
    if (isEvent) note = tags['system-msg'] || 'Событие канала';
    else if (tags.bits) note = `Битсы: ${tags.bits}`;
    else if (tags['msg-id'] === 'highlighted-message') note = 'Выделенное сообщение';
    else if (tags['custom-reward-id']) note = 'Награда за баллы канала';
    return {
        platform: 'twitch',
        id: tags.id,
        authorId: tags['user-id'],
        author: tags['display-name'] || login,
        color: tags.color || null,
        roles: (tags.badges ?? '').split(',').map((badge) => ROLE_NAMES[badge.split('/')[0]]).filter(Boolean),
        parts: partsWithEmotes(text, tags.emotes),
        note,
        time: Number(tags['tmi-sent-ts']) || Date.now(),
        history: false,
    };
}

async function readViewers(name, signal) {
    const response = await fetch(VIEWERS_URL + name, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    const text = (await response.text()).trim();
    if (/^\d+$/.test(text)) return Number(text);
    if (text.endsWith(' is offline')) return null;
    throw new Error('непонятный ответ DecAPI');
}

export function runTwitch({ channel }, { onMessage, onDelete, onStatus, onHandle, onViewers }, signal) {
    const name = parseTwitchChannel(channel);
    if (!name) {
        onStatus('error', 'проверьте имя канала');
        return Promise.resolve();
    }
    onHandle?.(`@${name}`);
    let everJoined = false;
    let missedJoins = 0;
    let emotes;

    return keepAlive(async () => {
        let greeted = false;
        let joinTimer;
        onStatus('connecting', 'подключение');
        try {
            await socketSession(SOCKET_URL, {
                signal,
                idleMs: IDLE_MS,
                ping: 'PING :yuni',
                onOpen(session) {
                    session.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
                    session.send(`NICK justinfan${Math.floor(10_000 + Math.random() * 80_000)}`);
                    session.send(`JOIN #${name}`);
                    // На несуществующий канал Twitch просто не отвечает. На плохой связи ответ тоже может не дойти,
                    // поэтому «не найден» говорим, только если сам Twitch отвечал, а канал молчал несколько раз подряд.
                    joinTimer = setTimeout(() => {
                        if (greeted) missedJoins += 1;
                        if (!everJoined && missedJoins >= JOIN_ATTEMPTS) session.fail(new FatalError(`канал ${name} не найден`));
                        else session.fail(new Error(greeted ? `канал ${name} не отвечает` : 'Twitch не отвечает'));
                    }, JOIN_TIMEOUT_MS);
                },
                onText(data, session) {
                    for (const line of data.split('\r\n')) {
                        if (line) handle(parseIrc(line), session);
                    }
                },
            });
        } finally {
            clearTimeout(joinTimer);
        }

        function handle(message, session) {
            const { tags, command, params } = message;
            if (command === '001') greeted = true; // приветствие: Twitch на связи
            else if (command === 'PING') session.send(`PONG :${params[0]}`);
            else if (command === 'RECONNECT') session.fail(new Error('Twitch попросил переподключиться'));
            else if (command === 'ROOMSTATE') {
                clearTimeout(joinTimer);
                if (tags['room-id']) emotes ??= watchChannelEmotes('twitch', tags['room-id'], signal);
                if (!everJoined) watchViewers(() => readViewers(name, signal), VIEWERS_MS, onViewers, signal);
                everJoined = true;
                onStatus('online', 'подключён');
            } else if (command === 'PRIVMSG' || command === 'USERNOTICE') {
                const normalized = normalizeTwitch(message);
                onMessage(emotes ? emotes.apply(normalized) : normalized);
            } else if (command === 'CLEARMSG') onDelete({ platform: 'twitch', id: tags['target-msg-id'] });
            else if (command === 'CLEARCHAT') onDelete({ platform: 'twitch', authorId: tags['target-user-id'] });
        }
    }, onStatus, signal);
}
