// Domain tool modules registered by server.mjs. Each entry is a function
// (context) => [definition, ...] (see tools/kit.mjs). Workstreams add their
// module here; the context carries the registry, paths, app metadata and any
// injected dependencies (tests).
import { knowledgeTools } from './knowledge.mjs';
import { memoryTools } from './memory.mjs';
import { settingsTools } from './settings.mjs';
import { tasksModule } from './tasks.mjs';
import { integrationsModule } from './integrations.mjs';

export const toolModules = [tasksModule, knowledgeTools, memoryTools, settingsTools, integrationsModule];
