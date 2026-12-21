export const SITE = 'https://freegg.app';
export const API = SITE + '/v1';
export const MODEL = 'gpt-6.1-sol';
export const MODEL_SPEC = {
  id: MODEL,
  name: 'GPT-6.1 Sol',
  api: { id: MODEL, url: API, npm: '@ai-sdk/openai' },
  limit: { context: 1050000, output: 128000 },
  reasoning: true,
  capabilities: {
    reasoning: true,
    temperature: false,
    attachment: true,
    toolcall: true,
    input: { text: true, image: true, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  },
  variants: {
    low: { reasoningEffort: 'low' },
    medium: { reasoningEffort: 'medium' },
    high: { reasoningEffort: 'high' },
  },
};
export const QUOTA_PER_USD = 500000;
export class ServiceError extends Error {
  constructor(message, status = 0, code = '') { super(message); this.status = status; this.code = code; }
}
export const cleanKey = value => typeof value === 'string' && /^[!-~]{1,4096}$/.test(value) && !/[<>*]/.test(value);
export function timeout(signal, ms = 10000) {
  const local = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([local, signal]) : local;
}
export async function json(path, { headers, method = 'GET', signal } = {}) {
  const res = await fetch(SITE + path, { method, headers: { accept: 'application/json', ...headers }, redirect: 'error', signal: timeout(signal) });
  const reader = res.body?.getReader();
  if (!reader) throw new ServiceError('FreeGG 返回了空响应', res.status);
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 512 * 1024) { await reader.cancel(); throw new ServiceError('FreeGG 响应过大'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ServiceError('FreeGG 返回了无效响应', res.status); }
  if (!res.ok || data?.success === false) {
    const code = ['AUTH_UNAUTHORIZED','AUTH_SESSION_REVOKED'].includes(data?.code) ? data.code : '';
    throw new ServiceError('FreeGG 请求失败（HTTP ' + res.status + '）', res.status, code);
  }
  return { data, headers: res.headers };
}
export async function catalog(key, signal) {
  if (!cleanKey(key)) throw new ServiceError('请填写完整的 FreeGG 模型 API Key');
  const { data } = await json('/v1/models', { headers: { Authorization: 'Bearer ' + key }, signal });
  if (!Array.isArray(data?.data)) throw new ServiceError('无法读取 FreeGG 模型列表');
  return data.data.some(row => row?.id === MODEL) ? { [MODEL]: MODEL_SPEC } : {};
}
export function inference(key) {
  return { baseURL: API, apiKey: key, async fetch(input, init) {
    const req = new Request(input, init);
    if (req.url !== API + '/responses' || req.method !== 'POST' || !cleanKey(key)) {
      throw new ServiceError('FreeGG 仅支持向 /v1/responses 提交模型请求');
    }
    let body;
    try { body = await req.text(); } catch { throw new ServiceError('无法读取 Responses 请求'); }
    let model;
    try { model = JSON.parse(body)?.model; } catch { throw new ServiceError('Responses 请求必须是 JSON'); }
    if (model !== MODEL) throw new ServiceError('FreeGG 仅提供 GPT-6.1 Sol');
    return fetch(API + '/responses', { method: 'POST', headers: { authorization: 'Bearer ' + key,
      'content-type': 'application/json', accept: req.headers.get('accept') || 'text/event-stream' },
      body, signal: req.signal, redirect: 'error' });
  } };
}
