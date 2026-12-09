import { readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ElementHandle, Page, Target } from 'puppeteer-core';
import { listCompleted } from '../../shared/files';
import { competenciaFromVencimento, logPageState, sleep, toBrDate } from '../../shared/portal';
import type { AutomationContext, OperatorAutomation } from '../../shared/types';

// Adaptado de ~/leveSaude-bot/index.js (portal Solus da empresa).
const SITE_URL = 'https://www.levesaude.com.br/';
const COMPANY_PORTAL_URL = 'https://web.solus.levesaude.com.br/empresa/index.php';
const TIMEOUT_MS = 45_000;

type Log = AutomationContext['log'];
interface DocumentRow {
  id: string;
  documento: string;
  vencimento: string;
  valor: string;
  situacao: string;
}

/**
 * Fluxo: site → Entrar > Empresa (portal Solus) → login → contrato com "Possui Boletos = SIM"
 * → Boletos > Relação boletos → "Apenas mensalidades em aberto" → "+" da linha do vencimento
 * → Boleto (impressora) + Demonstrativo (Fatura PDF), ambos abertos na popup abreAnexo.php.
 *
 * - login_operadora / senha_operadora: login (CNPJ) e senha da área Empresa.
 * - vencimento_fatura: linha da Relação de documentos.
 * - cliente: desempata entre contratos com boletos (senão, o primeiro).
 */
export const leveSaude: OperatorAutomation = async ({ page, input, downloadDir, log }) => {
  const vencimento = toBrDate(input.vencimento_fatura);
  competenciaFromVencimento(vencimento);

  page.on('dialog', async (dialog) => {
    log(`Alerta do portal: ${dialog.message()}`);
    await dialog.accept().catch(() => undefined);
  });

  await openCompanyPortal(page, log);
  await login(page, input.login_operadora.trim(), input.senha_operadora, log);
  await selectContractWithBoletos(page, input.cliente, log);
  await openBoletosList(page, log);
  await ensureOnlyOpen(page, log);
  const doc = await expandDueDateRow(page, vencimento, log);

  const suffix = `${doc.vencimento.split('/').reverse().join('-')}_doc${doc.documento}`;
  const errors: string[] = [];
  const saved = new Set<string>();

  log('Boleto: Imprimir Boleto');
  const boletoButton = await page.$(`${doc.panelSel} button[title="Boleto"]`);
  if (!boletoButton) errors.push('Botão "Imprimir Boleto" não existe para este vencimento (boleto ainda não emitido?)');
  else
    await downloadPdf(page, boletoButton, downloadDir, `Boleto_LeveSaude_${suffix}.pdf`, log).then(
      (file) => saved.add(file),
      (e: Error) => errors.push(`Boleto: ${e.message}`),
    );

  log('Demonstrativo: Fatura PDF');
  const faturaButton = await page.$(`${doc.panelSel} button[title="Fatura PDF"]`);
  if (!faturaButton) errors.push('Botão "Fatura PDF" não encontrado nos detalhes');
  else
    await downloadPdf(page, faturaButton, downloadDir, `Demonstrativo_LeveSaude_${suffix}.pdf`, log).then(
      (file) => saved.add(file),
      (e: Error) => errors.push(`Demonstrativo: ${e.message}`),
    );

  await keepOnly(downloadDir, saved, log);
  if (errors.length) {
    await logPageState(page, 'download da Leve Saúde incompleto');
    throw new Error(`Leve Saúde: ${errors.join(' | ')}`);
  }
};

/**
 * No Chromium headless (sem visualizador de PDF) o PDF embutido na popup também pode cair como
 * download na pasta: mantém só os arquivos salvos pelo fluxo, para o runner não devolver duplicados.
 */
async function keepOnly(dir: string, saved: Set<string>, log: Log): Promise<void> {
  await sleep(1500);
  const { completed } = await listCompleted(dir);
  for (const name of await readdir(dir)) {
    if (saved.has(name)) continue;
    await rm(path.join(dir, name), { force: true });
    if (completed.includes(name)) log(`Cópia extra descartada: ${name}`);
  }
}

/** Clique com mouse real no centro do elemento (ícones Font Awesome podem ter altura ~0). */
async function mouseClick(page: Page, handle: ElementHandle<Element>): Promise<void> {
  await handle.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
  await sleep(300);
  const box = await handle.boundingBox();
  if (!box) throw new Error('Elemento sem área visível para clicar');
  const x = box.x + box.width / 2;
  const y = box.y + Math.max(box.height, 1) / 2;
  await page.mouse.move(x, y);
  await sleep(100);
  await page.mouse.click(x, y);
}

