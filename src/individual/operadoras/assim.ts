import { existsSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser, ElementHandle, Frame, HTTPResponse, Page, Target } from 'puppeteer-core';
import { listCompleted } from '../../shared/files';
import { competenciaFromVencimento, logPageState, sleep, toBrDate } from '../../shared/portal';
import { normalizeOperatorName } from '../../shared/runner';
import type { AutomationContext, OperatorAutomation, SaudeInput } from '../../shared/types';

// Adaptado de ~/assim-bot/index.js (portal empresarial: Login > Responsável pela Empresa > 2ª via de boleto).
const HOME_URL = 'http://assim.com.br/site/?area=acesso-empresa';
const COMPANY_LOGIN_URL = 'https://assim.com.br/site/?area=empresas';
const NAV_TIMEOUT_MS = 45_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const CLICKABLE = 'a, button, [role="button"], [onclick], input[type="submit"], input[type="button"], .card, li, div';

type Log = AutomationContext['log'];
type Plano = 'saude' | 'odonto';
interface Action {
  i: string;
  tipo: 'boleto' | 'demonstrativo' | null;
  desc: string;
}
interface FoundActions {
  frame: Frame;
  escopo: string;
  textoLinha: string;
  acoes: Action[];
}

/**
 * Fluxo: site → Login > Responsável pela Empresa → código/senha/tipo de plano → Entrar
 * → card "2ª via de boleto" → opção do mês do vencimento → boleto (ícone de download) + demonstrativo.
 *
 * - login_operadora / senha_operadora: código da empresa e senha do portal "Responsável pela Empresa".
 * - vencimento_fatura: define a opção de boleto (MM/AAAA) e a linha da cobrança.
 * - cliente: usado só se o portal pedir a escolha de contrato no login (senão, o 1º contrato).
 * - tipo_plano (opcional): "saude" (padrão) ou "odonto"; "Assim Odonto" como operadora também seleciona odonto.
 *
 * O boleto é obrigatório; o demonstrativo é baixado quando existir para o vencimento.
 */
export const assim: OperatorAutomation = async ({ page, input, downloadDir, log }) => {
  const vencimento = toBrDate(input.vencimento_fatura);
  competenciaFromVencimento(vencimento); // valida DD/MM/AAAA
  const plano = resolvePlano(input);

  const pdfs = new PdfCollector(downloadDir, vencimento.split('/').reverse().join('-'), log);
  pdfs.watch(page);
  pdfs.watchNewTabs(page.browser());

  log('Acessando portal da Assim Saúde');
  await goto(page, HOME_URL, log);
  await closePopups(page, log, 10_000); // "Alerta de GOLPE" + cookies

  await openCompanyLogin(page, log);
  await fillLogin(page, input, plano, log);
  let current = await submitLogin(page, input, log);

  current = await openSecondCopy(current, log);
  pdfs.watch(current);

  const result = await downloadBoletoAndDemonstrativo(current, pdfs, vencimento, log);
  if (!result.boleto) {
    await logPageState(current, `boleto da Assim (vencimento ${vencimento}) não foi baixado`);
    throw new Error(`Boleto da Assim com vencimento ${vencimento} não foi baixado`);
  }
  log(`Boleto: OK | Demonstrativo: ${result.demonstrativo ? 'OK' : 'não disponível para este vencimento'}`);
};

function resolvePlano(input: SaudeInput): Plano {
  const tipo = normalizeOperatorName(input.tipo_plano ?? '');
  if (tipo.startsWith('odonto') || normalizeOperatorName(input.operadora).includes('odonto')) return 'odonto';
  return 'saude';
}

/** O campo do portal aceita só números: remove pontuação de códigos como "481.375". */
function companyCode(input: SaudeInput): string {
  const raw = input.login_operadora.trim();
  return /^[\d.\-/\s]+$/.test(raw) ? raw.replace(/\D/g, '') : raw;
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

/** "2ª Via de Boleto" → "2a via de boleto" (NFKD converte ª/º em a/o). */
const normalize = (value = '') =>
  value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Repete `fn` até retornar algo truthy ou estourar o tempo (erros contam como "ainda não"). */
async function poll<T>(fn: () => Promise<T>, { timeout = 10_000, interval = 300 } = {}): Promise<T | null> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // página navegando: tenta de novo
    }
    await sleep(interval);
  }
  return null;
}

/** goto tolerante: o site da Assim nunca chega a "load"/"networkidle"; basta o DOM. */
async function goto(page: Page, url: string, log: Log): Promise<void> {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
  } catch (error) {
    if (!/timeout/i.test(String(error))) throw error;
    log(`goto(${url}) excedeu o tempo; seguindo com o DOM já carregado`);
  }
}

// ---------------------------------------------------------------------------
// Modais, pop-ups e cookies
// ---------------------------------------------------------------------------

/**
 * Marca (data-rpa-modal) e devolve os modais realmente visíveis. A página tem ~12 botões idênticos
 * "Fechar Caixa Externa", um por modal oculto: é preciso o botão DENTRO do modal visível.
 */
function visibleModals(frame: Frame): Promise<{ sel: string; id: string }[]> {
  return frame
    .evaluate(() => {
      const found: { sel: string; id: string }[] = [];
      document.querySelectorAll<HTMLElement>('.modal').forEach((modal, index) => {
        const style = getComputedStyle(modal);
        const rect = modal.getBoundingClientRect();
        const open =
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          rect.width > 0 &&
          rect.height > 0 &&
          (modal.classList.contains('show') || modal.classList.contains('in') || style.display === 'block');
        if (open) {
          modal.setAttribute('data-rpa-modal', String(index));
          found.push({ sel: `.modal[data-rpa-modal="${index}"]`, id: modal.id || `(modal #${index})` });
        }
      });
      return found;
    })
    .catch(() => []);
}

