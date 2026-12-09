import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ArquivoFatura } from './types';

export const DOWNLOAD_DIR = '/tmp/downloads';

const PENDING_SUFFIXES = ['.crdownload', '.tmp'];

const MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const isPending = (name: string) => PENDING_SUFFIXES.some((suffix) => name.endsWith(suffix));
const isHidden = (name: string) => name.startsWith('.');

/** Lista os arquivos completos em `dir` e informa se ainda há download pendente (.crdownload). */
export async function listCompleted(dir: string): Promise<{ completed: string[]; pending: boolean }> {
  const entries = (await readdir(dir).catch(() => [] as string[])).filter((name) => !isHidden(name));
  return { completed: entries.filter((name) => !isPending(name)).sort(), pending: entries.some(isPending) };
}

/** Remove downloads de invocações anteriores (o /tmp é reaproveitado em warm starts). */
export async function resetDownloadDir(dir: string = DOWNLOAD_DIR): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

/** Lê todos os arquivos baixados em `dir` (PDFs, ZIPs etc.) e devolve-os em Base64. */
export async function readDownloadsAsBase64(dir: string = DOWNLOAD_DIR): Promise<ArquivoFatura[]> {
  const { completed } = await listCompleted(dir);

  return Promise.all(
    completed.map(async (nome) => ({
      nome,
      base64: (await readFile(path.join(dir, nome))).toString('base64'),
      mimeType: MIME_TYPES[path.extname(nome).toLowerCase()] ?? 'application/octet-stream',
    })),
  );
}

/**
 * Aguarda até existirem ao menos `expectedCount` arquivos completos em `dir`
 * e nenhum download pendente (`.crdownload`).
 */
export async function waitForDownloads(
  dir: string = DOWNLOAD_DIR,
  { expectedCount = 1, timeoutMs = 60_000, pollMs = 500 } = {},
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const { completed, pending } = await listCompleted(dir);
    if (!pending && completed.length >= expectedCount) return completed;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  throw new Error(`Timeout de ${timeoutMs / 1000}s aguardando ${expectedCount} download(s) em ${dir}`);
}
