// Единый формат сообщения. Любой адаптер отдаёт в ленту такой объект:
//
// {
//     platform: 'twitch' | 'vk' | 'youtube' | 'kick',
//     id, authorId, author,        строки
//     color,                       '#rrggbb' или null
//     roles: ['автор канала'],     подписи рядом с ником
//     parts: [                     содержимое по порядку
//         { type: 'text', text },
//         { type: 'link', text, url },
//         { type: 'mention', text },
//         { type: 'emote', text, url, overlay },   overlay: рисовать поверх предыдущего смайла
//     ],
//     note,                        подпись события: суперчат, подписка, рейд; иначе null
//     time,                        миллисекунды
//     history,                     true у сообщений, пришедших из истории
// }

const URL_PATTERN = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]}]/g;

/** Режет обычный текст на текст и ссылки. */
export function textParts(text) {
    const parts = [];
    let last = 0;
    for (const match of text.matchAll(URL_PATTERN)) {
        if (match.index > last) parts.push({ type: 'text', text: text.slice(last, match.index) });
        parts.push({ type: 'link', text: match[0], url: match[0] });
        last = match.index + match[0].length;
    }
    if (last < text.length) parts.push({ type: 'text', text: text.slice(last) });
    return parts;
}
