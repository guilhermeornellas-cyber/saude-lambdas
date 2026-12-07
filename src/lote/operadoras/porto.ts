import type { Frame, Page } from 'puppeteer-core';
import { waitForDownloads } from '../../shared/files';
import { competenciaFromVencimento, dispatchClick, requireInputField, sleep } from '../../shared/portal';
import type { AutomationContext, OperatorAutomation } from '../../shared/types';

// Adaptado de ~/porto-bot/index.js (Corretor Online → Saúde → Resumo da Fatura).
const PORTAL_URL = 'https://corretor.portoseguro.com.br/portal/site/corretoronline';
// Caminho do formulário do Resumo da Fatura (comparado só no pathname: a URL da rota direta traz rfw.aspx na query).
const RESUMO_PATH = /ResumoFaturamentoCol|rfw\.aspx/i;
const RESUMO_TIMEOUT_MS = 45_000;
const ESTIPULANTE = '.selectize-control.ddlEstipulante';
const LOGIN_PAGE = /template\.LOGIN/i;
type Log = AutomationContext['log'];

/**
 * Fluxo: login do corretor (CPF/senha → SUSEP) → Menu → Produtos → Saúde → Resumo da Fatura
 * → filtro "Por estipulante" → estipulante = cliente → competência → Consultar → PDF.
 *
 * - login_operadora: CPF; senha_operadora: senha.
 * - cliente: nome (ou parte) do estipulante no dropdown (ex.: "CONTTABILIDADE").
 * - competência: mês/ano do vencimento_fatura.
 * - susep_corretora: código SUSEP da corretora.
 * - codigo_usuario_portal (opcional): habilita a rota direta do Resumo da Fatura como fallback.
 */
export const porto: OperatorAutomation = async (ctx) => {
  const { page, input, downloadDir, log } = ctx;
  const susep = requireInputField(input, 'susep_corretora');
  const competencia = competenciaFromVencimento(input.vencimento_fatura);
  const estipulante = input.cliente.toUpperCase();

  const sesnum = trackSesnum(page);

  await openPortal(page, log);
  await login(ctx, susep);
  await ensureLoggedIn(page, log);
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
  await frame.waitForFunction(
    () => document.body.innerText.includes('BOLETO') && document.body.innerText.includes('COMPETÊNCIA'),
    { timeout: 30_000 },
  );

  // Passo novo (o script original parava aqui): validar o seletor do link de PDF no portal.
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
};

async function openPortal(page: Page, log: AutomationContext['log']): Promise<void> {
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
  await page.evaluate(() => {
    const target = Array.from(document.querySelectorAll<HTMLElement>('button, a')).find((el) =>
      el.textContent?.toUpperCase().includes('ACESSAR O CORRETOR ONLINE'),
    );
    target?.click();
  });
  await sleep(3000);

  // Pop-up "Sua sessão expirou", quando aparece.
  const sessionExpiredOk = await page
    .waitForSelector('button.ps-btn.ps-btn-primary', { visible: true, timeout: 4000 })
    .catch(() => null);
  if (sessionExpiredOk) {
    await sessionExpiredOk.click();
    await sleep(1500);
  }

  await acceptCookieBanner(page, log, 5000);

  log('Preenchendo CPF e senha');
  await page.waitForSelector('#logonPrincipal', { visible: true, timeout: 15_000 });
  await page.type('#logonPrincipal', input.login_operadora, { delay: 120 });
  await page.type('input[name="password"]', input.senha_operadora, { delay: 120 });
  await sleep(1500);
  // O banner pode surgir depois (carregamento tardio do script de consentimento); não pode cobrir o botão Entrar.
  await acceptCookieBanner(page, log, 0);
  await dispatchClick(page, '#inputLogin');
  await sleep(3000);
  await logPageInfo(page, log, 'Após submit do login');

  const susepInput = await page.waitForSelector('#susepsAutocomplete', { visible: true, timeout: 8000 }).catch(() => null);
  if (susepInput) {
    log('Informando SUSEP');
    await susepInput.type(susep, { delay: 100 });
    await sleep(1000);
    await dispatchClick(page, '#btnAvancarSusep');
  }

  await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30_000 }).catch(() => undefined);
  await logPageInfo(page, log, 'Após login/SUSEP');
}

