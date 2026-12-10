import type { Frame, Page } from 'puppeteer-core';
import { isHeadful } from '../../shared/browser';
import { describeCaptcha, detectCaptcha, solveCaptcha } from '../../shared/captcha';
import { waitForDownloads } from '../../shared/files';
import { FRAME_PROBE_MS, competenciaFromVencimento, probeFrames, requireInputField, sleep, withTimeout } from '../../shared/portal';
import { createSessionStore } from '../../shared/session';
import type { AutomationContext, OperatorAutomation } from '../../shared/types';

type Log = AutomationContext['log'];
type LoginStage = 'credentials' | 'susep' | 'done';

const PORTAL_URL = 'https://corretor.portoseguro.com.br/portal/site/corretoronline';
const LOGIN_PAGE = /template\.LOGIN/i;
const RESUMO_PATH = /ResumoFaturamentoCol|rfw\.aspx/i;
const ESTIPULANTE = '.selectize-control.ddlEstipulante';

const CPF_FIELD = '#logonPrincipal';
const PASSWORD_FIELD = 'input[name="password"]';
const LOGIN_BUTTON = '#inputLogin';
const SUSEP_FIELD = '#susepsAutocomplete';
const SUSEP_BUTTON = '#btnAvancarSusep';

/**
 * Corretor Online: login (CPF/senha → SUSEP) → Saúde → Resumo da Fatura → estipulante + competência → PDF.
 *
 * Payload: login_operadora (CPF), senha_operadora, cliente (estipulante), vencimento_fatura (competência),
 * susep_corretora e, opcionais, codigo_usuario_portal (rota direta do Resumo da Fatura) e
 * session_state (sessão devolvida na execução anterior, para pular o login).
 */
export const porto: OperatorAutomation = async (ctx) => {
  const { page, input, downloadDir, log } = ctx;
  const susep = requireInputField(input, 'susep_corretora');
  const competencia = competenciaFromVencimento(input.vencimento_fatura);
  const estipulante = input.cliente.toUpperCase();

  const sesnum = trackSesnum(page);
  const session = createSessionStore('porto', `${input.login_operadora.replace(/\D/g, '')}|${susep}`, ctx, /portoseguro\.com\.br/i);
  const restored = await session.restore(page);

  await openPortal(page, log);
  if (restored && (await hasLoggedInSession(page, log))) {
    log('Sessão anterior ainda válida: login pulado');
  } else {
    if (restored) {
      log('Sessão anterior expirada; fazendo login completo');
      await session.discard(page);
      await openPortal(page, log);
    }
    await login(ctx, susep);
    await ensureLoggedIn(page, log);
  }
  // exporta já aqui: se a consulta falhar depois, o n8n ainda recebe a sessão válida
  await session.save(page);

  await closePostLoginModals(page, log);
  const saudePage = await openSaudeMenu(page, log, sesnum);
  const resumoPage = await openResumoFatura({ ...ctx, page: saudePage }, susep, sesnum);

  log('Aguardando o formulário de faturamento');
  const frame = await findResumoFrame(resumoPage, log);
  await sleep(1000);

  log('Filtro: "Por estipulante / contratante"');
  const filterOption = '#bodyContent_ddlTipoFiltro + .selectize-control .option[data-value="2"]';
  await frame.click('#bodyContent_ddlTipoFiltro + .selectize-control .selectize-input');
  await frame.waitForSelector(filterOption, { visible: true, timeout: 5000 });
  await frame.click(filterOption);
  await sleep(1000);

  await selectEstipulante(frame, estipulante, log);

  log(`Competência: ${competencia}`);
  await frame.waitForSelector('#bodyContent_mes', { visible: true, timeout: 10_000 });
  await frame.click('#bodyContent_mes');
  await frame.type('#bodyContent_mes', competencia, { delay: 90 });
  await sleep(1000);

  log('Consultando');
  await frame.click('#bodyContent_lnkConsultar');
  await waitForResult(frame, log, estipulante, competencia);

  log('Baixando PDF da fatura');
  const clicked = await frame.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll<HTMLElement>('a, button, input[type="button"], input[type="submit"]'));
    const pdf = candidates.find((el) => (el.textContent?.trim() || (el as HTMLInputElement).value || '').toUpperCase() === 'PDF');
    pdf?.click();
    return Boolean(pdf);
  });
  if (!clicked) throw new Error('Link "PDF" não encontrado na tabela de resultado da Porto');

  const files = await waitForDownloads(downloadDir);
  log(`Arquivo(s) baixado(s): ${files.join(', ')}`);
  await session.save(page);
};

