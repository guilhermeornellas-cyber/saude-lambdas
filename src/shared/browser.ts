import chromium from '@sparticuz/chromium';
import puppeteer, { type Browser, type Page, type Protocol } from 'puppeteer-core';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 45_000;

export interface ProxyConfig {
  /** Valor para `--proxy-server` (sem credenciais: o Chromium não as aceita na flag). */
  server: string;
  credentials?: { username: string; password: string };
}

/**
 * Lê PROXY_URL (http://usuario:senha@host:porta ou http://host:porta).
 * Usado para sair por um proxy residencial brasileiro (ex.: Porto, cujo antifraude barra IPs da AWS).
 */
function proxyFromEnv(): ProxyConfig | null {
  const raw = process.env.PROXY_URL?.trim();
  if (!raw) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('PROXY_URL inválida (use http://usuario:senha@host:porta ou http://host:porta)');
  }
  if (!url.hostname || !url.port) throw new Error('PROXY_URL precisa ter host e porta (ex.: http://host:porta)');

  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  return {
    server: `${url.protocol}//${url.hostname}:${url.port}`,
    credentials: username || password ? { username, password } : undefined,
  };
}

const proxy = proxyFromEnv();
if (proxy) {
  // Nunca loga usuário/senha do proxy.
  console.log(`Proxy ativo: ${proxy.server}${proxy.credentials ? ' (com autenticação)' : ''}`);
}
/** Proxy de PROXY_URL (para quem precisa repassá-lo a outro serviço, ex.: o solver de CAPTCHA). */
export function activeProxy(): ProxyConfig | null {
  return proxy;
}
const proxyArgs = proxy ? [`--proxy-server=${proxy.server}`] : [];

/**
 * `--user-agent` com o major do Chromium empacotado (o major do @sparticuz/chromium acompanha o do Chromium).
 * Cobre a 1ª requisição de abas abertas pelo próprio site, feita antes de o `setUserAgent` da aba ser aplicado.
 * Se a versão não puder ser lida, fica só o `setUserAgent` por aba.
 */
function bundledUserAgentArgs(): string[] {
  try {
    const entry = fileURLToPath(import.meta.resolve('@sparticuz/chromium'));
    const { version } = JSON.parse(readFileSync(new URL('../package.json', `file://${entry}`), 'utf8')) as { version: string };
    return [`--user-agent=${userAgentFor(version.split('.')[0]!)}`];
  } catch {
    return [];
  }
}

/** `navigator.webdriver` deixa de ser true sem precisar sobrescrevê-lo em JS (o getter trocado também é detectável). */
const ANTI_AUTOMATION_ARGS = ['--disable-blink-features=AutomationControlled', '--lang=pt-BR'];

/** Chrome local com janela (CHROME_PATH + HEADLESS=false): usa o navegador como ele é, sem emulação. */
export const isHeadful = () => Boolean(process.env.CHROME_PATH) && process.env.HEADLESS === 'false';

/**
 * Abre o Chromium compatível com Lambda. Localmente, defina CHROME_PATH para
 * usar o Chrome instalado na máquina (com HEADLESS=false para ver a tela e
 * CHROME_USER_DATA_DIR para reaproveitar um perfil com histórico entre execuções).
 */
export async function launchBrowser(): Promise<Browser> {
  const localChrome = process.env.CHROME_PATH;

  if (localChrome && isHeadful()) {
    return puppeteer.launch({
      executablePath: localChrome,
      headless: false,
      userDataDir: process.env.CHROME_USER_DATA_DIR || undefined,
      args: [...ANTI_AUTOMATION_ARGS, '--window-size=1366,900', ...proxyArgs],
      // Sem os flags padrão do Puppeteer que um Chrome comum não teria (barra de automação, extensões e apps desativados).
      ignoreDefaultArgs: [
        '--enable-automation',
        '--disable-extensions',
        '--disable-component-extensions-with-background-pages',
        '--disable-default-apps',
        '--disable-sync',
        '--disable-infobars',
      ],
      defaultViewport: null,
    });
  }

  if (localChrome) {
    return puppeteer.launch({
      executablePath: localChrome,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', ...ANTI_AUTOMATION_ARGS, ...proxyArgs],
      ignoreDefaultArgs: ['--enable-automation'],
      defaultViewport: { width: 1366, height: 900 },
    });
  }

  chromium.setGraphicsMode = false;
  return puppeteer.launch({
    executablePath: await chromium.executablePath(),
    args: [...chromium.args, ...ANTI_AUTOMATION_ARGS, ...proxyArgs, ...bundledUserAgentArgs()],
    ignoreDefaultArgs: ['--enable-automation'],
    headless: true,
    defaultViewport: { width: 1366, height: 900 },
  });
}

/**
 * Stealth, executado antes de qualquer script do site em cada documento/frame. Só mexe no que está
 * fora do padrão de um Chrome desktop (no Chrome com janela, normalmente nada): `navigator.webdriver`
 * fica false como no Chrome real (undefined denunciaria), e `window.chrome`, `navigator.languages`
 * e `navigator.plugins` são preenchidos quando o headless os deixa vazios.
 */
