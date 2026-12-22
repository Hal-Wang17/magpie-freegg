import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../src/index.mjs';
import { dayOf, dailySpend, wallet, allowance } from '../src/billing.mjs';
import { findWindowsChrome, loginCookie, resolveBrowserProxy, windowsDefaultBrowser } from '../src/browser.mjs';

const model = 'gpt-6.1-sol';
const endpoint = 'https://freegg.app/v1/responses';
const key = 'unit-test-model-key';
const now = Date.parse('2025-01-02T15:59:59Z');
const day = dayOf(now);

test('only the specified Responses model is exposed and an API key is verified', async t => {
  const hooks = await plugin();
  const config = {};
  await hooks.config(config);
  assert.deepEqual(Object.keys(config.provider.freegg.models), [model]);
  assert.equal(config.provider.freegg.models[model].api.npm, '@ai-sdk/openai');
  assert.equal(config.provider.freegg.models[model].limit.context, 1050000);
  assert.equal(config.provider.freegg.models[model].capabilities.input.image, true);
  let list = [{ id: 'other-model' }, { id: model }];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://freegg.app/v1/models');
    assert.equal(init.headers.Authorization, 'Bearer ' + key);
    return Response.json({ data: list });
  });
  const method = hooks.auth.methods.find(item => item.type === 'api');
  const result = await method.authorize({ apiKey: key });
  assert.deepEqual(result, { type: 'success', key });
  assert.deepEqual(Object.keys(await hooks.provider.models({}, { auth: result })), [model]);
  assert.equal((await hooks.auth.checkin(async () => result)).outcome, 'ineligible');
  assert.match((await hooks.auth.usage(async () => result)).error, /网站登录/);
  list = [{ id: 'other-model' }];
  assert.equal((await method.authorize({ apiKey: key })).type, 'failed');
  assert.deepEqual(await hooks.provider.models({}, { auth: result }), {});
});

for (const stream of [false, true]) {
  test('forward Responses fields and preserve the upstream response, stream=' + stream, async t => {
    const hooks = await plugin();
    const transport = await hooks.auth.loader(async () => ({ key }));
    const body = JSON.stringify({ model, stream, input: 'test', instructions: 'answer briefly', tools: [], store: false });
    const response = stream ? new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) : Response.json({ id: 'test-response' });
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url, endpoint);
      assert.equal(init.body, body);
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), 'Bearer ' + key);
      assert.equal(headers.get('cookie'), null);
      return response;
    });
    const result = await transport.fetch(endpoint, { method: 'POST', headers: { cookie: 'example' }, body });
    assert.equal(result, response);
    if (stream) assert.equal(await result.text(), 'data: [DONE]\n\n');
    else assert.equal((await result.json()).id, 'test-response');
  });
}

test('other destinations, protocols and models fail before sending credentials', async t => {
  const transport = await (await plugin()).auth.loader(async () => ({ key }));
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected request'); });
  for (const [url, id] of [['https://example.invalid/v1/responses', model],
    ['https://freegg.app/v1/chat/completions', model], [endpoint, 'other-model']]) {
    await assert.rejects(transport.fetch(url, { method: 'POST', body: JSON.stringify({ model: id }) }));
  }
  assert.equal(network.mock.callCount(), 0);
});

test('browser handoff recognizes host-only and domain cookies from the official site', () => {
  const cookie = { domain: 'freegg.app', name: 'new_api_refresh', secure: true, value: 'example' };
  assert.equal(loginCookie([cookie]), 'example');
  assert.equal(loginCookie([{ ...cookie, domain: '.freegg.app' }]), 'example');
  assert.equal(loginCookie([{ ...cookie, domain: 'xfreegg.app' }]), undefined);
  assert.equal(loginCookie([{ ...cookie, secure: false }]), undefined);
  assert.equal(loginCookie([cookie, cookie]), undefined);
});

test('Windows login prefers installed Chrome executable', () => {
  const expected = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(findWindowsChrome({ PROGRAMFILES: 'C:\\Program Files' }, p => p === expected), expected);
});

test('Windows login uses the associated browser executable and discards profile flags', async () => {
  const executable = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const queries = [];
  const query = async (...args) => {
    queries.push(args);
    return args[1] === '/v' ? '    ProgId    REG_SZ    ChromeHTML\r\n'
      : '    (Default)    REG_SZ    "' + executable + '" --user-data-dir=C:\\RegularProfile "%1"\r\n';
  };
  assert.equal(await windowsDefaultBrowser(query), executable);
  assert.match(queries[0][0], /https\\UserChoice$/);
  assert.deepEqual(queries[1], ['HKCR\\ChromeHTML\\shell\\open\\command', '/ve']);
});