/**
 * Aceita/fecha o banner de cookies (LGPD) em qualquer frame, se estiver visível.
 * Procura primeiro os botões das plataformas de consentimento mais comuns e depois botões
 * de aceite cujo contêiner fale de cookies/privacidade. Espera até `waitMs` o banner aparecer.
 */
async function acceptCookieBanner(page: Page, log: Log, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  do {
    for (const frame of page.frames()) {
      const clicked = await frame
        .evaluate(() => {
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
              let container: HTMLElement | null = el.parentElement;
              for (let depth = 0; container && depth < 6; depth++, container = container.parentElement) {
                if (aboutCookies.test(`${container.id} ${container.className} ${container.innerText?.slice(0, 600)}`)) return true;
              }
              return false;
            });
          }
          if (!button) return null;
          const label = button.textContent?.trim() || button.id || 'botão';
          button.click();
          return label;
        })
        .catch(() => null);
      if (clicked) {
        log(`Banner de cookies aceito ("${clicked}")`);
        await sleep(800);
        return true;
      }
    }
    if (Date.now() < deadline) await sleep(500);
  } while (Date.now() < deadline);
  return false;
}

/**
 * Confere se o login autenticou: o formulário de login (ou o de SUSEP) não pode continuar na tela.
 * Sem isso, os passos seguintes (pop-ups, menu) "passam" sem encontrar nada e o erro só aparece na rota direta.
 */
async function ensureLoggedIn(page: Page, log: Log): Promise<void> {
  const loginFormVisible = () =>
    page
      .evaluate(() =>
        ['#logonPrincipal', 'input[name="password"]', '#susepsAutocomplete'].some((sel) => {
          const el = document.querySelector<HTMLElement>(sel);
          return Boolean(el && el.offsetParent !== null);
        }),
      )
      .catch(() => false);

  for (let waited = 0; waited < 20_000; waited += 1000) {
    if (!(await loginFormVisible())) {
      if (LOGIN_PAGE.test(page.url())) log(`Aviso: formulário de login sumiu, mas a URL ainda é a de login (${page.url()})`);
      log('Login autenticado');
      return;
    }
    await sleep(1000);
  }

  await logPageInfo(page, log, 'Login NÃO autenticado', { text: true });
  const captchaFrames = page.frames().filter((f) => /recaptcha|online-metrix|tdr_/i.test(f.url() + f.name())).length;
  throw new Error(
    'Login da Porto não foi concluído: a tela de login continua aberta' +
      (captchaFrames ? ` (${captchaFrames} frame(s) de reCAPTCHA/antifraude na página; possível bloqueio do acesso pela AWS)` : '') +
      '. Confira também CPF, senha e SUSEP.',
  );
}