function isModalOpen(frame: Frame, sel: string): Promise<boolean> {
  return frame
    .evaluate((s) => {
      const modal = document.querySelector(s);
      if (!modal) return false;
      return getComputedStyle(modal).display !== 'none' && (modal.classList.contains('show') || modal.classList.contains('in'));
    }, sel)
    .catch(() => false);
}

async function closeModal(page: Page, frame: Frame, { sel, id }: { sel: string; id: string }, log: Log): Promise<void> {
  const closed = async () => (await poll(async () => !(await isModalOpen(frame, sel)), { timeout: 2000, interval: 150 })) !== null;

  // 1) Espera a animação de entrada (fade) terminar.
  await poll(
    () =>
      frame.evaluate((s) => {
        const modal = document.querySelector(s);
        return Boolean(modal && getComputedStyle(modal).opacity === '1' && (modal.classList.contains('show') || modal.classList.contains('in')));
      }, sel),
    { timeout: 3000, interval: 150 },
  );
  await sleep(300);

  // 2) Clique real no × do modal visível.
  const closeSelectors = [
    'button.close[title="Fechar Caixa Externa"]',
    'button.close[data-dismiss="modal"]',
    '[data-bs-dismiss="modal"]',
    '[data-dismiss="modal"]',
    'button.close',
    '.close_modal',
  ].map((s) => `${sel} ${s}`);
  for (const selector of closeSelectors) {
    for (const button of await frame.$$(selector)) {
      const visible = await button
        .evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
        })
        .catch(() => false);
      if (!visible) continue;
      await button.click({ delay: 50 }).catch(() => button.evaluate((el) => (el as HTMLElement).click()).catch(() => undefined));
      if (await closed()) {
        log(`Modal "${id}" fechado`);
        return;
      }
    }
  }

  // 3) API do Bootstrap (4: jQuery.fn.modal / 5: bootstrap.Modal).
  await frame
    .evaluate((s) => {
      const modal = document.querySelector(s);
      const w = window as unknown as {
        jQuery?: ((el: unknown) => { modal: (cmd: string) => void }) & { fn?: { modal?: unknown } };
        bootstrap?: { Modal?: { getInstance?: (el: unknown) => { hide(): void } | null; getOrCreateInstance?: (el: unknown) => { hide(): void } } };
      };
      try {
        if (w.jQuery?.fn?.modal) w.jQuery(modal).modal('hide');
      } catch {
        // sem jQuery
      }
      try {
        const Modal = w.bootstrap?.Modal;
        (Modal?.getInstance?.(modal) ?? Modal?.getOrCreateInstance?.(modal))?.hide();
      } catch {
        // sem Bootstrap 5
      }
    }, sel)
    .catch(() => undefined);
  if (await closed()) {
    log(`Modal "${id}" fechado via Bootstrap`);
    return;
  }

  // 4) ESC.
  await page.keyboard.press('Escape').catch(() => undefined);
  if (await closed()) {
    log(`Modal "${id}" fechado com ESC`);
    return;
  }

  // 5) Força bruta no DOM.
  await frame
    .evaluate((s) => {
      const modal = document.querySelector<HTMLElement>(s);
      if (!modal) return;
      modal.classList.remove('show', 'in');
      modal.style.display = 'none';
      modal.setAttribute('aria-hidden', 'true');
      modal.removeAttribute('aria-modal');
    }, sel)
    .catch(() => undefined);
  log(`Modal "${id}" removido via DOM`);
}

function clearModalLeftovers(frame: Frame): Promise<void> {
  return frame
    .evaluate(() => {
      const anyOpen = Array.from(document.querySelectorAll('.modal')).some(
        (m) => getComputedStyle(m).display !== 'none' && (m.classList.contains('show') || m.classList.contains('in')),
      );
      if (anyOpen) return;
      document.querySelectorAll('.modal-backdrop').forEach((backdrop) => backdrop.remove());
      document.body.classList.remove('modal-open');
      document.body.style.removeProperty('overflow');
      document.body.style.removeProperty('padding-right');
    })
    .catch(() => undefined);
}

async function acceptCookies(page: Page, log: Log): Promise<boolean> {
  for (const frame of page.frames()) {
    const clicked = await frame
      .evaluate(() => {
        const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
        const target =
          document.querySelector<HTMLElement>('#cc-btn-accept, .cc-btn-accept') ??
          Array.from(document.querySelectorAll<HTMLElement>('button, a')).find((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && /^(aceitar|aceito|aceitar todos|concordo|ok, entendi)$/.test(norm(el.textContent ?? ''));
          });
        if (!target || target.getBoundingClientRect().width === 0) return false;
        target.click();
        return true;
      })
      .catch(() => false);
    if (clicked) {
      log('Banner de cookies aceito');
      await sleep(400);
      return true;
    }
  }
  return false;
}

/** Espera o preloader sumir e algum modal aparecer (surge segundos depois), e fecha todos em rodadas. */
async function closePopups(page: Page, log: Log, waitAppearMs: number): Promise<void> {
  await poll(
    () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('.preloader, #preloader, .loader-outter')).every((el) => {
          const style = getComputedStyle(el);
          return (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.opacity === '0' ||
            el.classList.contains('preloader-deactivate') ||
            el.offsetParent === null
          );
        }),
      ),
    { timeout: 15_000 },
  );

  await poll(
    async () => {
      for (const frame of page.frames()) if ((await visibleModals(frame)).length) return true;
      return false;
    },
    { timeout: waitAppearMs, interval: 300 },
  );

  // Um modal pode abrir outro em sequência.
  for (let round = 0; round < 5; round++) {
    let closedAny = false;
    for (const frame of page.frames()) {
      for (const modal of await visibleModals(frame)) {
        await closeModal(page, frame, modal, log);
        closedAny = true;
      }
      await clearModalLeftovers(frame);
    }
    await acceptCookies(page, log);
    if (!closedAny) break;
    await sleep(1200);
  }
}

