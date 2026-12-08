import type { Logger } from './core';

/**
 * The weather and the air by the fullscreen remote's clock, from the same sources as the author's
 * watch app: the current conditions from yandex.ru/pogoda, the air quality (US AQI) from IQAir's
 * nearest station when the user gave an IQAir key, or else from Open-Meteo's model, which needs none.
 * Without a place set, Yandex finds the place by the computer's IP address and gives its coordinates,
 * which the air is then looked up by.
 */
export interface Weather {
  /** "Москва", as Yandex names the place. */
  place: string;
  temperature: number;
  feelsLike: number;
  /** "Облачно с прояснениями", as Yandex words it. */
  description: string;
  sky: Sky;
  /** Whether it is dark at the place now: the remote draws the moon instead of the sun. */
  night: boolean;
  /** US AQI, when the air was found. */
  aqi?: number;
  /** Where the AQI comes from: the IQAir station's city, or "Open-Meteo". */
  airSource?: string;
  /** When the conditions were fetched, epoch milliseconds. */
  updatedAt: number;
}

export type Sky = 'clear' | 'partly' | 'cloudy' | 'overcast' | 'rain' | 'downpour' | 'storm' | 'snow' | 'sleet' | 'fog';

export interface WeatherOptions {
  enabled: boolean;
  /** "55.75,37.62"; empty for the place Yandex finds by the IP address. */
  location?: string;
  /** IQAir (AirVisual) API key; without it the AQI comes from Open-Meteo. */
  iqairKey?: string;
}

const TIMEOUT_MS = 20000;
/** The page's markup was studied with a desktop browser; a mobile user agent may get another layout. */
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

/** What the RSC stream of yandex.ru/pogoda says about now. */
export interface YandexNow {
  place: string;
  temperature: number;
  feelsLike: number;
  description: string;
  sky: Sky;
  night: boolean;
  lat?: number;
  lon?: number;
}

/** The JSON string literal whose opening quote is at `quote`, decoded. */
function stringAt(text: string, quote: number): string | undefined {
  if (text[quote] !== '"') {
    return undefined;
  }
  let i = quote + 1;
  while (i < text.length && text[i] !== '"') {
    i += text[i] === '\\' ? 2 : 1;
  }
  if (i >= text.length) {
    return undefined;
  }
  try {
    return JSON.parse(text.slice(quote, i + 1));
  } catch {
    return undefined;
  }
}

