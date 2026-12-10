// Executa o handler localmente com um evento JSON.
// Uso: npx tsx scripts/invoke-local.ts lote events/lote.json
// SESSION_STATE_FILE=<arquivo> faz o papel do n8n: manda a sessão salva no payload e grava a que voltar.
import { readFile, writeFile } from 'node:fs/promises';

const [name, eventPath] = process.argv.slice(2);
if (!['lote', 'individual'].includes(name) || !eventPath) {
  console.error('Uso: tsx scripts/invoke-local.ts <lote|individual> <evento.json>');
  process.exit(1);
}

const { handler } = await import(`../src/${name}/index.ts`);
const event = JSON.parse(await readFile(eventPath, 'utf8'));
const stateFile = process.env.SESSION_STATE_FILE;
if (stateFile && event.session_state == null) {
  event.session_state = await readFile(stateFile, 'utf8').catch(() => undefined);
}

const result = await handler(event);
if (stateFile && result.session_state) {
  await writeFile(stateFile, JSON.stringify(result.session_state), { mode: 0o600 });
}

const preview = {
  ...result,
  arquivos: result.arquivos.map((a: { nome: string; base64: string }) => ({ nome: a.nome, bytes: Buffer.from(a.base64, 'base64').length })),
  // cookies não vão para o terminal
  session_state: result.session_state && { savedAt: result.session_state.savedAt, cookies: result.session_state.cookies.length },
};
console.log(JSON.stringify(preview, null, 2));
process.exit(result.sucesso ? 0 : 1);