async function findByText(page: Page, selector: string, text: string): Promise<ElementHandle<Element> | null> {
  const handle = await page.evaluateHandle(
    (sel, wanted) => {
      const norm = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      return Array.from(document.querySelectorAll(sel)).find((el) => norm(el.textContent) === norm(wanted)) ?? null;
    },
    selector,
    text,
  );
  const element = handle.asElement() as ElementHandle<Element> | null;
  if (!element) await handle.dispose();
  return element;
}

async function openCompanyPortal(page: Page, log: Log): Promise<void> {
  log('Acessando o site da Leve Saúde');
  let portalUrl = COMPANY_PORTAL_URL;
  try {
    await page.goto(SITE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    // "Entrar > Empresa" é um link target=_blank: lê o href e abre na mesma aba.
    const href = await page
      .waitForFunction(
        () =>
          (Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]')).find(
            (a) => a.textContent?.trim() === 'Empresa' && /\/empresa\//.test(a.href),
          )?.href ?? null),
        { timeout: 20_000 },
      )
      .then((h) => h.jsonValue());
    if (href) portalUrl = href;
    log('Link "Entrar > Empresa" encontrado');
  } catch (error) {
    log(`Link "Entrar > Empresa" não encontrado no site (${(error as Error).message}); usando a URL direta do portal`);
  }
  await page.goto(portalUrl, { waitUntil: 'networkidle2', timeout: 60_000 });
}

async function login(page: Page, user: string, password: string, log: Log): Promise<void> {
  log('Preenchendo login e senha');
  await page.waitForSelector('#operador', { visible: true, timeout: 30_000 });
  await page.click('#operador', { count: 3 });
  await page.type('#operador', user, { delay: 40 });
  await page.click('#senha', { count: 3 });
  await page.type('#senha', password, { delay: 40 });

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: TIMEOUT_MS }).catch(() => null),
    page.click('#entrar'),
  ]);

  if (!/principal\.php/.test(page.url())) {
    const message = await page.$eval('.modal.show', (m) => (m as HTMLElement).innerText.trim()).catch(() => '');
    await logPageState(page, 'login da Leve Saúde não concluído');
    throw new Error(`Login da Leve Saúde não concluído${message ? `: ${message}` : ''}`);
  }
  log('Login OK');
}

/**
 * Ativa o contrato com "Possui Boletos = SIM" em #tabelaVinculos. Logo após o login o portal
 * dispara sozinho um alteraSelecionado() que ativa outro contrato e recarrega: confere em loop.
 */
async function selectContractWithBoletos(page: Page, cliente: string, log: Log): Promise<void> {
  log('Selecionando contrato com "Possui Boletos = SIM"');
  const wanted = cliente.replace(/\s+/g, ' ').trim().toUpperCase();

  for (let attempt = 1; attempt <= 4; attempt++) {
    await page.waitForNetworkIdle({ idleTime: 1500, timeout: TIMEOUT_MS }).catch(() => null);
    await page.waitForSelector('#tabelaVinculos tbody tr', { timeout: TIMEOUT_MS });

    const contracts = await page.$$eval('#tabelaVinculos tbody tr', (rows) =>
      rows.map((tr) => {
        const cells = (tr as HTMLTableRowElement).cells;
        return {
          codigo: tr.querySelector('.vinculo-codigo')?.textContent?.trim() ?? '',
          nome: tr.querySelector('.vinculo-nome')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
          possuiBoletos: (cells[cells.length - 1]?.textContent ?? '').trim().toUpperCase() === 'SIM',
          ativo: Boolean(tr.querySelector('.fa-hand-point-right')),
        };
      }),
    );

    const withBoletos = contracts.map((c, index) => ({ ...c, index })).filter((c) => c.possuiBoletos);
    if (!withBoletos.length) throw new Error('Nenhum contrato com "Possui Boletos = SIM" na Relação de contratos da Leve Saúde');
    const target = (wanted && withBoletos.find((c) => c.nome.toUpperCase().includes(wanted))) || withBoletos[0]!;

    if (target.ativo) {
      log(`Contrato ativo: ${target.codigo} - ${target.nome}`);
      return;
    }

    log(`Ativando contrato ${target.codigo} (tentativa ${attempt})`);
    const firstCell = await page.$(`#tabelaVinculos tbody tr:nth-child(${target.index + 1}) td:first-child`);
    if (!firstCell) continue;
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: TIMEOUT_MS }).catch(() => null),
      mouseClick(page, firstCell),
    ]);
  }
  throw new Error('Não foi possível ativar o contrato com boletos na Leve Saúde');
}

