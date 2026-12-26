import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { replaceWords, watchChannelEmotes } from '../src/js/channel-emotes.js';
import { json } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const text = (value) => ({ type: 'text', text: value });
const seventv = (id, name, flags = 0) => ({ name, flags, data: { host: { url: `//cdn.7tv.app/emote/${id}` } } });

test('слово становится смайлом только целиком, пробелы и остальное сохраняются', () => {
    const emotes = new Map([['Pog', { name: 'Pog', url: 'u' }]]);
    assert.deepEqual(replaceWords([text('ну  Pog, Pog Pogger'), { type: 'link', text: 'Pog', url: 'l' }], emotes), [
        text('ну  Pog, '), { type: 'emote', text: 'Pog', url: 'u', overlay: undefined }, text(' Pogger'), { type: 'link', text: 'Pog', url: 'l' },
    ]);
    const parts = [text('Pog')];
    assert.equal(replaceWords(parts, new Map()), parts);
});

test('накладка ложится на смайл перед ней, а без него остаётся обычным смайлом', () => {
    const emotes = new Map([['cat', { url: 'c' }], ['rain', { url: 'r', overlay: true }]]);
    assert.deepEqual(replaceWords([text('cat rain')], emotes).map(({ text: name, overlay }) => [name, Boolean(overlay)]), [['cat', false], ['rain', true]]);
    assert.equal(replaceWords([text('rain')], emotes)[0].overlay, false);
    assert.deepEqual(replaceWords([text('hi rain')], emotes).map(({ overlay }) => Boolean(overlay)), [false, false]);
});

test('Twitch: списки трёх сервисов, канал важнее общих, сбой одного не мешает другим', async () => {
    const urls = [];
    globalThis.fetch = async (url) => {
        urls.push(url);
        if (url === 'https://7tv.io/v3/emote-sets/global') return json({ emotes: [seventv('g', 'same'), seventv('g2', 'common')] });
        if (url === 'https://7tv.io/v3/users/twitch/7') return json({ emote_set: { emotes: [seventv('ch', 'same')] } });
        if (url === 'https://api.betterttv.net/3/cached/users/twitch/7') return json({ channelEmotes: [{ id: 'b1', code: 'own' }], sharedEmotes: [{ id: 'b2', code: 'shared' }] });
        if (url === 'https://api.frankerfacez.com/v1/room/id/7') return json({ sets: { 1: { emoticons: [{ name: 'ffz', urls: { 1: 'f1', 2: 'f2' } }, { name: 'anim', urls: { 1: 'f1' }, animated: { 1: 'a1', 2: 'a2' } }] } } });
        if (url === 'https://api.frankerfacez.com/v1/set/global') return json({ default_sets: [3], sets: { 3: { emoticons: [{ name: 'small', urls: { 1: 's1' } }] }, 9: { emoticons: [{ name: 'hidden', urls: { 1: 'h' } }] } } });
        throw new TypeError('нет связи');
    };
    const stop = new AbortController();
    const emotes = watchChannelEmotes('twitch', '7', stop.signal);
    await emotes.ready;
    const { parts } = emotes.apply({ parts: [text('same common own shared ffz anim small hidden')] });
    assert.deepEqual(parts.filter((part) => part.type === 'emote').map((part) => part.url), [
        'https://cdn.7tv.app/emote/ch/2x.webp', 'https://cdn.7tv.app/emote/g2/2x.webp',
        'https://cdn.betterttv.net/emote/b1/2x', 'https://cdn.betterttv.net/emote/b2/2x', 'f2', 'a2', 's1',
    ]);
    assert.equal(parts.at(-1).text, ' hidden');
    assert.equal(urls.length, 6);
    stop.abort();
});

test('Kick: только 7TV, канал без 7TV работает с общими смайлами', async () => {
    const urls = [];
    globalThis.fetch = async (url) => {
        urls.push(url);
        return url.endsWith('/global') ? json({ emotes: [seventv('g', 'EZ')] }) : json({}, 404);
    };
    const stop = new AbortController();
    const emotes = watchChannelEmotes('kick', 5, stop.signal);
    assert.equal(emotes.apply({ parts: [text('EZ')] }).parts[0].type, 'text');
    await emotes.ready;
    assert.equal(emotes.apply({ parts: [text('EZ')] }).parts[0].type, 'emote');
    assert.deepEqual(urls, ['https://7tv.io/v3/emote-sets/global', 'https://7tv.io/v3/users/kick/5']);
    stop.abort();
});
