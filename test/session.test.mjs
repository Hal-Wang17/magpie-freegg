import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import plugin from '../src/index.mjs';
import { firstSession } from '../src/account.mjs';
import { dayOf } from '../src/billing.mjs';

const fixed = Date.parse('2025-01-02T15:59:59Z');
const seconds = fixed / 1000;
const today = dayOf(fixed);

async function fixture(t, options = {}) {
  let clock = fixed;
  t.mock.method(Date, 'now', () => clock);
  const state = { posts: 0, gets: 0, date: options.date ?? '2025-01-01', entries: [],
    phases: [], auth: { type: 'api', key: 'test-model-key', panel: {
      uid: '17', phase: 'ready', cookie: 'test-session.initial', access: 'test-access',
      exp: options.exp ?? seconds + 800, hard: options.hard ?? seconds + 86400,
    } } };
  const client = { auth: { async set({ path, body }) {
    assert.equal(path.id, 'freegg');
    state.phases.push(body.panel.phase);
    state.auth = structuredClone(body);
  } } };
  const hooks = await plugin({ client });
  const get = async () => structuredClone(state.auth);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://freegg.app');
    const headers = new Headers(init.headers);
    const success = data => Response.json({ success: true, data });
    if (url.pathname === '/api/user/auth/refresh') {
      assert.equal(init.method, 'POST');
      assert.equal(headers.get('cookie'), 'new_api_refresh=test-session.initial; new_api_has_session=1');
      assert.equal(headers.get('x-auth-session'), 'test-session');
      state.posts++;
      if (options.lost) throw new TypeError('simulated response loss');
      if (options.revoked) return Response.json({ success: false, code: 'AUTH_SESSION_REVOKED' }, { status: 401 });
      if (options.advance) clock = today.resetsAt;
      state.date = today.date;
      if (!options.lag) state.entries = [{ user_id: 17, type: 1, created_at: seconds - (options.age ?? 0), content: 'Daily allowance ＄3.75' }];
      return Response.json({ success: true, data: { user: { id: options.wrongUid ? 29 : 17 }, access_token: 'test-next-access',
        expires_in: 720, session: { expires_at: seconds + 604800 } } },
      { headers: { 'set-cookie': 'new_api_refresh=test-session.successor; Path=/; Secure; HttpOnly' } });
    }
    assert.equal(init.method, 'GET');
    assert.equal(headers.get('new-api-user'), '17');
    assert.equal(headers.get('cookie'), null);
    if (url.pathname === '/api/user/self') {
      state.gets++;
      if (options.unavailableAfterRefresh && state.posts) throw new TypeError('simulated outage');
      return success({ id: 17, quota: 2000000, used_quota: 0, setting: JSON.stringify({ allowance_date: state.date }) });
    }
    if (url.pathname.endsWith('/stat')) return success({ quota: 0 });
    assert.equal(url.pathname, '/api/log/self');
    if (url.searchParams.get('type') === '1') {
      if (options.missingLog) throw new TypeError('unavailable');
      return success({ items: state.entries });
    }
    return success({ page: 1, page_size: 50, total: 0, items: [] });
  });
  return { state, check: () => hooks.auth.checkin(get), usage: () => hooks.auth.usage(get) };
}

test('two concurrent check-ins make one refresh and one reward', async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.check(), f.check()]);
  assert.equal(a.outcome, 'claimed');
  assert.equal(a.credit, 3.75);
  assert.equal(a.until, today.resetsAt);
  assert.deepEqual(b, { outcome: 'done', message: '本轮已签到', until: today.resetsAt });
  assert.equal(f.state.posts, 1);
  assert.deepEqual(f.state.phases, ['pending', 'candidate', 'ready']);
  assert.equal(f.state.auth.panel.cookie, 'test-session.successor');
  assert.equal(f.state.auth.panel.hard, seconds + 86400);
});

