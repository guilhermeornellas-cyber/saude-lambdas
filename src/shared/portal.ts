import type { Frame, Page } from 'puppeteer-core';
import type { SaudeInput, SaudeInputOptionalField } from './types';

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Limite para consultar um frame: iframes de terceiros (antifraude, reCAPTCHA) podem nunca criar contexto e travar o evaluate. */
export const FRAME_PROBE_MS = 1500;

/**
 * Resolve com `fallback` se a ação falhar ou passar de `ms`. Recebe uma função porque o Puppeteer lança
 * "detached Frame" de forma síncrona, antes de existir uma promessa para capturar.
 */
export async function withTimeout<T>(action: () => Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([action().catch(() => fallback), timeout]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Roda `probe` em todos os frames vivos em paralelo (cada um limitado a FRAME_PROBE_MS) e devolve
 * o primeiro resultado verdadeiro, na ordem dos frames (principal primeiro).
 */
export async function probeFrames<T>(page: Page, probe: (frame: Frame) => Promise<T>): Promise<{ frame: Frame; value: NonNullable<T> } | null> {
  const frames = liveFrames(page);
  const values = await Promise.all(frames.map((frame) => withTimeout<T | null>(() => probe(frame), FRAME_PROBE_MS, null)));
  const index = values.findIndex((value) => Boolean(value));
  return index >= 0 && !frames[index]!.detached ? { frame: frames[index]!, value: values[index] as NonNullable<T> } : null;
}

/**
 * Frames vivos da página, o principal primeiro (onde quase sempre está o que se procura). Iframes que ainda
 * não carregaram documento (about:blank, sem URL) ficam de fora: são os que travam o evaluate.
 */
export function liveFrames(page: Page): Frame[] {
  const main = page.mainFrame();
  const loaded = page.frames().filter((f) => f !== main && /^https?:/.test(f.url()));
  return [main, ...loaded].filter((f) => !f.detached);
}

/** Converte "2026-12-10" ou "10/12/2026" para "10/12/2026". */
export function toBrDate(value: string): string {
  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : value.trim();
}

/** Competência "MM/AAAA" a partir do vencimento da fatura. */
export function competenciaFromVencimento(vencimento: string): string {
  const match = toBrDate(vencimento).match(/^\d{2}\/(\d{2})\/(\d{4})$/);
  if (!match) throw new Error(`vencimento_fatura inválido: "${vencimento}" (use DD/MM/AAAA ou AAAA-MM-DD)`);
  return `${match[1]}/${match[2]}`;
}

/**
 * Clica no primeiro elemento cujo texto é igual a `text` (ou, na falta, que o contém),
 * subindo até o ancestral clicável. Retorna se encontrou.
 */
export function clickByText(
  target: Page | Frame,
  text: string,
  selector = 'button, a, span, p, div, li',
): Promise<boolean> {
  return target.evaluate(
    (wanted, sel) => {
      const needle = wanted.toLowerCase();
      const elements = Array.from(document.querySelectorAll<HTMLElement>(sel));
      const found =
        elements.find((el) => el.textContent?.trim().toLowerCase() === needle) ??
        elements.find((el) => el.textContent?.trim().toLowerCase().includes(needle));
      if (!found) return false;

      const clickable = (found.closest('button, a, [role="button"], li') as HTMLElement | null) ?? found;
      clickable.scrollIntoView({ block: 'center' });
      clickable.click();
      return true;
    },
    text,
    selector,
  );
}

/** Igual a `clickByText`, mas registra o estado da página e lança erro se não encontrar. */
export async function clickByTextOrFail(target: Page | Frame, text: string, selector?: string): Promise<void> {
  if (!(await clickByText(target, text, selector))) {
    await logPageState(target, `elemento com texto "${text}" não encontrado`);
    throw new Error(`Elemento com texto "${text}" não encontrado na página`);
  }
}

/**
 * Registra no log (CloudWatch) URL, título e os primeiros 400 caracteres do texto da página,
 * para diagnosticar bloqueios/telas inesperadas. Nunca lança erro.
 */
export async function logPageState(target: Page | Frame, reason: string): Promise<void> {
  try {
    const { title, body } = await target.evaluate(() => ({
      title: document.title,
      body: (document.body?.innerText ?? '').slice(0, 400),
    }));
    console.log(
      `[diagnóstico] ${reason}\n  URL: ${target.url()}\n  Título: ${title}\n  body.innerText (400): ${JSON.stringify(body)}`,
    );
  } catch (error) {
    console.log(`[diagnóstico] ${reason}; não foi possível ler a página (URL: ${target.url()}): ${String(error)}`);
  }
}

/** Dispara mousedown/mouseup/click via JS (para botões que ignoram `page.click`). */
export function dispatchClick(target: Page | Frame, selector: string): Promise<boolean> {
  return target.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return false;
    el.focus();
    for (const type of ['mousedown', 'mouseup', 'click']) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    }
    return true;
  }, selector);
}

/** Lê um campo opcional do payload que esta operadora exige; erro descritivo se ausente. */
export function requireInputField(input: SaudeInput, field: SaudeInputOptionalField): string {
  const value = input[field]?.trim();
  if (!value) throw new Error(`Campo "${field}" é obrigatório no payload para a operadora ${input.operadora}`);
  return value;
}
