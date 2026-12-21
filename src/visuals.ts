import type { Genre, Track, YandexMusicClient } from './api';
import type { Logger } from './core';

/**
 * What the fullscreen remote shows besides the cover: videos of a track and its genre. The
 * remote picks one video by its own order (a music video from the iTunes Store or YouTube, the
 * track's video shot, the artist's video, Apple Music's motion cover); the rest is there for it
 * to fall back on. Every video plays without sound.
 */
export interface TrackVisuals {
  /** The album's genre, with its names and color from `/genres`. */
  genre?: { id: string; title: string; titleRu?: string; color?: string };
  /** A music video in the iTunes Store: its 30-second preview, MP4. */
  musicVideo?: string;
  /** A music video on YouTube, as Wikidata links it, or else Genius. */
  youtubeId?: string;
  /** The track's video shot: a short looping vertical video, MP4. */
  video?: string;
  /** The artist's background video: Yandex Music's (MP4), or else the wide one on the artist's Apple Music page (HLS). */
  artistVideo?: string;
  /** Apple Music's motion cover of the album: a square looping video, HLS. */
  motionCover?: string;
}

/** Which lookups outside Yandex Music the user allows. */
export interface VisualsOptions {
  motionCovers: boolean;
  musicVideos: boolean;
  /** Genius's API token, which the music videos are also looked up on Genius with. */
  geniusToken?: string;
}

const TIMEOUT_MS = 15000;
const USER_AGENT = 'vscode-yandex-music (https://github.com/entropious/vscode_music)';

/** A server's answer other than 2xx. */
class HttpError extends Error {
  readonly status: number;

  constructor(host: string, status: number) {
    super(`${host} answered ${status}`);
    this.status = status;
  }
}

async function getText(url: string, headers: Record<string, string> = {}): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) {
    throw new HttpError(new URL(url).host, res.status);
  }
  return res.text();
}

/** Delays before trying a failed request again: a timeout or a dropped connection often passes then. */
const RETRY_DELAYS_MS = [2000, 5000];