// ---------------------------------------------------------------------------
// Busca e clique por texto (em todos os frames), acompanhando novas abas
// ---------------------------------------------------------------------------

let targetSeq = 0;

/** Procura um elemento clicável visível cujo texto/title/alt contenha algum dos `texts`. */
async function findClickableByText(
  page: Page,
  texts: string[],
  selector = CLICKABLE,
): Promise<{ frame: Frame; handle: ElementHandle<Element> } | null> {
  const wanted = texts.map(normalize);
  for (const frame of page.frames()) {
    const token = `t${++targetSeq}`;
    const marked = await frame
      .evaluate(
        (sel, targets, mark) => {
          const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
          const visible = (el: HTMLElement) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
          };
          const textOf = (el: HTMLElement) =>
            norm(
              [
                el.innerText,
                (el as HTMLInputElement).value,
                el.title,
                el.getAttribute('aria-label'),
                ...Array.from(el.querySelectorAll('img')).map((img) => img.alt || img.title),
              ]
                .filter(Boolean)
                .join(' '),
            );
          const candidates = Array.from(document.querySelectorAll<HTMLElement>(sel)).filter(visible);
          for (const target of targets) {
            const hits = candidates.filter((el) => textOf(el).includes(target));
            if (!hits.length) continue;
            // Elemento mais interno (menor texto) que contém o alvo; depois sobe até o clicável.
            hits.sort((a, b) => textOf(a).length - textOf(b).length);
            const el = (hits[0]!.closest('a, button, [role="button"], [onclick], input[type="submit"]') as HTMLElement | null) ?? hits[0]!;
            el.setAttribute('data-rpa-alvo', mark);
            return true;
          }
          return false;
        },
        selector,
        wanted,
        token,
      )
      .catch(() => false);
    if (!marked) continue;
    const handle = await frame.$(`[data-rpa-alvo="${token}"]`);
    if (handle) return { frame, handle };
  }
  return null;
}

async function clickHandle(handle: ElementHandle<Element>): Promise<void> {
  await handle.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => undefined);
  await sleep(300);
  await handle.click({ delay: 40 }).catch(() => handle.evaluate((el) => (el as HTMLElement).click()));
}

/** Clica e devolve a aba onde o fluxo continua (nova aba aberta pelo clique, ou a mesma). */
async function clickAndFollow(page: Page, handle: ElementHandle<Element>, log: Log): Promise<Page> {
  const browser = page.browser();
  const newTab = new Promise<Page | null>((resolve) => {
    const onTarget = async (target: Target) => {
      if (target.type() !== 'page' || target.opener() !== page.target()) return;
      browser.off('targetcreated', onTarget);
      resolve(await target.page());
    };
    browser.on('targetcreated', onTarget);
    setTimeout(() => {
      browser.off('targetcreated', onTarget);
      resolve(null);
    }, 5000);
  });
  const navigation = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);

  await clickHandle(handle);
  const tab = await newTab;
  if (tab) {
    log('Conteúdo abriu em nova aba; seguindo nela');
    await tab.bringToFront();
    await poll(() => tab.evaluate(() => document.readyState !== 'loading'), { timeout: NAV_TIMEOUT_MS });
    return tab;
  }
  await Promise.race([navigation, sleep(8000)]);
  return page;
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

async function openCompanyLogin(page: Page, log: Log): Promise<void> {
  log('Menu "Login" > "Responsável pela Empresa"');
  const linkSel = 'ul.dropdown a[href*="area=empresas"]';

  const loginButton = await page.$('a.btn-login');
  if (loginButton) {
    await loginButton.hover().catch(() => undefined);
    await sleep(600);
    let link = await page.$(linkSel);
    let visible = Boolean(link && (await link.isVisible().catch(() => false)));
    if (!visible) {
      await loginButton.click().catch(() => undefined); // menu pode abrir por clique em vez de hover
      await sleep(600);
      link = await page.$(linkSel);
      visible = Boolean(link && (await link.isVisible().catch(() => false)));
    }
    if (link) {
      const navigation = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);
      if (visible) await link.click().catch(() => link.evaluate((a) => (a as HTMLElement).click()));
      else await link.evaluate((a) => (a as HTMLElement).click());
      await navigation;
    }
  }

  const hasForm = await page
    .waitForSelector('form[name="frmLoginEmpresa"], input#login', { visible: true, timeout: 10_000 })
    .catch(() => null);
  if (!hasForm) {
    log('Menu não levou ao login; abrindo a URL do "Responsável pela Empresa" diretamente');
    await goto(page, COMPANY_LOGIN_URL, log);
  }
}

