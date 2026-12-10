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
Nenhuma operadora lê variáveis de ambiente: tudo vem do payload do n8n (as variáveis de ambiente são só de infraestrutura: proxy, sessão em S3 e solver de CAPTCHA; veja abaixo).

| Campo | Operadora | Uso |
|---|---|---|
| `cnpj_corretora` | Bradesco (obrigatório) | CNPJ da corretora (1ª tela do login) |
| `susep_corretora` | Porto (obrigatório) | Código SUSEP da corretora |
| `codigo_usuario_portal` | Porto (opcional) | `webusrcod`; habilita a rota direta do Resumo da Fatura como fallback |
| `session_state` | Porto (opcional) | Sessão devolvida na execução anterior (objeto ou string JSON); com ela o login é pulado enquanto a sessão valer |
| `tipo_plano` | Assim (opcional) | `saude` (padrão) ou `odonto`; operadora "Assim Odonto" também marca odonto |

## Estrutura
- `src/shared/types.ts` – `SaudeInput`, `SaudeOutput`, contrato `OperatorAutomation`
- `src/shared/files.ts` – `/tmp/downloads`: limpeza, espera de download, `readDownloadsAsBase64` (PDF, ZIP etc.)
- `src/shared/session.ts` – cookies + localStorage/sessionStorage por operadora/usuário em S3 (Porto)
- `src/shared/captcha.ts` – detecção de reCAPTCHA v2/v3/Enterprise, hCaptcha e Turnstile; resolução via capsolver/2captcha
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

Login assistido da Porto: com `HEADLESS=false` e sem `CAPTCHA_API_KEY`, se o login travar no reCAPTCHA a automação avisa no log e espera você clicar em "Entrar" na janela do Chrome (até `MANUAL_LOGIN_TIMEOUT_SECONDS`, padrão 60). `SESSION_STATE_FILE=<arquivo>` faz o papel do n8n: manda a sessão do arquivo no payload e grava nele a sessão devolvida. `CHROME_USER_DATA_DIR=<pasta>` reaproveita um perfil do Chrome entre execuções.
```bash
CHROME_PATH=/usr/bin/google-chrome HEADLESS=false SESSION_STATE_FILE=/tmp/porto-session.json \
  npx tsx scripts/invoke-local.ts lote events/lote.json
```

## Configuração da Lambda
- Runtime: **Node.js 22.x ou 24.x**, arquitetura **x86_64**, handler **`index.handler`**
- Memória: ≥ **2048 MB**; timeout: **5 min**; armazenamento efêmero: 1024 MB
- Variável de ambiente opcional **`PROXY_URL`** (`http://usuario:senha@host:porta` ou `http://host:porta`): todo o tráfego do Chromium sai pelo proxy (ex.: residencial brasileiro, para o antifraude da Porto). Caracteres especiais no usuário/senha precisam de URL-encoding (`@` → `%40`). Vale para as duas Lambdas onde for definida.
- Sessão da Porto (a Lambda é stateless; quem guarda é o n8n):
  - A resposta traz `session_state` (cookies + storage) sempre que houve login, mesmo se a consulta falhar depois. O n8n guarda (Storage Node) e manda de volta no campo `session_state` do próximo payload. Enquanto a sessão valer, o login é pulado.
  - `session_state` equivale a uma sessão logada da Porto: trate como credencial no n8n (não logar, não expor em execuções compartilhadas).
  - `SESSION_MAX_AGE_HOURS` (padrão `24`): sessão mais velha é ignorada.
  - Opcional, fora do fluxo do n8n: com `SESSION_BUCKET` definido, a sessão também é lida/gravada no S3 em `saude-sessions/porto/<hash de CPF+SUSEP>.json` (exige `s3:GetObject`/`s3:PutObject`). Sem `SESSION_BUCKET`, a Lambda não faz nenhuma chamada ao S3.
- CAPTCHA no login da Porto (opcional): `CAPTCHA_API_KEY` e `CAPTCHA_PROVIDER` (`capsolver`, padrão, ou `2captcha`). Só é usado quando o login trava com CAPTCHA; sem a chave, o erro diz qual desafio apareceu. Opcionais: `CAPTCHA_USE_PROXY=true` (o solver resolve pelo mesmo `PROXY_URL`), `CAPTCHA_PAGE_ACTION` (action do reCAPTCHA v3, padrão `login`) e `CAPTCHA_TIMEOUT_SECONDS` (padrão `120`). Com o solver, aumente o timeout da Lambda (sugestão: 5 min).
