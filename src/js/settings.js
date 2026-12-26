// Настройки живут в localStorage этого браузера, а в приложении — в его файле (electron/preload.cjs). У OBS хранилище своё,
// поэтому для него всё нужное упаковывается в адрес после #: на сервер эта часть не уходит.

const STORAGE_KEY = 'yuni-chat';

const store = () => globalThis.appSettings ?? {
    load: () => localStorage.getItem(STORAGE_KEY),
    save: (text) => localStorage.setItem(STORAGE_KEY, text),
};

export const EMPTY_SETTINGS = {
    twitch: { channel: '' },
    vk: { channel: '', clientId: '', token: '', expiresAt: 0 },
    youtube: { target: '', apiKey: '' },
    kick: { channel: '' },
};

function withDefaults(saved) {
    return Object.fromEntries(Object.entries(EMPTY_SETTINGS)
        .map(([platform, defaults]) => [platform, { ...defaults, ...saved?.[platform] }]));
}

export function loadSettings() {
    try {
        return withDefaults(JSON.parse(store().load()));
    } catch {
        return withDefaults(null);
    }
}

export function saveSettings(settings) {
    store().save(JSON.stringify(settings));
}

export function obsLink(settings, pageUrl) {
    const { clientId, ...vk } = settings.vk; // id приложения нужен только для входа
    const bytes = new TextEncoder().encode(JSON.stringify({ ...settings, vk }));
    const packed = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `${pageUrl}?obs#cfg=${packed}`;
}

/** Возвращает настройки из адреса для OBS или null, если их там нет. */
export function settingsFromHash(hash) {
    const packed = new URLSearchParams(hash.replace(/^#/, '')).get('cfg');
    if (!packed) return null;
    try {
        const binary = atob(packed.replace(/-/g, '+').replace(/_/g, '/'));
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        return withDefaults(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {
        return null;
    }
}