async function closePostLoginModals(page: Page, log: AutomationContext['log']): Promise<void> {
  log('Fechando pop-ups pós-login');
  const closeIcon = await page.waitForSelector('.icon-Close', { visible: true, timeout: 8000 }).catch(() => null);
  if (closeIcon) {
    await closeIcon.evaluate((icon) => {
      const clickable = (icon.closest('button') ?? icon.closest('div') ?? icon) as HTMLElement;
      clickable.click();
    });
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

  // Lê o link de Saúde antes de clicar: o href (montado pelo portal) costuma trazer o sesnum da sessão.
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
  if (saude?.href) sesnum.capture(saude.href, 'href do link Saúde');

  let target = page;
  if (saude) {
    target = await clickAndFollow(page, log, () => page.$eval('[data-puppeteer-saude="1"]', (el) => (el as HTMLElement).click()), 4000);
    if (target !== page) sesnum.watch(target);
  } else {
    await sleep(4000);
  }
  await logPageInfo(target, log, 'Após clicar em Saúde');
  return target;
}

async function openResumoFatura({ page, input, log }: AutomationContext, susep: string, sesnum: SesnumTracker): Promise<Page> {
  log('Abrindo Resumo da Fatura');
  const resumoSelector = 'a.favorite-link[data-gtm-subname="meus-negocios:resumo-da-fatura"], a[href*="ResumoFaturamentoCol"]';

  for (let attempt = 0; attempt < 10; attempt++) {
    for (const context of page.frames()) {
      const link = await context
        .evaluate((sel) => {
          const el =
            document.querySelector<HTMLElement>(sel) ??
            Array.from(document.querySelectorAll<HTMLElement>('a')).find((a) => a.textContent?.trim() === 'Resumo da Fatura');
          if (!el) return null;
          el.setAttribute('data-puppeteer-resumo', '1');
          const anchor = el.closest('a');
          return { href: anchor?.href ?? '', target: anchor?.target ?? '' };
        }, resumoSelector)
        .catch(() => null);
      if (!link) continue;

      log(`Link "Resumo da Fatura" encontrado (href=${maskUrl(link.href) || '(sem href)'}${link.target ? `, target=${link.target}` : ''})`);
      if (link.href) sesnum.capture(link.href, 'href do link Resumo da Fatura');
      const target = await clickAndFollow(
        page,
        log,
        () =>
          context.$eval('[data-puppeteer-resumo="1"]', (el) => {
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

  const webUserCode = input.codigo_usuario_portal?.trim();
  if (!webUserCode) {
    throw new Error('Link "Resumo da Fatura" não encontrado (envie codigo_usuario_portal no payload para usar a rota direta)');
  }

  log('Link não visível; abrindo rota direta do Resumo da Fatura');
  const found = await sesnum.find(page);
  log(found ? `sesnum=${found.value} (origem: ${found.source})` : 'Aviso: sesnum não encontrado em URL, links nem requisições; a rota direta tende a cair no login');
  const cpf = input.login_operadora.replace(/\D/g, '');
  const directUrl =
    'https://corretor.portoseguro.com.br/novocol/iframe?url=https://wwws.portoseguro.com.br/ResumoFaturamentoCol/rfw.aspx' +
    `?menuid=COL-03TA8%23%23orig=menu_saude&portal=1&corsus=${susep}&webusrcod=${webUserCode}&usrtip=S` +
    `${found ? `&sesnum=${found.value}` : ''}&cpf=${cpf}`;

  await logPageInfo(page, log, 'Antes do goto da rota direta');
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

/** Executa `action` e, se o portal abrir uma nova aba, passa a usá-la. */
async function clickAndFollow(page: Page, log: Log, action: () => Promise<unknown>, waitMs: number): Promise<Page> {
  const browser = page.browser();
  const before = await browser.pages();
  await action();
  await sleep(waitMs);
  const opened = (await browser.pages()).filter((p) => !before.includes(p));
  const newTab = opened.at(-1);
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

/**
 * Acompanha o sesnum da sessão do Corretor Online: guarda o último visto em requisições,
 * navegações e links, e na hora da rota direta procura também nas URLs dos frames e no DOM.
 */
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
      for (const frame of page.frames()) {
        const url = await frame
          .evaluate(() =>
            Array.from(document.querySelectorAll<HTMLElement>('[href*="sesnum="], [src*="sesnum="]'))
              .map((el) => (el as HTMLAnchorElement).href || (el as HTMLIFrameElement).src)
              .find(Boolean),
          )
          .catch(() => undefined);
        const value = url && extract(url);
        if (value) return { value, source: `link/iframe na página ${maskUrl(url).slice(0, 120)}` };
      }
      return last;
    },
  };
}

/** Oculta o CPF em URLs registradas no log. */
function maskUrl(url: string): string {
  return url.replace(/(cpf=)\d+/gi, '$1***');
}

/** Registra URL atual e título (e, opcionalmente, o início do texto) da aba. Nunca lança erro. */
async function logPageInfo(page: Page, log: Log, label: string, options: { text?: boolean } = {}): Promise<void> {
  const title = await page.title().catch(() => '(indisponível)');
  let line = `[diagnóstico] ${label} | URL: ${maskUrl(page.url())} | Título: ${title}`;
  if (options.text) {
    const text = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 400)).catch(() => '(ilegível)');
    line += ` | texto: ${JSON.stringify(text)}`;
  }
  log(line);
}

/**
 * Localiza o frame com o formulário do Resumo da Fatura entre todos os frames da página
 * (o principal incluso, caso o formulário não esteja num iframe): primeiro pelo campo
 * Estipulante, depois pela URL do frame. Se não achar, registra a URL atual e os frames.
 */
async function findResumoFrame(page: Page, log: Log): Promise<Frame> {
  const deadline = Date.now() + RESUMO_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const frames = page.frames();

    for (const frame of frames) {
      if (frame.detached) continue;
      if (await frame.$(ESTIPULANTE).catch(() => null)) {
        log(`Formulário encontrado no frame ${describeFrame(page, frame)}`);
        await frame.waitForSelector(ESTIPULANTE, { visible: true, timeout: 30_000 });
        return frame;
      }
    }

    // Frame do Resumo já carregado, mas o campo ainda não apareceu: espera nele.
    const byUrl = frames.find((frame) => !frame.detached && RESUMO_PATH.test(urlPath(frame.url())));
    if (byUrl) {
      const ready = await byUrl
        .waitForSelector(ESTIPULANTE, { visible: true, timeout: Math.min(5000, Math.max(deadline - Date.now(), 1)) })
        .catch(() => null);
      if (ready) {
        log(`Formulário encontrado no frame ${describeFrame(page, byUrl)}`);
        return byUrl;
      }
    } else {
      await sleep(1000);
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
  return `${frame === page.mainFrame() ? '[principal]' : `[iframe${frame.name() ? ` name="${frame.name()}"` : ''}]`} ${maskUrl(frame.url()) || '(sem URL)'}`;
}

/** Log de diagnóstico: URL atual, título e cada frame disponível (com/sem o campo Estipulante). */
async function logFrames(page: Page, log: Log): Promise<void> {
  const title = await page.title().catch(() => '(indisponível)');
  log(`[diagnóstico] Resumo da Fatura não encontrado. URL atual: ${maskUrl(page.url())} | Título: ${title}`);
  const frames = page.frames();
  log(`[diagnóstico] ${frames.length} frame(s) disponível(is):`);
  for (const [index, frame] of frames.entries()) {
    const hasField = frame.detached ? false : Boolean(await frame.$(ESTIPULANTE).catch(() => null));
    const text = frame.detached
      ? '(frame desanexado)'
      : await frame.evaluate(() => (document.body?.innerText ?? '').slice(0, 200)).catch(() => '(ilegível)');
    log(`[diagnóstico]  #${index} ${describeFrame(page, frame)} | Estipulante: ${hasField ? 'sim' : 'não'} | texto: ${JSON.stringify(text)}`);
  }
  const iframeSrcs = await page
    .$$eval('iframe', (els) => els.map((el) => el.getAttribute('src') ?? '(sem src)'))
    .catch(() => [] as string[]);
  log(`[diagnóstico] <iframe> no DOM principal: ${iframeSrcs.length ? iframeSrcs.map(maskUrl).join(' | ') : 'nenhum'}`);
}

async function selectEstipulante(frame: Frame, estipulante: string, log: AutomationContext['log']): Promise<void> {
  log(`Selecionando estipulante "${estipulante}"`);
  await frame.click(`${ESTIPULANTE} .selectize-input`);
  await sleep(500);
  await frame.type(`${ESTIPULANTE} .selectize-input input`, estipulante, { delay: 100 });

  const isTargetOption = (el: Element, text: string) =>
    (el as HTMLElement).offsetParent !== null &&
    (el.textContent ?? '').toUpperCase().includes(text) &&
    el.getAttribute('data-value') !== '0';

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

  // Fallback pela API do Selectize caso o clique não tenha fixado o item.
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
