import { randomUUID } from 'node:crypto';
import { SITE, json, ServiceError } from './api.mjs';
import { allowance, dayOf } from './billing.mjs';

const reauth = '请使用 FreeGG 网站登录重新授权';
const uncertain = '上次会话刷新结果未确认，请使用新的 FreeGG 网站登录';
const uidOf = value => /^[1-9][0-9]*$/.test(String(value ?? '')) ? String(value) : '';
const visible = value => typeof value === 'string' && /^[!-~]{1,16384}$/.test(value);
const cookieOK = value => visible(value) && !/[,;"\\]/.test(value);
const isRejected = error => error instanceof ServiceError && error.status === 401 &&
  ['AUTH_UNAUTHORIZED', 'AUTH_SESSION_REVOKED'].includes(error.code);

function accessExpiry(data, started, hard) {
  const times = [];
  for (const field of ['access_expires_at','access_token_expires_at','expires_at','expires_in']) {
    if (data[field] === undefined) continue;
    if (!(Number.isFinite(data[field]) && data[field] > 0)) return 0;
    times.push(field === 'expires_in' ? started + data[field] : data[field]);
  }
  const parts = data.access_token.split('.');
  if (parts.length === 3) {
    try {
      const { exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      if (!Number.isFinite(exp) || exp <= 0) return 0;
      times.push(exp);
    } catch { return 0; }
  }
  return times.length ? Math.min(hard, started + 900, ...times) : 0;
}

async function exchange(previous, signal) {
  const { cookie, uid } = previous;
  if (!cookieOK(cookie)) throw new ServiceError(reauth);
  const headers = { Cookie: 'new_api_refresh=' + cookie + '; new_api_has_session=1', Origin: SITE, Referer: SITE + '/' };
  const sid = cookie.split('.')[0];
  if (cookie.includes('.')) headers['X-Auth-Session'] = sid;
  const started = Math.floor(Date.now() / 1000);
  const reply = await json('/api/user/auth/refresh', { method: 'POST', headers, signal });
  const data = reply.data.data;
  const userId = uidOf(data?.user?.id);
  const values = (reply.headers.getSetCookie?.() ?? []).map(s => s.split(';', 1)[0].trim())
    .filter(s => s.startsWith('new_api_refresh=')).map(s => s.slice('new_api_refresh='.length));
  const next = values[0];
  if (reply.data.success !== true || !userId || (uid && userId !== uid) || !visible(data.access_token) ||
      values.length !== 1 || !cookieOK(next) || cookie === next || (cookie.includes('.') && next.split('.')[0] !== sid) ||
      !Number.isSafeInteger(data.session?.expires_at)) throw new ServiceError(uncertain);
  const hard = Math.min(previous.hard ?? Infinity, data.session.expires_at);
  const exp = accessExpiry(data, started, hard);
  if (exp <= Date.now() / 1000) throw new ServiceError(uncertain);
  return { phase: 'candidate', uid: userId, cookie: next, access: data.access_token, exp, hard };
}

export async function panelGet(session, path, signal) {
  const target = new URL(path, SITE);
  if (target.origin !== SITE || !['/api/user/self','/api/log/self','/api/log/self/stat'].includes(target.pathname))
    throw new ServiceError('未知的 FreeGG 账号接口');
  const { data } = await json(target.pathname + target.search, {
    headers: { Authorization: 'Bearer ' + session.access, 'New-Api-User': session.uid }, signal,
  });
  if (data?.success !== true || !data.data || typeof data.data !== 'object' || Array.isArray(data.data))
    throw new ServiceError('FreeGG 账号接口数据不完整');
  if (target.pathname === '/api/user/self' && uidOf(data.data.id) !== session.uid)
    throw new ServiceError('FreeGG 网站账号身份不匹配');
  return data.data;
}

export async function firstSession(cookie, signal) {
  const candidate = await exchange({ cookie }, signal);
  const user = await panelGet(candidate, '/api/user/self', signal);
  const label = [user.display_name, user.username, user.email]
    .find(v => typeof v === 'string' && v.trim() && !/^[0-9]+$/.test(v.trim()))?.trim() || ('FreeGG #' + candidate.uid);
  return { ...candidate, phase: 'ready', label };
}

// getAuth re-reads the host account. When Magpie provides client.auth.lock,
// rotation runs under the host's cross-process account lock as well.
export function accounts(client) {
  const queues = new Map();
  async function run(getAuth, claim, signal) {
    const before = await getAuth();
    if (!before?.panel) throw new ServiceError('请使用「API Key + 网站登录」启用钱包和每日额度');
    const uid = before.panel.uid;
    const prior = queues.get(uid) ?? Promise.resolve();
    const execute = async readCurrent => {
      let auth = await readCurrent();
      if (!auth?.panel || auth.panel.uid !== uid) throw new ServiceError('FreeGG 账号已更改');
      let session = auth.panel;
      let rotated = false;
      async function save(next) {
        if (typeof client?.auth?.set !== 'function') throw new ServiceError('当前宿主不支持安全保存 FreeGG 会话');
        const replacement = { ...auth, panel: next };
        await client.auth.set({ path: { id: 'freegg' }, body: replacement });
        auth = replacement;
        session = next;
      }
      async function rotate() {
        if (rotated || session.phase !== 'ready') throw new ServiceError(uncertain);
        signal?.throwIfAborted();
        const old = session;
        // A crash or a lost response must not leave a reusable old cookie.
        // Distinct writers must never propose identical pending records.
        await save({ phase: 'pending', uid, hard: old.hard, attempt: randomUUID() });
        rotated = true;
        let next;
        try { next = await exchange(old, signal); }
        catch (e) {
          if (isRejected(e)) {
            await save({ phase: 'expired', uid });
            throw new ServiceError(reauth);
          }
          throw new ServiceError(uncertain);
        }
        await save(next);
      }
      if (session.phase === 'pending') throw new ServiceError(uncertain);
      if (session.phase === 'expired' || Date.now() / 1000 >= session.hard) throw new ServiceError(reauth);
      if (!['candidate','ready'].includes(session.phase)) throw new ServiceError(reauth);
      async function readSelf() {
        const user = await panelGet(session, '/api/user/self', signal);
        if (session.phase === 'candidate') await save({ ...session, phase: 'ready' });
        return user;
      }
      // A saved successor is verified using GET even after a process restart.
      if (session.phase === 'candidate' && Date.now() / 1000 >= session.exp) throw new ServiceError(reauth);
      if (session.phase === 'ready' && Date.now() / 1000 + 60 >= session.exp) await rotate();
      let user;
      try { user = await readSelf(); }
      catch (e) {
        if (rotated || session.phase !== 'ready' || !(e instanceof ServiceError && e.status === 401)) throw e;
        await rotate();
        user = await readSelf();
      }
      const day = dayOf(Date.now());
      const read = (path, customSignal) => panelGet(session, path, customSignal ?? signal);
      let state = await allowance(user, day, read, false);
      let claimedHere = false;
      if (claim && !rotated && state.kind === 'available') {
        const requestedAt = Math.floor(Date.now() / 1000);
        await rotate();
        user = await readSelf();
        state = await allowance(user, day, read, true);
        claimedHere = state.kind === 'claimed' && state.receivedAt >= requestedAt;
      }
      if (dayOf(Date.now()).start !== day.start) throw new ServiceError('北京时间已跨日，请重新查询当天记录');
      return { user, read, day, state, claimedHere };
    };
    const task = prior.catch(() => {}).then(async () => {
      if (typeof client?.auth?.lock === 'function') {
        let locked = false;
        const result = await client.auth.lock({ path: { id: 'freegg' } }, async stored => {
          locked = true;
          return execute(async () => stored ?? await getAuth());
        });
        if (locked) return result;
      }
      return execute(getAuth);
    });
    queues.set(uid, task);
    try { return await task; } finally { if (queues.get(uid) === task) queues.delete(uid); }
  }
  return { run };
}
