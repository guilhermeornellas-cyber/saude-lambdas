import { normalizeOperatorName, runAutomation } from '../shared/runner';
import type { OperatorAutomation, SaudeOutput } from '../shared/types';
import { amil } from './operadoras/amil';
import { assim } from './operadoras/assim';

/** Lambda ombrellosolar-homolog-n8n-saude-individual: Amil, Assim e demais operadoras individuais.
 * Unimed tem Lambda própria em produção e não passa por aqui.
 * SulAmérica: entra aqui assim que o script for migrado. */
export function resolveAutomation(operadora: string): OperatorAutomation {
  switch (normalizeOperatorName(operadora)) {
    case 'amil':
    case 'amil saude':
      return amil;

    case 'assim':
    case 'assim saude':
    case 'assim odonto': // marca "Plano odontológico" no login (ver tipo_plano)
      return assim;

    default:
      throw new Error(`Operadora "${operadora}" não é atendida pela Lambda individual`);
  }
}

export const handler = (event: unknown): Promise<SaudeOutput> => runAutomation(event, resolveAutomation);
