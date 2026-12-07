import { normalizeOperatorName, runAutomation } from '../shared/runner';
import type { OperatorAutomation, SaudeOutput } from '../shared/types';
import { amil } from './operadoras/amil';

/** Lambda ombrellosolar-homolog-n8n-saude-individual: Amil e demais operadoras individuais.
 * Unimed tem Lambda própria em produção e não passa por aqui.
 * Assim e SulAmérica: entram aqui assim que os scripts forem migrados. */
export function resolveAutomation(operadora: string): OperatorAutomation {
  switch (normalizeOperatorName(operadora)) {
    case 'amil':
    case 'amil saude':
      return amil;

    default:
      throw new Error(`Operadora "${operadora}" não é atendida pela Lambda individual`);
  }
}

export const handler = (event: unknown): Promise<SaudeOutput> => runAutomation(event, resolveAutomation);
