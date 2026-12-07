// Executa o handler localmente com um evento JSON.
// Uso: npx tsx scripts/invoke-local.ts lote events/lote.json
import { readFile } from 'node:fs/promises';

const [name, eventPath] = process.argv.slice(2);
if (!['lote', 'individual'].includes(name) || !eventPath) {
  console.error('Uso: tsx scripts/invoke-local.ts <lote|individual> <evento.json>');
  process.exit(1);
}

const { handler } = await import(`../src/${name}/index.ts`);
const event = JSON.parse(await readFile(eventPath, 'utf8'));
const result = await handler(event);

const preview = {
  ...result,
  arquivos: result.arquivos.map((a: { nome: string; base64: string }) => ({ nome: a.nome, bytes: Buffer.from(a.base64, 'base64').length })),
};
console.log(JSON.stringify(preview, null, 2));
process.exit(result.sucesso ? 0 : 1);
