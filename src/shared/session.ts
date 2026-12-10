import { createHash } from 'node:crypto';
import type { Cookie, CookieData, Page } from 'puppeteer-core';
import { FRAME_PROBE_MS, liveFrames, withTimeout } from './portal';
import type { AutomationContext } from './types';

type Log = AutomationContext['log'];

interface OriginStorage {
  origin: string;
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

interface StoredSession {
  version: 1;
  savedAt: string;
  cookies: CookieData[];
  storage: OriginStorage[];
}

export interface SessionStore {
  /** Aplica cookies e storage salvos antes da 1ª navegação. Retorna false se não havia sessão. */
  restore(page: Page): Promise<boolean>;
  save(page: Page): Promise<void>;
  /** Limpa os cookies restaurados (sessão inválida), para o login novo partir do zero. */
  discard(page: Page): Promise<void>;
}

/**
 * Sessão (cookies + localStorage/sessionStorage) por operadora e usuário em S3.
 * Desligado sem SESSION_BUCKET. Falhas de S3 só geram log: o fluxo segue com login completo.
 * O usuário entra na chave só como hash, porque a chave do objeto aparece em logs e no console do S3.
 */
export function createSessionStore(operadora: string, user: string, log: Log, originFilter?: RegExp): SessionStore | null {
  const bucket = process.env.SESSION_BUCKET?.trim();
  if (!bucket) {
    log('Sessão em S3 desativada (SESSION_BUCKET não definida)');
    return null;
  }
  const prefix = (process.env.SESSION_PREFIX?.trim() || 'saude-sessions').replace(/\/+$/, '');
  const key = `${prefix}/${operadora}/${createHash('sha256').update(user).digest('hex').slice(0, 32)}.json`;
  const maxAgeHours = Number(process.env.SESSION_MAX_AGE_HOURS) || 24;
  const wanted = (origin: string) => !originFilter || originFilter.test(origin);
  let storageScript: string | undefined;

  return {
    async restore(page) {
      const session = await getObject(bucket, key, log);
      if (!session) return false;

      const ageHours = (Date.now() - Date.parse(session.savedAt)) / 3_600_000;
      if (!(ageHours < maxAgeHours)) {
        log(`Sessão salva ignorada: ${ageHours.toFixed(1)}h (limite SESSION_MAX_AGE_HOURS=${maxAgeHours})`);
        return false;
      }

      const now = Date.now() / 1000;
      const cookies = session.cookies.filter((c) => !c.expires || c.expires < 0 || c.expires > now);
      await page.browser().setCookie(...cookies);
      if (session.storage.length) storageScript = (await page.evaluateOnNewDocument(applyStorage, session.storage)).identifier;
      log(`Sessão restaurada do S3 (${cookies.length} cookie(s), ${session.storage.length} origem(ns) de storage, salva há ${ageHours.toFixed(1)}h)`);
      return true;
    },

    async save(page) {
      try {
        const cookies = (await page.browser().cookies()).map(toCookieData);
        const storage = await collectStorage(page, wanted);
        const body: StoredSession = { version: 1, savedAt: new Date().toISOString(), cookies, storage };
        const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
        await new S3Client({}).send(
          new PutObjectCommand({ Bucket: bucket, Key: key, Body: JSON.stringify(body), ContentType: 'application/json' }),
        );
        log(`Sessão salva no S3 (${cookies.length} cookie(s), ${storage.length} origem(ns) de storage)`);
      } catch (error) {
        log(`Aviso: não foi possível salvar a sessão no S3 (${errorMessage(error)})`);
      }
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

async function getObject(bucket: string, key: string, log: Log): Promise<StoredSession | null> {
  try {
    const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
    const response = await new S3Client({}).send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const session = JSON.parse((await response.Body?.transformToString()) ?? 'null') as StoredSession | null;
    if (session?.version !== 1 || !Array.isArray(session.cookies)) {
      log('Sessão salva em formato desconhecido; ignorada');
      return null;
    }
    return session;
  } catch (error) {
    const name = (error as { name?: string }).name;
    log(name === 'NoSuchKey' ? 'Nenhuma sessão salva no S3 para este usuário' : `Aviso: falha ao ler a sessão do S3 (${errorMessage(error)})`);
    return null;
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
        () => frame.evaluate(() => {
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

/** Roda em cada documento antes dos scripts da página; não sobrescreve o que a página já gravou. */
function applyStorage(storage: OriginStorage[]): void {
  const entry = storage.find((s) => s.origin === location.origin);
  if (!entry) return;
  try {
    for (const [k, v] of Object.entries(entry.localStorage)) if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
    for (const [k, v] of Object.entries(entry.sessionStorage)) if (sessionStorage.getItem(k) === null) sessionStorage.setItem(k, v);
  } catch {
    // storage bloqueado (iframe sandbox): segue sem ele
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
