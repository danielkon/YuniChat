// Вход через VK Видео Live для браузерных приложений (ImplicitFlow).
// Документация: https://dev.live.vkvideo.ru/docs/main/authorization

const AUTHORIZE_URL = 'https://auth.live.vkvideo.ru/app/oauth2/authorize';
const STATE_KEY = 'yuni-chat-vk-state';

export function vkLoginUrl(clientId, redirectUri) {
    const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem(STATE_KEY, state);
    return `${AUTHORIZE_URL}?${new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'token', state,
    })}`;
}

/**
 * Разбирает возврат со страницы входа.
 * null — это не возврат; { error } — вход не удался; { token, expiresAt } — удался.
 */
export function readVkLogin(location) {
    const params = new URLSearchParams(location.hash.replace(/^#/, ''));
    const query = new URLSearchParams(location.search);
    const failure = params.get('error') ?? query.get('error');
    const token = params.get('access_token');
    if (!token && !failure) return null;

    const expected = sessionStorage.getItem(STATE_KEY);
    sessionStorage.removeItem(STATE_KEY);
    if (failure) return { error: 'Вход через VK отменён или не удался' };
    // Чужая ссылка с токеном не должна незаметно подменить аккаунт.
    if (!expected || params.get('state') !== expected) return { error: 'Вход через VK не подтвердился, попробуйте ещё раз' };
    return { token, expiresAt: Number(params.get('expire_time')) || 0 };
}
