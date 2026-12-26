// Чтение чата через локальный сервер (server/): площадка отвечает ему без входа и ключей.
// Сообщения приходят уже в едином формате.

export function runLocal(path, target, { onMessage, onDelete, onStatus, onHandle, onViewers }, signal, withoutServer) {
    return new Promise((resolve) => {
        const source = new EventSource(`${path}?${new URLSearchParams({ target, ...(onViewers && { viewers: 1 }) })}`);
        const stop = () => {
            source.close();
            resolve();
        };
        signal.addEventListener('abort', stop);
        source.addEventListener('chat', (event) => onMessage(JSON.parse(event.data)));
        source.addEventListener('delete', (event) => onDelete(JSON.parse(event.data)));
        source.addEventListener('handle', (event) => onHandle(JSON.parse(event.data)));
        source.addEventListener('viewers', (event) => onViewers(JSON.parse(event.data).count));
        source.addEventListener('status', (event) => {
            const { state, text } = JSON.parse(event.data);
            onStatus(state, text);
            if (state === 'error') stop(); // иначе браузер подключился бы снова
        });
        source.onerror = () => {
            // Закрылось насовсем: страница открыта не через npm start, и сервера за ней нет.
            if (source.readyState === 2) {
                onStatus('error', withoutServer);
                stop();
            } else {
                onStatus('connecting', 'нет связи с локальным сервером, повторяю');
            }
        };
    });
}
