# saude-lambdas

Download de faturas de planos de saúde via Puppeteer + `@sparticuz/chromium`, em **2 Lambdas**:

| Lambda | Código | Operadoras |
|---|---|---|
| `ombrellosolar-homolog-n8n-saude-lote` | `src/lote/` | Bradesco, Porto Seguro |
| `ombrellosolar-homolog-n8n-saude-individual` | `src/individual/` | Amil, Assim, Klini, Leve Saúde, Unimed Leste Fluminense (SulAmérica: pendente) |

Hapvida/NotreDame **não** passa por aqui: já tem Lambda própria em produção. A Unimed Leste Fluminense também tinha Lambda própria; a automação agora está na `individual`.

## Mapeamento do payload por operadora
| Operadora | `login_operadora` | `cliente` é usado como | Competência | Origem |
|---|---|---|---|---|
| Bradesco | CPF do usuário | termo da busca de faturas (ex.: `engarde`) | – (baixa a subfatura listada) | `~/bradesco-bot` |
| Porto | CPF do usuário | estipulante no dropdown (ex.: `CONTTABILIDADE`) | mês/ano do vencimento | `~/porto-bot` |
| Amil | usuário do Gestor de empresa | contrato no dropdown | mês/ano do vencimento | `~/amil-bot` |
| Assim | código da empresa (Responsável pela Empresa) | contrato, só se o portal pedir a escolha no login | opção MM/AAAA do vencimento (boleto + demonstrativo) | `~/assim-bot` |
| Unimed Leste Fluminense | usuário do portal PJ | – (não usado) | linha do grid com o vencimento (Fatura + Extrato, .zip extraído) | `~/unimed-bot` |
| Leve Saúde | login da área Empresa (CNPJ) | desempate entre contratos com "Possui Boletos = SIM" | linha em aberto com o vencimento (Boleto + Demonstrativo) | `~/leveSaude-bot` |
| Klini | usuário do perfil Empresa (portal Tasy PLS) | – (não usado) | linha com o vencimento na tabela de mensalidades (2ª via do boleto + demonstrativo); sem suporte a OTP | `~/klini-bot` |

## Campos opcionais do payload (por operadora)
Nenhuma operadora lê variáveis de ambiente: tudo vem do payload do n8n (a única variável de ambiente é `PROXY_URL`, de infraestrutura; veja abaixo).

| Campo | Operadora | Uso |
|---|---|---|
| `cnpj_corretora` | Bradesco (obrigatório) | CNPJ da corretora (1ª tela do login) |
| `susep_corretora` | Porto (obrigatório) | Código SUSEP da corretora |
| `codigo_usuario_portal` | Porto (opcional) | `webusrcod`; habilita a rota direta do Resumo da Fatura como fallback |
| `tipo_plano` | Assim (opcional) | `saude` (padrão) ou `odonto`; operadora "Assim Odonto" também marca odonto |

## Estrutura
- `src/shared/types.ts` – `SaudeInput`, `SaudeOutput`, contrato `OperatorAutomation`
- `src/shared/files.ts` – `/tmp/downloads`: limpeza, espera de download, `readDownloadsAsBase64` (PDF, ZIP etc.)
- `src/shared/runner.ts` – ciclo de vida (valida payload → navegador → automação → PDFs → resposta); nunca lança exceção
- `src/shared/portal.ts` – utilitários de navegação (`clickByText`, `dispatchClick`, competência a partir do vencimento)
- `src/*/operadoras/*.ts` – uma automação por operadora

## Nova operadora
1. Crie `src/<lambda>/operadoras/<nome>.ts` exportando um `OperatorAutomation`.
2. Adicione o `case` no `switch` de `src/<lambda>/index.ts` (nome já chega normalizado: minúsculo, sem acento).

## Comandos
```bash
npm run typecheck
npm run build                 # gera dist/lote.zip e dist/individual.zip
npm run invoke:lote           # roda localmente com events/lote.json
CHROME_PATH=/usr/bin/google-chrome HEADLESS=false npm run invoke:individual   # ver o navegador
DEPLOY_BUCKET=<bucket> npm run deploy:lote   # zip > 50 MB → upload via S3
```

## Configuração da Lambda
- Runtime: **Node.js 22.x ou 24.x**, arquitetura **x86_64**, handler **`index.handler`**
- Memória: ≥ **2048 MB**; timeout: **5 min**; armazenamento efêmero: 1024 MB
- Variável de ambiente opcional **`PROXY_URL`** (`http://usuario:senha@host:porta` ou `http://host:porta`): todo o tráfego do Chromium sai pelo proxy (ex.: residencial brasileiro, para o antifraude da Porto). Caracteres especiais no usuário/senha precisam de URL-encoding (`@` → `%40`). Vale para as duas Lambdas onde for definida.
