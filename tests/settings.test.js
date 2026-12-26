import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadSettings, obsLink, saveSettings, settingsFromHash } from '../src/js/settings.js';
import { readableColor } from '../src/js/color.js';

test('ссылка для OBS переносит настройки без id приложения', () => {
    const settings = {
        twitch: { channel: 'канал?>' },
        vk: { channel: 'c', clientId: 'app', token: 'T+/=', expiresAt: 5 },
        youtube: { target: '@имя', apiKey: 'K' },
        kick: { channel: 'k' },
    };
    const link = new URL(obsLink(settings, 'http://localhost:5173/'));
    assert.equal(link.search, '?obs');
    assert.deepEqual(settingsFromHash(link.hash), { ...settings, vk: { ...settings.vk, clientId: '' } });
    assert.equal(settingsFromHash('#cfg=%%%'), null);
    assert.equal(settingsFromHash(''), null);
});

test('тёмный цвет ника осветляется, светлый не меняется', () => {
    // Читается и так — цвет не трогаем
    assert.equal(readableColor('#FFD700', 'dark'), '#ffd700');
    assert.equal(readableColor('#0000FF', 'light'), '#0000ff');
    // Сливается с фоном темы — сдвигаем, крайние цвета тоже
    assert.notEqual(readableColor('#0000FF', 'dark'), '#0000ff');
    assert.notEqual(readableColor('#FFD700', 'light'), '#ffd700');
    assert.match(readableColor('#000000', 'dark'), /^#[0-9a-f]{6}$/);
    assert.match(readableColor('#FFFFFF', 'light'), /^#[0-9a-f]{6}$/);
    assert.equal(readableColor('red;x', 'dark'), null);
});

test('в приложении настройки идут в его файл, а не в хранилище страницы', () => {
    let file = null;
    globalThis.appSettings = { load: () => file, save: (text) => { file = text; } };
    try {
        assert.equal(loadSettings().twitch.channel, '');
        saveSettings({ ...loadSettings(), twitch: { channel: 'chan' } });
        assert.equal(JSON.parse(file).twitch.channel, 'chan');
        assert.equal(loadSettings().twitch.channel, 'chan');
    } finally {
        delete globalThis.appSettings;
    }
});
