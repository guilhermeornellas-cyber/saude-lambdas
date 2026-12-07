import { normalizeOperatorName, runAutomation } from '../shared/runner';
import type { OperatorAutomation, SaudeOutput } from '../shared/types';
import { bradesco } from './operadoras/bradesco';
import { porto } from './operadoras/porto';

/** Lambda ombrellosolar-homolog-n8n-saude-lote: Bradesco e Porto Seguro.
 * Hapvida/NotreDame tem Lambda própria em produção e não passa por aqui. */
export function resolveAutomation(operadora: string): OperatorAutomation {
  switch (normalizeOperatorName(operadora)) {
    case 'bradesco':
    case 'bradesco saude':
      return bradesco;

    case 'porto':
    case 'porto seguro':
    case 'porto seguro saude':
      return porto;

    default:
      throw new Error(`Operadora "${operadora}" não é atendida pela Lambda de lote`);
  }
}

export const handler = (event: unknown): Promise<SaudeOutput> => runAutomation(event, resolveAutomation);
