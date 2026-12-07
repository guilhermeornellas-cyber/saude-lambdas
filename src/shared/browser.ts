import chromium from '@sparticuz/chromium';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 45_000;

interface ProxyConfig {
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

/**
 * Abre o Chromium compatível com Lambda. Localmente, defina CHROME_PATH para
 * usar o Chrome instalado na máquina (com HEADLESS=false para ver a tela).
 */
export async function launchBrowser(): Promise<Browser> {
  const localChrome = process.env.CHROME_PATH;

  if (localChrome) {
    return puppeteer.launch({
      executablePath: localChrome,
      headless: process.env.HEADLESS !== 'false',
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-infobars', ...proxyArgs],
      ignoreDefaultArgs: ['--enable-automation'],
      defaultViewport: { width: 1366, height: 900 },
    });
  }

  chromium.setGraphicsMode = false;
  return puppeteer.launch({
    executablePath: await chromium.executablePath(),
    args: [...chromium.args, ...proxyArgs, ...bundledUserAgentArgs()],
    ignoreDefaultArgs: ['--enable-automation'],
    headless: true,
    defaultViewport: { width: 1366, height: 900 },
  });
}

/**
 * Stealth básico, executado antes de qualquer script do site em cada documento/frame:
 * esconde `navigator.webdriver` e preenche o que o Chrome headless deixa vazio
 * (`window.chrome`, `navigator.languages`, `navigator.plugins`).
 */
function stealthScript(): void {
  Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true });

  const w = window as unknown as { chrome?: Record<string, unknown> };
  if (!w.chrome) w.chrome = {};
  if (!w.chrome.runtime) w.chrome.runtime = {};

  Object.defineProperty(Navigator.prototype, 'languages', {
    get: () => ['pt-BR', 'pt', 'en-US', 'en'],
    configurable: true,
  });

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

const userAgents = new WeakMap<Browser, Promise<string>>();
function desktopUserAgent(browser: Browser): Promise<string> {
  let userAgent = userAgents.get(browser);
  if (!userAgent) {
    userAgent = browser.version().then((version) => userAgentFor(version.match(/\/(\d+)\./)?.[1] ?? '158'));
    userAgents.set(browser, userAgent);
  }
  return userAgent;
}

/** Configuração aplicada a toda aba: autenticação do proxy, UA, idioma, viewport, timeouts e stealth. */
async function preparePage(page: Page): Promise<void> {
  // Antes de qualquer navegação: sem isso o proxy responde 407.
  if (proxy?.credentials) await page.authenticate(proxy.credentials);
  await page.setUserAgent(await desktopUserAgent(page.browser()));
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'pt-BR,pt;q=0.9' });
  await page.setViewport({ width: 1366, height: 900 });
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
