import { readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Dialog, ElementHandle, Frame, HTTPResponse, Page, Target } from 'puppeteer-core';
import { listCompleted } from '../../shared/files';
import { competenciaFromVencimento, logPageState, sleep, toBrDate } from '../../shared/portal';
import type { AutomationContext, OperatorAutomation } from '../../shared/types';


const PORTAL_URL = 'https://portalplano.klinisaude.com.br';
const USER_TYPE = 'E'; // Empresa
const BOLETO_OPTION = 'Imprimir 2ª via do boleto';
const STATEMENT_OPTION = 'Imprimir demonstrativo da mensalidade';
const TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 90_000;

type Log = AutomationContext['log'];
type MatchMode = 'igual' | 'comeca' | 'contem';

/**
 * Fluxo: login (tipo Empresa) → Mensalidade » Demonstrativos e 2ª via boleto → rádio da linha do
 * vencimento (abre o menu "Ações") → Imprimir 2ª via do boleto → Imprimir demonstrativo da mensalidade.
 *
 * - login_operadora / senha_operadora: usuário e senha do perfil Empresa.
 * - vencimento_fatura: linha da tabela (coluna "Data vencimento").
 */
export const klini: OperatorAutomation = async ({ page, input, downloadDir, log }) => {
  const vencimento = toBrDate(input.vencimento_fatura);
  competenciaFromVencimento(vencimento);

  // Sem fechar os alert()/confirm() o portal trava (ex.: aviso de resolução 1024x768 no load).
  const handleDialogs = (p: Page) =>
    p.on('dialog', async (dialog: Dialog) => {
      log(`Diálogo (${dialog.type()}): ${dialog.message()}`);
      await (dialog.type() === 'confirm' ? dialog.accept() : dialog.dismiss()).catch(() => undefined);
    });
  handleDialogs(page);
  page.browser().on('targetcreated', async (target: Target) => {
    if (target.type() !== 'page') return;
    const popup = await target.page().catch(() => null);
    if (popup && popup !== page) handleDialogs(popup);
  });
  // Na resposta de erro do login, o portal chama history.back() e a mensagem some antes de ser lida.
  await page.evaluateOnNewDocument(() => {
    if (/\/login\.action/.test(location.pathname)) history.back = () => undefined;
  });

  await login(page, input.login_operadora.trim(), input.senha_operadora, log);
  let table = await openStatements(page, log);
  await openActionsMenu(page, table, vencimento, log);

  const suffix = vencimento.split('/').reverse().join('-');
  const saved = new Set<string>();
  saved.add(await capturePdf(page, downloadDir, () => clickByText(page, BOLETO_OPTION, log), `Boleto_KLINI_${suffix}`, log));

  await sleep(1000);
  // O frame da tabela pode ter recarregado após o primeiro clique.
  if (table.detached) table = await openStatements(page, log);
  if (!(await actionsMenuVisible(page))) await openActionsMenu(page, table, vencimento, log);
  saved.add(
    await capturePdf(page, downloadDir, () => clickByText(page, STATEMENT_OPTION, log), `Demonstrativo_KLINI_${suffix}`, log),
  );

  await keepOnly(downloadDir, saved, log);
};

