import type { CookieData, Page } from 'puppeteer-core';

/** Payload enviado pelo n8n para as Lambdas de saúde. */
export interface SaudeInput {
  subtask_gid: string;
  cliente: string;
  operadora: string;
  login_operadora: string;
  senha_operadora: string;
  /** Data de vencimento da fatura (ex.: "10/12/2026" ou "2026-12-10"). */
  vencimento_fatura: string;
  fonte_credencial?: string;
  fechar_na_moltrio?: boolean;

  // Dados da corretora/portal exigidos só por algumas operadoras.
  /** Bradesco: CNPJ da corretora pedido na 1ª tela do Portal de Negócios. */
  cnpj_corretora?: string;
  /** Porto: código SUSEP da corretora. */
  susep_corretora?: string;
  /** Porto (opcional): código do usuário no portal (webusrcod), habilita a rota direta do Resumo da Fatura. */
  codigo_usuario_portal?: string;
  /** Assim (opcional): "saude" (padrão) ou "odonto", tipo de produto marcado no login. */
  tipo_plano?: string;
  /** Sessão devolvida na execução anterior (objeto ou string JSON), guardada pelo n8n. */
  session_state?: unknown;
}

/** Cookies + storage de uma sessão logada. Vai e volta entre a Lambda e o n8n. */
export interface SessionState {
  version: 1;
  savedAt: string;
  cookies: CookieData[];
  storage: { origin: string; localStorage: Record<string, string>; sessionStorage: Record<string, string> }[];
}

/** Campos opcionais do SaudeInput que uma operadora pode exigir. */
export type SaudeInputOptionalField = 'cnpj_corretora' | 'susep_corretora' | 'codigo_usuario_portal';

export interface ArquivoFatura {
  nome: string;
  base64: string;
  mimeType: string;
}

/** Resposta padronizada devolvida ao n8n. */
export interface SaudeOutput {
  sucesso: boolean;
  operadora: string;
  cliente: string;
  subtask_gid: string;
  arquivos: ArquivoFatura[];
  logs: string[];
  segundos: number;
  erro: string | null;
  /** Sessão atualizada para o n8n guardar e mandar de volta na próxima execução (null se não houve login). */
  session_state: SessionState | null;
}

/** Contexto entregue a cada automação de operadora. */
export interface AutomationContext {
  page: Page;
  input: SaudeInput;
  downloadDir: string;
  log: (message: string) => void;
  /** Registra a sessão que volta no `session_state` da resposta (inclusive quando a automação falha depois). */
  exportSession: (state: SessionState) => void;
}

/** Contrato que toda automação de operadora deve implementar. */
export type OperatorAutomation = (ctx: AutomationContext) => Promise<void>;
