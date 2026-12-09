import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { Browser, ElementHandle, HTTPResponse, Page } from 'puppeteer-core';
import { listCompleted } from '../../shared/files';
import { competenciaFromVencimento, logPageState, sleep, toBrDate } from '../../shared/portal';
import type { AutomationContext, OperatorAutomation } from '../../shared/types';

// Adaptado de ~/unimed-bot/index.js (Unimed Leste Fluminense, portal PJ).
const LOGIN_URL = 'https://portal.unimedlestefluminense.coop.br/ServicosPortal/Login.aspx?url=/servicosportal/default.aspx';
const MENU = ['Serviços', 'Faturamento', 'Download de Documentos'];
const GRID_READY = 'img[title="Faturas"], [id*="DXCBtn0"]';
const LOADING_PANEL = [
  '.dxlpLoadingPanel',
  '.dxlpLoadingPanelWithContent',
  '.dxgvLoadingPanel',
  '.dxgvLoadingDiv',
  '.dxlpLoadingDiv',
  '[id$="_LP"]',
  '[id$="_LD"]',
  '[id*="LoadingPanel"]',
].join(', ');
const DOWNLOAD_TIMEOUT_MS = 45_000;

const DOCUMENTS = {
  Fatura: { index: 0, terms: ['fatura'] },
  Extrato: { index: 1, terms: ['extrato'] },
} as const;
type DocumentType = keyof typeof DOCUMENTS;
type Log = AutomationContext['log'];

/**
 * Fluxo: login PJ → Serviços > Faturamento > Download de Documentos (ASPxMenu)
 * → linha do vencimento no grid → Fatura (.zip) → recarrega a tela → Extrato (.zip) da mesma linha.
 *
 * - login_operadora / senha_operadora: usuário e senha do portal PJ.
 * - vencimento_fatura: linha do grid (coluna Vencimento, DD/MM/AAAA).
 */
export const unimed: OperatorAutomation = async ({ page, input, downloadDir, log }) => {
  const vencimento = toBrDate(input.vencimento_fatura);
  competenciaFromVencimento(vencimento);

  const capture = new DownloadCapture(downloadDir, log);
  capture.watch(page);
  capture.watchNewTabs(page.browser());

  await login(page, input.login_operadora.trim(), input.senha_operadora, log);
  await openDocuments(page, log);
  const documentsUrl = page.url();

  log(`Alvo: vencimento ${vencimento}`);
  const common = { page, capture, documentsUrl, log };
  const fatura = await downloadDocument({ ...common, type: 'Fatura', vencimento, reloadBefore: false });
  // Depois do download o cliente DevExpress ignora novos callbacks: recarrega a tela antes do Extrato.
  const extrato = await downloadDocument({ ...common, type: 'Extrato', vencimento: fatura.vencimento, reloadBefore: true });

  log(`Arquivos: ${[...fatura.files, ...extrato.files].join(', ')}`);
};

// ---------------------------------------------------------------------------
// DevExpress
// ---------------------------------------------------------------------------

async function waitDevExpressIdle(page: Page, timeout = 30_000): Promise<void> {
  await sleep(250);
  await page.waitForFunction(
    (selector) =>
      !Array.from(document.querySelectorAll(selector)).some((el) => {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }),
    { timeout, polling: 200 },
    LOADING_PANEL,
  );
}

/** Container clicável visível (.dxm-content / a / li) do item de menu com o texto exato. */
async function findMenuItem(page: Page, text: string, timeout: number): Promise<ElementHandle<Element>> {
  const handle = await page.waitForFunction(
    (wanted) => {
      const norm = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      const visible = (el: Element) => {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const target = norm(wanted);
      const candidates = [...Array.from(document.querySelectorAll('span.dx-vam')), ...Array.from(document.querySelectorAll('.dxm-content, a, li'))];
      const el = candidates.find((c) => norm(c.textContent) === target && visible(c));
      if (!el) return null;
      const container = el.closest('.dxm-content, a, li') ?? el;
      return visible(container) ? container : el;
    },
    { timeout, polling: 200 },
    text,
  );
  const element = handle.asElement() as ElementHandle<Element> | null;
  if (!element) throw new Error(`Item de menu "${text}" não encontrado`);
  return element;
}

const menuItemVisible = (page: Page, text: string, timeout: number) =>
  findMenuItem(page, text, timeout).then(
    () => true,
    () => false,
  );

async function navigateMenu(page: Page, items: string[], log: Log): Promise<void> {
  for (const [i, text] of items.entries()) {
    const next = items[i + 1];
    log(`Menu: ${text}`);

    const item = await findMenuItem(page, text, 15_000);
    await item.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
    const box = await item.boundingBox();
    if (!box) throw new Error(`Item de menu "${text}" sem área visível`);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y, { steps: 8 });

    if (next) {
      // O hover costuma abrir o submenu; se não abrir, clica e espera de novo.
      if (!(await menuItemVisible(page, next, 1500))) {
        await page.mouse.click(x, y);
        if (!(await menuItemVisible(page, next, 5000))) {
          await logPageState(page, `submenu "${next}" não abriu`);
          throw new Error(`Submenu "${next}" não abriu após hover/clique em "${text}"`);
        }
      }
    } else {
      await sleep(200);
      await page.mouse.click(x, y);
    }
  }
}

