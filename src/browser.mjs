import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { SITE, ServiceError, timeout } from './api.mjs';

const refreshURL = SITE + '/api/user/auth/refresh';
const domain = new URL(SITE).hostname;
const exec = promisify(execFile);
const httpsChoice = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice';
const supportedWindowsBrowsers = new Set(['chrome.exe', 'msedge.exe', 'chromium.exe']);
const childProxyProbe = "process.stdout.write(JSON.stringify({https:process.env.HTTPS_PROXY||process.env.https_proxy||'',http:process.env.HTTP_PROXY||process.env.http_proxy||'',all:process.env.ALL_PROXY||process.env.all_proxy||'',no:process.env.NO_PROXY||process.env.no_proxy||''}))";

function readEnvVar(env, name) {
  if (!env) return '';
  const direct = env[name] ?? env[name.toLowerCase()];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const matched = Object.keys(env).find(key => key.toUpperCase() === name);
  const value = matched ? env[matched] : '';
  return typeof value === 'string' ? value.trim() : '';
}

export function isMagpieHost(env = process.env, globals = globalThis) {
  return Boolean(
    globals?.[Symbol.for('magpie.spawnedBy')] ||
    globals?.[Symbol.for('magpie.opens')] ||
    Object.keys(env ?? {}).some(key => key.toUpperCase().startsWith('MAGPIE_')),
  );
}

export async function probeChildProxyEnv(signal) {
  const { stdout } = await exec(process.execPath, ['-e', childProxyProbe], {
    windowsHide: true,
    timeout: 3000,
    maxBuffer: 16384,
    signal,
  });
  const parsed = JSON.parse(String(stdout ?? '{}').trim() || '{}');
  return {
    https: typeof parsed.https === 'string' ? parsed.https.trim() : '',
    http: typeof parsed.http === 'string' ? parsed.http.trim() : '',
    all: typeof parsed.all === 'string' ? parsed.all.trim() : '',
    no: typeof parsed.no === 'string' ? parsed.no.trim() : '',
  };
}

export function parseChromiumProxy(rawProxy) {
  const text = String(rawProxy ?? '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    return null;
  }
  const rawProtocol = parsed.protocol.toLowerCase();
  const protocol = rawProtocol === 'socks5h:' ? 'socks5:' : rawProtocol === 'socks4a:' ? 'socks4:' : rawProtocol;
  if (!['http:', 'https:', 'socks5:', 'socks4:'].includes(protocol) || !parsed.host) return null;
  return {
    server: `${protocol}//${parsed.host}`,
    username: parsed.username ? decodeURIComponent(parsed.username) : '',
    password: parsed.password ? decodeURIComponent(parsed.password) : '',
  };
}

export async function resolveBrowserProxy(
  url = SITE,
  { env = process.env, globals = globalThis, probe = probeChildProxyEnv, signal } = {},
) {
  let target;
  try { target = new URL(url); } catch { target = null; }
  const magpieHost = isMagpieHost(env, globals);
  let values = {
    https: readEnvVar(env, 'HTTPS_PROXY'),
    http: readEnvVar(env, 'HTTP_PROXY'),
    all: readEnvVar(env, 'ALL_PROXY'),
    no: readEnvVar(env, 'NO_PROXY'),
  };
  if (magpieHost && !values.https && !values.http && !values.all) {
    try {
      values = await probe(signal);
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
    }
  }

  const bypassRules = String(values.no ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => (item === '::1' ? '[::1]' : item));
  if (bypassRules.includes('*')) return { mode: 'direct', launchOptions: { args: ['--no-proxy-server'] } };

  const rawProxy = target?.protocol === 'http:'
    ? values.http || values.all || values.https
    : values.https || values.all || values.http;
  if (!rawProxy) {
    return magpieHost
      ? { mode: 'direct', launchOptions: { args: ['--no-proxy-server'] } }
      : { mode: 'system', launchOptions: {} };
  }

  const parsed = parseChromiumProxy(rawProxy);
  if (!parsed) {
    return magpieHost
      ? { mode: 'direct', launchOptions: { args: ['--no-proxy-server'] } }
      : { mode: 'system', launchOptions: {} };
  }
  const bypass = bypassRules.join(',');
  return {
    mode: 'proxy',
    launchOptions: {
      proxy: {
        server: parsed.server,
        ...(parsed.username ? { username: parsed.username } : {}),
        ...(parsed.password ? { password: parsed.password } : {}),
        ...(bypass ? { bypass } : {}),
      },
    },
  };
}

async function queryRegistry(...args) {
  const { stdout } = await exec('reg.exe', ['query', ...args], { windowsHide: true, timeout: 3000, maxBuffer: 8192 });
  return stdout;
}

export function findWindowsChrome(env = process.env, checkExists = existsSync) {
  const pf = env.PROGRAMFILES || env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['PROGRAMFILES(X86)'] || env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || '';
  const candidates = [
    win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ...(local ? [win32.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
  ];
  return candidates.find(candidate => candidate && checkExists(candidate));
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
  const [{ chromium }, resolvedProxy] = await Promise.all([
    import('playwright-core'),
    resolveBrowserProxy(SITE, { signal }),
  ]);
  let browser;
  if (process.platform === 'win32') {
    const executablePath = findWindowsChrome() || await windowsDefaultBrowser().catch(() => undefined);
    signal?.throwIfAborted();
    if (!executablePath) throw new ServiceError('FreeGG 网站登录需要安装 Chrome，或将 Chrome、Edge 或 Chromium 设为 Windows 的 HTTPS 默认浏览器');
    browser = await chromium.launch({
      executablePath,
      headless: false,
      chromiumSandbox: true,
      timeout: 12000,
      ...resolvedProxy.launchOptions,
    });
  } else {
    for (const channel of ['chrome', 'msedge', 'chromium']) {
      signal?.throwIfAborted();
      try {
        browser = await chromium.launch({
          channel,
          headless: false,
          timeout: 12000,
          ...resolvedProxy.launchOptions,
        });
        break;
      } catch {}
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
