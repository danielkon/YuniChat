// Поддельный WebSocket: тест сам решает, что и когда ответит сервер.
export class FakeSocket {
    static instances = [];
    readyState = 0;
    sent = [];

    constructor(url) {
        this.url = url;
        FakeSocket.instances.push(this);
        queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }

    send(text) { this.sent.push(text); }
    receive(text) { this.onmessage?.({ data: text }); }
    close() { this.readyState = 3; this.onclose?.(); }
}

export function recorder() {
    const log = { messages: [], deleted: [], statuses: [] };
    return {
        log,
        hooks: {
            onMessage: (message) => log.messages.push(message),
            onDelete: (target) => log.deleted.push(target),
            onStatus: (state, text) => log.statuses.push([state, text]),
        },
    };
}

export async function until(check) {
    for (let i = 0; i < 400; i += 1) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('не дождались условия');
}

export const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