async function fillLogin(page: Page, input: SaudeInput, plano: Plano, log: Log): Promise<void> {
  await closePopups(page, log, 5000); // a tela de login tem o modal "Atenção!" (#modalAviso)

  log('Preenchendo login de Responsável pela Empresa');
  const code = companyCode(input);
  const codeField = await page.waitForSelector('form[name="frmLoginEmpresa"] input#login, input[placeholder="Digite apenas números"]', {
    visible: true,
    timeout: 20_000,
  });
  const passwordField = await page.waitForSelector('form[name="frmLoginEmpresa"] input#input-senha, input[placeholder="Informe sua senha"]', {
    visible: true,
    timeout: 20_000,
  });
  if (!codeField || !passwordField) throw new Error('Campos de login da Assim não encontrados');

  await codeField.click({ count: 3 });
  await page.keyboard.press('Backspace');
  await codeField.type(code, { delay: 60 });
  await passwordField.click({ count: 3 });
  await page.keyboard.press('Backspace');
  await passwordField.type(input.senha_operadora, { delay: 60 });

  const odonto = plano === 'odonto';
  const radioSel = odonto ? 'input[name="tipoP"][value="O"], #tipoLogin2' : 'input[name="tipoP"][value="S"], #tipoLogin1';
  const radio = await page.$(radioSel);
  if (radio) {
    // O <label> envolve o input; clicar nele é o que o usuário faria.
    const label = (await radio.evaluateHandle((r) => r.closest('label') ?? r)).asElement() as ElementHandle<Element> | null;
    await (label ?? radio).click().catch(() => radio.evaluate((r) => (r as HTMLElement).click()));
  } else {
    const target = await findClickableByText(page, [odonto ? 'Plano odontológico' : 'Plano de saúde'], 'label');
    if (target) await clickHandle(target.handle);
  }
  let checked = await page.$eval(radioSel, (r) => (r as HTMLInputElement).checked).catch(() => false);
  if (!checked) {
    await page
      .$eval(radioSel, (r) => {
        (r as HTMLInputElement).checked = true;
        r.dispatchEvent(new Event('change', { bubbles: true }));
      })
      .catch(() => undefined);
    checked = await page.$eval(radioSel, (r) => (r as HTMLInputElement).checked).catch(() => false);
  }
  log(`Tipo de produto: ${odonto ? 'Plano odontológico' : 'Plano de saúde'} (marcado=${checked})`);
  if (!checked) throw new Error('Não foi possível marcar o tipo de produto no login da Assim');

  // Máscaras de input às vezes engolem caracteres: confere e, se preciso, preenche via DOM.
  const typed = await page.evaluate(() => ({
    code: document.querySelector<HTMLInputElement>('input#login')?.value,
    passwordLength: document.querySelector<HTMLInputElement>('input#input-senha')?.value.length,
  }));
  if (typed.code !== code || typed.passwordLength !== input.senha_operadora.length) {
    log('Valores digitados divergentes; preenchendo via DOM');
    await page.evaluate(
      (c, s) => {
        for (const [sel, value] of [
          ['input#login', c],
          ['input#input-senha', s],
        ] as const) {
          const el = document.querySelector<HTMLInputElement>(sel);
          if (!el) continue;
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      },
      code,
      input.senha_operadora,
    );
  }
}

/** Clica em Entrar (tratando escolha de contrato e alert() de erro) e devolve a aba da área logada. */
async function submitLogin(page: Page, input: SaudeInput, log: Log): Promise<Page> {
  log('Clicando em "Entrar"');
  const button =
    (await page.$('form[name="frmLoginEmpresa"] button[type="submit"]')) ??
    (await findClickableByText(page, ['Entrar'], 'button, input[type="submit"]'))?.handle ??
    null;

  // Logins inválidos exibem um alert(): captura a mensagem para o erro.
  let alertMessage: string | null = null;
  const onDialog = async (dialog: { message(): string; accept(): Promise<void> }) => {
    alertMessage = dialog.message();
    await dialog.accept().catch(() => undefined);
  };
  page.on('dialog', onDialog);

  let tab = page;
  if (button) {
    tab = await clickAndFollow(page, button, log);
  } else {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null),
      page.keyboard.press('Enter'),
    ]);
  }

  // Login com mais de um contrato: escolhe o que bate com `cliente` (ou o primeiro) e reenvia.
  const needsContract = await page
    .evaluate(() => {
      const box = document.querySelector<HTMLElement>('#dados-contratos');
      return Boolean(box && box.offsetParent !== null && box.querySelector('input, select'));
    })
    .catch(() => false);
  if (needsContract && tab === page && /area=empresas/.test(page.url())) {
    const chosen = await page.evaluate((cliente) => {
      const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
      const wanted = norm(cliente);
      const box = document.querySelector<HTMLElement>('#dados-contratos')!;
      const select = box.querySelector('select');
      if (select && select.options.length > 1) {
        const options = Array.from(select.options).slice(1);
        const match = options.find((o) => wanted && norm(o.text).includes(wanted));
        select.selectedIndex = match ? match.index : 1;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return `${select.options[select.selectedIndex]?.text.trim()}${match ? '' : ' (1ª opção)'}`;
      }
      const radios = Array.from(box.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
      const radio =
        radios.find((r) => wanted && norm(r.closest('label, tr, li, div')?.textContent ?? '').includes(wanted)) ?? radios[0];
      radio?.click();
      return radio ? `${(radio.closest('label, tr, li, div')?.textContent ?? radio.value).trim().slice(0, 80)}` : null;
    }, input.cliente);
    log(`Seleção de contrato solicitada; escolhido: ${chosen ?? '(nenhum)'}`);
    const again = await page.$('form[name="frmLoginEmpresa"] button[type="submit"]');
    if (again) tab = await clickAndFollow(page, again, log);
  }

  page.off('dialog', onDialog);
  if (alertMessage) {
    log(`Alerta do site: "${alertMessage}"`);
    // alert() + formulário ainda na tela = login recusado: não adianta esperar a área logada.
    const stillOnLogin = await tab
      .$eval('form[name="frmLoginEmpresa"] input#input-senha', (el) => (el as HTMLElement).offsetParent !== null)
      .catch(() => false);
    if (stillOnLogin) throw new Error(`Login da Assim recusado (site disse: "${alertMessage}"). Verifique código, senha e tipo de plano.`);
  }

  log('Aguardando área logada da empresa');
  const loggedIn = await poll(
    async () => {
      for (const frame of tab.frames()) {
        const ok = await frame
          .evaluate(() => {
            const text = (document.body?.innerText ?? '')
              .normalize('NFKD')
              .replace(/[̀-ͯ]/g, '')
              .toLowerCase()
              .replace(/\s+/g, ' ');
            return text.includes('2a via de boleto') || text.includes('segunda via') || text.includes('2a via');
          })
          .catch(() => false);
        if (ok) return true;
      }
      return false;
    },
    { timeout: NAV_TIMEOUT_MS, interval: 500 },
  );
  if (!loggedIn) {
    await logPageState(tab, 'área logada da Assim não carregou');
    throw new Error(
      `Área logada da Assim não carregou${alertMessage ? ` (site disse: "${alertMessage}")` : ''}. Verifique código, senha e tipo de plano.`,
    );
  }
  log('Login realizado');
  await closePopups(tab, log, 3000);
  return tab;
}

