// Empacota cada Lambda separadamente em dist/<lambda>/ e gera dist/<lambda>.zip.
// Uso: node scripts/build.mjs [lote|individual]   (sem argumento = ambas)
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const LAMBDAS = {
  lote: 'ombrellosolar-homolog-n8n-saude-lote',
  individual: 'ombrellosolar-homolog-n8n-saude-individual',
};
// Dependências com binários/ESM dinâmico: ficam fora do bundle e são instaladas no pacote.
const EXTERNAL_DEPS = ['@sparticuz/chromium', 'puppeteer-core'];
// Já vem no runtime Node.js da Lambda (AWS SDK v3): fica fora do bundle e do pacote.
const RUNTIME_PROVIDED = ['@aws-sdk/*'];

const targets = process.argv[2] ? [process.argv[2]] : Object.keys(LAMBDAS);

for (const name of targets) {
  if (!LAMBDAS[name]) throw new Error(`Lambda desconhecida: ${name}`);
  const outDir = path.join(ROOT, 'dist', name);
  const zipPath = path.join(ROOT, 'dist', `${name}.zip`);
  rmSync(outDir, { recursive: true, force: true });
  rmSync(zipPath, { force: true });
  mkdirSync(outDir, { recursive: true });

  await build({
    entryPoints: [path.join(ROOT, 'src', name, 'index.ts')],
    outfile: path.join(outDir, 'index.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    sourcemap: 'inline',
    external: [...EXTERNAL_DEPS, ...RUNTIME_PROVIDED],
  });

  // Versões exatas instaladas no projeto: Chromium e puppeteer-core precisam andar juntos.
  const installedVersion = (dep) =>
    JSON.parse(readFileSync(path.join(ROOT, 'node_modules', dep, 'package.json'), 'utf8')).version;
  const dependencies = Object.fromEntries(EXTERNAL_DEPS.map((dep) => [dep, installedVersion(dep)]));
  writeFileSync(
    path.join(outDir, 'package.json'),
    JSON.stringify({ name: LAMBDAS[name], private: true, type: 'module', dependencies }, null, 2),
  );
  execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--silent'], { cwd: outDir, stdio: 'inherit' });
  execFileSync('zip', ['-qr', zipPath, '.'], { cwd: outDir, stdio: 'inherit' });
  console.log(`✔ ${LAMBDAS[name]} -> dist/${name}.zip`);
}
