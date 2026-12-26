/**
 * The macOS player service: a background process that plays music independently of VS Code
 * windows. It owns the queue (PlayerCore) and plays audio through AVPlayer (helper/avplayer.js
 * under osascript); windows connect to its socket as remotes. A window starts it the first time
 * music is played, and it exits once no window has been connected for a few seconds.
 *
 *   ELECTRON_RUN_AS_NODE=1 <VS Code helper> out/service.js <socket> <helper/avplayer.js> <log file>
 *
 * The fullscreen remote app (remote/) carries its own copy, compiled with the Bun runtime, and
 * starts it when no VS Code window runs one, with a socket and a storage folder of its own: the
 * settings are kept next to the log and the token in the login keychain, and the remote signs in
 * through it in a browser window (`signIn`), so the app plays without VS Code.
 */
import { type ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { AiChecker } from './aiMarks';
import { YandexMusicClient, artistLine, fullTitle } from './api';
import { type AudioOutput, type Logger, PlayerCore, REMOTE_METHODS, type SharedState, errorText } from './core';
import { CALLBACK, authorization, captureNavigation, exchangeCode, findChromium } from './browserAuth';
import { Broadcaster, type Message, PROTOCOL, type ServiceSettings, readMessages, send, serviceBuild } from './protocol';
import { VisualsLookup } from './visuals';
import { WeatherWatch } from './weather';
import { loadWaveSettings, saveWaveSettings } from './waveSettingsFile';

/** How long the service keeps playing with no window connected, so reloading a window doesn't stop the music. */
const GRACE_MS = 8000;
/** How long a freshly started service waits for the first window before giving up. */
const FIRST_CLIENT_MS = 20000;

const [socketPath, helperPath, logFile] = process.argv.slice(2);
const BUILD = serviceBuild(__dirname, helperPath);

function fileLogger(file: string): Logger {
  try {
    if (fs.statSync(file).size > 1_000_000) {
      fs.truncateSync(file, 0);
    }
  } catch {
    // no log yet
  }
  const write = (level: string, message: string) => fs.appendFileSync(file, `${new Date().toISOString()} [${level}] ${message}\n`);
  return { info: (m) => write('info', m), warn: (m) => write('warn', m), debug: (m) => write('debug', m) };
}

const log = fileLogger(logFile);

/** AVPlayer under osascript, started on the first track and restarted if it exits. */
class AvAudio implements AudioOutput {
  private proc?: ChildProcess;
  private volume = 0.7;
  private playing = false;
  private lastError?: string;
  private stopping = false;
  /** What the helper plays, so a helper that died can be restarted where it left off. */
  private track?: { url: string; position: number; nowPlaying?: object };
  /** Times the helper died unexpectedly, to give up restarting it if it keeps crashing. */
  private crashes: number[] = [];
  private readonly onEvent: (event: any) => void;

  constructor(onEvent: (event: any) => void) {
    this.onEvent = onEvent;
  }

  private helper(): ChildProcess {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      return this.proc;
    }
    const proc = spawn('osascript', ['-l', 'JavaScript', helperPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          this.handle(JSON.parse(line));
        } catch {
          log.warn(`audio: unreadable line from the helper: ${line}`);
        }
      }
    });
    proc.stderr!.on('data', (d) => log.warn(`audio: ${String(d).trim()}`));
    proc.on('exit', (code, signal) => {
      log.info(`audio: helper exited with code ${code}${signal ? `, signal ${signal}` : ''}`);
      const wasPlaying = this.playing;
      this.playing = false;
      if (!this.stopping && this.proc === proc) {
        this.restart(wasPlaying);
      }
    });
    proc.stdin!.on('error', () => undefined);
    this.proc = proc;
    this.send({ cmd: 'volume', value: this.volume });
    log.info(`audio: helper started, pid ${proc.pid}`);
    return proc;
  }

  private send(command: object): void {
    this.helper().stdin!.write(JSON.stringify(command) + '\n');
  }

  /** Starts a new helper after one died and resumes the track at the same position, up to three times a minute. */
  private restart(wasPlaying: boolean): void {
    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < 60_000);
    this.crashes.push(now);
    if (this.crashes.length > 3) {
      log.warn('audio: the helper keeps crashing; not restarting it until the next track');
      this.onEvent({ type: 'error', message: 'the audio player keeps crashing' });
      return;
    }
    const track = this.track;
    if (!track) {
      return;
    }
    log.info(`audio: restarting the helper at ${Math.round(track.position)} s`);
    this.send({ cmd: 'load', url: track.url, position: track.position, play: wasPlaying });
    if (track.nowPlaying) {
      this.send(track.nowPlaying);
    }
  }

  private handle(event: any): void {
    if (event.type === 'status') {
      this.playing = !!event.playing;
      if (this.track && event.duration) {
        this.track.position = event.position;
      }
      if (event.error && event.error !== this.lastError) {
        this.lastError = event.error;
        this.onEvent({ type: 'error', message: event.error });
      }
    }
    this.onEvent(event);
  }

  async load(url: string, _trackId: string, position: number): Promise<void> {
    this.lastError = undefined;
    this.track = { url, position };
    this.send({ cmd: 'load', url, position });
  }

  toggle(): void {
    this.send({ cmd: this.playing ? 'pause' : 'play' });
  }

  seek(seconds: number): void {
    this.send({ cmd: 'seek', seconds });
  }

  setVolume(value: number): void {
    this.volume = value;
    if (this.proc) {
      this.send({ cmd: 'volume', value });
    }
  }

  /** Shows the track in the system's Now Playing; media keys reach the player from there. */
  nowPlaying(info: { title: string; artist: string; duration: number }): void {
    const command = { cmd: 'nowPlaying', ...info };
    if (this.track) {
      this.track.nowPlaying = command;
    }
    this.send(command);
  }

  stop(): void {
    this.stopping = true;
    this.proc?.stdin?.end();
  }
}