// ---------------------------------------------------------------------------
// 2ª via: localizar a cobrança do vencimento e suas ações
// ---------------------------------------------------------------------------

async function openSecondCopy(page: Page, log: Log): Promise<Page> {
  log('Abrindo card "2ª via de boleto"');
  const card = await findClickableByText(page, ['2a via de boleto', '2a via do boleto', 'segunda via de boleto', '2a via']);
  if (!card) {
    await logPageState(page, 'card "2ª via de boleto" não encontrado');
    throw new Error('Card "2ª via de boleto" não encontrado no portal da Assim');
  }
  const tab = await clickAndFollow(page, card.handle, log);
  await sleep(1500);
  await closePopups(tab, log, 2500);

  const hasDates = await poll(
    async () => {
      for (const frame of tab.frames()) {
        if (await frame.evaluate(() => /\d{2}\/\d{2}\/\d{4}/.test(document.body?.innerText ?? '')).catch(() => false)) return true;
      }
      return false;
    },
    { timeout: NAV_TIMEOUT_MS, interval: 500 },
  );
  if (!hasDates) log('Aviso: nenhuma data apareceu na tela de 2ª via; tentando mesmo assim');
  return tab;
}

/** Marca o rádio <input name="opcaoBoleto" value="MM/AAAA"> do vencimento. Retorna o frame, ou null se a tela não o tiver. */
async function selectBoletoOption(page: Page, vencimento: string, log: Log): Promise<Frame | null> {
  const mesAno = vencimento.split('/').slice(1).join('/');
  const sel = 'input[type="radio"][name="opcaoBoleto"]';

  const frame = await poll(
    async () => {
      for (const f of page.frames()) if (await f.$(sel).catch(() => null)) return f;
      return null;
    },
    { timeout: 20_000, interval: 500 },
  );
  if (!frame) return null;

  // Prioridade: value === MM/AAAA; depois, rádio cuja linha contém a data completa.
  const marked = await frame.evaluate(
    (s, monthYear, due) => {
      document.querySelectorAll('[data-rpa-opcao]').forEach((el) => el.removeAttribute('data-rpa-opcao'));
      const radios = Array.from(document.querySelectorAll<HTMLInputElement>(s));
      const target =
        radios.find((r) => r.value.trim() === monthYear) ??
        radios.find((r) => ((r.closest('tr, li, label, .row, div') as HTMLElement | null)?.innerText ?? '').includes(due));
      if (!target) return { ok: false as const, available: radios.map((r) => r.value) };
      target.setAttribute('data-rpa-opcao', '1');
      target.scrollIntoView({ block: 'center' });
      return { ok: true as const, value: target.value };
    },
    sel,
    mesAno,
    vencimento,
  );
  if (!marked.ok) {
    await logPageState(frame, `opção de boleto ${mesAno} não encontrada`);
    throw new Error(`Opção de boleto ${mesAno} não encontrada na Assim. Disponíveis: ${marked.available.join(', ') || '(nenhuma)'}`);
  }

  const radio = (await frame.$('[data-rpa-opcao="1"]'))!;
  await sleep(300);
  try {
    await radio.click({ delay: 40 }); // clique real (dispara os handlers do site)
  } catch {
    const label = (
      await radio.evaluateHandle((r) => r.closest('label') ?? document.querySelector(`label[for="${(r as HTMLInputElement).id}"]`))
    ).asElement() as ElementHandle<Element> | null;
    await label?.click().catch(() => undefined);
  }
  let checked = await radio.evaluate((r) => (r as HTMLInputElement).checked);
  if (!checked) {
    await radio.evaluate((r) => {
      (r as HTMLInputElement).checked = true;
      r.dispatchEvent(new Event('click', { bubbles: true }));
      r.dispatchEvent(new Event('change', { bubbles: true }));
    });
    checked = await radio.evaluate((r) => (r as HTMLInputElement).checked);
  }
  if (!checked) throw new Error(`Não foi possível marcar a opção de boleto ${marked.value} na Assim`);
  log(`Opção de boleto selecionada: ${marked.value}`);
  await sleep(800); // o site pode montar os botões após a seleção
  return frame;
}

/**
 * Com o rádio opcaoBoleto marcado, procura as ações (boleto/demonstrativo) em escopos crescentes:
 * linha do rádio → formulário → página (ignorando menu/rodapé).
 */
