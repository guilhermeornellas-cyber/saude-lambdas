import type { Frame, Page } from 'puppeteer-core';
import { activeProxy } from './browser';
import { FRAME_PROBE_MS, liveFrames, sleep, withTimeout } from './portal';
import type { AutomationContext } from './types';

type Log = AutomationContext['log'];

export type CaptchaKind = 'recaptcha' | 'hcaptcha' | 'turnstile';

export interface CaptchaChallenge {
  kind: CaptchaKind;
  sitekey: string;
  /** URL do documento que hospeda o widget (é a que o solver precisa). */
  pageUrl: string;
  enterprise: boolean;
  /** reCAPTCHA v3 (score, sem desafio visual): carregado com `render=<sitekey>`. */
  v3: boolean;
  invisible: boolean;
  action?: string;
  /** Desafio visual aberto na tela (grade de imagens do reCAPTCHA, hCaptcha, Turnstile interativo). */
  challengeVisible: boolean;
  /** Widget visível que precisa ser resolvido antes do submit (checkbox v2, hCaptcha, Turnstile). */
  widgetVisible: boolean;
}

interface FrameScan {
  url: string;
  iframes: { src: string; visible: boolean }[];
  widgets: { className: string; sitekey: string; action: string; size: string; visible: boolean }[];
  scripts: string[];
}

/** Procura reCAPTCHA (v2/v3/Enterprise), hCaptcha e Cloudflare Turnstile em todos os frames da página. */
export async function detectCaptcha(page: Page): Promise<CaptchaChallenge | null> {
  const found: CaptchaChallenge[] = [];
  const add = (c: CaptchaChallenge) => {
    const same = found.find((f) => f.kind === c.kind && f.sitekey === c.sitekey);
    if (!same) return void found.push(c);
    same.challengeVisible ||= c.challengeVisible;
    same.widgetVisible ||= c.widgetVisible;
    same.enterprise ||= c.enterprise;
    same.v3 ||= c.v3;
    same.action ??= c.action;
  };

  const scans = await Promise.all(liveFrames(page).map(async (frame) => ({ scan: await scanFrame(frame) })));
  const v3Keys = new Map<string, boolean>();
  for (const { scan } of scans) {
    for (const src of scan?.scripts ?? []) {
      const render = param(src, 'render');
      if (/\/recaptcha\/(api|enterprise)\.js/.test(src) && render && render !== 'explicit') v3Keys.set(render, src.includes('/enterprise.js'));
    }
  }

  for (const { scan } of scans) {
    if (!scan) continue;
    const pageUrl = scan.url;

    for (const { src, visible } of scan.iframes) {
      const recaptcha = src.match(/\/recaptcha\/(api2|enterprise)\/(anchor|bframe)/);
      if (recaptcha) {
        const sitekey = param(src, 'k');
        if (!sitekey) continue;
        const invisible = param(src, 'size') === 'invisible';
        add({
          kind: 'recaptcha',
          sitekey,
          pageUrl,
          enterprise: recaptcha[1] === 'enterprise',
          v3: v3Keys.has(sitekey),
          invisible,
          challengeVisible: recaptcha[2] === 'bframe' && visible,
          widgetVisible: recaptcha[2] === 'anchor' && visible && !invisible,
        });
        continue;
      }
      if (/hcaptcha\.com\/captcha\//.test(src)) {
        const sitekey = param(src, 'sitekey');
        if (!sitekey) continue;
        const challenge = param(src, 'frame') === 'challenge';
        add({ kind: 'hcaptcha', sitekey, pageUrl, enterprise: false, v3: false, invisible: false, challengeVisible: challenge && visible, widgetVisible: !challenge && visible });
        continue;
      }
      if (/challenges\.cloudflare\.com\//.test(src)) {
        const sitekey = src.match(/\/(0x[0-9A-Za-z_-]{16,})(?:\/|$)/)?.[1];
        if (sitekey) add({ kind: 'turnstile', sitekey, pageUrl, enterprise: false, v3: false, invisible: false, challengeVisible: visible, widgetVisible: visible });
      }
    }

    for (const w of scan.widgets) {
      const kind: CaptchaKind | null = /h-captcha/.test(w.className)
        ? 'hcaptcha'
        : /cf-turnstile/.test(w.className)
          ? 'turnstile'
          : /g-recaptcha/.test(w.className)
            ? 'recaptcha'
            : null;
      if (!kind) continue;
      const invisible = w.size === 'invisible';
      add({ kind, sitekey: w.sitekey, pageUrl, enterprise: false, v3: false, invisible, action: w.action || undefined, challengeVisible: false, widgetVisible: w.visible && !invisible });
    }

    for (const [sitekey, enterprise] of v3Keys) {
      if (scan.scripts.some((s) => s.includes(sitekey))) {
        add({ kind: 'recaptcha', sitekey, pageUrl, enterprise, v3: true, invisible: true, challengeVisible: false, widgetVisible: false });
      }
    }
  }

  const rank = (c: CaptchaChallenge) => (c.challengeVisible ? 4 : 0) + (c.widgetVisible ? 2 : 0) + (c.enterprise ? 1 : 0);
  return found.sort((a, b) => rank(b) - rank(a))[0] ?? null;
}