let settings: ServiceSettings = { protocol: PROTOCOL, ...BUILD, apiBaseUrl: 'https://api.music.yandex.net', quality: 'high', volume: 0.7, aiLabels: true };

/** Settings of the last window without the token, for a service started by the remote app. */
const SETTINGS_FILE = path.join(path.dirname(logFile), 'service-settings.json');
/**
 * The token's item in the login keychain, written and read by /usr/bin/security, which may then
 * read it without asking. Each VS Code profile has its own, named after its service's socket, so a
 * service of another profile, such as the tests', never overwrites this one's token.
 */
const KEYCHAIN_ACCOUNT = `token-${path.basename(socketPath ?? '').match(/[0-9a-f]{12}/)?.[0] ?? 'default'}`;
const KEYCHAIN = ['-s', 'vscode-yandex-music', '-a', KEYCHAIN_ACCOUNT];
/** The Genius API token's item, kept the same way. */
const GENIUS_KEYCHAIN = ['-s', 'vscode-yandex-music-genius', '-a', KEYCHAIN_ACCOUNT];
/** The IQAir API key's item, kept the same way. */
const IQAIR_KEYCHAIN = ['-s', 'vscode-yandex-music-iqair', '-a', KEYCHAIN_ACCOUNT];
/** What was last saved, so a window's repeated hello doesn't write it again. */
let savedSettings: string | undefined;
let savedToken: string | undefined;
let savedGeniusToken: string | undefined;
let savedIqairKey: string | undefined;
/** A window has sent its settings; the saved ones must not override them. */
let windowSettings = false;

/** Runs `security` with commands on stdin, so the token never shows in the process list. */
function keychain(command: string): Promise<void> {
  return new Promise((resolve) => {
    const p = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
    p.stderr!.on('data', (d) => log.warn(`keychain: ${String(d).trim()}`));
    p.on('error', () => resolve());
    p.on('exit', () => resolve());
    p.stdin!.end(`${command}\n`);
  });
}

/** Writes a token to its keychain item, or deletes the item when there is no token. */
async function saveToKeychain(item: string[], token: string | undefined): Promise<void> {
  if (token && /^[\w.-]+$/.test(token)) {
    await keychain(`add-generic-password -U ${item.join(' ')} -w ${token}`);
  } else if (!token) {
    await keychain(`delete-generic-password ${item.join(' ')}`);
  }
}

function readKeychain(item: string[]): Promise<string | undefined> {
  return new Promise((resolve) => execFile('security', ['find-generic-password', ...item, '-w'], (err, out) => resolve(err ? undefined : out.trim() || undefined)));
}

