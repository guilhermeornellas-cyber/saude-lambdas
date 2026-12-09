import { normalizeOperatorName, runAutomation } from '../shared/runner';
import type { OperatorAutomation, SaudeOutput } from '../shared/types';
import { amil } from './operadoras/amil';
import { assim } from './operadoras/assim';
import { klini } from './operadoras/klini';
import { leveSaude } from './operadoras/levesaude';
import { unimed } from './operadoras/unimed';

/** Lambda ombrellosolar-homolog-n8n-saude-individual: Amil, Assim, Klini, Leve Saúde, Unimed Leste Fluminense e demais operadoras individuais.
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

    case 'klini':
    case 'klini saude':
      return klini;

    case 'leve':
    case 'leve saude':
    case 'levesaude':
      return leveSaude;

    // Só o portal da Unimed Leste Fluminense: outra Unimed com nome "Unimed" cairia aqui.
    case 'unimed':
    case 'unimed leste':
    case 'unimed leste fluminense':
      return unimed;

    default:
      throw new Error(`Operadora "${operadora}" não é atendida pela Lambda individual`);
  }
}

export const handler = (event: unknown): Promise<SaudeOutput> => runAutomation(event, resolveAutomation);