/** Menu Boletos > Relação boletos (dropdown Bootstrap 5); clica no próprio <a>, não no <li>. */
async function openBoletosList(page: Page, log: Log): Promise<void> {
  log('Navegando: Boletos > Relação boletos');
  const toggle = await findByText(page, '#menu_nav a.dropdown-toggle', 'Boletos');
  if (!toggle) throw new Error('Menu "Boletos" não encontrado na barra superior da Leve Saúde');
  const item = await findByText(page, '#menu_nav a.dropdown-item', 'Relação boletos');
  if (!item) throw new Error('Item "Relação boletos" não encontrado no menu da Leve Saúde');
  const href = await item.evaluate((a) => (a as HTMLAnchorElement).href);

  // A lista é carregada por um segundo GET (...boletos?token=...).
  const listLoaded = page
    .waitForResponse((r) => /mensalidades\/pagamentos\/boletos\?token=/.test(r.url()), { timeout: TIMEOUT_MS })
    .catch(() => null);

  try {
    await mouseClick(page, toggle);
    await page.waitForFunction((el) => Boolean(el.closest('.dropdown-menu')?.classList.contains('show')), { timeout: 5000 }, item);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2', timeout: TIMEOUT_MS }), mouseClick(page, item)]);
  } catch (error) {
    log(`Clique no menu falhou (${(error as Error).message}); abrindo o link do menu diretamente`);
    await page.goto(href, { waitUntil: 'networkidle2', timeout: TIMEOUT_MS });
  }

  await listLoaded;
  await waitDocumentsList(page);
  log('Tela "Relação de documentos" carregada');
}

async function waitDocumentsList(page: Page): Promise<void> {
  await page.waitForFunction(
    () => document.querySelector('li[id^="row-doc"]') || /Nenhum registro foi encontrado/i.test(document.body.innerText),
    { timeout: TIMEOUT_MS },
  );
  await sleep(500);
}

async function ensureOnlyOpen(page: Page, log: Log): Promise<void> {
  const checkbox = await page.$('#op_apenas_aberto');
  if (!checkbox) {
    log('Aviso: checkbox "Apenas mensalidades em aberto" não encontrada');
    return;
  }
  if (await checkbox.evaluate((c) => (c as HTMLInputElement).checked)) return;

  log('Marcando "Apenas mensalidades em aberto"');
  const reloaded = page
    .waitForResponse((r) => /boletos\?token=.*op_apenas_aberto=S/.test(r.url()), { timeout: 15_000 })
    .catch(() => null);
  await mouseClick(page, checkbox);
  await reloaded;
  await waitDocumentsList(page);
}

/** Localiza a linha do vencimento e expande os detalhes (botão "+"). */
async function expandDueDateRow(page: Page, vencimento: string, log: Log): Promise<DocumentRow & { panelSel: string }> {
  const rows: DocumentRow[] = await page.$$eval('li[id^="row-doc"]', (items) =>
    items.map((li) => {
      const cols = Array.from(li.children).filter((c) => c.tagName === 'DIV' && !c.classList.contains('collapse'));
      const text = (i: number) => (cols[i]?.textContent ?? '').replace(/\s+/g, ' ').trim();
      return { id: li.id, documento: text(0), vencimento: text(1), valor: text(3), situacao: text(4) };
    }),
  );

  if (!rows.length) {
    await logPageState(page, 'nenhum documento na Relação de documentos');
    throw new Error('Nenhum documento em aberto listado na "Relação de documentos" da Leve Saúde');
  }
  log(`Documentos: ${rows.map((r) => `${r.vencimento} ${r.valor} ${r.situacao} (doc ${r.documento})`).join(' | ')}`);

  const target = rows.find((r) => r.vencimento === vencimento);
  if (!target) {
    throw new Error(
      `Cobrança com vencimento ${vencimento} não encontrada na Leve Saúde. Em aberto: ${rows.map((r) => r.vencimento).join(', ')}`,
    );
  }
  log(`Linha alvo: vencimento ${target.vencimento} (doc ${target.documento})`);

  const icon = await page.$(`#${target.id} i[data-bs-toggle="collapse"]`);
  if (!icon) throw new Error(`Botão "+" da linha ${target.vencimento} não encontrado`);
  const panelSel = await icon.evaluate((i) => i.getAttribute('href') ?? '');

  await mouseClick(page, icon);
  const opened = await page.waitForSelector(`${panelSel}.show`, { timeout: 5000 }).catch(() => null);
  if (!opened) {
    log('Clique no "+" não expandiu; abrindo o painel via Bootstrap');
    await page.evaluate((sel) => {
      const w = window as unknown as { bootstrap: { Collapse: { getOrCreateInstance(el: Element | null): { show(): void } } } };
      w.bootstrap.Collapse.getOrCreateInstance(document.querySelector(sel)).show();
    }, panelSel);
    await page.waitForSelector(`${panelSel}.show`, { timeout: 5000 });
  }
  await sleep(600);
  return { ...target, panelSel };
}

/**
 * Clica num botão que abre o PDF e salva em `dir/fileName`. O portal faz window.open(..., 'janela')
 * → /comum/abreAnexo.php (HTML que embute o PDF; o PDF bruto está em ...&raw=1).
 * Também cobre download direto (pasta de downloads) e popups blob:/.pdf.
 */