async function openDocuments(page: Page, log: Log): Promise<void> {
  if (await page.$(GRID_READY)) return;
  log(`Navegando: ${MENU.join(' > ')}`);
  await navigateMenu(page, MENU, log);
  await page.waitForSelector(GRID_READY, { visible: true, timeout: 45_000 }).catch(async (error) => {
    await logPageState(page, 'grid de Download de Documentos não carregou');
    throw error;
  });
  await waitDevExpressIdle(page);
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

async function firstVisible(page: Page, selector: string): Promise<ElementHandle<Element> | null> {
  for (const el of await page.$$(selector)) {
    if (await el.isVisible()) return el;
  }
  return null;
}

async function login(page: Page, user: string, password: string, log: Log): Promise<void> {
  log('Acessando o portal da Unimed Leste Fluminense');
  await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60_000 });
  await page.waitForSelector('input[type="password"]', { visible: true, timeout: 30_000 });

  const userField = await firstVisible(page, 'input[type="text"]:not([readonly])');
  const passwordField = await firstVisible(page, 'input[type="password"]');
  if (!userField || !passwordField) throw new Error('Campos de usuário/senha da Unimed não encontrados');

  await userField.click({ count: 3 });
  await userField.type(user, { delay: 50 });
  await passwordField.click({ count: 3 });
  await passwordField.type(password, { delay: 50 });

  const enter = (await page.$('#pgcLogin_btnEntrarPJ_CD')) ?? (await page.$('input[name="pgcLogin$btnEntrarPJ"]'));
  log('Entrando');
  if (enter) await enter.click();
  else await page.keyboard.press('Enter');

  await page
    .waitForFunction(
      () =>
        !document.querySelector('input[type="password"]') ||
        (/servi[cç]os|papel zero/i.test(document.body.innerText) && !/login\.aspx/i.test(location.href)),
      { timeout: 45_000, polling: 500 },
    )
    .catch(() => undefined);
  if (/login\.aspx/i.test(page.url())) {
    await logPageState(page, 'login da Unimed não concluído');
    throw new Error('Login da Unimed não concluído (ainda na página de login). Verifique usuário e senha.');
  }
  await waitDevExpressIdle(page);
  log('Login OK');
}

// ---------------------------------------------------------------------------
// Captura de downloads
// ---------------------------------------------------------------------------

interface InlinePdf {
  buffer: Buffer;
  at: number;
  consumed: boolean;
}

/**
 * Arquivos de cada clique: download normal (attachment .zip, gravado em `dir` pelo openPage)
 * ou PDF exibido inline (nova aba/iframe/blob), capturado do tráfego de rede.
 */
