import type { Page } from 'puppeteer-core';
import { waitForDownloads } from '../../shared/files';
import { clickByText, clickByTextOrFail, competenciaFromVencimento, sleep, toBrDate } from '../../shared/portal';
import type { OperatorAutomation } from '../../shared/types';

// Adaptado de ~/amil-bot/index.js (Gestor de empresa → Gestão Financeira e Demonstrativos).
const PORTAL_URL = 'https://institucional.amil.com.br/';
const CONTRACT_DROPDOWN = 'div.rw-dropdown-list-input';
const INVOICE_NUMBER = /^\d{5,}$/;

/**
 * Fluxo: Entrar → Gestor de empresa (nova aba) → login → Consultar Faturas Emitidas
 * (contrato + competência) → baixa a fatura → Demonstrativo Analítico em PDF da mesma fatura.
 *
 * - login_operadora / senha_operadora: usuário e senha do Gestor de empresa.
 * - cliente: nome (ou parte) do contrato no dropdown (ex.: "JCM ENGENHARIA PROJETOS REFORMAS").
 * - competência: mês/ano do vencimento_fatura; a linha da fatura é escolhida pela data de vencimento.
 */
export const amil: OperatorAutomation = async ({ page, input, downloadDir, log }) => {
  const competencia = competenciaFromVencimento(input.vencimento_fatura);
  const vencimento = toBrDate(input.vencimento_fatura);

  log('Acessando portal institucional da Amil');
  await page.goto(PORTAL_URL, { waitUntil: 'networkidle2', timeout: 60_000 });
  await sleep(1500);
  await clickByText(page, 'Aceitar', 'button');
  await sleep(500);
  // Na AWS o portal pode demorar a renderizar o cabeçalho; espera o "Entrar" antes de desistir.
  await page
    .waitForFunction(
      () => Array.from(document.querySelectorAll('button, a')).some((el) => el.textContent?.trim().toLowerCase().includes('entrar')),
      { timeout: 20_000 },
    )
    .catch(() => undefined);
  await clickByTextOrFail(page, 'Entrar', 'button, a');

  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('span.d-block')).some((s) => s.textContent?.trim() === 'Gestor de empresa'),
    { timeout: 10_000 },
  );
  await sleep(500);

  log('Abrindo "Gestor de empresa"');
  const browser = page.browser();
  const pagesBefore = await browser.pages();
  const clickedGestor = await page.evaluate(() => {
    const span = Array.from(document.querySelectorAll<HTMLElement>('span.d-block')).find((s) => s.textContent?.trim() === 'Gestor de empresa');
    if (!span) return false;
    ((span.closest('a, button, [role="button"], li') as HTMLElement | null) ?? span).click();
    return true;
  });
  if (!clickedGestor) throw new Error('Opção "Gestor de empresa" não encontrada');

  await sleep(3000);
  const portal = (await browser.pages()).find((p) => !pagesBefore.includes(p)) ?? page;
  portal.setDefaultTimeout(45_000);
  await portal.bringToFront();

  log('Preenchendo login');
  await portal.waitForSelector('input[type="password"]', { visible: true, timeout: 30_000 });
  const [userField] = await portal.$$('input[type="text"], input:not([type])');
  const passwordField = await portal.$('input[type="password"]');
  if (!userField || !passwordField) throw new Error('Campos de login da Amil não encontrados');

  await userField.click({ count: 3 });
  await userField.type(input.login_operadora, { delay: 70 });
  await passwordField.click({ count: 3 });
  await passwordField.type(input.senha_operadora, { delay: 70 });
  await sleep(600);
  await clickByTextOrFail(portal, 'Entrar', 'button, input[type="submit"]');

  log('Aguardando painel do Gestor de Empresa');
  await portal
    .waitForFunction(() => document.body.innerText.includes('Gestão Financeira e Demonstrativos'), { timeout: 45_000 })
    .catch(() => {
      throw new Error('Painel do Gestor de Empresa não carregou (login recusado?)');
    });
  await sleep(1500);
  await clickByTextOrFail(portal, 'Gestão Financeira e Demonstrativos');

  log('Consultar Faturas Emitidas');
  const consultarLink = 'a.nav-link[href="#/consultar-faturas-emitidas"]';
  await portal.waitForSelector(consultarLink, { visible: true, timeout: 15_000 });
  await sleep(500);
  await portal.$eval(consultarLink, (link) => (link as HTMLElement).click());

  await portal.waitForSelector(CONTRACT_DROPDOWN, { visible: true, timeout: 30_000 });
  await sleep(1000);

  log(`Contrato "${input.cliente}", competência ${competencia}`);
  await selectContract(portal, input.cliente);
  await sleep(1000);
  await fillMonthField(portal, 0, competencia);
  await sleep(600);
  await fillMonthField(portal, 1, competencia);
  await sleep(800);

  await portal.waitForSelector('button[name="add-button"]', { visible: true, timeout: 10_000 });
  await portal.$eval('button[name="add-button"]', (btn) => (btn as HTMLElement).click());

  log('Aguardando faturas na tabela');
  await portal
    .waitForFunction(
      () => Array.from(document.querySelectorAll('a')).some((a) => /^\d{5,}$/.test(a.textContent?.trim() ?? '')),
      { timeout: 25_000 },
    )
    .catch(() => {
      throw new Error(`Nenhuma fatura encontrada para a competência ${competencia}`);
    });
  await sleep(1000);

  const invoice = await locateInvoice(portal, vencimento);
  log(
    invoice.matchedDueDate
      ? `Fatura ${invoice.numero} (vencimento ${vencimento}) encontrada`
      : `Vencimento ${vencimento} não aparece na tabela; usando a primeira fatura da competência: ${invoice.numero}`,
  );
  await portal.mouse.move(invoice.x, invoice.y);
  await sleep(200);
  await portal.mouse.click(invoice.x, invoice.y);
  await waitForDownloads(downloadDir, { expectedCount: 1 });
  log('Fatura baixada');

  log('Demonstrativo Analítico do Faturamento');
  await clickByTextOrFail(portal, 'Demonstrativo Analítico do Faturamento', 'a.nav-link, button, a, span');
  await portal.waitForSelector(CONTRACT_DROPDOWN, { visible: true, timeout: 30_000 });
  await sleep(1000);
  await selectContract(portal, input.cliente);
  await sleep(600);
  await clickByTextOrFail(portal, 'Buscar', 'button');
  await sleep(3500);
  await clickByTextOrFail(portal, 'PDF', 'button, label, span, div');
  await sleep(800);

  const checked = await portal.evaluate((numero) => {
    const row = Array.from(document.querySelectorAll('table tbody tr, [role="row"]')).find((tr) => tr.textContent?.includes(numero));
    const checkbox = row?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (checkbox && !checkbox.checked) checkbox.click();
    return Boolean(checkbox?.checked);
  }, invoice.numero);
  if (!checked) throw new Error(`Não foi possível marcar a fatura ${invoice.numero} no Demonstrativo`);

  await sleep(800);
  await clickByTextOrFail(portal, 'Baixar selecionadas', 'button');
  const files = await waitForDownloads(downloadDir, { expectedCount: 2 });
  log(`Arquivo(s) baixado(s): ${files.join(', ')}`);
};