function actionsNearOption(frame: Frame): Promise<Omit<FoundActions, 'frame'> | null> {
  return frame
    .evaluate(() => {
      const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
      document.querySelectorAll('[data-rpa-acao]').forEach((el) => el.removeAttribute('data-rpa-acao'));
      const radio = document.querySelector<HTMLElement>('[data-rpa-opcao="1"]');
      if (!radio) return null;

      const clickableSel = 'a, button, [role="button"], [onclick], input[type="button"], input[type="submit"], img[onclick]';
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const describe = (el: HTMLElement) =>
        norm(
          [
            el.innerText,
            (el as HTMLInputElement).value,
            el.title,
            el.getAttribute('aria-label'),
            el.getAttribute('href'),
            el.getAttribute('onclick'),
            typeof el.className === 'string' ? el.className : '',
            ...Array.from(el.querySelectorAll('img, i, svg')).map((icon) =>
              [
                (icon as HTMLImageElement).alt,
                (icon as HTMLElement).title,
                (icon as SVGElement).className?.baseVal ?? (icon as HTMLElement).className,
                icon.getAttribute('src'),
              ].join(' '),
            ),
          ]
            .filter(Boolean)
            .join(' '),
        );
      const classify = (d: string): 'boleto' | 'demonstrativo' | null => {
        if (/demonstrativ|extrato|detalhamento|relatorio|discrimina/.test(d)) return 'demonstrativo';
        if (/boleto|imprimir|gerar|emitir|pdf|download|baixar|visualizar|segunda via|2a via/.test(d)) return 'boleto';
        return null;
      };
      const distance = (el: Element) => {
        const a = el.getBoundingClientRect();
        const b = radio.getBoundingClientRect();
        return Math.abs(a.top - b.top) * 3 + Math.abs(a.left - b.left); // prioriza a mesma linha
      };

      const scopes = (
        [
          ['linha', radio.closest('tr, li, [role="row"], .list-group-item')],
          ['formulário', radio.closest('form')],
          ['página', document.body],
        ] as [string, Element | null][]
      ).filter((entry): entry is [string, Element] => Boolean(entry[1]));

      let index = 0;
      for (const [name, scope] of scopes) {
        const actions: { i: string; tipo: 'boleto' | 'demonstrativo' | null; desc: string }[] = [];
        // O boleto é o ícone <i class="fa fa-download">: clica no clicável que o envolve (ou no próprio ícone).
        const icons = Array.from(scope.querySelectorAll('i.fa-download, .fa-download'))
          .filter((icon) => visible(icon) && !icon.closest('nav, header, footer, .dropdown, .navbar'))
          .sort((x, y) => distance(x) - distance(y));
        if (icons.length) {
          const el = icons[0]!.closest('a, button, [role="button"], [onclick]') ?? icons[0]!;
          const i = `op${index++}`;
          el.setAttribute('data-rpa-acao', i);
          actions.push({ i, tipo: 'boleto', desc: `ícone fa-download (${el.tagName.toLowerCase()})` });
        }
        Array.from(scope.querySelectorAll<HTMLElement>(clickableSel))
          .filter((el) => !el.hasAttribute('data-rpa-acao'))
          .filter(
            (el) =>
              visible(el) &&
              !el.closest('nav, header, footer, .dropdown, .menu, .navbar') &&
              !(el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'radio'),
          )
          .forEach((el) => {
            const d = describe(el);
            const tipo = classify(d);
            if (name === 'página' && !tipo) return; // na página inteira, só o que for claramente boleto/demonstrativo
            if (name === 'página' && /redir=2via|area=/.test(el.getAttribute('href') ?? '')) return; // link de menu
            const i = `op${index++}`;
            el.setAttribute('data-rpa-acao', i);
            actions.push({ i, tipo, desc: d.slice(0, 120) });
          });
        if (actions.some((a) => a.tipo === 'boleto') || (name !== 'página' && actions.length)) {
          const row = radio.closest('tr, li, label, div') as HTMLElement | null;
          return { escopo: name, textoLinha: norm(row?.innerText ?? '').slice(0, 200), acoes: actions };
        }
      }
      return null;
    })
    .catch(() => null);
}

/** Sem o rádio opcaoBoleto: menor contêiner com a data do vencimento e algum clicável. */
async function actionsInDueDateRow(page: Page, vencimento: string): Promise<FoundActions | null> {
  for (const frame of page.frames()) {
    const marked = await frame
      .evaluate((due) => {
        const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
        document.querySelectorAll('[data-rpa-acao]').forEach((el) => el.removeAttribute('data-rpa-acao'));
        const clickableSel = 'a, button, [role="button"], [onclick], input[type="button"], input[type="submit"], img[onclick]';

        const containing = Array.from(
          document.querySelectorAll<HTMLElement>('tr, li, [role="row"], .row, .card, .list-group-item, div, form'),
        ).filter((el) => (el.innerText ?? '').includes(due) && el.querySelector(clickableSel));
        if (!containing.length) return null;
        containing.sort((a, b) => (a.innerText ?? '').length - (b.innerText ?? '').length);
        const row = containing[0]!;
        row.scrollIntoView({ block: 'center' });

        const describe = (el: HTMLElement) =>
          norm(
            [
              el.innerText,
              (el as HTMLInputElement).value,
              el.title,
              el.getAttribute('aria-label'),
              el.getAttribute('href'),
              el.getAttribute('onclick'),
              typeof el.className === 'string' ? el.className : '',
              ...Array.from(el.querySelectorAll('img, i, svg')).map((icon) =>
                [
                  (icon as HTMLImageElement).alt,
                  (icon as HTMLElement).title,
                  (icon as SVGElement).className?.baseVal ?? (icon as HTMLElement).className,
                  icon.getAttribute('src'),
                ].join(' '),
              ),
            ]
              .filter(Boolean)
              .join(' '),
          );
        const isVisible = (el: Element) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const actions: { i: string; tipo: 'boleto' | 'demonstrativo' | null; desc: string }[] = [];
        const icon = Array.from(row.querySelectorAll('i.fa-download, .fa-download')).find(isVisible);
        if (icon) {
          const el = icon.closest('a, button, [role="button"], [onclick]') ?? icon;
          el.setAttribute('data-rpa-acao', 'icone');
          actions.push({ i: 'icone', tipo: 'boleto', desc: `ícone fa-download (${el.tagName.toLowerCase()})` });
        }
        Array.from(row.querySelectorAll<HTMLElement>(clickableSel))
          .filter((el) => isVisible(el) && !el.hasAttribute('data-rpa-acao'))
          .forEach((el, index) => {
            const d = describe(el);
            let tipo: 'boleto' | 'demonstrativo' | null = null;
            if (/demonstrativ|extrato|detalhamento|relatorio|fatura|discrimina/.test(d)) tipo = 'demonstrativo';
            else if (/boleto|2a via|segunda via|imprimir|pdf|download|baixar|barcode|codigo de barras/.test(d)) tipo = 'boleto';
            el.setAttribute('data-rpa-acao', String(index));
            actions.push({ i: String(index), tipo, desc: d.slice(0, 120) });
          });
        return { escopo: 'linha do vencimento', textoLinha: norm(row.innerText).slice(0, 200), acoes: actions };
      }, vencimento)
      .catch(() => null);
    if (marked?.acoes.length) return { frame, ...marked };
  }
  return null;
}