export function describeCaptcha(c: CaptchaChallenge): string {
  const name =
    c.kind === 'recaptcha'
      ? `reCAPTCHA ${c.enterprise ? 'Enterprise ' : ''}${c.v3 ? 'v3 (score)' : c.invisible ? 'v2 invisível' : 'v2'}`
      : c.kind === 'hcaptcha'
        ? 'hCaptcha'
        : 'Cloudflare Turnstile';
  const state = c.challengeVisible ? 'desafio aberto na tela' : c.widgetVisible ? 'widget visível' : 'sem desafio visível';
  return `${name}, sitekey ${c.sitekey}, ${state}, página ${stripQuery(c.pageUrl)}`;
}

/**
 * Resolve o CAPTCHA no provedor configurado e injeta o token na página.
 * Sem CAPTCHA_API_KEY lança erro explicando o bloqueio. Não clica em nada: o submit fica com quem chamou.
 */
export async function solveCaptcha(page: Page, challenge: CaptchaChallenge, log: Log, operadora: string): Promise<void> {
  const apiKey = process.env.CAPTCHA_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      `CAPTCHA detectado no login da ${operadora} (${describeCaptcha(challenge)}). ` +
        'Configure CAPTCHA_API_KEY (e CAPTCHA_PROVIDER=capsolver|2captcha) na Lambda para resolvê-lo automaticamente, ' +
        'ou renove a sessão salva no S3 (SESSION_BUCKET) com um login feito fora do bloqueio.',
    );
  }
  const provider = (process.env.CAPTCHA_PROVIDER?.trim().toLowerCase() || 'capsolver') as Provider;
  if (!PROVIDERS[provider]) throw new Error(`CAPTCHA_PROVIDER inválido: "${provider}" (use capsolver ou 2captcha)`);

  const action = challenge.action ?? (challenge.v3 ? process.env.CAPTCHA_PAGE_ACTION?.trim() || 'login' : undefined);
  log(`Resolvendo CAPTCHA via ${provider}: ${describeCaptcha(challenge)}${action ? `, action "${action}"` : ''}`);
  const startedAt = Date.now();
  const token = await requestToken(provider, apiKey, { ...challenge, action });
  log(`Token de CAPTCHA recebido em ${Math.round((Date.now() - startedAt) / 1000)}s`);

  let callbacks = 0;
  for (const frame of liveFrames(page)) {
    callbacks += await withTimeout(() => frame.evaluate(injectToken, token, challenge.kind), FRAME_PROBE_MS, 0);
  }
  log(`Token injetado${callbacks ? ` (${callbacks} callback(s) da página chamado(s))` : ''}`);
}

type Provider = 'capsolver' | '2captcha';