async function selectContract(page: Page, contract: string): Promise<void> {
  await page.waitForSelector(CONTRACT_DROPDOWN, { visible: true, timeout: 15_000 });
  await page.click(CONTRACT_DROPDOWN);
  await page.waitForSelector('ul.rw-list li.rw-list-option, [role="option"]', { visible: true, timeout: 10_000 });
  await sleep(500);

  const selected = await page.evaluate((term) => {
    const options = Array.from(document.querySelectorAll<HTMLElement>('ul.rw-list li.rw-list-option, [role="option"]'));
    const option = options.find((li) => li.textContent?.toUpperCase().includes(term.toUpperCase()));
    option?.scrollIntoView({ block: 'center' });
    option?.click();
    return Boolean(option);
  }, contract);
  if (!selected) throw new Error(`Contrato contendo "${contract}" não encontrado no dropdown da Amil`);
}

/** Preenche o n-ésimo campo de mês/ano (React Widgets) com "MM/AAAA". */
async function fillMonthField(page: Page, index: number, value: string): Promise<void> {
  const selector = `input[data-puppeteer-date="${index}"]`;
  const found = await page.evaluate((idx) => {
    const inputs = Array.from(document.querySelectorAll('input.rw-widget-input.rw-input, input[maxlength="7"]'));
    inputs[idx]?.setAttribute('data-puppeteer-date', String(idx));
    return Boolean(inputs[idx]);
  }, index);
  if (!found) throw new Error(`Campo de competência #${index + 1} não encontrado`);

  const field = (await page.$(selector))!;
  await field.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await field.click({ count: 3 });
  await page.keyboard.press('Backspace');

  await page.evaluate(
    (sel, val) => {
      const input = document.querySelector<HTMLInputElement>(sel);
      if (!input) return;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    },
    selector,
    value,
  );

  await field.click({ count: 3 });
  await field.type(value, { delay: 90 });
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
}

/** Localiza o link do número da fatura (preferindo a linha com o vencimento) e devolve sua posição. */
async function locateInvoice(page: Page, dueDate: string) {
  const invoice = await page.evaluate(
    async (due, pattern) => {
      const numberRegex = new RegExp(pattern);
      const rows = Array.from(document.querySelectorAll('table tbody tr, [role="row"]'));
      const dueRow = rows.find((tr) => tr.textContent?.includes(due));
      const anyRow = rows.find((tr) => numberRegex.test(tr.querySelector('a')?.textContent?.trim() ?? ''));
      const link = (dueRow ?? anyRow)?.querySelector('a');
      if (!link) return null;

      link.scrollIntoView({ block: 'center' });
      await new Promise((r) => setTimeout(r, 500));
      const rect = link.getBoundingClientRect();
      return {
        numero: link.textContent?.trim() ?? '',
        matchedDueDate: Boolean(dueRow),
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
    },
    dueDate,
    INVOICE_NUMBER.source,
  );
  if (!invoice) throw new Error('Número da fatura não encontrado na tabela da Amil');
  return invoice;
}
