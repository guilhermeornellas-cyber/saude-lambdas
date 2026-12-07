import { waitForDownloads } from '../../shared/files';
import { requireInputField, sleep } from '../../shared/portal';
import type { OperatorAutomation } from '../../shared/types';

// Adaptado de ~/bradesco-bot/index.js (Portal de Negócios - Corretor).
const PORTAL_URL = 'https://www.bradescoseguros.com.br/clientes';
const PRODUCT_TAB = 'SAÚDE';

/**
 * Fluxo: login do corretor (CNPJ da corretora → CPF/senha) → aba Saúde → Ver detalhes
 * → busca o cliente → Subfaturas → marca a subfatura → baixa em PDF.
 *
 * - login_operadora: CPF do usuário do portal; senha_operadora: senha.
 * - cliente: termo de busca na lista de faturas (ex.: "engarde").
 * - cnpj_corretora: CNPJ da corretora pedido na primeira tela.
 */
export const bradesco: OperatorAutomation = async ({ page, input, downloadDir, log }) => {
  const cnpjCorretora = requireInputField(input, 'cnpj_corretora');

  log('Acessando Bradesco Seguros');
  await page.goto(PORTAL_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  const brokerLink = 'a[title="Portal de Negócios - Corretor"]';
  await page.waitForSelector(brokerLink, { visible: true, timeout: 15_000 });
  await page.$eval(brokerLink, (link) => {
    link.setAttribute('target', '_self');
    (link as HTMLElement).click();
  });

  log('Preenchendo login');
  await page.waitForSelector('#CpfCnpjTelaInicial', { visible: true, timeout: 20_000 });
  await page.type('#CpfCnpjTelaInicial', cnpjCorretora, { delay: 50 });
  await page.click('#tag_Home_Login-Continuar');

  await page.waitForSelector('#input_cpf_cnpj', { visible: true, timeout: 15_000 });
  await page.type('#input_cpf_cnpj', input.login_operadora, { delay: 50 });
  await page.type('#input_senha', input.senha_operadora, { delay: 50 });
  await page.click('#loginButton2');

  log('Aguardando painel carregar');
  await page.waitForSelector('.bspn-header_bu-list', { visible: true, timeout: 45_000 });
  await sleep(2000);

  log(`Selecionando a aba ${PRODUCT_TAB}`);
  const tabFound = await page.evaluate((product) => {
    const tabs = Array.from(document.querySelectorAll<HTMLElement>('.bspn-header_bu-list a'));
    const tab = tabs.find((a) => a.textContent?.trim().toUpperCase() === product);
    tab?.click();
    return Boolean(tab);
  }, PRODUCT_TAB);
  if (!tabFound) throw new Error(`Aba ${PRODUCT_TAB} não encontrada no portal Bradesco`);

  log('Fechando pop-up da Friday');
  await sleep(4000);
  await page.evaluate(() => {
    const closeButton =
      document.querySelector<HTMLElement>('#modal-comunicacao button.close') ??
      document.querySelector<HTMLElement>('button.close[data-dismiss="modal"]') ??
      document.querySelector<HTMLElement>('.icon-nav-fechar');
    closeButton?.click();
    document.querySelector('#modal-comunicacao')?.remove();
    document.querySelector('.modal-backdrop')?.remove();
    document.body.classList.remove('modal-open');
  });
  await sleep(2000);

  log('Abrindo detalhes das faturas');
  await page.waitForSelector('#cartaoBotaoDetalhes', { visible: true, timeout: 15_000 });
  await page.$eval('#cartaoBotaoDetalhes', (el) => (el as HTMLElement).click());
  await sleep(3000);

  log(`Buscando cliente "${input.cliente}"`);
  await page.waitForSelector('#campo-busca', { visible: true, timeout: 15_000 });
  await page.click('#campo-busca');
  await page.type('#campo-busca', input.cliente, { delay: 50 });
  await sleep(3000);

  log('Entrando em Subfaturas');
  await page.waitForSelector('#iconeSubfaturas', { visible: true, timeout: 15_000 });
  await page.click('#iconeSubfaturas');
  await sleep(3000);

  log('Selecionando a subfatura');
  await page.waitForSelector('.mat-checkbox-inner-container', { visible: true, timeout: 15_000 });
  await page.click('.mat-checkbox-inner-container');
  await sleep(2000);

  log('Baixando PDF');
  await page.waitForSelector('.botao-seletor', { visible: true, timeout: 15_000 });
  await page.click('.botao-seletor');
  await sleep(2000);

  const pdfOptionFound = await page.evaluate(() => {
    const options = Array.from(document.querySelectorAll<HTMLElement>('.botao-seletor_opcoes span'));
    const pdf = options.find((el) => el.textContent?.includes('PDF'));
    pdf?.click();
    return Boolean(pdf);
  });
  if (!pdfOptionFound) throw new Error('Opção de download "PDF" não encontrada');

  const files = await waitForDownloads(downloadDir);
  log(`Arquivo(s) baixado(s): ${files.join(', ')}`);
};
