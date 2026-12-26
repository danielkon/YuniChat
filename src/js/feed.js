// Лента: порядок, повторы, удаления, автопрокрутка. Текст из чатов вставляется только
// через textContent, поэтому разметка и скрипты из сообщений не исполняются.

import { readableColor } from './color.js';
import { platformIcon } from './platform-icon.js';

const SEEN_LIMIT = 3000;
const FLUSH_MS = 50;
const PIN_DISTANCE = 40;

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function safeUrl(value, protocols) {
    try {
        const url = new URL(value);
        return protocols.includes(url.protocol) ? url.href : null;
    } catch {
        return null;
    }
}

function renderPart(part) {
    if (part.type === 'emote') {
        const src = safeUrl(part.url, ['https:']);
        if (!src) return document.createTextNode(part.text);
        const image = element('img', 'emote');
        image.src = src;
        image.alt = part.text;
        image.title = part.text;
        // Картинка не загрузилась: показываем название, как в самом сообщении.
        image.addEventListener('error', () => image.replaceWith(part.text));
        return image;
    }
    if (part.type === 'link') {
        const href = safeUrl(part.url, ['https:', 'http:']);
        if (!href) return document.createTextNode(part.text);
        const link = element('a', '', part.text);
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer nofollow';
        return link;
    }
    if (part.type === 'mention') return element('span', 'mention', part.text);
    return document.createTextNode(part.text);
}

/** Смайл-накладка ложится на предыдущий: оба оказываются в одной ячейке сетки. */
function renderParts(parts) {
    const nodes = [];
    for (const part of parts) {
        const node = renderPart(part);
        if (!part.overlay || !nodes.length) {
            nodes.push(node);
            continue;
        }
        let stack = nodes.at(-1);
        if (!stack.classList?.contains('emote-stack')) {
            stack = element('span', 'emote-stack');
            stack.append(nodes.pop());
            nodes.push(stack);
        }
        stack.append(node);
    }
    return nodes;
}

function renderMessage(message) {
    const row = element('li', 'msg');
    row.dataset.platform = message.platform;
    row.title = new Date(message.time).toLocaleTimeString('ru-RU');
    row.append(platformIcon(message.platform));

    const body = element('div', 'msg-body');
    if (message.note) {
        row.classList.add('msg-event');
        body.append(element('div', 'msg-note', message.note));
    }
    const author = element('span', 'msg-author', message.author);
    for (const theme of ['dark', 'light']) {
        const color = readableColor(message.color, theme);
        if (color) author.style.setProperty(`--author-${theme}`, color);
    }
    body.append(author);
    for (const role of message.roles) body.append(' ', element('span', 'msg-role', role));
    if (message.parts.length) {
        const text = element('span', 'msg-text');
        text.append(...renderParts(message.parts));
        body.append(': ', text);
    }
    row.append(body);
    return row;
}

export class Feed {
    /**
     * @param list     элемент <ol>, он же прокручивается
     * @param options  limit — сколько строк держать; hideDeleted — убирать удалённые целиком;
     *                 onUnread(count) — сколько сообщений пришло, пока лента прокручена вверх
     */
    constructor(list, { limit = 300, hideDeleted = false, onUnread = () => {} } = {}) {
        this.list = list;
        this.limit = limit;
        this.hideDeleted = hideDeleted;
        this.onUnread = onUnread;
        this.rows = []; // { message, node } в порядке показа
        this.queue = [];
        this.seen = new Set();
        this.pinned = true;
        this.unread = 0;

        list.addEventListener('scroll', () => {
            this.pinned = list.scrollHeight - list.scrollTop - list.clientHeight < PIN_DISTANCE;
            if (this.pinned) this.setUnread(0);
        }, { passive: true });
        // Картинки смайлов догружаются и меняют высоту строк: возвращаем ленту вниз.
        list.addEventListener('load', () => this.stick(), true);
        new ResizeObserver(() => this.stick()).observe(list);
    }

    add(message) {
        const key = `${message.platform}:${message.id}`;
        if (this.seen.has(key)) return;
        this.seen.add(key);
        if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value);
        this.queue.push(message);
        this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS);
    }

    flush() {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
        if (!this.queue.length) return;

        for (const message of this.queue) {
            const row = { message, node: renderMessage(message) };
            let index = this.rows.length;
            // По времени расставляем только историю. Живые сообщения идут в порядке прихода,
            // иначе из-за разницы часов площадок новые строки появлялись бы выше последней.
            if (message.history) {
                while (index > 0 && this.rows[index - 1].message.time > message.time) index -= 1;
            }
            this.list.insertBefore(row.node, this.rows[index]?.node ?? null);
            this.rows.splice(index, 0, row);
        }
        if (!this.pinned) this.setUnread(this.unread + this.queue.length);
        this.queue = [];

        // Пока читают старое, строки сверху не убираем, чтобы текст не уезжал из-под глаз.
        const limit = this.pinned ? this.limit : this.limit * 4;
        if (this.rows.length > limit) {
            for (const { node } of this.rows.splice(0, this.rows.length - limit)) node.remove();
        }
        this.stick();
    }

    /** { platform, id } — одно сообщение, { platform, authorId } — все сообщения автора, { platform } — весь чат площадки. */
    remove({ platform, id, authorId }) {
        this.flush();
        const matches = ({ message }) => message.platform === platform
            && (id === undefined || message.id === id)
            && (authorId === undefined || message.authorId === authorId);
        for (const row of this.rows.filter(matches)) {
            if (this.hideDeleted) {
                row.node.remove();
                row.removed = true;
            } else {
                row.node.classList.add('msg-deleted');
                row.node.querySelector('.msg-body').textContent = 'Сообщение удалено';
            }
        }
        this.rows = this.rows.filter((row) => !row.removed);
        this.stick();
    }

    clear() {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
        this.queue = [];
        this.rows = [];
        this.seen.clear();
        this.list.replaceChildren();
        this.pinned = true;
        this.setUnread(0);
    }

    scrollToEnd() {
        this.pinned = true;
        this.setUnread(0);
        this.stick();
    }

    stick() {
        if (this.pinned) this.list.scrollTop = this.list.scrollHeight;
    }

    setUnread(count) {
        if (count === this.unread) return;
        this.unread = count;
        this.onUnread(count);
    }
}
