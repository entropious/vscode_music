import { spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Readable, Writable } from 'stream';

/**
 * Client of the Yandex Music desktop app: only music:* and login:info scopes.
 * It has no client secret, so the authorization code is exchanged with PKCE.
 * Its only callback is https://music.yandex.ru/oauth, a page that navigates away
 * immediately, so the redirect has to be intercepted before the page loads.
 */
const CLIENT_ID = '97fe03033fa34407ac9bcf91d5afed5b';
export const CALLBACK = 'https://music.yandex.ru/oauth';

/** Extracts the authorization code from a redirect URL (`…/oauth?code=…`), or accepts a bare code. */
export function parseCode(input: string): string | undefined {
  const value = input.trim();
  const param = value.match(/[?&]code=([^&#\s]+)/);
  if (param) {
    return decodeURIComponent(param[1]);
  }
  return /^\w+$/.test(value) ? value : undefined;
}

/** The sign-in page to open, and the PKCE verifier its code is exchanged with. */
export function authorization(oauthBase: string): { url: string; verifier: string } {
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL(`${oauthBase.replace(/\/$/, '')}/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', CLIENT_ID);
  url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
  url.searchParams.set('code_challenge_method', 'S256');
  return { url: url.toString(), verifier };
}

/** The token for the code in the URL Yandex redirected to (or a bare code). */
export async function exchangeCode(oauthBase: string, redirect: string, verifier: string): Promise<string> {
  const error = redirect.match(/[?&]error_description=([^&#]+)/) ?? redirect.match(/[?&]error=([^&#]+)/);
  if (error) {
    throw new Error(`Sign-in failed: ${decodeURIComponent(error[1].replace(/\+/g, ' '))}`);
  }
  const code = parseCode(redirect);
  if (!code) {
    throw new Error('Yandex did not return an authorization code');
  }
  const res = await fetch(`${oauthBase.replace(/\/$/, '')}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: CLIENT_ID, code_verifier: verifier }).toString(),
  });
  const body = (await res.json()) as any;
  if (!body.access_token) {
    throw new Error(`Sign-in failed: ${body.error_description ?? body.error ?? res.status}`);
  }
  return body.access_token as string;
}

const MAC_BROWSERS = [
  'Google Chrome.app/Contents/MacOS/Google Chrome',
  'Chromium.app/Contents/MacOS/Chromium',
  'Yandex.app/Contents/MacOS/Yandex',
  'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  'Brave Browser.app/Contents/MacOS/Brave Browser',
];

const WIN_BROWSERS = [
  'Google\\Chrome\\Application\\chrome.exe',
  'Yandex\\YandexBrowser\\Application\\browser.exe',
  'Microsoft\\Edge\\Application\\msedge.exe',
  'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  'Chromium\\Application\\chrome.exe',
];

const LINUX_BROWSERS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'yandex-browser', 'microsoft-edge', 'brave-browser'];

/** Path to an installed Chromium-based browser that can be driven over the DevTools protocol. */
export function findChromium(): string | undefined {
  let candidates: string[];
  if (process.platform === 'darwin') {
    const roots = ['/Applications', path.join(process.env.HOME ?? '', 'Applications')];
    candidates = roots.flatMap((r) => MAC_BROWSERS.map((b) => path.join(r, b)));
  } else if (process.platform === 'win32') {
    const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']].filter((r): r is string => !!r);
    candidates = roots.flatMap((r) => WIN_BROWSERS.map((b) => path.join(r, b)));
  } else {
    const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    candidates = LINUX_BROWSERS.flatMap((b) => dirs.map((d) => path.join(d, b)));
  }
  return candidates.find((c) => fs.existsSync(c));
}

export interface CaptureOptions {
  browserPath: string;
  /** Dedicated browser profile, so the Yandex login persists between runs. */
  profileDir: string;
  startUrl: string;
  /** URL pattern for Fetch interception, e.g. `https://music.yandex.ru/oauth*`. */
  interceptPattern: string;
  /** HTML shown to the user in place of the intercepted page. */
  doneHtml: string;
  signal: AbortSignal;
}

/**
 * Opens the browser at `startUrl` and waits for a navigation matching `interceptPattern`.
 * Resolves with that navigation's URL without letting the page load, or with `undefined`
 * if the user closes the browser or cancels sign-in.
 * The browser is driven over the DevTools protocol through a pipe (`--remote-debugging-pipe`).
 */
export function captureNavigation(opts: CaptureOptions): Promise<string | undefined> {
  fs.mkdirSync(opts.profileDir, { recursive: true });
  const proc = spawn(
    opts.browserPath,
    [
      '--remote-debugging-pipe',
      `--user-data-dir=${opts.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const toBrowser = proc.stdio[3] as Writable;
  const fromBrowser = proc.stdio[4] as Readable;

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => {
    const id = nextId++;
    toBrowser.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };

  return new Promise<string | undefined>((resolve, reject) => {
    let settled = false;
    let attached = false;
    const finish = (value: string | undefined, error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      opts.signal.removeEventListener('abort', onAbort);
      // Give the browser a moment to show the "done" page, then close it.
      setTimeout(() => {
        send('Browser.close').catch(() => undefined);
        setTimeout(() => proc.kill(), 2000);
      }, value ? 1500 : 0);
      error ? reject(error) : resolve(value);
    };
    const onAbort = () => finish(undefined);
    opts.signal.addEventListener('abort', onAbort);

    proc.on('error', (e) => finish(undefined, new Error(`Couldn't start the browser: ${e.message}`)));
    proc.on('exit', () => {
      for (const p of pending.values()) {
        p.reject(new Error('The browser was closed'));
      }
      pending.clear();
      finish(undefined);
    });
    toBrowser.on('error', () => undefined);

    const attach = async (targetId: string) => {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Fetch.enable', { patterns: [{ urlPattern: opts.interceptPattern, requestStage: 'Request' }] }, sessionId);
      await send('Page.navigate', { url: opts.startUrl }, sessionId);
    };

    const onMessage = (msg: any) => {
      if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? p?.reject(new Error(msg.error.message)) : p?.resolve(msg.result);
        return;
      }
      if (msg.method === 'Target.targetCreated' && msg.params.targetInfo.type === 'page' && !attached) {
        attached = true;
        attach(msg.params.targetInfo.targetId).catch((e) => finish(undefined, e));
      } else if (msg.method === 'Fetch.requestPaused') {
        send(
          'Fetch.fulfillRequest',
          {
            requestId: msg.params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from(opts.doneHtml).toString('base64'),
          },
          msg.sessionId,
        ).catch(() => undefined);
        finish(msg.params.request.url);
      }
    };

    let buffer = '';
    fromBrowser.setEncoding('utf8');
    fromBrowser.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\0')) >= 0) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          onMessage(JSON.parse(raw));
        } catch {
          // Skip protocol messages we can't parse.
        }
      }
    });

    send('Target.setDiscoverTargets', { discover: true }).catch((e) => finish(undefined, e));
  });
}