/** `attempt`, tried again after each of RETRY_DELAYS_MS while it fails; the last failure is thrown. */
async function retrying<T>(attempt: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      const delay = RETRY_DELAYS_MS[i];
      // A 4xx is the server's answer, not a passing failure.
      if (delay === undefined || (e instanceof HttpError && e.status < 500 && e.status !== 429)) {
        throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function getJson(url: string): Promise<any> {
  return JSON.parse(await getText(url, { Accept: 'application/json' }));
}

/** A name to compare: lower case, without what's in brackets, editions and punctuation. */
function plain(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[([][^)\]]*[)\]]/g, ' ')
    .replace(/\b(deluxe|expanded|remaster(ed)?|edition|version|single|ep)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * The ways Russian letters are spelled in Latin ones, a letter or two at a time: "кс" is also
 * "x", "кв" also "qu". The name has "е" for "ё", so "е" may be "yo" too.
 */
const LATIN: Record<string, string[]> = {
  а: ['a', 'u'], б: ['b'], в: ['v', 'w'], г: ['g', 'h'], д: ['d'], е: ['e', 'ye', 'ie', 'yo'], ж: ['zh', 'j', 'g'],
  з: ['z', 's'], и: ['i', 'y', 'ee', 'ea'], й: ['y', 'i', 'j', ''], к: ['k', 'c'], л: ['l'], м: ['m'], н: ['n'],
  о: ['o'], п: ['p'], р: ['r'], с: ['s', 'c'], т: ['t'], у: ['u', 'ou', 'oo'], ф: ['f', 'ph'],
  х: ['h', 'kh', 'x'], ц: ['ts', 'c', 'tz'], ч: ['ch', 'tch'], ш: ['sh'], щ: ['shch', 'sch', 'sh'],
  ъ: [''], ы: ['y', 'i'], ь: ['', 'i', 'y'], э: ['e'], ю: ['yu', 'iu', 'ju', 'u'], я: ['ya', 'ia', 'ja', 'a'],
  кс: ['x'], кв: ['qu'],
};

/**
 * Whether `text` holds `name` spelled in Latin letters, each Russian letter of it in any of its
 * spellings: "zemfira" holds "земфира", "hochu" and "khochu" hold "хочу".
 */
function holdsInLatin(text: string, name: string): boolean {
  const from = (at: number, letter: number): boolean => {
    if (letter === name.length) {
      return true;
    }
    const pair = name.slice(letter, letter + 2);
    const ways: [string, number][] = [
      ...(LATIN[pair] ?? []).map((spelling): [string, number] => [spelling, 2]),
      ...(LATIN[name[letter]!] ?? [name[letter]!]).map((spelling): [string, number] => [spelling, 1]),
    ];
    return ways.some(([spelling, letters]) => text.startsWith(spelling, at) && from(at + spelling.length, letter + letters));
  };
  return !!name && [...Array(text.length).keys()].some((at) => from(at, 0));
}

/** Remembers each lookup's promise, so that a key is looked up once however often it's asked for. */
class Cache<T> {
  private readonly items = new Map<string, Promise<T>>();
  private readonly limit: number;

  constructor(limit = 300) {
    this.limit = limit;
  }

  get(key: string, load: () => Promise<T>): Promise<T> {
    let item = this.items.get(key);
    if (!item) {
      const loading = load();
      item = loading;
      this.items.set(key, item);
      // A failed lookup is forgotten, so the next track that wants it looks it up again.
      loading.catch(() => {
        if (this.items.get(key) === loading) {
          this.items.delete(key);
        }
      });
      if (this.items.size > this.limit) {
        this.items.delete(this.items.keys().next().value as string);
      }
    }
    return item;
  }
}

/**
 * The first video linked on a page of music.apple.com, as an HLS playlist, whose picture is
 * square or wide. The page is read as it is, so this breaks when Apple changes the page.
 */
async function appleMotion(page: string, shape: 'square' | 'wide'): Promise<string | undefined> {
  const html = await getText(page, { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)' });
  const playlists = [...new Set(html.match(/https:\/\/mvod\.itunes\.apple\.com\/itunes-assets\/[^"\s\\]+?\.m3u8/g) ?? [])].slice(0, 4);
  for (const url of playlists) {
    const ratios = [...(await getText(url)).matchAll(/RESOLUTION=(\d+)x(\d+)/g)].map((m) => Number(m[1]) / Number(m[2]));
    if (ratios.some((r) => (shape === 'square' ? Math.abs(r - 1) < 0.1 : r > 1.5))) {
      return url;
    }
  }
  return undefined;
}

/**
 * Apple Music's motion videos, found with the iTunes Search API: an album's motion cover, the
 * square video on the album's page, and an artist's wide video on the artist's page.
 */
class AppleMotion {
  private readonly cache = new Cache<string | undefined>();

  artist(artist: string): Promise<string | undefined> {
    return this.cache.get(`artist\n${artist}`, async () => {
      const term = new URLSearchParams({ term: artist, entity: 'musicArtist', limit: '5', country: 'us' });
      const results: any[] = (await getJson(`https://itunes.apple.com/search?${term}`))?.results ?? [];
      const match = results.find((r) => plain(String(r.artistName ?? '')) === plain(artist));
      return match?.artistLinkUrl ? appleMotion(String(match.artistLinkUrl).split('?')[0]!, 'wide') : undefined;
    });
  }

  cover(artist: string, album: string): Promise<string | undefined> {
    return this.cache.get(`${artist}\n${album}`, async () => {
      const term = new URLSearchParams({ term: `${artist} ${album}`, entity: 'album', limit: '10', country: 'us' });
      const results: any[] = (await getJson(`https://itunes.apple.com/search?${term}`))?.results ?? [];
      const a = plain(album);
      const by = plain(artist);
      const match = results.find((r) => {
        const name = plain(String(r.collectionName ?? ''));
        const who = plain(String(r.artistName ?? ''));
        return a && name && (name === a || name.startsWith(`${a} `)) && (who.includes(by) || by.includes(who));
      });
      return match?.collectionViewUrl ? appleMotion(String(match.collectionViewUrl).split('?')[0]!, 'square') : undefined;
    });
  }
}

/**
 * A track's music video in the iTunes Store, found with the iTunes Search API by artist and
 * title. The API gives only a 30-second preview of it, which is enough for a background. A
 * studio video is preferred to a live one.
 */
class AppleMusicVideos {
  private readonly cache = new Cache<string | undefined>();

  video(artist: string, title: string): Promise<string | undefined> {
    return this.cache.get(`${artist}\n${title}`, async () => {
      const term = new URLSearchParams({ term: `${artist} ${title}`, entity: 'musicVideo', limit: '10', country: 'us' });
      const results: any[] = (await getJson(`https://itunes.apple.com/search?${term}`))?.results ?? [];
      const t = plain(title);
      const by = plain(artist);
      const matches = results.filter((r) => {
        const who = plain(String(r.artistName ?? ''));
        return t && r.previewUrl && plain(String(r.trackName ?? '')) === t && who && (who.includes(by) || by.includes(who));
      });
      const live = (r: any) => /\blive\b/i.test(String(r.trackName ?? ''));
      const best = matches.find((r) => !live(r)) ?? matches[0];
      return best ? String(best.previewUrl) : undefined;
    });
  }
}

/**
 * A song's video on YouTube as Wikidata knows it (property P1651): the song is searched by its
 * title, and of the items found the one whose performer is the artist is taken.
 */
class WikidataVideos {
  private readonly cache = new Cache<string | undefined>();

  youtubeId(artist: string, title: string): Promise<string | undefined> {
    return this.cache.get(`${artist}\n${title}`, async () => {
      const search = new URLSearchParams({ action: 'wbsearchentities', search: title, language: 'en', type: 'item', limit: '10', format: 'json' });
      const ids: string[] = ((await getJson(`https://www.wikidata.org/w/api.php?${search}`))?.search ?? []).map((s: any) => String(s.id)).filter((id: string) => /^Q\d+$/.test(id));
      if (!ids.length) {
        return undefined;
      }
      const query = `SELECT ?item ?yt ?performer WHERE {
        VALUES ?item { ${ids.map((id) => `wd:${id}`).join(' ')} }
        ?item wdt:P1651 ?yt; wdt:P175 ?p. ?p rdfs:label ?performer. FILTER(LANG(?performer) = "en")
      }`;
      const rows: any[] = (await getJson(`https://query.wikidata.org/sparql?${new URLSearchParams({ query, format: 'json' })}`))?.results?.bindings ?? [];
      const by = plain(artist);
      // The search ranks the items; the first of them by the artist wins.
      const match = ids
        .map((id) => rows.find((r) => String(r.item?.value).endsWith(`/${id}`) && by && plain(String(r.performer?.value ?? '')) === by))
        .find((r) => r);
      return match ? String(match.yt.value) : undefined;
    });
  }
}

/**
 * Whether a YouTube video is worth showing, by its title and channel from YouTube's oEmbed: an
 * auto-generated "Artist - Topic" upload or an "Official Audio" one is the album's cover on a
 * still frame, and a video YouTube won't describe is gone or can't be embedded.
 */
class YouTubeCheck {
  private readonly cache = new Cache<boolean>();

  isVideo(id: string): Promise<boolean> {
    return this.cache.get(id, async () => {
      const q = new URLSearchParams({ url: `https://www.youtube.com/watch?v=${id}`, format: 'json' });
      // YouTube answers 4xx for a video that is gone or can't be embedded; any other failure is
      // thrown, so the video is checked again later instead of being taken for gone.
      const info = await retrying(() => getJson(`https://www.youtube.com/oembed?${q}`)).catch((e) => {
        if (e instanceof HttpError && e.status < 500 && e.status !== 429) {
          return undefined;
        }
        throw e;
      });
      if (!info) {
        return false;
      }
      return !/ - Topic$/.test(String(info.author_name ?? '')) && !/\baudio\b/i.test(String(info.title ?? ''));
    });
  }
}

/**
 * A song's video on YouTube as Genius links it: the song is searched by artist and title, and
 * its page's media give the link. Genius wants an API token; without one nothing is looked up.
 */
class GeniusVideos {
  private readonly cache = new Cache<string | undefined>();

  youtubeId(token: string, artist: string, title: string): Promise<string | undefined> {
    return this.cache.get(`${artist}\n${title}`, async () => {
      const get = async (p: string): Promise<any> => JSON.parse(await getText(`https://api.genius.com${p}`, { Authorization: `Bearer ${token}`, Accept: 'application/json' }))?.response;
      const hits: any[] = (await get(`/search?${new URLSearchParams({ q: `${artist} ${title}` })}`))?.hits ?? [];
      const t = plain(title);
      const by = plain(artist);
      const song = hits
        .map((h) => h.result)
        .find((r) => {
          const who = plain(String(r?.primary_artist?.name ?? ''));
          // Genius adds the original title in brackets to translated ones: "Ночь (Night)".
          return who && (who.includes(by) || by.includes(who)) && plain(String(r?.title ?? '')).startsWith(t);
        });
      if (!song) {
        return undefined;
      }
      const media: any[] = (await get(`/songs/${song.id}`))?.song?.media ?? [];
      const url = media.find((m) => m.provider === 'youtube')?.url;
      return url ? new URL(String(url)).searchParams.get('v') ?? undefined : undefined;
    });
  }
}

/**
 * A song's official video found by searching YouTube itself, through the InnerTube API its web
 * page uses, which wants no key. Of the first results the first is taken whose channel's name
 * holds the artist's name, whose title holds the song's title and none of the words of lyric,
 * live, audio, cover and the like uploads, whose length is within 30 s of the track's, and which
 * YouTubeCheck takes for a video.
 */
class YouTubeSearch {
  private readonly cache = new Cache<string | undefined>();
  private readonly check: YouTubeCheck;

  constructor(check: YouTubeCheck) {
    this.check = check;
  }

  private static readonly UNWANTED =/\b(lyrics?|live|audio|cover|karaoke|visuali[sz]er|slowed|sped|remix|instrumental|unofficial|fan|reaction|teaser|trailer|behind)\b|текст|концерт|аудио|кавер|караоке|пароди|лайв|выступлен/i;

  youtubeId(artist: string, title: string, seconds?: number): Promise<string | undefined> {
    return this.cache.get(`${artist}\n${title}`, async () => {
      const answer = await retrying(async () => {
        const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)' },
          body: JSON.stringify({
            context: { client: { clientName: 'WEB', clientVersion: '2.20261201.00.00', hl: 'en', gl: 'US' } },
            query: `${artist} ${title} official video`,
            params: 'EgIQAQ%3D%3D', // videos only
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
          throw new HttpError('YouTube search', res.status);
        }
        return res.json();
      });
      const videos: any[] = [];
      const collect = (node: any) => {
        if (Array.isArray(node)) {
          node.forEach(collect);
        } else if (node && typeof node === 'object') {
          if (node.videoRenderer) {
            videos.push(node.videoRenderer);
          } else {
            Object.values(node).forEach(collect);
          }
        }
      };
      collect(answer);
      // The search names an auto-generated "Artist - Topic" channel just "Artist": only oEmbed
      // tells such a still frame from a video, so the candidates are checked in turn.
      for (const id of YouTubeSearch.candidates(videos.slice(0, 10), artist, title, seconds)) {
        if (await this.check.isVideo(id)) {
          return id;
        }
      }
      return undefined;
    });
  }

  /** The search's videos that pass for the song's official video, in the search's order. */
  static candidates(videos: any[], artist: string, title: string, seconds?: number): string[] {
    const t = plain(title);
    const by = plain(artist);
    // Words of the title itself ("Live Forever") don't count against a video.
    const titleWords = new Set(t.split(' '));
    const rest = (name: string) => plain(name).split(' ').filter((w) => !titleWords.has(w)).join(' ');
    // Spaces don't count in the channel's name ("ArtistVEVO", "КРОУ CROW"), and a Russian artist's
    // channel may spell the name in Latin letters ("Zemfira" for "Земфира").
    const artistKey = by.replace(/ /g, '');
    const found: string[] = [];
    for (const v of videos) {
      const name = String(v.title?.runs?.map((r: any) => r.text).join('') ?? v.title?.simpleText ?? '');
      const channel = plain(String(v.ownerText?.runs?.[0]?.text ?? '')).replace(/ /g, '');
      const ownChannel = channel.includes(artistKey) || holdsInLatin(channel, artistKey);
      if (!artistKey || !ownChannel || !t || !plain(name).includes(t) || YouTubeSearch.UNWANTED.test(rest(name))) {
        continue;
      }
      const length = YouTubeSearch.seconds(String(v.lengthText?.simpleText ?? ''));
      if (seconds && length !== undefined && Math.abs(length - seconds) > 30) {
        continue;
      }
      if (typeof v.videoId === 'string') {
        found.push(v.videoId);
      }
    }
    return found;
  }

  /** "4:23" or "1:02:03" in seconds. */
  private static seconds(text: string): number | undefined {
    if (!/^\d+(:\d{2})+$/.test(text)) {
      return undefined;
    }
    return text.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  }
}

/**
 * Looks up a track's visuals in Yandex Music and, as the user allows, Apple Music, the iTunes
 * Store, Wikidata and Genius. Each source reports as soon as it answers; a source that fails
 * is left out.
 */
export class VisualsLookup {
  private readonly client: () => Promise<YandexMusicClient>;
  private readonly options: () => VisualsOptions;
  private readonly log: Logger;
  private genres?: Promise<Map<string, Genre>>;
  private readonly artistVideos = new Cache<string | undefined>();
  private readonly apple = new AppleMotion();
  private readonly appleVideos = new AppleMusicVideos();
  private readonly wikidata = new WikidataVideos();
  private readonly genius = new GeniusVideos();
  private readonly youtube = new YouTubeCheck();
  private readonly youtubeSearch = new YouTubeSearch(this.youtube);

  constructor(client: () => Promise<YandexMusicClient>, options: () => VisualsOptions, log: Logger) {
    this.client = client;
    this.options = options;
    this.log = log;
  }

  /** Calls `update` with the visuals found so far, every time a source adds to them. */
  async lookUp(track: Track, update: (visuals: TrackVisuals) => void): Promise<void> {
    const found: TrackVisuals = {};
    const started = Date.now();
    const seconds = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;
    const add = (part: TrackVisuals) => {
      if (Object.values(part).some((v) => v !== undefined)) {
        Object.assign(found, part);
        update({ ...found });
      }
    };
    if (track.backgroundVideoUri) {
      add({ video: track.backgroundVideoUri });
    }
    const opts = this.options();
    const album = track.albums[0];
    const artist = track.artists[0];
    const client = await this.client();
    const tasks: [string, () => Promise<void>][] = [
      ['genre', async () => add({ genre: album?.genre ? (await this.genreMap(client)).get(album.genre) ?? { id: album.genre, title: album.genre } : undefined })],
      ['artist video', async () => add({ artistVideo: artist ? await this.artistVideos.get(String(artist.id), () => client.artistVideo(artist.id)) : undefined })],
    ];
    if (opts.motionCovers && artist && album) {
      tasks.push(['Apple Music', async () => add({ motionCover: await this.apple.cover(artist.name, album.title) })]);
    }
    if (opts.motionCovers && artist) {
      tasks.push([
        'Apple Music artist',
        async () => {
          const video = await this.apple.artist(artist.name);
          // Yandex Music's own video of the artist comes first.
          if (!found.artistVideo) {
            add({ artistVideo: video });
          }
        },
      ]);
    }
    if (opts.musicVideos && artist) {
      tasks.push(['iTunes music video', async () => add({ musicVideo: await this.appleVideos.video(artist.name, track.title) })]);
      /** A YouTube video found, unless it is only the cover on a still frame. */
      const video = async (id: string | undefined) => (id && (await this.youtube.isVideo(id)) ? id : undefined);
      /** Logs which video a source found for the track, and how long it took. */
      const report = (source: string, id: string | undefined) => {
        this.log.debug(`visuals: ${source} of ${track.id}: ${id ? `video ${id}` : 'no video'} in ${seconds()}`);
        return id;
      };
      tasks.push(['Wikidata', async () => add({ youtubeId: report('Wikidata', await video(await this.wikidata.youtubeId(artist.name, track.title))) })]);
      const geniusToken = opts.geniusToken;
      if (geniusToken) {
        tasks.push([
          'Genius',
          async () => {
            const id = report('Genius', await video(await this.genius.youtubeId(geniusToken, artist.name, track.title)));
            // Wikidata's link is the official video; Genius sometimes links a lyric video.
            if (!found.youtubeId) {
              add({ youtubeId: id });
            }
          },
        ]);
      }
      tasks.push([
        'YouTube search',
        async () => {
          const length = track.durationMs ? track.durationMs / 1000 : undefined;
          const id = report('YouTube search', await this.youtubeSearch.youtubeId(artist.name, track.title, length));
          // Wikidata's and Genius's links come first: they name the video, the search guesses it.
          if (!found.youtubeId) {
            add({ youtubeId: id });
          }
        },
      ]);
    }
    await Promise.all(tasks.map(([name, task]) => task().catch((e) => this.log.debug(`visuals: ${name} of ${track.id}: ${e instanceof Error ? e.message : String(e)} after ${seconds()}`))));
  }

  private genreMap(client: YandexMusicClient): Promise<Map<string, Genre>> {
    this.genres ??= client.genres().then(
      (list) => new Map(list.map((g) => [g.id, g])),
      (e) => {
        this.genres = undefined; // try again with the next track
        throw e;
      },
    );
    return this.genres;
  }
}