const PROVIDERS: Record<Provider, { base: string; suffix: string }> = {
  capsolver: { base: 'https://api.capsolver.com', suffix: 'ProxyLess' },
  '2captcha': { base: 'https://api.2captcha.com', suffix: 'Proxyless' },
};

async function requestToken(provider: Provider, clientKey: string, c: CaptchaChallenge): Promise<string> {
  const { base } = PROVIDERS[provider];
  const created = await postJson(`${base}/createTask`, { clientKey, task: buildTask(provider, c) });
  if (created.solution) return extractToken(created.solution);
  const taskId = created.taskId;
  if (!taskId) throw new Error(`${provider} não devolveu taskId`);

  const timeoutMs = (Number(process.env.CAPTCHA_TIMEOUT_SECONDS) || 120) * 1000;
  const deadline = Date.now() + timeoutMs;
  await sleep(5000);
  while (Date.now() < deadline) {
    const result = await postJson(`${base}/getTaskResult`, { clientKey, taskId });
    if (result.status === 'ready' && result.solution) return extractToken(result.solution);
    await sleep(3000);
  }
  throw new Error(`${provider} não resolveu o CAPTCHA em ${timeoutMs / 1000}s (task ${taskId})`);
}

function buildTask(provider: Provider, c: CaptchaChallenge): Record<string, unknown> {
  const proxy = process.env.CAPTCHA_USE_PROXY === 'true' ? proxyFields(provider) : null;
  const base = { websiteURL: c.pageUrl, websiteKey: c.sitekey };
  const type = (name: string, proxyable = true) => `${name}${proxy && proxyable ? '' : PROVIDERS[provider].suffix}`;
  const withProxy = (task: Record<string, unknown>, proxyable = true) => ({ ...task, ...(proxyable && proxy ? proxy : {}) });

  if (c.kind === 'recaptcha' && c.v3) {
    if (provider === '2captcha') {
      // 2captcha não tem v3 com proxy.
      return { type: 'RecaptchaV3TaskProxyless', ...base, pageAction: c.action, isEnterprise: c.enterprise, minScore: 0.9 };
    }
    return withProxy({ type: type(c.enterprise ? 'ReCaptchaV3EnterpriseTask' : 'ReCaptchaV3Task'), ...base, pageAction: c.action });
  }
  if (c.kind === 'recaptcha') {
    const name = provider === 'capsolver' ? 'ReCaptchaV2' : 'RecaptchaV2';
    return withProxy({ type: type(`${name}${c.enterprise ? 'Enterprise' : ''}Task`), ...base, isInvisible: c.invisible });
  }
  if (c.kind === 'hcaptcha') return withProxy({ type: type('HCaptchaTask'), ...base });
  if (provider === 'capsolver') return { type: 'AntiTurnstileTaskProxyLess', ...base };
  return withProxy({ type: type('TurnstileTask'), ...base });
}

function proxyFields(provider: Provider): Record<string, unknown> | null {
  const proxy = activeProxy();
  if (!proxy) return null;
  const url = new URL(proxy.server);
  const scheme = url.protocol.replace(':', '');
  const { username = '', password = '' } = proxy.credentials ?? {};
  if (provider === 'capsolver') {
    return { proxy: [scheme, url.hostname, url.port, ...(username ? [username, password] : [])].join(':') };
  }
  return {
    proxyType: scheme.startsWith('socks') ? 'socks5' : 'http',
    proxyAddress: url.hostname,
    proxyPort: Number(url.port),
    ...(username ? { proxyLogin: username, proxyPassword: password } : {}),
  };
}

interface ProviderResponse {
  errorId?: number;
  errorCode?: string;
  errorDescription?: string;
  taskId?: string | number;
  status?: string;
  solution?: Record<string, unknown>;
}

