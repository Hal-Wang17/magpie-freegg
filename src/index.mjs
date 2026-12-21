import manifest from '../package.json' with { type: 'json' };
import { API, MODEL, MODEL_SPEC, ServiceError, catalog, cleanKey, inference } from './api.mjs';
import { accounts, firstSession } from './account.mjs';
import { dailySpend, dayOf, wallet } from './billing.mjs';
import { signInBrowser } from './browser.mjs';

const keyOf = auth => auth?.key ?? auth?.access ?? '';
const keyPrompt = { type: 'password', key: 'apiKey', message: 'FreeGG 模型 API Key',
  validate: value => cleanKey(value?.trim()) ? undefined : '请填写完整的 FreeGG API Key' };
const websiteLoginInstructions = process.platform === 'win32'
  ? '将使用运行 Magpie 的电脑上设置的 HTTPS 默认浏览器（Chrome、Edge 或 Chromium）打开独立登录窗口。'
  : '将在运行 Magpie 的电脑上打开独立的 Chrome、Edge 或 Chromium 登录窗口。';
function message(error) {
  if (error instanceof ServiceError) return error.message;
  return 'FreeGG 请求未完成，请检查网络后重试';
}
async function checkedKey(values, signal) {
  const key = values?.apiKey?.trim();
  const models = await catalog(key, signal);
  if (!Object.hasOwn(models, MODEL)) throw new ServiceError('这个 FreeGG API Key 的模型列表中没有 GPT-6.1 Sol');
  return key;
}

export default async function FreeGGPlugin(input = {}) {
  const store = accounts(input.client);
  return {
    async config(config) {
      config.provider ??= {};
      config.provider.freegg = { ...config.provider.freegg, name: 'FreeGG', api: API, npm: '@ai-sdk/openai',
        models: { [MODEL]: MODEL_SPEC } };
    },
    auth: {
      provider: 'freegg',
      icon: manifest.magpie.icon,
      maxConcurrency: manifest.magpie.maxConcurrency,
      same(a, b) {
        const ua = a?.uid ?? a?.panel?.uid, ub = b?.uid ?? b?.panel?.uid;
        if (ua && ub) return String(ua) === String(ub);
        if (ua || ub) return false;
        return undefined;
      },
      methods: [
        // FreeGG opens and owns the temporary window. Tell Magpie opened: true so the host waits without opening an empty URL.
        { type: 'oauth', label: 'API Key + 网站登录（钱包和每日签到）', prompts: [keyPrompt],
          instructions: websiteLoginInstructions,
          async authorize(values, { signal } = {}) {
            let key, browser;
            try { key = await checkedKey(values, signal); }
            catch (e) { return { type: 'failed', error: message(e) }; }
            try { browser = await signInBrowser(signal); }
            catch (e) { return { type: 'failed', error: e instanceof ServiceError ? e.message : '无法打开 FreeGG 登录页，请确认运行 Magpie 的电脑可打开浏览器并访问 freegg.app' }; }
            return { url: '', opened: true, method: 'auto', instructions: '请在新打开的独立窗口登录 FreeGG，并完成网站验证。登录窗口会自动关闭。',
              async callback(_code, { signal: callbackSignal } = {}) {
                const stop = callbackSignal ?? signal;
                try {
                  let cookie;
                  try { cookie = await browser.finish(stop); } finally { await browser.close(); }
                  const { label, ...panel } = await firstSession(cookie, stop);
                  return { type: 'success', access: key, refresh: '', expires: 0, key, uid: panel.uid, accountId: label, panel };
                } catch (e) { return { type: 'failed', error: e instanceof ServiceError ? e.message : 'FreeGG 网站登录未完成，请重新打开登录窗口' }; }
              },
            };
          } },
        { type: 'api', label: '仅 API Key（模型调用）', prompts: [keyPrompt],
          async authorize(values, { signal } = {}) {
            try { return { type: 'success', key: await checkedKey(values, signal) }; }
            catch (e) { return { type: 'failed', error: message(e) }; }
          } },
      ],
      async loader(getAuth) { return inference(keyOf(await getAuth())); },
      async usage(getAuth, _provider, { signal } = {}) {
        try {
          const { user, day, state, read } = await store.run(getAuth, false, signal);
          const spend = await dailySpend(read, day, user.id, signal);
          if (dayOf(Date.now()).start !== day.start) throw new ServiceError('北京时间已跨日，请重新查询余额');
          return wallet(user, day, state, spend);
        } catch (e) { return { windows: [], error: message(e) }; }
      },
      async checkin(getAuth, _provider, { signal } = {}) {
        try {
          if (!(await getAuth())?.panel) return { outcome: 'ineligible', message: '请使用「API Key + 网站登录」启用每日签到' };
          const { day, state, claimedHere } = await store.run(getAuth, true, signal);
          if (state.kind !== 'claimed') return { outcome: 'failed', message: '未确认今日额度到账，请稍后查询余额' };
          if (claimedHere && state.amount !== undefined)
            return { outcome: 'claimed', until: day.resetsAt, credit: Number(state.amount), message: '今日额度已到账 ' + state.amount + ' USD' };
          return { outcome: 'done', until: day.resetsAt, message: '本轮已签到' };
        } catch (e) { return { outcome: 'failed', message: message(e) }; }
      },
    },
    provider: { id: 'freegg', async models(_provider, { auth, signal } = {}) {
      const key = keyOf(auth);
      return key ? catalog(key, signal) : { [MODEL]: MODEL_SPEC };
    } },
  };
}