async function openPortal(page: Page, log: Log): Promise<void> {
  log('Acessando Corretor Online Porto Seguro');
  for (let attemptsLeft = 3; ; attemptsLeft--) {
    try {
      await page.goto(PORTAL_URL, { waitUntil: 'networkidle2', timeout: 60_000 });
      return;
    } catch (error) {
      if (attemptsLeft <= 1) throw error;
      log(`Falha ao abrir o portal, tentativas restantes: ${attemptsLeft - 1}`);
      await sleep(3000);
    }
  }
}

async function login({ page, input, log }: AutomationContext, susep: string): Promise<void> {
  await sleep(4000);
  await tolerant(log, 'Acessar o Corretor Online', () =>
    page.evaluate(() => {
      const button = Array.from(document.querySelectorAll<HTMLElement>('button, a')).find((el) =>
        el.textContent?.toUpperCase().includes('ACESSAR O CORRETOR ONLINE'),
      );
      button?.click();
    }),
  );
  await sleep(3000);

  // "Sua sessão expirou"
  const expiredOk = await page.waitForSelector('button.ps-btn.ps-btn-primary', { visible: true, timeout: 4000 }).catch(() => null);
  if (expiredOk) {
    await tolerant(log, 'Pop-up de sessão expirada', () => expiredOk.click());
    await sleep(1500);
  }

  await acceptCookieBanner(page, log, 5000);

  log('Preenchendo CPF e senha');
  await typeInto(page, CPF_FIELD, input.login_operadora, 15_000);
  await typeInto(page, PASSWORD_FIELD, input.senha_operadora, 5000);
  await sleep(1500);
  // o banner às vezes carrega atrasado e cobre o Entrar
  await acceptCookieBanner(page, log, 0);

  const captcha = await detectCaptcha(page);
  if (captcha) log(`CAPTCHA na tela de login: ${describeCaptcha(captcha)}`);
  if (captcha?.widgetVisible || captcha?.challengeVisible) await solveCaptcha(page, captcha, log, 'Porto');

  await submitStep(page, log, 'Login', PASSWORD_FIELD, LOGIN_BUTTON);
  if ((await loginStage(page)) === 'credentials') await passCaptchaIfBlocking(page, log);
  await logPageInfo(page, log, 'Após submit do login');

  if ((await waitForStageChange(page, 'credentials', 10_000)) === 'susep') {
    log('Informando SUSEP');
    await typeInto(page, SUSEP_FIELD, susep, 5000);
    await sleep(1000);
    await submitStep(page, log, 'SUSEP', SUSEP_FIELD, SUSEP_BUTTON);
    if ((await loginStage(page)) === 'susep' && isHeadful()) {
      await waitForManualStep(page, log, 'susep', 'confirme a SUSEP (Enter ou "Avançar")');
    }
  }

  await waitForStageChange(page, 'susep', 30_000);
  await page.waitForNetworkIdle({ idleTime: 1000, timeout: 10_000 }).catch(() => undefined);
  await logPageInfo(page, log, 'Após login/SUSEP');
}

// A tela de login/SUSEP pode navegar no meio de uma ação (sozinha ou porque alguém clicou na janela).
function isTransitionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /detached Frame|Execution context was destroyed|Cannot find context|frame (got|was) detached|Node is detached|Target closed|Session closed/i.test(
    message,
  );
}

async function tolerant(log: Log, what: string, action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!isTransitionError(error)) throw error;
    log(`${what}: a página avançou durante a ação; reavaliando`);
  }
}

async function frameWithVisible(page: Page, selector: string): Promise<Frame | null> {
  const found = await probeFrames(page, (frame) =>
    frame.evaluate((sel) => document.querySelector<HTMLElement>(sel)?.offsetParent != null, selector),
  );
  return found?.frame ?? null;
}