async function downloadPdf(page: Page, button: ElementHandle<Element>, dir: string, fileName: string, log: Log): Promise<string> {
  const browser = page.browser();
  const target = path.join(dir, fileName);
  // Cópia do PDF anterior ainda baixando (ver keepOnly) não pode ser confundida com este documento.
  for (let waited = 0; waited < 5000 && (await listCompleted(dir)).pending; waited += 250) await sleep(250);
  const before = new Set((await listCompleted(dir)).completed);

  let popupTarget: Target | null = null;
  let resolvePopup!: () => void;
  const popupOpened = new Promise<'popup'>((resolve) => {
    resolvePopup = () => resolve('popup');
  });
  const onTarget = (t: Target) => {
    if (t.type() !== 'page' || popupTarget) return;
    const url = t.url();
    if (/abreAnexo\.php/.test(url) || url.startsWith('blob:') || /\.pdf(\?|$)/i.test(url)) {
      popupTarget = t;
      resolvePopup();
    }
  };

  let stopPolling = false;
  const downloaded = (async () => {
    while (!stopPolling) {
      const { completed, pending } = await listCompleted(dir);
      const fresh = completed.find((name) => !before.has(name));
      if (fresh && !pending) return { kind: 'download' as const, name: fresh };
      await sleep(400);
    }
    return null;
  })();

  browser.on('targetcreated', onTarget);
  browser.on('targetchanged', onTarget);
  try {
    await mouseClick(page, button);
    let outcome = await Promise.race([popupOpened, downloaded, sleep(TIMEOUT_MS).then(() => 'timeout' as const)]);
    if (outcome === 'timeout' || outcome === null) throw new Error('Nenhuma janela de PDF/download foi aberta');
    // Se a popup abriu junto, ela é a fonte confiável (o arquivo na pasta pode ser a cópia do headless).
    if (outcome !== 'popup' && (await Promise.race([popupOpened, sleep(1000).then(() => null)]))) outcome = 'popup';

    if (outcome !== 'popup') {
      await rename(path.join(dir, outcome.name), target);
      log(`Salvo (download direto): ${fileName}`);
      return fileName;
    }

    const popupUrl = (popupTarget as Target | null)?.url() ?? '';
    // Baixa os bytes a partir da página principal, com os cookies da sessão.
    const base64 = await page
      .evaluate(async (url) => {
        const toBase64 = async (response: Response) => {
          const bytes = new Uint8Array(await response.arrayBuffer());
          let binary = '';
          for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(binary);
        };
        const isPdf = (b64: string) => atob(b64.slice(0, 8)).startsWith('%PDF');

        const candidates = /abreAnexo\.php/.test(url) ? [`${url}${url.includes('?') ? '&' : '?'}raw=1`, url] : [url];
        for (const candidate of candidates) {
          const response = await fetch(candidate, { credentials: 'include' });
          if ((response.headers.get('content-type') ?? '').includes('html')) {
            // HTML que embute o PDF: segue o src do iframe/embed/object.
            const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
            const embed = doc.querySelector('iframe[src], embed[src], object[data]');
            const link = embed && (embed.getAttribute('src') ?? embed.getAttribute('data'));
            if (link) {
              const b64 = await toBase64(await fetch(new URL(link, candidate).href, { credentials: 'include' }));
              if (isPdf(b64)) return b64;
            }
            continue;
          }
          const b64 = await toBase64(response);
          if (isPdf(b64)) return b64;
        }
        return null;
      }, new URL(popupUrl, page.url()).href)
      .catch(() => null);

    let buffer = base64 ? Buffer.from(base64, 'base64') : null;

    // blob: só pode ser lido de dentro da própria popup.
    if (!buffer) {
      const popup = await (popupTarget as Target | null)?.page();
      const b64 = await popup
        ?.evaluate(async () => {
          const bytes = new Uint8Array(await (await fetch(location.href)).arrayBuffer());
          let binary = '';
          for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(binary);
        })
        .catch(() => null);
      if (b64) buffer = Buffer.from(b64, 'base64');
    }

    if (!buffer || buffer.subarray(0, 4).toString() !== '%PDF') throw new Error(`Não foi possível obter um PDF válido de ${popupUrl}`);
    await writeFile(target, buffer);
    log(`Salvo: ${fileName} (${(buffer.length / 1024).toFixed(1)} KB)`);
    return fileName;
  } finally {
    stopPolling = true;
    browser.off('targetcreated', onTarget);
    browser.off('targetchanged', onTarget);
    // Fecha a popup para o próximo window.open('', 'janela') gerar um alvo novo.
    const popup = await (popupTarget as Target | null)?.page().catch(() => null);
    if (popup && !popup.isClosed()) await popup.close().catch(() => undefined);
    await page.bringToFront();
  }
}