async function locateActions(page: Page, vencimento: string, log: Log): Promise<FoundActions | null> {
  const optionFrame = await selectBoletoOption(page, vencimento, log);
  if (optionFrame) {
    const found = await poll(() => actionsNearOption(optionFrame), { timeout: 10_000, interval: 600 });
    if (found) {
      log(`Ações encontradas no escopo: ${found.escopo}`);
      return { frame: optionFrame, ...found };
    }
    log('Opção marcada, mas sem botão de boleto; tentando pela linha do vencimento');
  } else {
    log('Tela sem rádio "opcaoBoleto"; procurando a linha pela data');
  }
  return poll(() => actionsInDueDateRow(page, vencimento), { timeout: 20_000, interval: 800 });
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/**
 * Junta os PDFs em `downloadDir` (lidos depois pelo runner, como na Amil), vindos de:
 * download normal (CDP, configurado em openPage), PDF exibido inline (capturado da rede),
 * ou extraído/impresso de uma nova aba. Nomeia como `<Prefixo>_<AAAA-MM-DD>.pdf`.
 */
class PdfCollector {
  prefix = 'arquivo';
  private readonly named = new Set<string>();
  private readonly savedUrls = new Set<string>();
  private readonly watched = new WeakSet<Page>();

  constructor(
    private readonly dir: string,
    private readonly dateSlug: string,
    private readonly log: Log,
  ) {}

  watch(page: Page): void {
    if (this.watched.has(page)) return;
    this.watched.add(page);
    page.on('response', (response) => void this.captureInlinePdf(response));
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

  /** Espera algum arquivo novo desde `before` (e nenhum pendente); downloads CDP recebem o nome padrão. */
  async waitForNew(before: Set<string>, timeoutMs: number): Promise<boolean> {
    const ok = await poll(
      async () => {
        const { completed, pending } = await listCompleted(this.dir);
        return !pending && completed.some((name) => !before.has(name));
      },
      { timeout: timeoutMs, interval: 400 },
    );
    if (!ok) return false;

    for (const name of (await listCompleted(this.dir)).completed.filter((n) => !before.has(n) && !this.named.has(n))) {
      const target = this.uniquePath(this.prefix, path.extname(name) || '.pdf');
      const renamed = await rename(path.join(this.dir, name), target).then(
        () => true,
        () => false,
      );
      const finalName = renamed ? path.basename(target) : name;
      this.named.add(finalName);
      this.log(`Arquivo baixado: ${finalName}`);
    }
    return true;
  }

  async saveBuffer(buffer: Uint8Array, prefix: string, origin: string): Promise<void> {
    const target = this.uniquePath(prefix);
    await writeFile(target, buffer);
    this.named.add(path.basename(target));
    this.log(`PDF salvo (${origin}): ${path.basename(target)}`);
  }

  /** Fallback: extrai o PDF de uma aba (blob:, iframe, embed, object ou a própria URL); senão imprime a aba. */
  async extractFromTab(tab: Page, prefix: string): Promise<void> {
    await poll(() => tab.evaluate(() => document.readyState !== 'loading'), { timeout: 10_000 });
    await sleep(1500);

    for (const frame of tab.frames()) {
      const base64 = await frame
        .evaluate(async () => {
          const sources: string[] = [];
          document.querySelectorAll('iframe, embed, object').forEach((el) => {
            const src =
              (el as HTMLIFrameElement).src || (el as HTMLObjectElement).data || el.getAttribute('src') || el.getAttribute('data');
            if (src && !src.startsWith('about:') && !src.startsWith('javascript:')) sources.push(src);
          });
          sources.push(location.href);
          for (const src of sources) {
            try {
              const blob = await (await fetch(src, { credentials: 'include' })).blob();
              const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
              if (String.fromCharCode(...head) !== '%PDF') continue;
              const dataUrl = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(String(reader.result));
                reader.onerror = reject;
                reader.readAsDataURL(blob);
              });
              return dataUrl.split(',')[1] ?? null;
            } catch {
              // tenta a próxima fonte
            }
          }
          return null;
        })
        .catch(() => null);
      if (base64) {
        await this.saveBuffer(Buffer.from(base64, 'base64'), prefix, 'aba/blob');
        return;
      }
    }

    // Último recurso: documento renderizado em HTML → imprime a aba como PDF.
    try {
      await this.saveBuffer(await tab.pdf({ format: 'A4', printBackground: true }), `${prefix}_impressao`, 'impressão da aba');
    } catch (error) {
      this.log(`Não foi possível imprimir a aba como PDF: ${String(error)}`);
    }
  }

  private async captureInlinePdf(response: HTTPResponse): Promise<void> {
    try {
      const headers = response.headers();
      const type = (headers['content-type'] ?? '').toLowerCase();
      const disposition = (headers['content-disposition'] ?? '').toLowerCase();
      const url = response.url();
      if (!type.includes('application/pdf') || disposition.startsWith('attachment')) return; // attachment = download CDP
      if (this.savedUrls.has(url) || response.status() >= 300) return;
      const buffer = await response.buffer();
      if (buffer.length < 500 || buffer.subarray(0, 4).toString() !== '%PDF') return;
      this.savedUrls.add(url);
      await this.saveBuffer(buffer, this.prefix, 'rede');
    } catch {
      // corpo indisponível (ex.: aba fechada): o fallback por aba cuida disso
    }
  }

  private uniquePath(prefix: string, ext = '.pdf'): string {
    const base = `${prefix}_${this.dateSlug}`;
    let target = path.join(this.dir, `${base}${ext}`);
    for (let n = 2; existsSync(target); n++) target = path.join(this.dir, `${base}_${n}${ext}`);
    return target;
  }
}

