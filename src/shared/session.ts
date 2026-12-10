import { createHash } from 'node:crypto';
import type { Cookie, CookieData, Page } from 'puppeteer-core';
import { FRAME_PROBE_MS, liveFrames, withTimeout } from './portal';
import type { AutomationContext, SessionState } from './types';

type Log = AutomationContext['log'];
type OriginStorage = SessionState['storage'][number];

export interface SessionStore {
  /** Chamar antes da primeira navegação. */
  restore(page: Page): Promise<boolean>;
  save(page: Page): Promise<void>;
  discard(page: Page): Promise<void>;
}

/**
 * Sessão logada (cookies + localStorage/sessionStorage).
 *
 * Origem: `session_state` do payload (o n8n guarda o que a execução anterior devolveu). Sem ele, e só com
 * SESSION_BUCKET definido, tenta o S3 (útil no teste local). Cada `save` devolve o estado na resposta da
 * Lambda e, havendo bucket, grava lá também. Sem SESSION_BUCKET a Lambda não toca no S3.
 */
export function createSessionStore(operadora: string, user: string, ctx: AutomationContext, originFilter?: RegExp): SessionStore {
  const { log } = ctx;
  const bucket = process.env.SESSION_BUCKET?.trim();
  const prefix = (process.env.SESSION_PREFIX?.trim() || 'saude-sessions').replace(/\/+$/, '');
  // hash para o CPF não aparecer no nome do objeto
  const key = `${prefix}/${operadora}/${createHash('sha256').update(user).digest('hex').slice(0, 32)}.json`;
  const maxAgeHours = Number(process.env.SESSION_MAX_AGE_HOURS) || 24;
  const wanted = (origin: string) => !originFilter || originFilter.test(origin);
  let storageScript: string | undefined;

  const load = async (): Promise<{ state: SessionState; source: string } | null> => {
    if (ctx.input.session_state != null && ctx.input.session_state !== '') {
      const state = parseState(ctx.input.session_state);
      if (!state) log('session_state do payload inválido; ignorado');
      return state ? { state, source: 'payload' } : null;
    }
    if (!bucket) return null;
    const state = await getObject(bucket, key, log);
    return state ? { state, source: 'S3' } : null;
  };

  return {
    async restore(page) {
      const loaded = await load();
      if (!loaded) {
        log('Nenhuma sessão anterior; login completo');
        return false;
      }
      const { state, source } = loaded;

      const ageHours = (Date.now() - Date.parse(state.savedAt)) / 3_600_000;
      if (!(ageHours < maxAgeHours)) {
        log(`Sessão do ${source} ignorada: ${ageHours.toFixed(1)}h (limite SESSION_MAX_AGE_HOURS=${maxAgeHours})`);
        return false;
      }

      const now = Date.now() / 1000;
      const cookies = state.cookies.filter((c) => !c.expires || c.expires < 0 || c.expires > now);
      await page.browser().setCookie(...cookies);
      if (state.storage.length) storageScript = (await page.evaluateOnNewDocument(applyStorage, state.storage)).identifier;
      log(`Sessão restaurada do ${source} (${cookies.length} cookie(s), ${state.storage.length} origem(ns) de storage, de ${ageHours.toFixed(1)}h atrás)`);
      return true;
    },

    async save(page) {
      let state: SessionState;
      try {
        state = {
          version: 1,
          savedAt: new Date().toISOString(),
          cookies: (await page.browser().cookies()).map(toCookieData),
          storage: await collectStorage(page, wanted),
        };
      } catch (error) {
        log(`Aviso: não foi possível ler a sessão do navegador (${errorMessage(error)})`);
        return;
      }
      ctx.exportSession(state);
      log(`Sessão exportada na resposta (${state.cookies.length} cookie(s), ${state.storage.length} origem(ns) de storage)`);
      if (bucket) await putObject(bucket, key, state, log);
    },

    async discard(page) {
      if (storageScript) await page.removeScriptToEvaluateOnNewDocument(storageScript).catch(() => undefined);
      storageScript = undefined;
      const browser = page.browser();
      await browser.deleteCookie(...(await browser.cookies())).catch(() => undefined);
      await page
        .evaluate(() => {
          localStorage.clear();
          sessionStorage.clear();
        })
        .catch(() => undefined);
    },
  };
}

function parseState(raw: unknown): SessionState | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const state = value as Partial<SessionState> | null;
  if (state?.version !== 1 || !Array.isArray(state.cookies) || typeof state.savedAt !== 'string') return null;
  return { version: 1, savedAt: state.savedAt, cookies: state.cookies, storage: Array.isArray(state.storage) ? state.storage : [] };
}

async function getObject(bucket: string, key: string, log: Log): Promise<SessionState | null> {
  try {
    const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
    const response = await new S3Client({}).send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const state = parseState((await response.Body?.transformToString()) ?? '');
    if (!state) log('Sessão do S3 em formato desconhecido; ignorada');
    return state;
  } catch (error) {
    const name = (error as { name?: string }).name;
    log(name === 'NoSuchKey' ? 'Nenhuma sessão salva no S3 para este usuário' : `Aviso: falha ao ler a sessão do S3 (${errorMessage(error)})`);
    return null;
  }
}

async function putObject(bucket: string, key: string, state: SessionState, log: Log): Promise<void> {
  try {
    const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
    await new S3Client({}).send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: JSON.stringify(state), ContentType: 'application/json' }));
    log('Sessão salva também no S3');
  } catch (error) {
    log(`Aviso: não foi possível salvar a sessão no S3 (${errorMessage(error)})`);
  }
}

function toCookieData({ name, value, domain, path, expires, httpOnly, secure, sameSite, priority, sourceScheme, partitionKey }: Cookie): CookieData {
  return { name, value, domain, path, expires, httpOnly, secure, sameSite, priority, sourceScheme, partitionKey };
}

async function collectStorage(page: Page, wanted: (origin: string) => boolean): Promise<OriginStorage[]> {
  const byOrigin = new Map<string, OriginStorage>();
  for (const tab of await page.browser().pages()) {
    for (const frame of liveFrames(tab)) {
      const origin = originOf(frame.url());
      if (!origin || !wanted(origin)) continue;
      const entry = await withTimeout(
        () =>
          frame.evaluate(() => {
            const dump = (storage: Storage) => Object.fromEntries(Object.entries({ ...storage }).map(([k, v]) => [k, String(v)]));
            return { origin: location.origin, localStorage: dump(localStorage), sessionStorage: dump(sessionStorage) };
          }),
        FRAME_PROBE_MS,
        null,
      );
      if (!entry || !entry.origin.startsWith('http') || !wanted(entry.origin)) continue;
      const current = byOrigin.get(entry.origin);
      byOrigin.set(entry.origin, {
        origin: entry.origin,
        localStorage: { ...current?.localStorage, ...entry.localStorage },
        sessionStorage: { ...current?.sessionStorage, ...entry.sessionStorage },
      });
    }
  }
  return [...byOrigin.values()];
}

function applyStorage(storage: OriginStorage[]): void {
  const entry = storage.find((s) => s.origin === location.origin);
  if (!entry) return;
  try {
    for (const [k, v] of Object.entries(entry.localStorage)) if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
    for (const [k, v] of Object.entries(entry.sessionStorage)) if (sessionStorage.getItem(k) === null) sessionStorage.setItem(k, v);
  } catch {
    // iframe sandbox sem acesso a storage
  }
}

function originOf(url: string): string | null {
  try {
    const { origin } = new URL(url);
    return origin.startsWith('http') ? origin : null;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
