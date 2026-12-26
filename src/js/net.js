// Общее для адаптеров: переподключение, WebSocket с контролем тишины, разбор потока JSON.

const PING_ANSWER_MS = 10_000;

/** Ошибка, при которой повторять попытки бессмысленно: неверный канал, истёкший вход. */
export class FatalError extends Error {}

export function sleep(ms, signal) {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done);
        if (signal?.aborted) done();
    });
}

/** Пауза перед повтором. Если за это время вернулась сеть, заканчивается сразу и отвечает true. */
async function pause(ms, signal) {
    const online = new AbortController();
    const onOnline = () => online.abort();
    globalThis.addEventListener?.('online', onOnline); // в Node такого события нет
    await sleep(ms, AbortSignal.any([signal, online.signal]));
    globalThis.removeEventListener?.('online', onOnline);
    return online.signal.aborted;
}

/**
 * Повторяет attempt, пока не остановят через signal или пока не случится FatalError.
 * Пауза растёт от 1 до 30 секунд и сбрасывается, если соединение прожило минуту или вернулась сеть.
 */
export async function keepAlive(attempt, onStatus, signal) {
    let failures = 0;
    while (!signal.aborted) {
        const startedAt = Date.now();
        let reason = 'соединение закрыто';
        try {
            await attempt();
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof FatalError) {
                onStatus('error', error.message);
                return;
            }
            // fetch при обрыве сети сообщает об этом техническим TypeError
            if (error instanceof TypeError) reason = 'нет связи';
            else if (error.name === 'TimeoutError') reason = 'площадка не отвечает';
            else reason = error.message;
        }
        if (signal.aborted) return;
        failures = Date.now() - startedAt > 60_000 ? 0 : failures + 1;
        const seconds = Math.min(30, 2 ** Math.max(0, failures - 1));
        onStatus('connecting', `${reason}, повтор через ${seconds} с`);
        if (await pause(seconds * 1000, signal)) failures = 0;
    }
}

/**
 * Раз в everyMs спрашивает число зрителей через read и передаёт в onViewers:
 * число, null — эфира нет, undefined — узнать не получается.
 * Чату не мешает: разовый сбой пропускает, после трёх подряд убирает устаревшее число.
 */
export async function watchViewers(read, everyMs, onViewers, signal) {
    let failures = 0;
    while (onViewers && !signal.aborted) {
        let count;
        try {
            count = await read();
            failures = 0;
        } catch {
            failures += 1;
        }
        if (signal.aborted) return;
        if (failures === 0 || failures === 3) onViewers(count);
        await sleep(everyMs, signal);
    }
}

/**
 * Один сеанс WebSocket. Промис завершается, когда соединение закрылось.
 * Если сервер молчит дольше idleMs, соединение считается мёртвым. С ping в тихом чате сначала уходит
 * это сообщение, и мёртвым соединение станет, только если на него не ответили за PING_ANSWER_MS.
 */
export function socketSession(url, { signal, idleMs, ping, onOpen, onText }) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url);
        let idleTimer;

        const finish = (settle, value) => {
            clearTimeout(idleTimer);
            signal.removeEventListener('abort', onAbort);
            globalThis.removeEventListener?.('offline', onOffline);
            socket.onopen = socket.onmessage = socket.onclose = null;
            if (socket.readyState < 2) socket.close();
            settle(value);
        };
        const onAbort = () => finish(resolve);
        const onOffline = () => finish(reject, new Error('нет связи'));
        const onSilence = () => finish(reject, new Error('сервер не отвечает'));
        // Пинг идёт от этого же таймера, а не по расписанию: у свёрнутого окна браузер задерживает таймеры,
        // и живое соединение могло бы закрыться раньше, чем до пинга дошла очередь.
        const onIdle = () => {
            if (!ping || socket.readyState !== 1) return onSilence();
            socket.send(ping);
            idleTimer = setTimeout(onSilence, PING_ANSWER_MS);
        };
        const armIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(onIdle, idleMs);
        };
        const session = {
            send: (text) => { if (socket.readyState === 1) socket.send(text); },
            fail: (error) => finish(reject, error),
            setIdle: (ms) => { idleMs = ms; armIdle(); },
        };

        signal.addEventListener('abort', onAbort);
        globalThis.addEventListener?.('offline', onOffline);
        socket.onopen = () => onOpen?.(session);
        socket.onmessage = (event) => {
            armIdle();
            onText(event.data, session);
        };
        socket.onclose = () => finish(resolve);
        armIdle();
        if (signal.aborted) onAbort();
    });
}

/**
 * Достаёт объекты верхнего уровня из потока, порезанного на куски где угодно.
 * Годится и для массива `[{…},{…}]`, и для объектов подряд.
 */
export function createJsonSplitter() {
    let buffer = '';
    let depth = 0;
    let inString = false;
    let escaped = false;

    return (chunk) => {
        const objects = [];
        for (const char of chunk) {
            if (depth === 0 && char !== '{') continue;
            buffer += char;
            if (inString) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') inString = false;
            } else if (char === '"') {
                inString = true;
            } else if (char === '{') {
                depth += 1;
            } else if (char === '}') {
                depth -= 1;
                if (depth === 0) {
                    objects.push(JSON.parse(buffer));
                    buffer = '';
                }
            }
        }
        return objects;
    };
}