async function postJson(url: string, body: unknown): Promise<ProviderResponse> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await response.json().catch(() => ({}))) as ProviderResponse;
  if (!response.ok || data.errorId) {
    throw new Error(`Solver de CAPTCHA recusou a requisição: ${data.errorCode ?? `HTTP ${response.status}`}${data.errorDescription ? ` (${data.errorDescription})` : ''}`);
  }
  return data;
}

function extractToken(solution: Record<string, unknown>): string {
  const token = solution.gRecaptchaResponse ?? solution.token;
  if (typeof token !== 'string' || !token) throw new Error('Solver de CAPTCHA devolveu solução sem token');
  return token;
}

async function scanFrame(frame: Frame): Promise<FrameScan | null> {
  if (frame.detached) return null;
  return withTimeout(
    () => frame.evaluate(() => {
      const isVisible = (el: Element) => {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 30 && r.height > 30 && r.bottom > 0 && r.right > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
      };
      return {
        url: location.href,
        iframes: Array.from(document.querySelectorAll('iframe')).map((f) => ({ src: f.src, visible: isVisible(f) })),
        widgets: Array.from(document.querySelectorAll<HTMLElement>('[data-sitekey]')).map((el) => ({
          className: String(el.className),
          sitekey: el.dataset.sitekey ?? '',
          action: el.dataset.action ?? '',
          size: el.dataset.size ?? '',
          visible: isVisible(el),
        })),
        scripts: Array.from(document.scripts)
          .map((s) => s.src)
          .filter((src) => /recaptcha|hcaptcha|turnstile/.test(src)),
      };
    }),
    FRAME_PROBE_MS,
    null,
  );
}

/** Roda na página: preenche os campos de resposta, faz a API do CAPTCHA devolver o token e chama os callbacks. */
function injectToken(token: string, kind: CaptchaKind): number {
  const fields: Record<CaptchaKind, string> = {
    recaptcha: 'textarea[name="g-recaptcha-response"], input[name="g-recaptcha-response"], [id^="g-recaptcha-response"]',
    hcaptcha: 'textarea[name="h-captcha-response"], textarea[name="g-recaptcha-response"]',
    turnstile: 'input[name="cf-turnstile-response"]',
  };
  document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(fields[kind]).forEach((el) => {
    el.value = token;
    el.innerHTML = token;
  });

  const w = window as unknown as Record<string, any>;
  const patch = (api: any) => {
    if (!api) return;
    if (typeof api.execute === 'function') api.execute = () => Promise.resolve(kind === 'hcaptcha' ? { response: token } : token);
    if (typeof api.getResponse === 'function') api.getResponse = () => token;
  };
  if (kind === 'recaptcha') {
    patch(w.grecaptcha);
    patch(w.grecaptcha?.enterprise);
  } else {
    patch(w[kind]);
  }

  const callbacks = new Set<(t: string) => unknown>();
  document.querySelectorAll<HTMLElement>('[data-sitekey][data-callback]').forEach((el) => {
    const fn = w[el.dataset.callback!];
    if (typeof fn === 'function') callbacks.add(fn);
  });
  if (kind === 'recaptcha' && w.___grecaptcha_cfg?.clients) {
    const walk = (node: any, depth: number) => {
      if (!node || typeof node !== 'object' || depth > 5) return;
      for (const [key, value] of Object.entries(node)) {
        if (key === 'callback') {
          const fn = typeof value === 'function' ? value : typeof value === 'string' ? w[value] : null;
          if (typeof fn === 'function') callbacks.add(fn as (t: string) => unknown);
        } else if (value && typeof value === 'object' && !(value instanceof Node)) {
          walk(value, depth + 1);
        }
      }
    };
    walk(w.___grecaptcha_cfg.clients, 0);
  }
  for (const fn of callbacks) {
    try {
      fn(token);
    } catch {
      // callback da página falhou; o submit manual ainda pode passar
    }
  }
  return callbacks.size;
}

function param(url: string, name: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.searchParams.get(name) ?? new URLSearchParams(parsed.hash.slice(1)).get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

function stripQuery(url: string): string {
  return url.split(/[?#]/)[0]!;
}
