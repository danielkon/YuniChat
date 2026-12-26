const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; stream-chat)', 'Accept-Language': 'ru' };
const TIMEOUT_MS = 15_000;

export function request(url, signal, options = {}) {
    return fetch(url, {
        ...options,
        headers: { ...HEADERS, ...options.headers },
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
}