async function waitForVisible(page: Page, selector: string, timeoutMs: number): Promise<Frame | null> {
  const deadline = Date.now() + timeoutMs;
  do {
    const frame = await frameWithVisible(page, selector);
    if (frame) return frame;
    await sleep(500);
  } while (Date.now() < deadline);
  return null;
}

async function loginStage(page: Page): Promise<LoginStage> {
  const found = await probeFrames(page, (frame) =>
    frame.evaluate(
      (credentials, susep) => {
        const visible = (sel: string) => document.querySelector<HTMLElement>(sel)?.offsetParent != null;
        return credentials.some(visible) ? 'credentials' : visible(susep) ? 'susep' : null;
      },
      [CPF_FIELD, PASSWORD_FIELD],
      SUSEP_FIELD,
    ),
  );
  return found?.value ?? 'done';
}

// Na troca de tela os campos somem por um instante, então a nova etapa só vale se repetir.
async function waitForStageChange(page: Page, from: LoginStage, timeoutMs: number): Promise<LoginStage> {
  const order: LoginStage[] = ['credentials', 'susep', 'done'];
  const deadline = Date.now() + timeoutMs;
  let stage = await loginStage(page);
  while (Date.now() < deadline) {
    if (order.indexOf(stage) > order.indexOf(from)) {
      await sleep(800);
      const again = await loginStage(page);
      if (again === stage) return stage;
      stage = again;
      continue;
    }
    await sleep(500);
    stage = await loginStage(page);
  }
  return stage;
}

async function typeInto(page: Page, selector: string, value: string, timeoutMs: number): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const frame = await waitForVisible(page, selector, timeoutMs);
    if (!frame) throw new Error(`Campo ${selector} não apareceu na tela de login da Porto`);
    try {
      await frame.click(selector);
      await frame.$eval(selector, (el) => (el as HTMLInputElement).select());
      await frame.type(selector, value, { delay: 120 });
      return;
    } catch (error) {
      if (attempt >= 2 || !isTransitionError(error)) throw error;
    }
  }
}

// Clique sintético (dispatchEvent) não envia o formulário e ainda derruba o score do reCAPTCHA:
// aqui vai Enter no campo e, se a tela não andar, clique de mouse de verdade.
async function submitStep(page: Page, log: Log, label: string, field: string, button: string): Promise<void> {
  const stage: LoginStage = field === SUSEP_FIELD ? 'susep' : 'credentials';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const fieldFrame = await frameWithVisible(page, field);
    if (!fieldFrame) return;
    log(`${label}: enviando (Enter${attempt > 1 ? `, tentativa ${attempt}` : ''})`);
    await tolerant(log, `${label} (Enter)`, async () => {
      await fieldFrame.focus(field);
      await page.keyboard.press('Enter');
    });
    if ((await waitForStageChange(page, stage, 4000)) !== stage) return;

    const buttonFrame = await frameWithVisible(page, button);
    if (buttonFrame) {
      await tolerant(log, `${label} (clique)`, async () => {
        await buttonFrame.hover(button);
        await buttonFrame.click(button, { delay: 80 });
      });
    }
    if ((await waitForStageChange(page, stage, 6000)) !== stage) return;
    log(`${label}: formulário continua na tela após a tentativa ${attempt}`);
  }
}

async function passCaptchaIfBlocking(page: Page, log: Log): Promise<void> {
  const challenge = await detectCaptcha(page);
  if (!challenge || (await loginStage(page)) !== 'credentials') return;

  const rejection = await page
    .evaluate(() => document.body.innerText.match(/[^.\n]*(senha|cpf|usu[aá]rio)[^.\n]{0,60}(inv[aá]lid|incorret|n[aã]o confere)[^.\n]*/i)?.[0])
    .catch(() => undefined);
  if (rejection) throw new Error(`Porto recusou o login: "${rejection.trim()}"`);

  log(`Login retido com CAPTCHA na página (${describeCaptcha(challenge)})`);
  if (!process.env.CAPTCHA_API_KEY?.trim() && isHeadful()) {
    await waitForManualStep(page, log, 'credentials', 'clique no campo de senha e aperte Enter (ou clique em "Entrar")');
    return;
  }
  await solveCaptcha(page, challenge, log, 'Porto');
  await sleep(1500);
  log('Reenviando login com o token');
  await submitStep(page, log, 'Login com token', PASSWORD_FIELD, LOGIN_BUTTON);
}