/** The JSON object whose opening brace is at `open`. */
function objectAt(text: string, open: number): any {
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') {
        i++;
      } else if (c === '"') {
        inString = false;
      }
    } else if (c === '"') {
      inString = true;
    } else if (c === '{') {
      depth++;
    } else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(text.slice(open, i + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Strips the invisible joiners Yandex puts inside times and words. */
const clean = (s: string) => s.replace(/[⁠‌]/g, '').replace(/ /g, ' ').trim();

/** The RSC stream embedded in the HTML page: the strings of every `self.__next_f.push([1, "…"])`. */
export function flightOf(html: string): string {
  const marker = 'self.__next_f.push([1,';
  let out = '';
  for (let at = html.indexOf(marker); at >= 0; at = html.indexOf(marker, at + marker.length)) {
    out += stringAt(html, at + marker.length) ?? '';
  }
  return out;
}

function skyOf(fact: any, description: string): Sky {
  const words = description.toLowerCase();
  const condition = String(fact.condition ?? '').toUpperCase().replace(/-/g, '_');
  const strength = String(fact.precStrength ?? '').toUpperCase();
  const type = String(fact.precType ?? '').toUpperCase();
  if (condition.includes('THUNDER') || words.includes('гроз')) {
    return 'storm';
  }
  const wet = (strength !== '' && strength !== 'ZERO') || /RAIN|SNOW|DRIZZLE|SHOWER|HAIL|SLEET/.test(condition) || /дожд|ливень|ливни|снег|морос|град/.test(words);
  if (wet && !words.includes('без осадков')) {
    if ((words.includes('снег') && words.includes('дожд')) || type === 'SLEET' || condition.includes('WET_SNOW')) {
      return 'sleet';
    }
    if (words.includes('снег') || type === 'SNOW' || condition.includes('SNOW')) {
      return 'snow';
    }
    if (/ливень|ливни|сильный дождь/.test(words) || strength === 'STRONG' || strength === 'VERY_STRONG' || /HEAVY|SHOWER/.test(condition)) {
      return 'downpour';
    }
    return 'rain';
  }
  if (words.includes('туман') || condition.includes('FOG')) {
    return 'fog';
  }
  const cloud = String(fact.cloudiness ?? fact.condition ?? '').toUpperCase().replace(/-/g, '_');
  if (cloud === 'CLEAR') {
    return 'clear';
  }
  if (cloud === 'PARTLY' || cloud === 'PARTLY_CLOUDY' || cloud === 'LIGHT') {
    return 'partly';
  }
  return cloud === 'OVERCAST' ? 'overcast' : 'cloudy';
}

const CONDITION_WORDS: Record<string, string> = {
  CLEAR: 'Ясно',
  PARTLY_CLOUDY: 'Малооблачно',
  CLOUDY: 'Облачно с прояснениями',
  OVERCAST: 'Пасмурно',
  LIGHT_RAIN: 'Небольшой дождь',
  RAIN: 'Дождь',
  HEAVY_RAIN: 'Сильный дождь',
  SHOWERS: 'Ливень',
  WET_SNOW: 'Дождь со снегом',
  LIGHT_SNOW: 'Небольшой снег',
  SNOW: 'Снег',
  HAIL: 'Град',
  THUNDERSTORM: 'Гроза',
};

/**
 * Reads the current conditions out of the RSC stream of yandex.ru/pogoda, as the watch app does:
 * the `fact` JSON holds the numbers and codes, the accessibility text "…погода сейчас: Ясно.‌ …"
 * the condition in Yandex's own words.
 */
export function parseYandex(flight: string): YandexNow {
  const factAt = flight.indexOf('"fact":{');
  const fact = factAt >= 0 ? objectAt(flight, factAt + '"fact":'.length) : undefined;
  if (!fact || typeof fact.temperature !== 'number') {
    throw new Error('the Yandex page has no current conditions');
  }
  let description: string | undefined;
  const said = flight.indexOf('погода сейчас:');
  if (said >= 0) {
    const key = '"children":"';
    const start = flight.lastIndexOf(key, said);
    const text = start >= 0 ? stringAt(flight, start + key.length - 1) : undefined;
    const m = text?.match(/погода сейчас: ([^‌.]+)/);
    description = m ? clean(m[1]!) : undefined;
  }
  description ||= CONDITION_WORDS[String(fact.condition ?? '').toUpperCase().replace(/-/g, '_')] ?? 'Облачно';
  const place = flight.match(/"locality":\{"id":\d+,"name":"([^"]+)"/)?.[1] ?? '';
  const opened = flight.indexOf('"openedLocation":{');
  const location = opened >= 0 ? objectAt(flight, opened + '"openedLocation":'.length) : undefined;
  const night = fact.daytime ? String(fact.daytime).toUpperCase() === 'NIGHT' : /_n$/.test(String(fact.icon ?? ''));
  return {
    place,
    temperature: Math.round(fact.temperature),
    feelsLike: Math.round(typeof fact.feelsLike === 'number' ? fact.feelsLike : fact.temperature),
    description,
    sky: skyOf(fact, description),
    night,
    lat: typeof location?.lat === 'number' ? location.lat : undefined,
    lon: typeof location?.lon === 'number' ? location.lon : undefined,
  };
}

async function get(url: string, headers: Record<string, string>): Promise<string> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`${new URL(url).host} answered ${res.status}`);
  }
  return res.text();
}

/** "55.75, 37.62" as two numbers, or undefined when it isn't a place. */
export function parseLocation(text: string | undefined): { lat: number; lon: number } | undefined {
  const m = text?.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) {
    return undefined;
  }
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : undefined;
}

/** The conditions now at the place, or at the place Yandex finds by the IP address. */
export async function yandexNow(place?: { lat: number; lon: number }): Promise<YandexNow> {
  const url = new URL('https://yandex.ru/pogoda/ru');
  if (place) {
    url.searchParams.set('lat', place.lat.toFixed(4));
    url.searchParams.set('lon', place.lon.toFixed(4));
  }
  const headers = { 'User-Agent': BROWSER_UA, 'Accept-Language': 'ru-RU,ru;q=0.9' };
  try {
    // The bare RSC stream is half the download of the page; the page, which embeds the same
    // stream, is the fallback should the stream stop being served.
    return parseYandex(await get(url.toString(), { ...headers, RSC: '1' }));
  } catch {
    return parseYandex(flightOf(await get(url.toString(), { ...headers, Accept: 'text/html' })));
  }
}

/** US AQI of the IQAir station nearest to the place, or to the IP address without one. */
export async function iqAir(key: string, place?: { lat: number; lon: number }): Promise<{ aqi: number; source: string }> {
  const q = new URLSearchParams({ key });
  if (place) {
    q.set('lat', String(place.lat));
    q.set('lon', String(place.lon));
  }
  const body = JSON.parse(await get(`https://api.airvisual.com/v2/nearest_city?${q}`, { Accept: 'application/json' }));
  const aqi = body?.data?.current?.pollution?.aqius;
  if (body?.status !== 'success' || typeof aqi !== 'number') {
    throw new Error(`IQAir: ${body?.status ?? 'no answer'}`);
  }
  return { aqi, source: String(body.data.city ?? 'IQAir') };
}

