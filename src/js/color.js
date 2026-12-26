// Twitch разрешает любой цвет ника: тёмно-синий не виден на тёмном фоне, жёлтый — на светлом.
// В тёмной теме такие цвета осветляем, в светлой затемняем до контраста 4,5:1, оттенок сохраняем.

// Фон строк с событиями, surface-container-high из css/app.css. На нём контраст самый слабый, на обычном фоне он выше.
const THEMES = {
    dark: { background: luminance([0x2b, 0x29, 0x30]), target: 255 },
    light: { background: luminance([0xec, 0xe6, 0xf0]), target: 0 },
};
const MIN_CONTRAST = 4.5;

function luminance(rgb) {
    const [r, g, b] = rgb.map((value) => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** theme — 'dark' или 'light'. null, если это не цвет вида #rrggbb. */
export function readableColor(hex, theme) {
    if (!/^#[0-9a-f]{6}$/i.test(hex ?? '')) return null;
    let rgb = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
    const { background, target } = THEMES[theme];
    const round = target ? Math.ceil : Math.floor;
    while (contrast(luminance(rgb), background) < MIN_CONTRAST) {
        rgb = rgb.map((value) => round(value + (target - value) * 0.1));
    }
    return `#${rgb.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}