for (const firstRevoked of [false, true]) {
  test(firstRevoked ? 'a revoked session does not stop another account from claiming' :
    'two FreeGG accounts keep separate rewards and rotated sessions', async t => {
    t.mock.method(Date, 'now', () => fixed);
    const scope = new AsyncLocalStorage();
    const accounts = new Map(['17', '29'].map(uid => [uid, {
      posts: 0, date: '2025-01-01', phases: [], secret: {
        type: 'api', key: 'fixture-key-' + uid, uid, panel: {
          uid, phase: 'ready', cookie: 'fixture-' + uid + '.first', access: 'fixture-access-' + uid,
          exp: seconds + 800, hard: seconds + 86400,
        },
      },
    }]));
    const hooks = await plugin({ client: { auth: { async set({ path, body }) {
      const uid = scope.getStore();
      const account = accounts.get(uid);
      assert.equal(path.id, 'freegg');
      assert.equal(body.panel.uid, uid);
      assert.equal(body.key, account.secret.key);
      account.phases.push(body.panel.phase);
      account.secret = structuredClone(body);
    } } } });

    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const uid = scope.getStore();
      const account = accounts.get(uid);
      const url = new URL(input);
      const headers = new Headers(init.headers);
      const success = data => Response.json({ success: true, data });
      assert.equal(url.origin, 'https://freegg.app');
      if (url.pathname === '/api/user/auth/refresh') {
        assert.equal(init.method, 'POST');
        assert.equal(headers.get('cookie'), 'new_api_refresh=fixture-' + uid + '.first; new_api_has_session=1');
        account.posts++;
        if (firstRevoked && uid === '17') return Response.json({ code: 'AUTH_SESSION_REVOKED' }, { status: 401 });
        account.date = today.date;
        return Response.json({ success: true, data: { user: { id: Number(uid) },
          access_token: 'fixture-successor-' + uid, expires_in: 720, session: { expires_at: seconds + 86400 } } },
        { headers: { 'set-cookie': 'new_api_refresh=fixture-' + uid + '.next; Path=/; Secure; HttpOnly' } });
      }
      assert.equal(init.method, 'GET');
      assert.equal(headers.get('new-api-user'), uid);
      assert.equal(headers.get('authorization'), 'Bearer ' + (account.posts ? 'fixture-successor-' : 'fixture-access-') + uid);
      if (url.pathname === '/api/user/self') {
        return success({ id: Number(uid), setting: { allowance_date: account.date } });
      }
      assert.equal(url.pathname, '/api/log/self');
      return success({ items: account.posts ? [{ user_id: Number(uid), type: 1, created_at: seconds,
        content: 'Daily allowance $' + uid }] : [] });
    });

    const check = uid => scope.run(uid, () => hooks.auth.checkin(async () => structuredClone(accounts.get(uid).secret)));
    const [first, second] = await Promise.all([check('17'), check('29')]);
    assert.equal(second.outcome, 'claimed');
    assert.equal(second.credit, 29);
    if (firstRevoked) {
      assert.equal(first.outcome, 'failed');
      assert.match(first.message, /重新授权/);
      assert.deepEqual(accounts.get('17').phases, ['pending', 'expired']);
    } else {
      assert.equal(first.outcome, 'claimed');
      assert.equal(first.credit, 17);
      assert.equal(accounts.get('17').secret.panel.cookie, 'fixture-17.next');
    }
    assert.deepEqual(accounts.get('29').phases, ['pending', 'candidate', 'ready']);
    assert.equal(accounts.get('29').secret.panel.cookie, 'fixture-29.next');
    assert.equal((await check('29')).outcome, 'done');
    assert.equal(accounts.get('17').posts, 1);
    assert.equal(accounts.get('29').posts, 1);
  });
}

test('usage uses GET with a valid session; an already credited day does not rotate', async t => {
  const f = await fixture(t);
  assert.equal((await f.usage()).windows[2].display, '本轮待领取');
  f.state.date = today.date;
  assert.equal((await f.check()).outcome, 'done');
  assert.equal(f.state.posts, 0);
});

test('a required renewal with no pre-claim observation does not report a reward', async t => {
  const f = await fixture(t, { exp: seconds });
  const result = await f.check();
  assert.equal(f.state.posts, 1);
  assert.equal(result.outcome, 'done');
  assert.equal(result.credit, undefined);
});

