import { createHash } from 'crypto';
import * as fs from 'fs';
import type * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { PlaybackStatus, RemoteMethod, SharedState } from './core';
import type { Weather } from './weather';

/**
 * Version of the messages between windows and the service. A service serves any window that
 * speaks the same version, whatever its build, so a window not reloaded after an update keeps
 * working; it is bumped only when a message changes in a way older code can't handle.
 */
export const PROTOCOL = 2;

/** A window too old for the running service: it must be reloaded to control the music again. */
export class OutdatedWindowError extends Error {
  constructor() {
    super('Yandex Music was updated. Reload this window (Developer: Reload Window) to control the music from it.');
  }
}

/** Settings a window passes to the macOS player service. */
export interface ServiceSettings {
  protocol: number;
  /** The window's serviceBuild(). */
  build: string;
  /**
   * When the window's service files were written. A service of an older build exits when a
   * window with newer files connects (the extension was updated), so that window starts the
   * new one; the other windows then reconnect to it.
   */
  builtAt: number;
  token?: string;
  apiBaseUrl: string;
  quality: 'high' | 'low';
  volume: number;
  /** Mark AI-generated tracks with Yandex Music's labels. */
  aiLabels: boolean;
  /** For the fullscreen remote: Apple Music's motion covers; on unless a window says otherwise. */
  motionCovers?: boolean;
  /** For the fullscreen remote: music videos from the iTunes Store, Wikidata and Genius; on unless a window says otherwise. */
  musicVideos?: boolean;
  /** Genius's API token, to look up music videos on Genius too. */
  geniusToken?: string;
  /** For the fullscreen remote: the weather and the air by the clock; on unless a window says otherwise. */
  weather?: boolean;
  /** The weather's place, "lat,lon"; empty for the place Yandex finds by the IP address. */
  weatherLocation?: string;
  /** IQAir's API key, for the air quality of the nearest IQAir station; without it there is none. */
  iqairKey?: string;
}

/** Messages between windows and the leader window or the service, one JSON object per line. */
export type Message =
  | { type: 'call'; id: number; method: RemoteMethod; args: unknown[] }
  | { type: 'result'; id: number; value?: unknown; error?: string }
  | { type: 'state'; state: SharedState }
  | { type: 'status'; status: PlaybackStatus }
  /** A remote asks the leader window to hand its role over. */
  | { type: 'handover' }
  /** A window tells the service its token and settings, on connect and whenever they change. */
  | { type: 'hello'; settings: ServiceSettings }
  /**
   * A remote that is not a VS Code window, such as the fullscreen macOS app, joins the service
   * without settings: the token and the rest stay as the windows set them.
   */
  | { type: 'attach'; protocol: number }
  /**
   * The fullscreen remote asks for the tracks' videos and genres while it shows them, and stops
   * asking when its window is hidden; nothing is looked up for a remote that hasn't asked.
   */
  | { type: 'visuals'; want: boolean }
  /** The service accepted the window's first hello or a remote's attach: it is now its remote. */
  | { type: 'welcome' }
  /** The service turned the window away: it speaks an older protocol and must be reloaded. */
  | { type: 'outdated' }
  /** The window that started the service hands over its queue; the service takes it if it has none. */
  | { type: 'adopt'; state: SharedState; status: PlaybackStatus }
  /** The service passes a message on to the windows, shown by the focused one. */
  | { type: 'notice'; text: string }
  /** The weather by the fullscreen remote's clock, sent to the remotes that ask for visuals; none when it was turned off. */
  | { type: 'weather'; weather?: Weather }
  /** The fullscreen remote asks the service to sign in to Yandex in a browser window, or to stop. */
  | { type: 'signIn'; cancel?: boolean }
  /** The fullscreen remote gives the service an IQAir API key for the AQI, or an empty one to remove it. */
  | { type: 'setIqairKey'; key: string }
  /** Whether that sign-in is still running; the error when it failed. */
  | { type: 'signInStatus'; running: boolean; error?: string };

/**
 * Fingerprint of the service's code, so a window can tell a service of another build: service.js
 * in `outDir` and every module it requires from there, one after another (the player core, the
 * API client and so on), plus the audio helper. Modules only a window loads, such as extension.js,
 * are left out, so a change to them doesn't make the windows replace the service and stop the music.
 */
export function serviceBuild(outDir: string, helper: string): { build: string; builtAt: number } {
  const modules: string[] = [];
  const add = (name: string) => {
    const file = path.join(outDir, `${name}.js`);
    if (modules.includes(file) || !fs.existsSync(file)) {
      return;
    }
    modules.push(file);
    for (const [, dep] of fs.readFileSync(file, 'utf8').matchAll(/require\("\.\/([\w-]+)"\)/g)) {
      add(dep);
    }
  };
  add('service');
  const files = [...modules.sort(), helper];
  const hash = createHash('sha1');
  files.forEach((f) => hash.update(fs.readFileSync(f)));
  const builtAt = Math.max(...files.map((f) => fs.statSync(f).mtimeMs));
  return { build: hash.digest('hex').slice(0, 12), builtAt };
}

/**
 * Socket shared by all windows of the same VS Code installation and profile. The macOS
 * service has a socket of its own, so windows that sync among themselves never take it.
 */
export function socketPathFor(storageDir: string, kind: 'windows' | 'service' = 'windows'): string {
  const id = createHash('sha1').update(storageDir).digest('hex').slice(0, 12);
  const name = kind === 'service' ? `vscode-yandex-music-service-${id}` : `vscode-yandex-music-${id}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
}

/**
 * The sockets of the player service that the macOS Yandex Music Remote app runs itself
 * (remote/Sources/YandexMusicRemote/Launch.swift names them), in the same temporary folder.
 */
export function appServiceSockets(): string[] {
  if (process.platform !== 'darwin') {
    return [];
  }
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith('yandex-music-remote-service-') && name.endsWith('.sock'))
      .map((name) => path.join(os.tmpdir(), name));
  } catch {
    return [];
  }
}

export function readMessages(socket: net.Socket, onMessage: (m: Message) => void): void {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        onMessage(JSON.parse(line));
      } catch {
        // Skip a malformed line: the next state update arrives in full anyway.
      }
    }
  });
}

export function send(socket: net.Socket, message: Message | string): void {
  if (!socket.destroyed) {
    socket.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n');
  }
}

/** Sends the core's state and status to every client whose copy is out of date. */
export class Broadcaster {
  private lastState?: string;
  private lastStatus?: string;

  reset(): void {
    this.lastState = undefined;
    this.lastStatus = undefined;
  }

  broadcast(clients: Iterable<net.Socket>, state: SharedState, status: PlaybackStatus): void {
    const s = JSON.stringify(state);
    const all = [...clients];
    if (s !== this.lastState) {
      this.lastState = s;
      all.forEach((c) => send(c, `{"type":"state","state":${s}}`));
    }
    const st = JSON.stringify(status);
    if (st !== this.lastStatus) {
      this.lastStatus = st;
      all.forEach((c) => send(c, `{"type":"status","status":${st}}`));
    }
  }
}