async function waitForManualStep(page: Page, log: Log, stage: LoginStage, instruction: string): Promise<void> {
  const timeoutMs = (Number(process.env.MANUAL_LOGIN_TIMEOUT_SECONDS) || 60) * 1000;
  log(`>>> AÇÃO MANUAL: o envio automático não passou. Na janela do Chrome, ${instruction}. Aguardando até ${timeoutMs / 1000}s...`);
  await page.bringToFront().catch(() => undefined);

  const deadline = Date.now() + timeoutMs;
  let lastNotice = Date.now();
  while (Date.now() < deadline) {
    const current = await waitForStageChange(page, stage, 1000);
    if (current !== stage) {
      log(`Etapa concluída manualmente (agora: ${current}); seguindo o fluxo`);
      return;
    }
    if (Date.now() - lastNotice >= 15_000) {
      log(`Ainda aguardando a ação manual (${Math.ceil((deadline - Date.now()) / 1000)}s restantes)`);
      lastNotice = Date.now();
    }
  }
  throw new Error(`Ação manual no login da Porto não concluída em ${timeoutMs / 1000}s (etapa: ${stage})`);
}

async function acceptCookieBanner(page: Page, log: Log, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  do {
    const found = await probeFrames(page, (frame) =>
      frame.evaluate(() => {
        const visible = (el: Element) => (el as HTMLElement).offsetParent !== null || getComputedStyle(el).position === 'fixed';
        const known = [
          '#onetrust-accept-btn-handler',
          '#adopt-accept-all-button',
          '#accept-recommended-btn-handler',
          'button[data-testid*="cookie" i][data-testid*="accept" i]',
          '[id*="cookie" i] button[id*="accept" i], [class*="cookie" i] button[class*="accept" i]',
        ];
        let button = known.flatMap((sel) => Array.from(document.querySelectorAll(sel))).find(visible) as HTMLElement | undefined;

        if (!button) {
          const accept = /^(aceitar( todos| todos os cookies| cookies)?|aceito|concordo|entendi|ok|prosseguir|continuar)$/i;
          const aboutCookies = /cookie|privacidade|lgpd|consentimento/i;
          button = Array.from(document.querySelectorAll<HTMLElement>('button, a, [role="button"]')).find((el) => {
            if (!visible(el) || !accept.test(el.textContent?.trim() ?? '')) return false;
            let box: HTMLElement | null = el.parentElement;
            for (let depth = 0; box && depth < 6; depth++, box = box.parentElement) {
              if (aboutCookies.test(`${box.id} ${box.className} ${box.innerText?.slice(0, 600)}`)) return true;
            }
            return false;
          });
        }
        if (!button) return null;
        const label = button.textContent?.trim() || button.id || 'botão';
        button.click();
        return label;
      }),
    );
    if (found) {
      log(`Banner de cookies aceito ("${found.value}")`);
      await sleep(800);
      return true;
    }
    if (Date.now() < deadline) await sleep(500);
  } while (Date.now() < deadline);
  return false;
}

async function hasLoggedInSession(page: Page, log: Log): Promise<boolean> {
  let state = 'unknown';
  for (let waited = 0; waited < 10_000 && state === 'unknown'; waited += 1000) {
    state = LOGIN_PAGE.test(page.url())
      ? 'login'
      : await page
          .evaluate(() => {
            const visible = (el: Element | null) => (el as HTMLElement | null)?.offsetParent != null;
            const loginUi =
              ['#logonPrincipal', 'input[name="password"]', '#susepsAutocomplete'].some((sel) => visible(document.querySelector(sel))) ||
              Array.from(document.querySelectorAll('button, a')).some((el) => visible(el) && /ACESSAR O CORRETOR ONLINE/i.test(el.textContent ?? ''));
            const loggedUi =
              Boolean(document.querySelector('div[data-gtm-name="produtos"], .icon-Close')) ||
              Array.from(document.querySelectorAll('span[data-testid="typography-container"]')).some((el) => el.textContent?.trim() === 'Menu');
            return loginUi ? 'login' : loggedUi ? 'logged' : 'unknown';
          })
          .catch(() => 'unknown');
    if (state === 'unknown') await sleep(1000);
  }
  await logPageInfo(page, log, `Verificação da sessão restaurada: ${state}`);
  return state === 'logged';
}

