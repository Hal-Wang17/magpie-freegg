import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { SITE, ServiceError, timeout } from './api.mjs';

const refreshURL = SITE + '/api/user/auth/refresh';
const domain = new URL(SITE).hostname;
const exec = promisify(execFile);
const httpsChoice = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice';
const supportedWindowsBrowsers = new Set(['chrome.exe', 'msedge.exe', 'chromium.exe']);

async function queryRegistry(...args) {
  const { stdout } = await exec('reg.exe', ['query', ...args], { windowsHide: true, timeout: 3000, maxBuffer: 8192 });
  return stdout;
}

export async function windowsDefaultBrowser(query = queryRegistry) {
  const choice = await query(httpsChoice, '/v', 'ProgId');
  const progId = /^\s*ProgId[ \t]+REG_SZ[ \t]+([a-z0-9_.-]+)[ \t]*$/im.exec(choice)?.[1];
  if (!progId) return undefined;

  const value = await query('HKCR\\' + progId + '\\shell\\open\\command', '/ve');
  const command = /^[^\r\n]+[ \t]+REG_SZ[ \t]+(.+)$/im.exec(value)?.[1];
  // Use only the executable. The registered flags can select a regular browser profile.
  const match = /^(?:"([a-z]:\\[^"]+\.exe)"|([a-z]:\\[^\s"]+\.exe))(?=\s|$)/i.exec(command ?? '');
  const executable = match?.[1] ?? match?.[2];
  return executable && supportedWindowsBrowsers.has(win32.basename(executable).toLowerCase()) ? executable : undefined;
}

export function loginCookie(cookies) {
  const matches = cookies.filter(cookie => (cookie.domain === domain || cookie.domain === '.' + domain) &&
    cookie.name === 'new_api_refresh' && cookie.secure && cookie.value);
  return matches.length === 1 ? matches[0].value : undefined;
}

// This login owns a temporary browser context. The provider cookie only ever
// belongs to this new login; the user's regular browser is not attached.
export async function signInBrowser(signal) {
  const { chromium } = await import('playwright-core');
  let browser;
  if (process.platform === 'win32') {
    const executablePath = await windowsDefaultBrowser().catch(() => undefined);
    signal?.throwIfAborted();
    if (!executablePath) throw new ServiceError('FreeGG 网站登录需要将 Chrome、Edge 或 Chromium 设为 Windows 的 HTTPS 默认浏览器');
    browser = await chromium.launch({ executablePath, headless: false, chromiumSandbox: true, timeout: 12000 });
  } else {
    for (const channel of ['msedge', 'chrome', 'chromium']) {
      signal?.throwIfAborted();
      try { browser = await chromium.launch({ channel, headless: false, timeout: 12000 }); break; } catch {}
    }
    if (!browser) throw new ServiceError('请在运行 Magpie 的电脑上安装 Chrome、Edge 或 Chromium，再打开 FreeGG 网站登录');
  }
  const close = () => browser.close().catch(() => {});
  const abort = () => { void close(); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const context = await browser.newContext({ serviceWorkers: 'block' });
    // A logged-in page can rotate the cookie on startup. Hold that request
    // until the temporary browser closes and the plugin owns the handoff.
    await context.route(url => url.origin + url.pathname === refreshURL, async route => {
      const request = route.request();
      if (request.method() === 'POST' && loginCookie(await context.cookies(refreshURL))) return;
      await route.continue();
    });
    const page = await context.newPage();
    await page.goto(SITE + '/sign-in', { waitUntil: 'domcontentloaded', timeout: 30000 });
    return { async finish(callbackSignal) {
      const stop = timeout(callbackSignal ?? signal, 300000);
      while (!stop.aborted && browser.isConnected() && context.pages().length) {
        if (context.pages().some(p => { try { return new URL(p.url()).origin === SITE; } catch { return false; } })) {
          const cookie = loginCookie(await context.cookies(refreshURL));
          if (cookie) return cookie;
        }
        await new Promise(resolve => setTimeout(resolve, 350));
      }
      throw new ServiceError('FreeGG 网站登录已取消或超时');
    }, async close() { signal?.removeEventListener('abort', abort); await close(); } };
  } catch (e) { signal?.removeEventListener('abort', abort); await close(); throw e; }
}