async function saveSettings(s: ServiceSettings): Promise<void> {
  const { token, geniusToken, iqairKey, protocol, build, builtAt, ...rest } = s;
  const json = JSON.stringify(rest);
  if (json !== savedSettings) {
    savedSettings = json;
    await fs.promises.writeFile(SETTINGS_FILE, json).catch((e) => log.warn(`settings: can't save them: ${errorText(e)}`));
  }
  if (token !== savedToken) {
    savedToken = token;
    await saveToKeychain(KEYCHAIN, token);
  }
  if (geniusToken !== savedGeniusToken) {
    savedGeniusToken = geniusToken;
    await saveToKeychain(GENIUS_KEYCHAIN, geniusToken);
  }
  if (iqairKey !== savedIqairKey) {
    savedIqairKey = iqairKey;
    await saveToKeychain(IQAIR_KEYCHAIN, iqairKey);
  }
}

/** Takes the settings and token saved by an earlier window, unless a window has already sent its own. */
async function loadSettings(): Promise<void> {
  let saved: Partial<ServiceSettings> = {};
  try {
    savedSettings = await fs.promises.readFile(SETTINGS_FILE, 'utf8');
    saved = JSON.parse(savedSettings);
  } catch {
    // never saved: a window must say hello first
  }
  const [token, geniusToken, iqairKey] = await Promise.all([readKeychain(KEYCHAIN), readKeychain(GENIUS_KEYCHAIN), readKeychain(IQAIR_KEYCHAIN)]);
  savedToken = token;
  savedGeniusToken = geniusToken;
  savedIqairKey = iqairKey;
  if (windowSettings) {
    return;
  }
  settings = { ...settings, ...saved, token, geniusToken, iqairKey, protocol: PROTOCOL, ...BUILD };
  core.volume = settings.volume;
  audio.setVolume(settings.volume);
  log.info(`service: took the saved settings${token ? ' and token' : ', no token'}`);
  weatherSettingsChanged();
}
// The log lies in the extension's global storage, next to the file of AI labels.
const aiChecker = new AiChecker(path.dirname(logFile), async () => {
  await loaded;
  return new YandexMusicClient(settings.apiBaseUrl, settings.token);
});
const clients = new Set<net.Socket>();
const broadcaster = new Broadcaster();

function notify(text: string): void {
  clients.forEach((c) => send(c, { type: 'notice', text }));
}

const audio = new AvAudio((event) => {
  if (event.type === 'status') {
    core.audioStatus({ playing: !!event.playing, position: event.position ?? 0, duration: event.duration ?? 0 });
  } else if (event.type === 'ended') {
    void core.audioEnded().catch((e) => log.warn(`next track after the end: ${errorText(e)}`));
  } else if (event.type === 'error') {
    log.warn(`audio: ${event.message}`);
    core.audioError(event.message);
  } else if (event.type === 'power') {
    log.info(`audio: paused, ${event.event === 'lid' ? 'the lid was closed' : 'the Mac goes to sleep'}`);
  } else if (event.type === 'remote') {
    void onRemote(event.command, event.position).catch((e) => log.warn(`media key ${event.command}: ${errorText(e)}`));
  }
});

/** A media key or a Now Playing control in Control Center. */
async function onRemote(command: string, position?: number): Promise<void> {
  log.debug(`media key: ${command}`);
  switch (command) {
    case 'toggle':
      return core.playPause();
    case 'play':
      return core.status.playing ? undefined : core.playPause();
    case 'pause':
      return core.status.playing ? core.playPause() : undefined;
    case 'next':
      return core.next();
    case 'previous':
      return core.previous();
    case 'seek':
      return position === undefined ? undefined : core.seek(position);
  }
}

const core = new PlayerCore(
  {
    client: async () => {
      await loaded;
      return new YandexMusicClient(settings.apiBaseUrl, settings.token);
    },
    quality: () => settings.quality,
    log,
    notice: (text) => notify(text),
    ai: () => (settings.aiLabels ? aiChecker : undefined),
    saveWaveSettings: (s) => saveWaveSettings(path.dirname(logFile), s),
  },
  audio,
);
core.volume = settings.volume;
core.waveSettings = loadWaveSettings(path.dirname(logFile));
const loaded = loadSettings().catch((e) => log.warn(`settings: can't load them: ${errorText(e)}`));
core.onDidChange(() => broadcaster.broadcast(clients, core.sharedState(), core.status));

