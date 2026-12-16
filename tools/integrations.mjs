// workspace_integrations (v1.0): truthful provider and knowledge-source states,
// combining the execution providers (tools/tasks.mjs: Claude Code, Codex,
// TRAE, ChatGPT) with Graphify and Obsidian-compatible vaults
// (tools/knowledge.mjs). Detection is cached by each module per server
// context; `refresh: true` detects again.
import { t } from '../i18n/en.mjs';
import { INTEGRATIONS_INPUT_KEYS, INTEGRATIONS_TOOL, IntegrationsInput, IntegrationsOutput } from '../shared/integrations-contract.mjs';
import { providerStates } from './tasks.mjs';
import { knowledgeStates } from './knowledge.mjs';

export function integrationsModule(context) {
  return [{
    name: INTEGRATIONS_TOOL,
    title: t('integrations.tool.title'),
    description: t('integrations.tool.description'),
    input: IntegrationsInput,
    inputKeys: INTEGRATIONS_INPUT_KEYS,
    output: IntegrationsOutput,
    visibility: ['model', 'app'],
    readOnly: true,
    idempotent: true,
    async handler({ refresh = false }) {
      const [providers, knowledge] = await Promise.all([
        providerStates(context, { refresh }),
        knowledgeStates(context, { refresh })
      ]);
      return { observedAt: new Date().toISOString(), app: context.appMeta, providers: [...providers, ...knowledge] };
    }
  }];
}