async function waitFor<T>(fn: () => Promise<T>, { timeout = TIMEOUT_MS, interval = 500, description = 'condição' } = {}): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value as NonNullable<T>;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timeout aguardando ${description}${lastError ? ` (último erro: ${(lastError as Error).message})` : ''}`);
}

async function findByText(page: Page, text: string, mode: MatchMode = 'igual'): Promise<{ frame: Frame; handle: ElementHandle<Element> } | null> {
  for (const frame of page.frames()) {
    if (frame.detached) continue;
    const handle = await frame
      .evaluateHandle(
        (wanted, matchMode) => {
          const norm = (s: string) =>
            s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[»«+]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
          const target = norm(wanted);
          const visible = (el: Element) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
          };
          const matches = (t: string) => (matchMode === 'igual' ? t === target : matchMode === 'comeca' ? t.startsWith(target) : t.includes(target));
          const candidates: HTMLElement[] = [];
          for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
            if (['SCRIPT', 'STYLE', 'OPTION', 'SELECT'].includes(el.tagName)) continue;
            const t = norm(el.innerText || (el as HTMLInputElement).value || '');
            if (!t || t.length > target.length + 40 || !matches(t) || !visible(el)) continue;
            candidates.push(el);
          }
          const leaves = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)));
          if (!leaves.length) return null;
          const clickable = (el: HTMLElement) => {
            for (let n: HTMLElement | null = el; n && n !== document.body; n = n.parentElement) {
              if (n.tagName === 'A' || n.tagName === 'BUTTON' || n.onclick || n.getAttribute('onclick')) return n;
            }
            return null;
          };
          return leaves.map(clickable).find(Boolean) ?? leaves[0]!;
        },
        text,
        mode,
      )
      .catch(() => null);
    if (!handle) continue;
    const element = handle.asElement() as ElementHandle<Element> | null;
    if (element) return { frame, handle: element };
    await handle.dispose();
  }
  return null;
}

async function click(handle: ElementHandle<Element>, description: string, log: Log): Promise<void> {
  try {
    await handle.click({ delay: 30 });
  } catch (error) {
    log(`Clique nativo falhou em "${description}" (${(error as Error).message}); usando element.click()`);
    await handle.evaluate((el) => (el as HTMLElement).click());
  }
}

async function clickByText(page: Page, text: string, log: Log, mode: MatchMode = 'igual'): Promise<void> {
  const found = await waitFor(() => findByText(page, text, mode), { description: `elemento com texto "${text}"` });
  log(`Clicando em "${text}"`);
  await click(found.handle, text, log);
}

async function login(page: Page, user: string, password: string, log: Log): Promise<void> {
  log('Abrindo portal da Klini');
  // networkidle nunca ocorre aqui (polling contínuo).
  await page.goto(PORTAL_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  const loginFrame = await waitFor(
    async () => {
      for (const frame of page.frames()) {
        if (!frame.detached && (await frame.$('#tipoUsuario').catch(() => null))) return frame;
      }
      return null;
    },
    { timeout: 45_000, description: 'formulário de login (frame "principal")' },
  ).catch(async (error) => {
    await logPageState(page, 'formulário de login da Klini não encontrado');
    throw error;
  });

  await loginFrame.select('#tipoUsuario', USER_TYPE);
  await loginFrame.evaluate(() => document.getElementById('tipoUsuario')?.dispatchEvent(new Event('change', { bubbles: true })));
  await loginFrame.waitForSelector('#nmUsuario', { visible: true, timeout: 10_000 });
  await loginFrame.$eval('#nmUsuario', (el) => ((el as HTMLInputElement).value = ''));
  await loginFrame.type('#nmUsuario', user, { delay: 20 });
  await loginFrame.$eval('#dsSenha', (el) => ((el as HTMLInputElement).value = ''));
  await loginFrame.type('#dsSenha', password, { delay: 20 });

  log('Entrando');
  // O POST login.action recarrega o frame "principal": daqui em diante os frames são buscados de novo.
  await loginFrame.click('#btn_entrar');

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await sleep(700);
    if (await findByText(page, 'Mensalidade')) {
      log('Login OK');
      return;
    }
    const error = await loginError(page);
    if (error) throw new Error(`Portal da Klini recusou o login: ${error}`);
    if (page.url() === 'about:blank') throw new Error('Portal da Klini recusou o login (a página voltou para about:blank)');

    for (const frame of page.frames()) {
      const asksOtp = await frame.$eval('#verificacao_otp', (el) => (el as HTMLElement).offsetParent !== null).catch(() => false);
      if (asksOtp) {
        await logPageState(frame, 'Klini pediu código OTP');
        throw new Error(
          'O portal da Klini pediu um código de verificação (OTP), que a Lambda não consegue informar. ' +
            'É preciso liberar o acesso sem OTP para este usuário.',
        );
      }
    }
  }
  await logPageState(page, 'login da Klini não concluído');
  throw new Error('Login da Klini não concluído: o menu "Mensalidade" não apareceu em 60s');
}

async function loginError(page: Page): Promise<string> {
  for (const frame of page.frames()) {
    if (frame.detached) continue;
    const message = await frame
      .evaluate(() => {
        // #cabErro pode ser escondido por outro script, mas o texto continua no textarea.
        const textarea = document.getElementById('cabErroTA') as HTMLTextAreaElement | null;
        if (textarea?.value.trim()) return textarea.value.trim();
        const otp = document.getElementById('retorno_otp');
        if (otp?.offsetParent && otp.innerText.trim()) return otp.innerText.trim();
        return '';
      })
      .catch(() => '');
    if (message) return message;
  }
  return '';
}

async function closeNotices(page: Page, log: Log): Promise<void> {
  for (const text of ['Aceitar', 'Aceito', 'Concordo', 'Entendi', 'OK', 'Fechar']) {
    const found = await findByText(page, text).catch(() => null);
    if (!found) continue;
    log(`Fechando aviso: "${text}"`);
    await click(found.handle, text, log).catch(() => undefined);
    await sleep(500);
  }
}

async function openStatements(page: Page, log: Log): Promise<Frame> {
  await closeNotices(page, log);
  await clickByText(page, 'Mensalidade', log);
  await sleep(800);
  // Texto real: "» Demonstrativos e 2ª via boleto" (o » some na normalização).
  await clickByText(page, 'Demonstrativos e 2ª via boleto', log, 'comeca');

  const frame = await waitFor(
    async () => {
      for (const f of page.frames()) {
        if (f.detached) continue;
        const ok = await f
          .evaluate(() => {
            const text = (document.body?.innerText ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
            return text.includes('data vencimento') && document.querySelector('input[type=radio]') !== null;
          })
          .catch(() => false);
        if (ok) return f;
      }
      return null;
    },
    { timeout: 45_000, description: 'tabela de mensalidades' },
  ).catch(async (error) => {
    await logPageState(page, 'tabela de mensalidades da Klini não carregou');
    throw error;
  });
  log('Tabela de mensalidades carregada');
  return frame;
}

const actionsMenuVisible = async (page: Page) => Boolean(await findByText(page, BOLETO_OPTION));

async function openActionsMenu(page: Page, frame: Frame, vencimento: string, log: Log): Promise<void> {
  const result = await frame.evaluate((due) => {
    document.querySelectorAll('[data-rpa-linha]').forEach((el) => el.removeAttribute('data-rpa-linha'));
    const rows: { radio: HTMLInputElement; cells: string[] }[] = [];
    for (const radio of Array.from(document.querySelectorAll<HTMLInputElement>('input[type=radio]'))) {
      const tr = radio.closest('tr');
      if (tr) rows.push({ radio, cells: Array.from(tr.cells).map((c) => c.innerText.replace(/\s+/g, ' ').trim()) });
    }
    const row = rows.find(({ cells }) => cells.some((c) => c.includes(due)));
    if (!row) return { found: false as const, rows: rows.map((r) => r.cells.join(' | ')) };
    row.radio.setAttribute('data-rpa-linha', '1');
    return { found: true as const, text: row.cells.join(' | ') };
  }, vencimento);
  if (!result.found) {
    throw new Error(`Mensalidade com vencimento ${vencimento} não encontrada na Klini. Linhas: ${result.rows.join(' || ') || '(nenhuma)'}`);
  }
  log(`Linha alvo: ${result.text}`);

  const radio = (await frame.$('[data-rpa-linha="1"]'))!;
  const attempts = [
    () => click(radio, 'rádio da linha', log),
    // Rádio já marcado não dispara change: desmarca e clica de novo.
    async () => {
      await radio.evaluate((r) => ((r as HTMLInputElement).checked = false));
      await click(radio, 'rádio da linha', log);
    },
    () =>
      radio.evaluate((r) => {
        (r as HTMLInputElement).checked = true;
        r.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        r.dispatchEvent(new Event('change', { bubbles: true }));
      }),
    () => radio.evaluate((r) => (r.closest('td') as HTMLElement | null)?.click()),
  ];
  for (const [i, attempt] of attempts.entries()) {
    await attempt();
    const opened = await waitFor(() => actionsMenuVisible(page), { timeout: 5000, description: 'menu "Ações"' }).catch(() => false);
    if (opened) {
      log(`Menu "Ações" aberto (tentativa ${i + 1})`);
      return;
    }
  }
  await logPageState(frame, 'menu "Ações" da Klini não abriu');
  throw new Error('Menu flutuante "Ações" da Klini não apareceu após marcar o rádio da linha');
}

interface PdfResponse {
  url: string;
  method: string;
  buffer: Buffer | null;
}

async function capturePdf(page: Page, dir: string, action: () => Promise<void>, baseName: string, log: Log): Promise<string> {
  for (let waited = 0; waited < 5000 && (await listCompleted(dir)).pending; waited += 250) await sleep(250);
  const before = new Set((await listCompleted(dir)).completed);
  const popups: Page[] = [];
  const responses: PdfResponse[] = [];
  const browser = page.browser();

  const onResponse = async (response: HTTPResponse) => {
    const type = (response.headers()['content-type'] ?? '').toLowerCase();
    const disposition = (response.headers()['content-disposition'] ?? '').toLowerCase();
    if (!type.includes('application/pdf') && !(disposition.includes('attachment') && disposition.includes('.pdf'))) return;
    const item: PdfResponse = { url: response.url(), method: response.request().method(), buffer: null };
    responses.push(item);
    item.buffer = await response.buffer().catch(() => null); // sem corpo quando vira download
  };
  const onTarget = async (target: Target) => {
    if (target.type() !== 'page') return;
    const popup = await target.page().catch(() => null);
    if (!popup || popup === page) return;
    popup.on('response', onResponse);
    popups.push(popup);
    log(`Nova aba/popup: ${target.url().slice(0, 120)}`);
  };
  const save = async (buffer: Buffer) => {
    const name = `${baseName}.pdf`;
    await writeFile(path.join(dir, name), buffer);
    return name;
  };

  page.on('response', onResponse);
  browser.on('targetcreated', onTarget);
  try {
    await action();

    const outcome = await waitFor(
      async () => {
        const fresh = (await listCompleted(dir)).completed.filter((name) => !before.has(name));
        if (fresh.length) {
          await sleep(500);
          const name = `${baseName}${path.extname(fresh[0]!).toLowerCase() || '.pdf'}`;
          await rename(path.join(dir, fresh[0]!), path.join(dir, name));
          return { name, origin: 'download direto' };
        }
        const withBody = responses.find((r) => r.buffer && r.buffer.length > 100);
        if (withBody) return { name: await save(withBody.buffer!), origin: `resposta PDF (${withBody.url.slice(0, 100)})` };

        for (const popup of popups) {
          if (popup.isClosed() || !popup.url() || popup.url() === 'about:blank') continue;
          const buffer = await pdfFromPage(popup, false);
          if (buffer) return { name: await save(buffer), origin: `popup (${popup.url().slice(0, 100)})` };
        }
        const withoutBody = responses.find((r) => !r.buffer && r.method === 'GET');
        if (withoutBody) {
          const buffer = await fetchWithSession(page, withoutBody.url);
          if (buffer) return { name: await save(buffer), origin: `refetch (${withoutBody.url.slice(0, 100)})` };
        }
        const embedded = await pdfFromPage(page, true);
        if (embedded) return { name: await save(embedded), origin: 'PDF embutido na página' };
        return null;
      },
      { timeout: DOWNLOAD_TIMEOUT_MS, interval: 1000, description: `PDF "${baseName}"` },
    ).catch(async (error) => {
      const html = popups.find((p) => !p.isClosed() && /^https?:/.test(p.url()));
      if (!html) throw error;
      await sleep(3000);
      return { name: await save(Buffer.from(await html.pdf({ format: 'A4', printBackground: true }))), origin: 'popup HTML impresso' };
    });

    log(`Salvo ${outcome.name} (${outcome.origin})`);
    return outcome.name;
  } catch (error) {
    await logPageState(page, `PDF "${baseName}" da Klini não capturado`);
    throw error;
  } finally {
    page.off('response', onResponse);
    browser.off('targetcreated', onTarget);
    for (const popup of popups) if (!popup.isClosed()) await popup.close().catch(() => undefined);
    await page.bringToFront().catch(() => undefined);
  }
}

async function pdfFromPage(page: Page, embeddedOnly: boolean): Promise<Buffer | null> {
  for (const frame of page.frames()) {
    if (frame.detached) continue;
    const base64 = await frame
      .evaluate(async (onlyEmbedded) => {
        const toBase64 = async (url: string) => {
          const response = await fetch(url, { credentials: 'include' });
          const type = response.headers.get('content-type') ?? '';
          const bytes = new Uint8Array(await response.arrayBuffer());
          const isPdf = type.includes('pdf') || (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46);
          if (!isPdf || bytes.length < 100) return null;
          let binary = '';
          for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(binary);
        };
        const looksLikePdf = (u: string) => /^blob:/.test(u) || /\.pdf(\?|$)/i.test(u) || /pdf|relatorio|boleto|report/i.test(u);
        if (!onlyEmbedded && (document.contentType === 'application/pdf' || /^blob:/.test(location.href))) return toBase64(location.href);
        for (const el of Array.from(document.querySelectorAll('embed, object, iframe'))) {
          const src = (el as HTMLEmbedElement).src || (el as HTMLObjectElement).data || '';
          if (src && src !== 'about:blank' && ((el as HTMLEmbedElement).type === 'application/pdf' || looksLikePdf(src))) {
            const b64 = await toBase64(src).catch(() => null);
            if (b64) return b64;
          }
        }
        return null;
      }, embeddedOnly)
      .catch(() => null);
    if (base64) return Buffer.from(base64, 'base64');
  }
  return null;
}

async function fetchWithSession(page: Page, url: string): Promise<Buffer | null> {
  for (const frame of page.frames()) {
    try {
      if (new URL(frame.url()).origin !== new URL(url).origin) continue;
      const base64 = await frame.evaluate(async (u) => {
        const bytes = new Uint8Array(await (await fetch(u, { credentials: 'include' })).arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(binary);
      }, url);
      const buffer = Buffer.from(base64, 'base64');
      if (buffer.subarray(0, 4).toString() === '%PDF') return buffer;
    } catch {
      continue;
    }
  }
  return null;
}

/** O Chromium headless pode baixar também o PDF capturado por outro caminho: mantém só os arquivos salvos. */
async function keepOnly(dir: string, saved: Set<string>, log: Log): Promise<void> {
  await sleep(1500);
  for (const name of await readdir(dir)) {
    if (saved.has(name)) continue;
    await rm(path.join(dir, name), { force: true });
    log(`Cópia extra descartada: ${name}`);
  }
}