class DownloadCapture {
  private readonly inline: InlinePdf[] = [];
  private readonly watched = new WeakSet<Page>();
  private readonly ours = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly log: Log,
  ) {}

  watch(page: Page): void {
    if (this.watched.has(page)) return;
    this.watched.add(page);
    page.on('response', (response) => void this.captureInline(response));
  }

  watchNewTabs(browser: Browser): void {
    browser.on('targetcreated', async (target) => {
      if (target.type() !== 'page') return;
      const page = await target.page().catch(() => null);
      if (page) this.watch(page);
    });
  }

  async snapshot(): Promise<Set<string>> {
    return new Set((await listCompleted(this.dir)).completed);
  }

  /** Primeiro arquivo recebido após `since`, salvo como `baseName.<ext>`. */
  async waitForFile(since: number, before: Set<string>, baseName: string, timeoutMs: number): Promise<{ file: string; origin: string } | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pdf = this.inline.find((p) => p.at >= since && !p.consumed);
      if (pdf) {
        pdf.consumed = true;
        const file = this.uniqueName(baseName, '.pdf');
        await writeFile(path.join(this.dir, file), pdf.buffer);
        this.ours.add(file);
        return { file, origin: 'inline' };
      }

      const { completed, pending } = await listCompleted(this.dir);
      const fresh = completed.find((name) => !before.has(name) && !this.ours.has(name));
      if (fresh && !pending) {
        const file = this.uniqueName(baseName, path.extname(fresh).toLowerCase() || '.pdf');
        await rename(path.join(this.dir, fresh), path.join(this.dir, file));
        this.ours.add(file);
        return { file, origin: 'download' };
      }
      await sleep(300);
    }
    return null;
  }

  /** Descarta capturas duplicadas que cheguem logo após uma captura válida. */
  async discardExtras(before: Set<string>, graceMs = 2000): Promise<void> {
    await sleep(graceMs);
    for (const pdf of this.inline) pdf.consumed = true;
    for (const name of (await listCompleted(this.dir)).completed) {
      if (before.has(name) || this.ours.has(name)) continue;
      await rm(path.join(this.dir, name), { force: true });
      this.log(`Arquivo duplicado descartado: ${name}`);
    }
  }

  /** Extrai o .zip para `dir` com o nome base e o remove; devolve os arquivos gravados. */
  async unzip(zipName: string, baseName: string): Promise<string[]> {
    const zipPath = path.join(this.dir, zipName);
    const files: string[] = [];
    for (const entry of extractZip(await readFile(zipPath))) {
      const ext = path.extname(entry.name).toLowerCase();
      const file = this.uniqueName(baseName, ext);
      await writeFile(path.join(this.dir, file), entry.content);
      this.ours.add(file);
      files.push(file);
    }
    await rm(zipPath, { force: true });
    this.ours.delete(zipName);
    return files;
  }

  private uniqueName(baseName: string, ext: string): string {
    let name = `${baseName}${ext}`;
    for (let n = 2; existsSync(path.join(this.dir, name)); n++) name = `${baseName}_${n}${ext}`;
    return name;
  }

  private async captureInline(response: HTTPResponse): Promise<void> {
    try {
      const headers = response.headers();
      const type = (headers['content-type'] ?? '').toLowerCase();
      const disposition = (headers['content-disposition'] ?? '').toLowerCase();
      const looksLikePdf = type.includes('pdf') || /\.pdf\b/.test(disposition) || /\.pdf(\?|$)/i.test(response.url());
      // Anexos chegam como download normal na pasta.
      if (!looksLikePdf || disposition.startsWith('attachment') || response.status() !== 200) return;
      const buffer = await response.buffer();
      if (buffer.subarray(0, 4).toString() !== '%PDF') return;
      this.inline.push({ buffer, at: Date.now(), consumed: false });
    } catch {
      // corpo indisponível (aba fechada)
    }
  }
}

