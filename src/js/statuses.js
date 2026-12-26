// Площадки в шапке: состояние чата или число зрителей, по убыванию числа зрителей.

import { platformIcon } from './platform-icon.js';

const MOVE = { duration: 350, easing: 'cubic-bezier(.27, 1.06, .18, 1)' };
const plural = new Intl.PluralRules('ru');
const VIEWER_WORDS = { one: 'зритель', few: 'зрителя', many: 'зрителей' };

const isCounted = ({ state, viewers }) => state === 'online' && Number.isInteger(viewers);

/** Ключи по убыванию зрителей. Площадки без числа идут в конце, равные сохраняют исходный порядок. */
export function orderByViewers(entries) {
    const weight = (entry) => (isCounted(entry) ? entry.viewers : -1);
    return [...entries].sort((a, b) => weight(b) - weight(a)).map(({ key }) => key);
}

/** Хендл канала там, где зрителей больше всего. null, если чисел ещё нет или хендл неизвестен. */
export function topHandle(entries) {
    const [topKey] = orderByViewers(entries);
    const top = entries.find(({ key }) => key === topKey);
    return top && isCounted(top) ? top.handle ?? null : null;
}

/**
 * Рисует площадки в list и возвращает функцию update(key, { state, text, viewers, handle }).
 * showHandle получает хендл самой просматриваемой площадки или null.
 */
export function createStatuses(list, keys, showHandle) {
    const entries = keys.map((key) => {
        const item = document.createElement('li');
        item.className = 'status';
        const label = document.createElement('span');
        label.className = 'status-text';
        item.append(platformIcon(key), label);
        return { key, item, label, state: 'connecting', text: '', viewers: undefined, handle: null };
    });
    list.replaceChildren(...entries.map(({ item }) => item));
    showHandle(null);

    return (key, change) => {
        const entry = entries.find((candidate) => candidate.key === key);
        Object.assign(entry, change);
        render(entry);
        arrange(entries, showHandle);
    };
}

/** Что написать у площадки: text видно, hint — подсказка и текст для программы чтения с экрана. */
export function describe(entry) {
    const { state, text, viewers } = entry;
    if (isCounted(entry)) {
        const number = viewers.toLocaleString('ru-RU');
        return { text: number, hint: `${number} ${VIEWER_WORDS[plural.select(viewers)]}` };
    }
    if (state !== 'online') return { text, hint: '' };
    if (viewers === null) return { text: 'не в эфире', hint: '' };
    return { text: '?', hint: 'Чат подключён, число зрителей неизвестно' };
}

function render(entry) {
    const { item, label, state } = entry;
    const { text, hint } = describe(entry);
    item.dataset.state = state;
    label.classList.toggle('status-viewers', isCounted(entry));
    // Программа чтения с экрана не должна зачитывать каждое изменение числа.
    label.setAttribute('aria-live', isCounted(entry) ? 'off' : 'polite');
    label.title = hint;
    if (!hint) {
        label.textContent = text;
        return;
    }
    const visible = document.createElement('span');
    visible.setAttribute('aria-hidden', 'true');
    visible.textContent = text;
    const spoken = document.createElement('span');
    spoken.className = 'sr-only';
    spoken.textContent = hint;
    label.replaceChildren(visible, spoken);
}

/**
 * Расставляет площадки через order: разметка на месте, и программа чтения с экрана не зачитывает её заново.
 * Заголовок меняется между замерами: из-за его новой ширины площадки могут перейти на другую строку.
 */
function arrange(entries, showHandle) {
    const order = orderByViewers(entries);
    const before = entries.map(({ item }) => item.getBoundingClientRect());
    entries.forEach(({ key, item }) => {
        item.getAnimations().forEach((animation) => animation.cancel());
        item.style.order = order.indexOf(key);
    });
    showHandle(topHandle(entries));
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    entries.forEach(({ item }, index) => {
        const after = item.getBoundingClientRect();
        const x = before[index].left - after.left;
        const y = before[index].top - after.top;
        if (x || y) {
            item.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], MOVE);
        }
    });
}