/**
 * The queue, the track in it and where it was, kept between runs, so that after a restart the
 * service has the music that played before, paused at the same place.
 */
const QUEUE_FILE = path.join(path.dirname(logFile), 'service-queue.json');
type SavedQueue = Pick<SharedState, 'queue' | 'index' | 'source' | 'wave'> & { position: number; duration: number; trackId?: string };
let queueSave: ReturnType<typeof setTimeout> | undefined;

function savedQueue(): string | undefined {
  const s = core.sharedState();
  if (s.index < 0) {
    return undefined;
  }
  const { position, duration, trackId } = core.status;
  const saved: SavedQueue = { queue: s.queue, index: s.index, source: s.source, wave: s.wave, position, duration, trackId };
  return JSON.stringify(saved);
}

core.onDidChange(() => {
  queueSave ??= setTimeout(() => {
    queueSave = undefined;
    const json = savedQueue();
    if (json) {
      void fs.promises.writeFile(QUEUE_FILE, json).catch((e) => log.warn(`queue: can't save it: ${errorText(e)}`));
    }
  }, 5000);
});

/** Takes the queue of the last run, unless a window has already handed over its own. */
async function restoreQueue(): Promise<void> {
  let saved: SavedQueue;
  try {
    saved = JSON.parse(await fs.promises.readFile(QUEUE_FILE, 'utf8'));
  } catch {
    return; // never saved
  }
  if (core.index >= 0 || !saved.queue?.length || saved.index < 0 || saved.index >= saved.queue.length) {
    return;
  }
  core.applySharedState({ ...core.sharedState(), queue: saved.queue, index: saved.index, source: saved.source, wave: saved.wave });
  core.applyPlaybackStatus({ ...core.status, playing: false, position: saved.position, duration: saved.duration, trackId: saved.trackId });
  log.info(`service: took the queue of the last run, ${saved.queue.length} tracks, at track ${saved.index + 1}`);
}
void loaded.then(restoreQueue).catch((e) => log.warn(`queue: can't restore it: ${errorText(e)}`));

/** Track last shown in Now Playing; it's announced once the stream has been handed to the player. */
let announced: string | undefined;
core.onDidChange(() => {
  const track = core.current();
  if (!track || core.loadedTrackId !== track.id || announced === track.id) {
    return;
  }
  announced = track.id;
  audio.nowPlaying({ title: fullTitle(track), artist: artistLine(track), duration: (track.durationMs ?? 0) / 1000 });
});

/** Fullscreen remote apps that show visuals now (they ask with a `visuals` message); visuals are looked up only for them. */
const remoteApps = new Set<net.Socket>();
const visuals = new VisualsLookup(
  async () => {
    await loaded;
    return new YandexMusicClient(settings.apiBaseUrl, settings.token);
  },
  () => ({ motionCovers: settings.motionCovers !== false, musicVideos: settings.musicVideos !== false, geniusToken: settings.geniusToken }),
  log,
);
/** Tracks whose visuals have been looked up or are being looked up. */
const visualsAsked = new Set<string>();

/** Looks up the visuals of the current track and the next, so that the next one's are ready when it starts. */
function lookUpVisuals(): void {
  if (!remoteApps.size) {
    return;
  }
  for (const track of [core.current(), core.queue[core.index + 1]]) {
    if (!track || visualsAsked.has(track.id)) {
      continue;
    }
    visualsAsked.add(track.id);
    if (visualsAsked.size > 200) {
      visualsAsked.delete(visualsAsked.values().next().value as string);
    }
    void visuals.lookUp(track, (v) => core.setVisuals(track.id, v)).catch((e) => log.warn(`visuals: ${errorText(e)}`));
  }
}
core.onDidChange((change) => change === 'state' && lookUpVisuals());

/** The weather by the remote's clock, kept fresh while a remote app shows its window. */
const weather = new WeatherWatch(
  () => ({ enabled: settings.weather !== false, location: settings.weatherLocation, iqairKey: settings.iqairKey }),
  (w) => remoteApps.forEach((c) => send(c, { type: 'weather', weather: w })),
  log,
);
/** What the weather was last fetched with, so a window's hello with other settings fetches it again. */
const weatherSettings = () => JSON.stringify([settings.weather !== false, settings.weatherLocation ?? '', settings.iqairKey ?? '']);
let lastWeatherSettings = weatherSettings();

