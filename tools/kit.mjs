// Tool module kit (v1.0). Each domain (tasks, knowledge, memory, integrations,
// settings) describes its MCP tools as plain definitions; server.mjs registers
// them uniformly, enforces the raw argument-key allowlist and validates every
// result against the tool's strict output schema before it leaves the server.
//
// Definition:
//   {
//     name: 'workspace_…',
//     title, description,                 // dictionary strings
//     input: z.strictObject(...), inputKeys: [...],
//     output: z.strictObject(...),
//     visibility: ['model', 'app'] | ['app'],
//     readOnly: true | false,             // annotations
//     destructive: false,
//     idempotent: true | false,
//     handler: async (args, { signal }) => data
//   }
//
// Visibility ['app'] marks a tool that only the panel may call (MCP Apps
// `_meta.ui.visibility`); the host hides it from the model. Owner approvals
// and settings changes use app-only tools. Because that boundary is enforced
// by the host, policies that widen agent capabilities are additionally gated
// by local configuration that no MCP tool can change.
import { t } from '../i18n/en.mjs';
import { WorkspaceError } from '../core.mjs';

export const safeMessage = e => (e instanceof WorkspaceError ? e.message : t('errors.internal'));
export const errorResult = message => ({ isError: true, content: [{ type: 'text', text: message }] });

/** Only fields that passed the strict output schema leave the server. */
export function validatedResult(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return errorResult(t('errors.invalidResult'));
  return { content: [{ type: 'text', text: JSON.stringify(parsed.data) }], structuredContent: parsed.data };
}

/** Registers module tool definitions on an McpServer. Returns name -> input keys. */
export function registerDefinitions(server, definitions) {
  const keys = {};
  for (const d of definitions) {
    keys[d.name] = d.inputKeys;
    const appOnly = d.visibility.length === 1 && d.visibility[0] === 'app';
    server.registerTool(
      d.name,
      {
        title: d.title,
        description: d.description,
        inputSchema: d.input,
        outputSchema: d.output,
        annotations: { readOnlyHint: d.readOnly, destructiveHint: d.destructive ?? false, idempotentHint: d.idempotent ?? d.readOnly, openWorldHint: false },
        ...(appOnly ? { _meta: { ui: { visibility: ['app'] } } } : {})
      },
      async (args, ctx) => {
        let data;
        try {
          data = await d.handler(args ?? {}, { signal: ctx?.mcpReq?.signal });
        } catch (e) {
          return errorResult(safeMessage(e));
        }
        return validatedResult(d.output, data);
      }
    );
  }
  return keys;
}