/** Lê um .zip sem dependências (métodos stored e deflate). */
function extractZip(zip: Buffer): { name: string; content: Buffer }[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('ZIP inválido baixado da Unimed');
  const total = zip.readUInt16LE(end + 10);
  let pos = zip.readUInt32LE(end + 16);

  const entries: { name: string; content: Buffer }[] = [];
  for (let i = 0; i < total; i++) {
    const method = zip.readUInt16LE(pos + 10);
    const size = zip.readUInt32LE(pos + 20);
    const nameLength = zip.readUInt16LE(pos + 28);
    const extraLength = zip.readUInt16LE(pos + 30);
    const commentLength = zip.readUInt16LE(pos + 32);
    const localOffset = zip.readUInt32LE(pos + 42);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
    pos += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;

    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const data = zip.subarray(dataStart, dataStart + size);
    if (method === 0) entries.push({ name, content: Buffer.from(data) });
    else if (method === 8) entries.push({ name, content: inflateRawSync(data) });
    else throw new Error(`Compressão ZIP não suportada (método ${method}) em ${name}`);
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Grid de documentos
// ---------------------------------------------------------------------------

/**
 * Marca o botão (Fatura/Extrato) da linha do vencimento. Os ids DXCBtnN são sequenciais no grid
 * inteiro (linha 2 = DXCBtn2/DXCBtn3): o botão é achado pelo title/alt da imagem, com o índice na linha como fallback.
 */
async function findDocumentButton(page: Page, vencimento: string, type: DocumentType): Promise<ElementHandle<Element>> {
  const { index, terms } = DOCUMENTS[type];
  const result = await page.evaluate(
    (due, buttonIndex, buttonTerms, mark) => {
      const BUTTON = '[id*="DXCBtn"], img[title="Faturas"]';
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      document.querySelectorAll('[data-rpa-doc]').forEach((el) => el.removeAttribute('data-rpa-doc'));

      let rows = Array.from(document.querySelectorAll<HTMLTableRowElement>('tr[id*="DXDataRow"]'));
      if (!rows.length) {
        // <tr> mais interno que contém botões (ignora tabelas de layout)
        rows = Array.from(document.querySelectorAll<HTMLTableRowElement>('tr')).filter(
          (tr) => tr.querySelector(BUTTON) && !Array.from(tr.querySelectorAll('tr')).some((sub) => sub.querySelector(BUTTON)),
        );
      }

      const headers = Array.from(document.querySelectorAll('.dxgvHeader')).map((h) => (h.textContent ?? '').trim().toLowerCase());
      const dueColumn = headers.indexOf('vencimento');
      const dueOf = (tr: HTMLTableRowElement) => {
        const cell = dueColumn >= 0 ? tr.children[dueColumn] : null;
        return ((cell ?? tr).textContent?.match(/\d{2}\/\d{2}\/\d{4}/) ?? [''])[0];
      };

      const row = rows.find((tr) => dueOf(tr) === due);
      if (!row) return { found: false as const, available: rows.map(dueOf).filter(Boolean) };

      const seen = new Set<Element>();
      const buttons = Array.from(row.querySelectorAll('[id*="DXCBtn"], img[title], img[alt]'))
        .map((el) => el.closest('a, [id*="DXCBtn"], [onclick]') ?? el)
        .filter((el) => (seen.has(el) ? false : (seen.add(el), visible(el))));
      const label = (el: Element) =>
        [
          (el as HTMLElement).title,
          el.getAttribute('alt'),
          el.textContent,
          ...Array.from(el.querySelectorAll('img')).flatMap((img) => [img.title, img.alt]),
        ]
          .join(' ')
          .toLowerCase();
      const button = buttons.find((b) => buttonTerms.some((t) => label(b).includes(t))) ?? buttons[buttonIndex];
      if (!button) return { found: true as const, marked: false };
      button.setAttribute('data-rpa-doc', mark);
      return { found: true as const, marked: true };
    },
    vencimento,
    index,
    [...terms],
    type,
  );

  if (!result.found) {
    throw new Error(
      `Nenhuma linha com vencimento ${vencimento} no grid da Unimed. Vencimentos disponíveis: ${result.available.join(' | ') || '(nenhum)'}`,
    );
  }
  const button = result.marked ? await page.$(`[data-rpa-doc="${type}"]`) : null;
  if (!button) throw new Error(`Botão "${type}" não encontrado na linha do vencimento ${vencimento}`);
  return button;
}

async function closeExtraTabs(page: Page): Promise<void> {
  for (const tab of await page.browser().pages()) {
    if (tab !== page && !tab.isClosed()) await tab.close().catch(() => undefined);
  }
  await page.bringToFront();
}

/** Recarrega a tela de documentos via GET (nunca reenvia o POST do postback). */
async function reloadDocuments(page: Page, documentsUrl: string, log: Log): Promise<void> {
  await closeExtraTabs(page);
  await page.goto(documentsUrl, { waitUntil: 'networkidle2', timeout: 60_000 });
  await openDocuments(page, log);
}

/**
 * O botão dispara um callback que redireciona o frame para DownloadDocumento.aspx (attachment .zip).
 * Até 2 tentativas; devolve o vencimento da linha e os arquivos gravados.
 */
async function downloadDocument(args: {
  page: Page;
  capture: DownloadCapture;
  documentsUrl: string;
  vencimento: string;
  type: DocumentType;
  reloadBefore: boolean;
  log: Log;
}): Promise<{ vencimento: string; files: string[] }> {
  const { page, capture, documentsUrl, vencimento, type, reloadBefore, log } = args;
  const baseName = `${type}_UNIMED_${vencimento.split('/').reverse().join('-')}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (reloadBefore || attempt > 1) {
      if (attempt > 1) log(`${type}: nenhum arquivo recebido; tentando de novo`);
      await reloadDocuments(page, documentsUrl, log);
    }

    await waitDevExpressIdle(page);
    const button = await findDocumentButton(page, vencimento, type);
    const before = await capture.snapshot();
    const since = Date.now();
    log(`${type}: clicando na linha com vencimento ${vencimento} (tentativa ${attempt})`);
    await button.click({ delay: 60 });
    await button.dispose();

    const received = await capture.waitForFile(since, before, baseName, DOWNLOAD_TIMEOUT_MS);
    await waitDevExpressIdle(page).catch(() => undefined);
    if (!received) continue;

    await capture.discardExtras(before);
    await closeExtraTabs(page);

    const files = received.file.endsWith('.zip') ? await capture.unzip(received.file, baseName) : [received.file];
    if (!files.some((f) => f.toLowerCase().endsWith('.pdf'))) {
      throw new Error(`${type}: arquivo baixado da Unimed não contém PDF (${files.join(', ')})`);
    }
    log(`${type}: ${files.join(', ')} (${received.origin})`);
    return { vencimento, files };
  }

  await logPageState(page, `${type} da Unimed não baixado`);
  throw new Error(`${type} da Unimed: download não concluído após 2 tentativas`);
}
