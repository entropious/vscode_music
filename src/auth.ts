import * as vscode from 'vscode';
import { CALLBACK, authorization, captureNavigation, exchangeCode, findChromium, parseCode } from './browserAuth';

const TOKEN_KEY = 'yandexMusic.token';

const DONE_HTML = `<!doctype html><meta charset="utf-8"><title>Yandex Music</title>
<body style="font:16px system-ui;display:grid;place-items:center;height:90vh">You're signed in. You can return to VS Code.</body>`;

export class Auth {
  private readonly changed = new vscode.EventEmitter<string | undefined>();
  readonly onDidChange = this.changed.event;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly storageDir: string,
  ) {}

  getToken(): Thenable<string | undefined> {
    return this.secrets.get(TOKEN_KEY);
  }

  async setToken(token: string | undefined): Promise<void> {
    if (token) {
      await this.secrets.store(TOKEN_KEY, token.trim());
    } else {
      await this.secrets.delete(TOKEN_KEY);
    }
    this.changed.fire(token);
  }

  /**
   * Browser sign-in: the user authorizes on oauth.yandex.ru, the code is intercepted
   * on the redirect and exchanged for a token using PKCE.
   */
  async signInWithBrowser(oauthBase: string): Promise<string | undefined> {
    const { url, verifier } = authorization(oauthBase);
    const redirect = await this.obtainRedirect(url);
    if (!redirect) {
      return undefined;
    }
    const token = await exchangeCode(oauthBase, redirect, verifier);
    await this.setToken(token);
    return token;
  }

  /** The URL Yandex redirected to after sign-in, or a code the user entered by hand. */
  private async obtainRedirect(authorizeUrl: string): Promise<string | undefined> {
    const browserPath = findChromium();
    if (browserPath) {
      return vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Sign in to Yandex in the browser window that just opened…', cancellable: true },
        (_p, cancel) => {
          const abort = new AbortController();
          cancel.onCancellationRequested(() => abort.abort());
          return captureNavigation({
            browserPath,
            profileDir: `${this.storageDir}/browser-profile`,
            startUrl: authorizeUrl,
            interceptPattern: `${CALLBACK}*`,
            doneHtml: DONE_HTML,
            signal: abort.signal,
          });
        },
      );
    }

    // Without a Chromium browser, music.yandex.ru/oauth navigates away from the URL with the code
    // before we can catch it, but the URL still ends up in the browser history.
    await vscode.env.openExternal(vscode.Uri.parse(authorizeUrl, true));
    return vscode.window.showInputBox({
      prompt: 'After signing in, find the music.yandex.ru/oauth?code=… link in your browser history and paste the link or just the code here',
      placeHolder: 'https://music.yandex.ru/oauth?code=…',
      ignoreFocusOut: true,
      validateInput: (v) => (!v || parseCode(v) ? undefined : 'This link has no code parameter'),
    });
  }
}
