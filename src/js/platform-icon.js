const PLATFORM_NAMES = { twitch: 'Twitch', vk: 'VK Видео Live', youtube: 'YouTube', kick: 'Kick' };

/** Значок площадки: 16×16, в ленте для OBS размером с текст. Название остаётся в подсказке и для программ чтения с экрана. */
export function platformIcon(key) {
    const icon = document.createElement('img');
    icon.className = 'platform-icon';
    icon.src = `img/${key}.svg`;
    icon.width = 16;
    icon.height = 16;
    icon.alt = PLATFORM_NAMES[key];
    icon.title = PLATFORM_NAMES[key];
    return icon;
}