/** US AQI at the place from Open-Meteo's air quality model, which needs no key. */
export async function openMeteoAir(place: { lat: number; lon: number }): Promise<{ aqi: number; source: string }> {
  const q = new URLSearchParams({ latitude: String(place.lat), longitude: String(place.lon), current: 'us_aqi' });
  const body = JSON.parse(await get(`https://air-quality-api.open-meteo.com/v1/air-quality?${q}`, { Accept: 'application/json' }));
  const aqi = body?.current?.us_aqi;
  if (typeof aqi !== 'number') {
    throw new Error('Open-Meteo gave no AQI');
  }
  return { aqi: Math.round(aqi), source: 'Open-Meteo' };
}

/** How often the conditions are fetched while a remote shows them; the air changes slower. */
const WEATHER_EVERY_MS = 15 * 60 * 1000;
const AIR_EVERY_MS = 30 * 60 * 1000;
/** After a failure, the next try comes sooner. */
const RETRY_MS = 3 * 60 * 1000;

/**
 * Keeps the weather fresh while someone shows it: `want(true)` starts fetching it now and every
 * quarter of an hour, `want(false)` stops. Each new reading goes to `update`.
 */
export class WeatherWatch {
  private readonly options: () => WeatherOptions;
  private readonly update: (weather: Weather) => void;
  private readonly log: Logger;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private wanted = false;
  private air?: { aqi: number; source: string; at: number; where: string };
  last?: Weather;

  constructor(options: () => WeatherOptions, update: (weather: Weather) => void, log: Logger) {
    this.options = options;
    this.update = update;
    this.log = log;
  }

  want(wanted: boolean): void {
    this.wanted = wanted;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!wanted) {
      return;
    }
    const age = this.last ? Date.now() - this.last.updatedAt : Infinity;
    if (age >= WEATHER_EVERY_MS) {
      void this.refresh();
    } else {
      this.schedule(WEATHER_EVERY_MS - age);
    }
  }

  /** Forgets the reading, so a changed place or key takes effect at once. */
  reset(): void {
    this.last = undefined;
    this.air = undefined;
  }

  /** The next reading, unless nobody shows the weather any more. */
  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.wanted) {
      return;
    }
    this.timer = setTimeout(() => void this.refresh(), ms);
  }

  private refresh(): Promise<void> {
    this.running ??= this.fetch().finally(() => (this.running = undefined));
    return this.running;
  }

  private async fetch(): Promise<void> {
    const opts = this.options();
    if (!opts.enabled) {
      return;
    }
    const set = parseLocation(opts.location);
    try {
      const now = await yandexNow(set);
      const place = set ?? (now.lat !== undefined && now.lon !== undefined ? { lat: now.lat, lon: now.lon } : undefined);
      const air = await this.airAt(place, opts.iqairKey);
      const weather: Weather = {
        place: now.place,
        temperature: now.temperature,
        feelsLike: now.feelsLike,
        description: now.description,
        sky: now.sky,
        night: now.night,
        aqi: air?.aqi,
        airSource: air?.source,
        updatedAt: Date.now(),
      };
      this.last = weather;
      this.update(weather);
      this.schedule(WEATHER_EVERY_MS);
    } catch (e) {
      this.log.debug(`weather: ${e instanceof Error ? e.message : String(e)}`);
      this.schedule(RETRY_MS);
    }
  }

  /** The AQI at the place, fetched again every half hour, or when the place or the source changes. */
  private async airAt(place: { lat: number; lon: number } | undefined, key: string | undefined): Promise<{ aqi: number; source: string } | undefined> {
    const where = `${place ? `${place.lat.toFixed(2)},${place.lon.toFixed(2)}` : 'ip'}|${key ? 'iqair' : 'open-meteo'}`;
    if (this.air && this.air.where === where && Date.now() - this.air.at < AIR_EVERY_MS) {
      return this.air;
    }
    const sources: (() => Promise<{ aqi: number; source: string }>)[] = [];
    if (key) {
      sources.push(() => iqAir(key, place));
    }
    if (place) {
      sources.push(() => openMeteoAir(place));
    }
    for (const source of sources) {
      try {
        const found = await source();
        this.air = { ...found, at: Date.now(), where };
        return this.air;
      } catch (e) {
        this.log.debug(`weather: air: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // A stale reading of the same place beats none.
    return this.air?.where === where ? this.air : undefined;
  }
}