async function ensureLoggedIn(page: Page, log: Log): Promise<void> {
  const stage = await waitForStageChange(page, 'susep', 20_000);
  if (stage === 'done') {
    if (LOGIN_PAGE.test(page.url())) log(`Aviso: formulário de login sumiu, mas a URL ainda é a de login (${page.url()})`);
    log('Login autenticado');
    return;
  }

  await logPageInfo(page, log, `Login NÃO autenticado (etapa: ${stage})`, true);
  const antifraud = page.frames().filter((f) => !f.detached && /recaptcha|online-metrix|tdr_/i.test(f.url() + f.name())).length;
  throw new Error(
    `Login da Porto não foi concluído: a tela de ${stage === 'susep' ? 'SUSEP' : 'login'} continua aberta` +
      (antifraud ? ` (${antifraud} frame(s) de reCAPTCHA/antifraude na página; possível bloqueio do acesso pela AWS)` : '') +
      '. Confira também CPF, senha e SUSEP.',
  );
}

async function closePostLoginModals(page: Page, log: Log): Promise<void> {
  log('Fechando pop-ups pós-login');
  const closeIcon = await page.waitForSelector('.icon-Close', { visible: true, timeout: 8000 }).catch(() => null);
  if (closeIcon) {
    await closeIcon.evaluate((icon) => ((icon.closest('button') ?? icon.closest('div') ?? icon) as HTMLElement).click());
  }
  await sleep(1500);

  await page.evaluate(() => {
    const removeButtons = Array.from(document.querySelectorAll<HTMLElement>('span, button')).filter(
      (el) => el.textContent?.trim() === 'Remover' || el.getAttribute('data-testid') === 'ps-button-label',
    );
    for (const el of removeButtons) ((el.closest('button') ?? el.closest('a') ?? el) as HTMLElement).click();
  });
  await sleep(2500);
}

async function openSaudeMenu(page: Page, log: Log, sesnum: SesnumTracker): Promise<Page> {
  log('Menu → Produtos → Saúde');
  const menuFound = await page.evaluate(() => {
    const spans = Array.from(document.querySelectorAll<HTMLElement>('span'));
    const menu =
      spans.find((el) => el.textContent?.trim() === 'Menu' && el.getAttribute('data-testid') === 'typography-container') ??
      spans.find((el) => el.textContent?.trim() === 'Menu');
    if (menu) ((menu.closest('button') ?? menu.closest('[role="button"]') ?? menu.parentElement ?? menu) as HTMLElement).click();
    return Boolean(menu);
  });
  await sleep(2000);

  const produtosFound = await page.evaluate(() => {
    const produtos =
      document.querySelector<HTMLElement>('div[data-gtm-name="produtos"]') ??
      document.querySelector<HTMLElement>('#COL-02TS6') ??
      Array.from(document.querySelectorAll<HTMLElement>('div, span')).find((el) => el.textContent?.trim() === 'Produtos');
    produtos?.click();
    return Boolean(produtos);
  });
  await sleep(2500);

  // o href do link de Saúde costuma trazer o sesnum da sessão
  const saude = await page.evaluate(() => {
    const link =
      document.querySelector<HTMLElement>('a#COL-02X27') ??
      document.querySelector<HTMLElement>('[data-gtm-subname="saude:saude"]') ??
      (() => {
        const all = Array.from(document.querySelectorAll<HTMLElement>('a, span, div')).filter((el) => el.textContent?.trim() === 'Saúde');
        return all[1] ?? all[0] ?? null;
      })();
    if (!link) return null;
    link.setAttribute('data-puppeteer-saude', '1');
    const anchor = link.closest('a');
    return { href: anchor?.href ?? '', target: anchor?.target ?? '' };
  });
  log(
    `Menu: ${menuFound ? 'ok' : 'NÃO encontrado'} | Produtos: ${produtosFound ? 'ok' : 'NÃO encontrado'} | Saúde: ` +
      (saude ? `ok (href=${maskUrl(saude.href) || '(sem href)'}${saude.target ? `, target=${saude.target}` : ''})` : 'NÃO encontrado'),
  );
  if (!saude) return page;

  if (saude.href) sesnum.capture(saude.href, 'href do link Saúde');
  const target = await clickAndFollow(page, log, () => page.$eval('[data-puppeteer-saude="1"]', (el) => (el as HTMLElement).click()), 4000);
  if (target !== page) sesnum.watch(target);
  await logPageInfo(target, log, 'Após clicar em Saúde');
  return target;
}