function weatherSettingsChanged(): void {
  const now = weatherSettings();
  if (now !== lastWeatherSettings) {
    lastWeatherSettings = now;
    weather.reset();
    if (settings.weather === false) {
      remoteApps.forEach((c) => send(c, { type: 'weather' }));
    }
    weather.want(remoteApps.size > 0);
  }
}

let shutdownTimer: NodeJS.Timeout | undefined = setTimeout(() => shutdown('no window connected'), FIRST_CLIENT_MS);

const OAUTH_BASE = 'https://oauth.yandex.ru';
const SIGNED_IN_HTML = `<!doctype html><meta charset="utf-8"><title>Yandex Music</title>
<body style="font:16px system-ui;display:grid;place-items:center;height:90vh">You're signed in. You can return to Yandex Music Remote.</body>`;

/** The sign-in a remote app asked for, one at a time; its end is told to the app that asked last. */
let signIn: { abort: AbortController; socket: net.Socket } | undefined;

/**
 * Signs in to Yandex for a remote app run without VS Code, as a window does: the sign-in page opens
 * in a Chromium browser window with a profile of its own next to the log, which keeps the Yandex
 * login for the next time; the redirect is caught there and its code exchanged for the token,
 * which is kept as a window's is, in the login keychain.
 */
async function signInInBrowser(socket: net.Socket): Promise<void> {
  if (signIn) {
    signIn.socket = socket;
    send(socket, { type: 'signInStatus', running: true });
    return;
  }
  const current = { abort: new AbortController(), socket };
  signIn = current;
  send(socket, { type: 'signInStatus', running: true });
  try {
    const browserPath = findChromium();
    if (!browserPath) {
      throw new Error('Signing in needs Google Chrome, Chromium, Yandex Browser, Edge or Brave.');
    }
    const { url, verifier } = authorization(OAUTH_BASE);
    const redirect = await captureNavigation({
      browserPath,
      profileDir: path.join(path.dirname(logFile), 'browser-profile'),
      startUrl: url,
      interceptPattern: `${CALLBACK}*`,
      doneHtml: SIGNED_IN_HTML,
      signal: current.abort.signal,
    });
    if (redirect) {
      settings = { ...settings, token: await exchangeCode(OAUTH_BASE, redirect, verifier) };
      await saveSettings(settings);
      await core.refreshAccount();
      log.info('service: signed in in the browser');
    }
    send(current.socket, { type: 'signInStatus', running: false });
  } catch (e) {
    log.warn(`service: sign-in: ${errorText(e)}`);
    send(current.socket, { type: 'signInStatus', running: false, error: errorText(e) });
  } finally {
    signIn = undefined;
  }
}

// Logging out, a restart and the remote's reinstall stop the service with a signal.
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

function shutdown(reason: string): void {
  log.info(`service: exiting (${reason})`);
  const queue = savedQueue();
  if (queue) {
    try {
      fs.writeFileSync(QUEUE_FILE, queue);
    } catch (e) {
      log.warn(`queue: can't save it: ${errorText(e)}`);
    }
  }
  audio.stop();
  server.close();
  setTimeout(() => process.exit(0), 200);
}

/** Counts a connection as a remote, so its calls run and the service stays up while it is connected. */
function accept(socket: net.Socket, kind: string): void {
  if (!clients.has(socket)) {
    clients.add(socket);
    clearTimeout(shutdownTimer);
    shutdownTimer = undefined;
    log.info(`service: ${kind} connected (${clients.size} now)`);
  }
  send(socket, { type: 'welcome' });
}