async function downloadDocument(
  page: Page,
  pdfs: PdfCollector,
  frame: Frame,
  action: Pick<Action, 'i' | 'desc'>,
  prefix: string,
  log: Log,
): Promise<boolean> {
  const handle = await frame.$(`[data-rpa-acao="${action.i}"]`);
  if (!handle) return false;
  log(`Baixando ${prefix} (${action.desc || 'sem descrição'})`);

  pdfs.prefix = prefix;
  const before = await pdfs.snapshot();
  const browser = page.browser();
  const tabsBefore = new Set(await browser.pages());

  await clickHandle(handle);

  // (a) download direto ou (b) PDF inline capturado da rede.
  if (await pdfs.waitForNew(before, 12_000)) return true;

  // (c) PDF numa nova aba (blob:/embed): extrai e fecha a aba.
  for (const tab of (await browser.pages()).filter((p) => !tabsBefore.has(p))) {
    log(`${prefix} abriu em nova aba (${tab.url().slice(0, 80)}); extraindo PDF`);
    await tab.bringToFront().catch(() => undefined);
    if (!(await pdfs.waitForNew(before, 8000))) await pdfs.extractFromTab(tab, prefix);
    await tab.close().catch(() => undefined);
  }
  await page.bringToFront().catch(() => undefined);
  if ((await pdfs.snapshot()).size > before.size) return true;

  // (d) a própria aba navegou para o PDF.
  return pdfs.waitForNew(before, DOWNLOAD_TIMEOUT_MS - 12_000);
}

async function downloadBoletoAndDemonstrativo(
  page: Page,
  pdfs: PdfCollector,
  vencimento: string,
  log: Log,
): Promise<{ boleto: boolean; demonstrativo: boolean }> {
  log(`Procurando cobrança com vencimento ${vencimento}`);
  const found = await locateActions(page, vencimento, log);
  if (!found) {
    await logPageState(page, `vencimento ${vencimento} não encontrado na 2ª via`);
    throw new Error(`Vencimento ${vencimento} não encontrado na tela de 2ª via da Assim`);
  }
  log(`Linha encontrada: "${found.textoLinha}"`);
  log(`Ações: ${found.acoes.map((a) => `[${a.i}] ${a.tipo ?? '?'}: ${a.desc}`).join(' | ')}`);

  const untyped = found.acoes.filter((a) => !a.tipo);
  const boleto = found.acoes.find((a) => a.tipo === 'boleto') ?? untyped.shift();
  const demonstrativo = found.acoes.find((a) => a.tipo === 'demonstrativo') ?? untyped.shift();

  const result = { boleto: false, demonstrativo: false };
  if (boleto) result.boleto = await downloadDocument(page, pdfs, found.frame, boleto, 'Boleto_ASSIM', log);
  if (!result.boleto) log('Aviso: boleto não foi salvo');

  await sleep(1500);
  await closePopups(page, log, 1000);

  if (demonstrativo) {
    // O boleto pode ter recarregado a tela: localiza de novo (re-selecionando a opção).
    const again = await locateActions(page, vencimento, log).catch(() => null);
    const action = again?.acoes.find((a) => a.tipo === 'demonstrativo') ?? demonstrativo;
    result.demonstrativo = await downloadDocument(page, pdfs, again?.frame ?? found.frame, action, 'Demonstrativo_ASSIM', log);
    if (!result.demonstrativo) log('Aviso: demonstrativo não foi salvo');
  } else {
    // Demonstrativo fora da linha (botão geral na tela).
    const general = await findClickableByText(page, ['demonstrativo'], 'a, button, [role="button"], [onclick]');
    if (general) {
      await general.handle.evaluate((el) => el.setAttribute('data-rpa-acao', 'demo'));
      result.demonstrativo = await downloadDocument(page, pdfs, general.frame, { i: 'demo', desc: 'demonstrativo (tela)' }, 'Demonstrativo_ASSIM', log);
    } else {
      log('Nenhum demonstrativo disponível para este vencimento');
    }
  }
  return result;
}
