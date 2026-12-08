// Looks up music videos with the YouTube search of src/visuals.ts for a few tracks.
//   npm run compile && node .probe/youtube-search-check.js
const { VisualsLookup } = require('../out/visuals');

const tracks = [
  ['Земфира', 'Хочешь?', 220], ['Little Big', 'Skibidi', 185], ['The Weeknd', 'Blinding Lights', 200],
  ['Монеточка', 'Каждый раз', 200], ['Arctic Monkeys', 'Do I Wanna Know?', 272], ['Billie Eilish', 'bad guy', 194],
  ['Кино', 'Группа крови', 286], ['Баста', 'Сансара', 263], ['Oasis', 'Live Forever', 277], ['Zivert', 'Life', 196],
];
const log = { info() {}, warn: console.warn, debug: (m) => console.log('  ', m) };
const lookup = new VisualsLookup(async () => ({}), () => ({ motionCovers: false, musicVideos: true }), log);
const search = lookup.youtubeSearch;
(async () => {
  for (const [artist, title, seconds] of tracks) {
    const id = await search.youtubeId(artist, title, seconds).catch((e) => `error: ${e.message}`);
    const ok = id && !id.startsWith('error') ? await lookup.youtube.isVideo(id) : false;
    console.log(`${artist} — ${title}: ${id ?? '—'}${id && !id.startsWith('error') ? (ok ? '' : ' (oEmbed says not a video)') : ''}`);
  }
})();