async function openResumoFatura({ page, input, log }: AutomationContext, susep: string, sesnum: SesnumTracker): Promise<Page> {
  log('Abrindo Resumo da Fatura');
  const resumoSelector = 'a.favorite-link[data-gtm-subname="meus-negocios:resumo-da-fatura"], a[href*="ResumoFaturamentoCol"]';
  const webUserCode = input.codigo_usuario_portal?.trim();

  // com a rota direta disponível não vale insistir muito no link
  for (let attempt = 0; attempt < (webUserCode ? 4 : 10); attempt++) {
    const found = await probeFrames(page, (frame) =>
      frame.evaluate((sel) => {
        const el =
          document.querySelector<HTMLElement>(sel) ??
          Array.from(document.querySelectorAll<HTMLElement>('a')).find((a) => a.textContent?.trim() === 'Resumo da Fatura');
        if (!el) return null;
        el.setAttribute('data-puppeteer-resumo', '1');
        const anchor = el.closest('a');
        return { href: anchor?.href ?? '', target: anchor?.target ?? '' };
      }, resumoSelector),
    );
    if (found) {
      const { frame, value: link } = found;
      log(`Link "Resumo da Fatura" encontrado (href=${maskUrl(link.href) || '(sem href)'}${link.target ? `, target=${link.target}` : ''})`);
      if (link.href) sesnum.capture(link.href, 'href do link Resumo da Fatura');
      const target = await clickAndFollow(
        page,
        log,
        () =>
          frame.$eval('[data-puppeteer-resumo="1"]', (el) => {
            el.scrollIntoView({ block: 'center' });
            (el as HTMLElement).click();
          }),
        3000,
      );
      await logPageInfo(target, log, 'Após clicar em Resumo da Fatura');
      return target;
    }
    await page.evaluate(() => window.scrollBy(0, 400)).catch(() => undefined);
    await sleep(1000);
  }

  if (!webUserCode) {
    throw new Error('Link "Resumo da Fatura" não encontrado (envie codigo_usuario_portal no payload para usar a rota direta)');
  }

  log('Link não visível; abrindo rota direta do Resumo da Fatura');
  const found = await sesnum.find(page);
  log(found ? `sesnum=${found.value} (origem: ${found.source})` : 'Aviso: sesnum não encontrado; a rota direta tende a cair no login');
  const cpf = input.login_operadora.replace(/\D/g, '');
  const directUrl =
    'https://corretor.portoseguro.com.br/novocol/iframe?url=https://wwws.portoseguro.com.br/ResumoFaturamentoCol/rfw.aspx' +
    `?menuid=COL-03TA8%23%23orig=menu_saude&portal=1&corsus=${susep}&webusrcod=${webUserCode}&usrtip=S` +
    `${found ? `&sesnum=${found.value}` : ''}&cpf=${cpf}`;

  log(`Rota direta: ${maskUrl(directUrl)}`);
  await page.goto(directUrl, { waitUntil: 'networkidle2', timeout: 60_000 });
  await logPageInfo(page, log, 'Depois do goto da rota direta');

  if (LOGIN_PAGE.test(page.url())) {
    throw new Error(
      `A rota direta do Resumo da Fatura redirecionou para a tela de login (sessão não aceita${found ? '' : '; sesnum ausente'}). ` +
        'Veja no log se o login foi autenticado e de onde veio o sesnum.',
    );
  }
  return page;
}