function stealthScript(): void {
  if (navigator.webdriver) {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true });
  }

  const w = window as unknown as { chrome?: Record<string, unknown> };
  if (!w.chrome) w.chrome = {};
  if (!w.chrome.runtime) w.chrome.runtime = {};

  if (navigator.languages[0] !== 'pt-BR' || navigator.languages.length < 2) {
    Object.defineProperty(Navigator.prototype, 'languages', {
      get: () => ['pt-BR', 'pt', 'en-US', 'en'],
      configurable: true,
    });
  }

  if (navigator.plugins.length === 0) {
    // Mesma lista que o Chrome desktop expõe hoje (visualizador de PDF embutido).
    const names = ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer', 'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'];
    const plugins = names.map((name) => {
      const plugin = Object.create(Plugin.prototype) as Record<string, unknown>;
      Object.defineProperties(plugin, {
        name: { value: name },
        filename: { value: 'internal-pdf-viewer' },
        description: { value: 'Portable Document Format' },
        length: { value: 0 },
      });
      return plugin;
    });
    const pluginArray = Object.create(PluginArray.prototype) as Record<string | number, unknown>;
    plugins.forEach((plugin, index) => Object.defineProperty(pluginArray, index, { value: plugin, enumerable: true }));
    Object.defineProperties(pluginArray, {
      length: { value: plugins.length },
      item: { value: (index: number) => plugins[index] ?? null },
      namedItem: { value: (name: string) => plugins.find((p) => p.name === name) ?? null },
      refresh: { value: () => undefined },
      [Symbol.iterator]: { value: () => plugins[Symbol.iterator]() },
    });
    Object.defineProperty(Navigator.prototype, 'plugins', { get: () => pluginArray, configurable: true });
  }
}

/**
 * User-Agent com a versão real do Chromium em uso (lida de `browser.version()`, ex.: "HeadlessChrome/158.0.8127.0"),
 * no formato reduzido que o Chrome envia hoje ("Chrome/158.0.0.0"). Assim o UA não contradiz os demais sinais do navegador.
 */
const userAgentFor = (major: string) =>
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;

interface DesktopIdentity {
  userAgent: string;
  userAgentMetadata: Protocol.Emulation.UserAgentMetadata;
}

/**
 * UA + Client Hints coerentes. Só o UA não basta: os cabeçalhos Sec-CH-UA continuariam dizendo
 * "HeadlessChrome", e o reCAPTCHA Enterprise compara os dois.
 */
const identities = new WeakMap<Browser, Promise<DesktopIdentity>>();
function desktopIdentity(browser: Browser): Promise<DesktopIdentity> {
  let identity = identities.get(browser);
  if (!identity) {
    identity = browser.version().then((version) => {
      const full = version.match(/\/([\d.]+)/)?.[1] ?? '158.0.0.0';
      const major = full.split('.')[0]!;
      const brands = (v: (major: string, full: string) => string) => [
        { brand: 'Chromium', version: v(major, full) },
        { brand: 'Google Chrome', version: v(major, full) },
        { brand: 'Not_A Brand', version: v('99', '99.0.0.0') },
      ];
      return {
        userAgent: userAgentFor(major),
        userAgentMetadata: {
          brands: brands((m) => m),
          fullVersionList: brands((_, f) => f),
          fullVersion: full,
          platform: 'Linux',
          platformVersion: '',
          architecture: 'x86',
          bitness: '64',
          model: '',
          mobile: false,
          wow64: false,
        },
      };
    });
    identities.set(browser, identity);
  }
  return identity;
}

/** Configuração aplicada a toda aba: autenticação do proxy, UA, idioma, viewport, timeouts e stealth. */
async function preparePage(page: Page): Promise<void> {
  // Antes de qualquer navegação: sem isso o proxy responde 407.
  if (proxy?.credentials) await page.authenticate(proxy.credentials);
  if (!isHeadful()) {
    // Com janela, o Chrome já manda UA, idioma e tamanho reais; emular só criaria inconsistências.
    await page.setUserAgent(await desktopIdentity(page.browser()));
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'pt-BR,pt;q=0.9' });
    await page.setViewport({ width: 1366, height: 900 });
  }
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  page.setDefaultNavigationTimeout(DEFAULT_TIMEOUT_MS);
  // Execução local via tsx (npm run invoke:*): o tsx embrulha funções com `__name(...)`, que não existe
  // no navegador e quebraria este script e os `page.evaluate`. O bundle da Lambda não tem isso.
  if (stealthScript.toString().includes('__name(')) {
    await page.evaluateOnNewDocument('globalThis.__name = (fn) => fn;');
  }
  // Portais (Porto, Amil) bloqueiam navegadores que se identificam como automatizados.
  await page.evaluateOnNewDocument(stealthScript);
}

/** Cria uma aba com timeout padrão e downloads direcionados para `downloadDir`. */
export async function openPage(browser: Browser, downloadDir: string): Promise<Page> {
  const page = await browser.newPage();
  await preparePage(page);

  // Abas abertas pelo próprio site (ex.: links com target=_blank) também precisam do proxy autenticado e do stealth.
  browser.on('targetcreated', async (target) => {
    if (target.type() !== 'page') return;
    const newPage = await target.page().catch(() => null);
    if (newPage && newPage !== page) await preparePage(newPage).catch(() => undefined);
  });

  const cdp = await browser.target().createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadDir,
    eventsEnabled: true,
  });

  return page;
}