async function execute(socket: net.Socket, m: Message): Promise<void> {
  if (m.type !== 'hello' && m.type !== 'attach' && !clients.has(socket)) {
    return;
  }
  switch (m.type) {
    case 'hello': {
      if (m.settings.build !== BUILD.build && (m.settings.builtAt ?? 0) > BUILD.builtAt) {
        // The extension was updated; this service is left over from the previous build. The other
        // windows reconnect to the one the newer window starts.
        log.info(`service: a window runs the newer build ${m.settings.build}, this is ${BUILD.build}; exiting so it can start its own`);
        shutdown('replaced by a newer build');
        return;
      }
      if ((m.settings.protocol ?? 1) !== PROTOCOL) {
        // A window not reloaded since an update that changed the protocol.
        log.info(`service: turned away a window of protocol ${m.settings.protocol ?? 1}, this is ${PROTOCOL}`);
        send(socket, { type: 'outdated' });
        socket.end();
        return;
      }
      const volumeChanged = m.settings.volume !== settings.volume;
      const tokenChanged = m.settings.token !== settings.token;
      settings = m.settings;
      windowSettings = true;
      void saveSettings(settings);
      weatherSettingsChanged();
      if (volumeChanged) {
        void core.setVolume(settings.volume);
      }
      // The account is checked again with a new token, since windows that reload together may say
      // hello in any order, one still without its token; and when there is no account, since the
      // last check may have failed for a reason gone by now.
      if ((tokenChanged || !core.account) && core.accountChecked) {
        void core.refreshAccount().catch((e) => log.warn(`service: account: ${errorText(e)}`));
      }
      accept(socket, 'window');
      return;
    }
    case 'attach':
      if (m.protocol !== PROTOCOL) {
        log.info(`service: turned away a remote of protocol ${m.protocol}, this is ${PROTOCOL}`);
        send(socket, { type: 'outdated' });
        socket.end();
        return;
      }
      accept(socket, 'remote app');
      return;
    case 'visuals':
      if (m.want && clients.has(socket)) {
        remoteApps.add(socket);
        lookUpVisuals();
        if (weather.last && settings.weather !== false) {
          send(socket, { type: 'weather', weather: weather.last });
        }
      } else {
        remoteApps.delete(socket);
      }
      weather.want(remoteApps.size > 0);
      return;
    case 'setIqairKey':
      settings = { ...settings, iqairKey: m.key.trim() || undefined };
      await saveSettings(settings);
      weatherSettingsChanged();
      log.info(`service: ${settings.iqairKey ? 'took an IQAir key' : 'removed the IQAir key'} from the remote app`);
      return;
    case 'signIn':
      if (m.cancel) {
        signIn?.abort.abort();
      } else {
        void signInInBrowser(socket);
      }
      return;
    case 'adopt':
      if (core.index < 0 && m.state.index >= 0) {
        // The service keeps its own My Vibe settings and volume: the window's are those of when it
        // last played, and the music plays at the service's volume.
        core.applySharedState({ ...m.state, volume: core.volume, waveSettings: core.waveSettings });
        core.applyPlaybackStatus({ ...m.status, playing: false });
        log.info(`service: took over a queue of ${m.state.queue.length} tracks`);
      }
      return;
    case 'call': {
      if (!REMOTE_METHODS.includes(m.method)) {
        send(socket, { type: 'result', id: m.id, error: `The player service doesn't support "${m.method}" yet. Reload every VS Code window to update it.` });
        return;
      }
      try {
        const method = core[m.method] as (...args: unknown[]) => Promise<unknown>;
        send(socket, { type: 'result', id: m.id, value: await method.apply(core, m.args) });
      } catch (e) {
        send(socket, { type: 'result', id: m.id, error: errorText(e) });
      }
      return;
    }
  }
}

// A connection counts as a window only once its hello is accepted (see execute()).
const server = net.createServer((socket) => {
  socket.on('error', () => undefined);
  socket.on('close', () => {
    remoteApps.delete(socket);
    weather.want(remoteApps.size > 0);
    if (!clients.delete(socket)) {
      return;
    }
    log.info(`service: remote disconnected (${clients.size} left)`);
    if (!clients.size) {
      shutdownTimer = setTimeout(() => shutdown('no window connected'), GRACE_MS);
    }
  });
  readMessages(socket, (m) => void execute(socket, m));
  send(socket, { type: 'state', state: core.sharedState() });
  send(socket, { type: 'status', status: core.status });
});

server.on('error', (e) => {
  log.warn(`service: can't listen on ${socketPath}: ${errorText(e)}`);
  process.exit(1);
});

server.listen(socketPath, () => log.info(`service: listening, pid ${process.pid}`));