/** Executa `action` e, se o portal abrir uma aba nova, passa a usá-la. */
async function clickAndFollow(page: Page, log: Log, action: () => Promise<unknown>, waitMs: number): Promise<Page> {
  const browser = page.browser();
  const before = await browser.pages();
  await action();
  await sleep(waitMs);
  const newTab = (await browser.pages()).filter((p) => !before.includes(p)).at(-1);
  if (!newTab) return page;
  await newTab.waitForNetworkIdle({ idleTime: 500, timeout: 20_000 }).catch(() => undefined);
  await newTab.bringToFront();
  log(`Nova aba aberta pelo portal: ${maskUrl(newTab.url())}`);
  return newTab;
}

interface SesnumTracker {
  capture(url: string, source: string): void;
  watch(page: Page): void;
  find(page: Page): Promise<{ value: string; source: string } | null>;
}

function trackSesnum(firstPage: Page): SesnumTracker {
  const extract = (url: string) => url.match(/[?&#]sesnum=(\d+)/i)?.[1];
  let last: { value: string; source: string } | null = null;
  const capture = (url: string, source: string) => {
    const value = extract(url);
    if (value) last = { value, source };
  };
  const watch = (page: Page) => {
    page.on('request', (req) => capture(req.url(), `requisição ${maskUrl(req.url()).slice(0, 120)}`));
    page.on('framenavigated', (frame) => capture(frame.url(), `navegação ${maskUrl(frame.url()).slice(0, 120)}`));
  };
  watch(firstPage);

  return {
    capture,
    watch,
    async find(page) {
      for (const frame of page.frames()) {
        const value = extract(frame.url());
        if (value) return { value, source: `URL do frame ${maskUrl(frame.url()).slice(0, 120)}` };
      }
      const found = await probeFrames(page, (frame) =>
        frame.evaluate(() => {
          const url = Array.from(document.querySelectorAll<HTMLElement>('[href*="sesnum="], [src*="sesnum="]'))
            .map((el) => (el as HTMLAnchorElement).href || (el as HTMLIFrameElement).src)
            .find(Boolean);
          return url && /[?&#]sesnum=\d+/i.test(url) ? url : null;
        }),
      );
      if (found) return { value: extract(found.value)!, source: `link/iframe na página ${maskUrl(found.value).slice(0, 120)}` };
      return last;
    },
  };
}

function maskUrl(url: string): string {
  return url.replace(/(cpf=)\d+/gi, '$1***');
}

async function logPageInfo(page: Page, log: Log, label: string, withText = false): Promise<void> {
  const title = await page.title().catch(() => '(indisponível)');
  let line = `[diagnóstico] ${label} | URL: ${maskUrl(page.url())} | Título: ${title}`;
  if (withText) {
    const text = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 400)).catch(() => '(ilegível)');
    line += ` | texto: ${JSON.stringify(text)}`;
  }
  log(line);
}

// O formulário pode estar no frame principal ou num iframe (normalmente o "centro").
async function findResumoFrame(page: Page, log: Log): Promise<Frame> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const withField = await probeFrames(page, (frame) => frame.$(ESTIPULANTE));
    if (withField) {
      log(`Formulário encontrado no frame ${describeFrame(page, withField.frame)}`);
      await withField.frame.waitForSelector(ESTIPULANTE, { visible: true, timeout: 30_000 });
      return withField.frame;
    }

    const byUrl = page.frames().find((frame) => !frame.detached && RESUMO_PATH.test(urlPath(frame.url())));
    if (!byUrl) {
      await sleep(1000);
      continue;
    }
    const timeout = Math.min(5000, Math.max(deadline - Date.now(), 1));
    if (await byUrl.waitForSelector(ESTIPULANTE, { visible: true, timeout }).catch(() => null)) {
      log(`Formulário encontrado no frame ${describeFrame(page, byUrl)}`);
      return byUrl;
    }
  }

  await logFrames(page, log);
  throw new Error('Formulário do Resumo da Fatura (campo Estipulante) não encontrado em nenhum frame da página');
}

function urlPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function describeFrame(page: Page, frame: Frame): string {
  const kind = frame === page.mainFrame() ? '[principal]' : `[iframe${frame.name() ? ` name="${frame.name()}"` : ''}]`;
  return `${kind} ${maskUrl(frame.url()) || '(sem URL)'}`;
}

