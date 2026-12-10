import type { Browser } from 'puppeteer-core';
import { launchBrowser, openPage } from './browser';
import { DOWNLOAD_DIR, readDownloadsAsBase64, resetDownloadDir } from './files';
import type { OperatorAutomation, SaudeInput, SaudeOutput, SessionState } from './types';

const REQUIRED_FIELDS: (keyof SaudeInput)[] = [
  'subtask_gid',
  'cliente',
  'operadora',
  'login_operadora',
  'senha_operadora',
  'vencimento_fatura',
];

/** Normaliza o nome da operadora para o `switch` (minúsculas, sem acento, sem pontuação). */
export function normalizeOperatorName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Aceita o payload direto ou embrulhado em `body` (Function URL / API Gateway). */
export function parseInput(event: unknown): SaudeInput {
  const raw = (event ?? {}) as Record<string, unknown>;
  const payload = typeof raw.body === 'string' ? JSON.parse(raw.body) : (raw.body ?? raw);

  const missing = REQUIRED_FIELDS.filter((field) => !payload[field]);
  if (missing.length > 0) {
    throw new Error(`Campos obrigatórios ausentes no payload: ${missing.join(', ')}`);
  }
  return payload as SaudeInput;
}

/**
 * Executa a automação de uma operadora com ciclo de vida padronizado:
 * limpa /tmp/downloads, abre o navegador, roda a automação, coleta os PDFs
 * e sempre devolve um SaudeOutput (nunca lança exceção).
 */
export async function runAutomation(
  event: unknown,
  resolveAutomation: (operadora: string) => OperatorAutomation,
): Promise<SaudeOutput> {
  const startedAt = Date.now();
  const logs: string[] = [];
  const log = (message: string) => {
    const line = `[${new Date().toISOString()}] ${message}`;
    logs.push(line);
    console.log(line);
  };

  let input: Partial<SaudeInput> = (event ?? {}) as Partial<SaudeInput>;
  let browser: Browser | undefined;
  let sessionState: SessionState | null = null;

  const buildOutput = (sucesso: boolean, erro: string | null, arquivos: SaudeOutput['arquivos'] = []) => ({
    sucesso,
    operadora: input.operadora ?? '',
    cliente: input.cliente ?? '',
    subtask_gid: input.subtask_gid ?? '',
    arquivos,
    logs,
    segundos: Math.round((Date.now() - startedAt) / 100) / 10,
    erro,
    session_state: sessionState,
  });

  try {
    input = parseInput(event);
    const automation = resolveAutomation(input.operadora!);
    log(`Iniciando automação: operadora="${input.operadora}" cliente="${input.cliente}"`);

    await resetDownloadDir(DOWNLOAD_DIR);
    browser = await launchBrowser();
    const page = await openPage(browser, DOWNLOAD_DIR);

    await automation({
      page,
      input: input as SaudeInput,
      downloadDir: DOWNLOAD_DIR,
      log,
      exportSession: (state) => {
        sessionState = state;
      },
    });

    const arquivos = await readDownloadsAsBase64(DOWNLOAD_DIR);
    if (arquivos.length === 0) throw new Error('Automação finalizada sem nenhum arquivo baixado');

    log(`Concluído com ${arquivos.length} arquivo(s)`);
    return buildOutput(true, null, arquivos);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`ERRO: ${message}`);
    return buildOutput(false, message);
  } finally {
    await browser?.close().catch(() => undefined);
  }
}