for (const options of [{ lag: true }, { age: 40 }]) {
  test('only a new, attributable bill earns credit: ' + JSON.stringify(options), async t => {
    const f = await fixture(t, options);
    assert.equal((await f.check()).outcome, 'done');
    assert.equal(f.state.posts, 1);
  });
}

test('failure to observe the previous day does not trigger a refresh', async t => {
  const f = await fixture(t, { missingLog: true });
  assert.equal((await f.check()).outcome, 'failed');
  assert.equal(f.state.posts, 0);
});

test('lost refresh response cannot cause a replay, including after restart', async t => {
  const f = await fixture(t, { lost: true });
  assert.equal((await f.check()).outcome, 'failed');
  assert.equal(f.state.auth.panel.phase, 'pending');
  assert.equal(f.state.auth.panel.cookie, undefined);
  const afterRestart = await plugin();
  const again = await afterRestart.auth.checkin(async () => f.state.auth);
  assert.equal(again.outcome, 'failed');
  assert.match(again.message, /未确认/);
  assert.equal(f.state.posts, 1);
});

test('a stored successor is verified by GET on recovery', async t => {
  const options = { unavailableAfterRefresh: true };
  const f = await fixture(t, options);
  assert.equal((await f.check()).outcome, 'failed');
  assert.equal(f.state.auth.panel.phase, 'candidate');
  options.unavailableAfterRefresh = false;
  assert.equal((await f.check()).outcome, 'done');
  assert.equal(f.state.auth.panel.phase, 'ready');
  assert.equal(f.state.posts, 1);
});

test('account mismatch does not commit the successor', async t => {
  const f = await fixture(t, { wrongUid: true });
  assert.equal((await f.check()).outcome, 'failed');
  assert.equal(f.state.auth.panel.phase, 'pending');
  assert.equal(f.state.auth.panel.access, undefined);
});

test('first website login verifies the identity before returning the panel account', async t => {
  const f = await fixture(t);
  const session = await firstSession('test-session.initial');
  assert.equal(session.uid, '17');
  assert.equal(session.cookie, 'test-session.successor');
  assert.equal(session.phase, 'ready');
  assert.equal(session.label, 'FreeGG #17');
  assert.equal(f.state.gets, 1);
});

test('Magpie account deduplication and lock hook preserve website session state', async t => {
  const f = await fixture(t);
  let locked = 0;
  const hooks = await plugin({ client: { auth: {
    async lock({ path }, fn) {
      assert.equal(path.id, 'freegg');
      locked++;
      return fn(structuredClone(f.state.auth));
    },
    async set({ path, body }) {
      assert.equal(path.id, 'freegg');
      f.state.auth = structuredClone(body);
    },
  } } });
  assert.equal(hooks.auth.same({ uid: '17' }, { panel: { uid: '17' } }), true);
  assert.equal(hooks.auth.same({ uid: '17' }, { uid: '29' }), false);
  assert.equal(hooks.auth.same({ uid: '17' }, { type: 'api', key: 'only-key' }), false);
  assert.equal(hooks.auth.same({ type: 'api', key: 'a' }, { type: 'api', key: 'b' }), undefined);
  const res = await hooks.auth.checkin(async () => structuredClone(f.state.auth));
  assert.equal(res.outcome, 'claimed');
  assert.equal(res.credit, 3.75);
  assert.equal(locked, 1);
});

test('explicit revocation requests a new website login without dropping model credentials', async t => {
  const f = await fixture(t, { revoked: true });
  assert.match((await f.check()).message, /重新授权/);
  assert.equal(f.state.auth.key, 'test-model-key');
  assert.equal(f.state.auth.panel.phase, 'expired');
  assert.equal((await f.check()).outcome, 'failed');
  assert.equal(f.state.posts, 1);
});

test('hard expiry makes no network call', async t => {
  const f = await fixture(t, { hard: seconds });
  assert.equal((await f.check()).outcome, 'failed');
  assert.equal(f.state.gets + f.state.posts, 0);
});

test('a check-in crossing Beijing midnight cannot confirm the previous day', async t => {
  const f = await fixture(t, { advance: true });
  const result = await f.check();
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /跨日/);
  assert.equal(result.until, undefined);
});