async function logFrames(page: Page, log: Log): Promise<void> {
  const title = await page.title().catch(() => '(indisponível)');
  log(`[diagnóstico] Resumo da Fatura não encontrado. URL atual: ${maskUrl(page.url())} | Título: ${title}`);
  const frames = page.frames();
  log(`[diagnóstico] ${frames.length} frame(s):`);
  for (const [index, frame] of frames.entries()) {
    if (frame.detached) continue;
    const hasField = Boolean(await withTimeout(() => frame.$(ESTIPULANTE), FRAME_PROBE_MS, null));
    const text = await withTimeout(() => frame.evaluate(() => (document.body?.innerText ?? '').slice(0, 200)), FRAME_PROBE_MS, '(ilegível)');
    log(`[diagnóstico]  #${index} ${describeFrame(page, frame)} | Estipulante: ${hasField ? 'sim' : 'não'} | texto: ${JSON.stringify(text)}`);
  }
}

async function selectEstipulante(frame: Frame, estipulante: string, log: Log): Promise<void> {
  log(`Selecionando estipulante "${estipulante}"`);
  await frame.click(`${ESTIPULANTE} .selectize-input`);
  await sleep(500);
  await frame.type(`${ESTIPULANTE} .selectize-input input`, estipulante, { delay: 100 });

  const isTargetOption = (el: Element, text: string) =>
    (el as HTMLElement).offsetParent !== null && (el.textContent ?? '').toUpperCase().includes(text) && el.getAttribute('data-value') !== '0';

  await frame
    .waitForFunction(
      (text) =>
        Array.from(document.querySelectorAll('.selectize-dropdown-content .option')).some(
          (el) => (el as HTMLElement).offsetParent !== null && (el.textContent ?? '').toUpperCase().includes(text) && el.getAttribute('data-value') !== '0',
        ),
      { timeout: 10_000 },
      estipulante,
    )
    .catch(() => {
      throw new Error(`Estipulante "${estipulante}" não encontrado no dropdown da Porto`);
    });
  await sleep(600);

  for (const option of await frame.$$('.selectize-dropdown-content .option')) {
    if (await option.evaluate(isTargetOption, estipulante)) {
      await option.click();
      break;
    }
  }
  await sleep(600);

  // às vezes o clique não fixa o item; aí vai pela API do Selectize
  if (!(await frame.$(`${ESTIPULANTE} .selectize-input .item`))) {
    await frame.evaluate((text) => {
      const select = document.querySelector('#bodyContent_ddlEstipulante') as
        | (HTMLElement & { selectize?: { options: Record<string, { text?: string }>; setValue: (v: string, silent: boolean) => void } })
        | null;
      const options = select?.selectize?.options ?? {};
      const key = Object.keys(options).find((k) => k !== '0' && String(options[k].text ?? '').toUpperCase().includes(text));
      if (key) select!.selectize!.setValue(key, false);
    }, estipulante);
  }

  await frame.waitForSelector(`${ESTIPULANTE} .selectize-input .item`, { timeout: 5000 });
  await sleep(1000);
}

async function waitForResult(frame: Frame, log: Log, estipulante: string, competencia: string): Promise<void> {
  const outcome = await frame
    .waitForFunction(
      () => {
        const text = document.body.innerText;
        if (text.includes('BOLETO') && text.includes('COMPETÊNCIA')) return 'ok';
        const empty = /nenhum (registro|resultado|boleto|dado)|n[aã]o (foram |foi )?encontrad|n[aã]o h[aá] (registro|boleto|fatura|dado)|sem (registro|resultado)/i;
        return empty.test(text) ? 'vazio' : false;
      },
      { timeout: 30_000 },
    )
    .then((handle) => handle.jsonValue() as Promise<string>)
    .catch(() => 'timeout');
  if (outcome === 'ok') return;

  const text = await withTimeout(() => frame.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 300)), FRAME_PROBE_MS, '');
  log(`[diagnóstico] Resultado da consulta: ${JSON.stringify(text)}`);
  throw new Error(
    outcome === 'vazio'
      ? `Porto: nenhuma fatura para "${estipulante}" na competência ${competencia} (portal: "${text.slice(0, 160)}")`
      : `Porto: a consulta de "${estipulante}" na competência ${competencia} não trouxe a tabela de boletos em 30s (fatura inexistente ou já paga?)`,
  );
}