test('Windows login does not substitute another browser for an unsupported default', async () => {
  const query = async (_path, flag) => flag === '/v' ? 'ProgId    REG_SZ    FirefoxURL'
    : '(Default)    REG_SZ    "C:\\Program Files\\Mozilla Firefox\\firefox.exe" "%1"';
  assert.equal(await windowsDefaultBrowser(query), undefined);
  assert.equal(await windowsDefaultBrowser(async () => 'invalid association'), undefined);
});

test('daily windows use Beijing midnight and the ChatflowsAI balance format', async () => {
  assert.equal(day.date, '2025-01-02');
  assert.equal(day.resetsAt, now + 1000);
  assert.equal(dayOf(now + 1000).date, '2025-01-03');
  const usage = await dailySpend(async path => {
    const url = new URL(path, 'https://freegg.app');
    assert.equal(url.searchParams.get('start_timestamp'), String(day.start));
    assert.equal(url.searchParams.get('end_timestamp'), String(day.end));
    if (url.pathname.endsWith('/stat')) return { quota: 125000 };
    const p = Number(url.searchParams.get('p'));
    const row = { type: 2, user_id: 3, created_at: day.start, prompt_tokens: 7, completion_tokens: 3 };
    return { page: p, page_size: 2, total: 3, items: p === 1 ? [row, row] : [row] };
  }, day, 3);
  const result = wallet({ quota: 1000000, used_quota: 500000 }, day, { kind: 'claimed' }, usage);
  assert.equal(result.plan, '钱包余额');
  assert.equal(result.balance, '2.00 USD');
  assert.deepEqual(result.windows.map(w => w.name), ['账户额度', '今日消费', '每日签到']);
  assert.equal(result.windows[0].limit, 3);
  assert.equal(result.windows[1].display, '0.2500 USD · 3 次请求 · 30 tokens');
  assert.equal(result.windows[2].display, '本轮已签到');
  assert.equal(result.windows[2].resetsAt, day.resetsAt);
});

test('missing statistics stay unknown, while a complete empty day shows zero', async () => {
  const failed = async () => { throw new Error('unavailable'); };
  assert.equal(await dailySpend(failed, day, 3), '金额未知 · 请求数未知 · tokens 未知');
  const read = async path => path.includes('/stat?') ? { quota: 0 } : { page: 1, page_size: 50, total: 0, items: [] };
  assert.equal(await dailySpend(read, day, 3), '0.0000 USD · 0 次请求 · 0 tokens');
  const partial = async path => path.includes('/stat?') ? { quota: 0 } : { page: 1, page_size: 1, total: 2, items: [{}] };
  assert.equal(await dailySpend(partial, day, 3), '0.0000 USD · 2 次请求 · tokens 未知');
  const otherAccount = async () => ({ items: [{ type: 1, user_id: 4, created_at: day.end, content: 'Daily allowance $9' }] });
  assert.equal((await allowance({ id: 3 }, day, otherAccount, true)).kind, 'unknown');
});

test('Magpie host direct mode passes --no-proxy-server and proxy mode forwards proxy settings', async () => {
  const magpieGlobals = { [Symbol.for('magpie.spawnedBy')]: () => 'freegg' };

  const direct = await resolveBrowserProxy('https://freegg.app/sign-in', {
    env: { MAGPIE_HTTPS_PROXY: 'http://127.0.0.1:7897' },
    globals: magpieGlobals,
    probe: async () => ({ https: '', http: '', all: '', no: '' }),
  });
  assert.deepEqual(direct, { mode: 'direct', launchOptions: { args: ['--no-proxy-server'] } });

  const proxied = await resolveBrowserProxy('https://freegg.app/sign-in', {
    env: { MAGPIE_HTTPS_PROXY: 'http://127.0.0.1:7897' },
    globals: magpieGlobals,
    probe: async () => ({
      https: 'http://user:secret@127.0.0.1:17896',
      http: 'http://user:secret@127.0.0.1:17896',
      all: '',
      no: 'localhost,127.0.0.1,::1',
    }),
  });
  assert.deepEqual(proxied, {
    mode: 'proxy',
    launchOptions: {
      proxy: {
        server: 'http://127.0.0.1:17896',
        username: 'user',
        password: 'secret',
        bypass: 'localhost,127.0.0.1,[::1]',
      },
    },
  });

  const standalone = await resolveBrowserProxy('https://freegg.app/sign-in', {
    env: {},
    globals: {},
    probe: async () => { throw new Error('should not probe outside Magpie'); },
  });
  assert.deepEqual(standalone, { mode: 'system', launchOptions: {} });
});
