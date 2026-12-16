// Provider integrations contract (v1.0, roadmap v0.5). Browser-safe.
//
// Every provider reports a truthful state; nothing is shown as connected
// unless it was verified on this machine:
//   available               installed and usable, not specifically configured
//   configured              enabled for at least one project by local policy
//   connected               verified working (for example, authenticated CLI)
//   limited                 only part of the integration is supported (e.g. handoff only)
//   unavailable             not installed or not supported on this machine
//   requires-authorization  installed but needs a login, a key or an owner decision
import { z } from 'zod/v4';
import { App, Count, Iso, Line, Token } from './common-contract.mjs';
import { PROVIDER_IDS } from './workspace-contract.mjs';

export const INTEGRATIONS_TOOL = 'workspace_integrations';

export const PROVIDER_STATES = Object.freeze(['available', 'configured', 'connected', 'limited', 'unavailable', 'requires-authorization']);
export const CAPABILITIES = Object.freeze(['execute', 'review', 'observe', 'handoff', 'cancel', 'structured-output', 'knowledge']);
export const EXTRA_INTEGRATIONS = Object.freeze(['graphify', 'obsidian']);

export const Provider = z.strictObject({
  id: z.enum([...PROVIDER_IDS, ...EXTRA_INTEGRATIONS]),
  label: Line(60),
  state: z.enum(PROVIDER_STATES),
  version: z.string().max(60).nullable(),
  capabilities: z.array(z.enum(CAPABILITIES)).max(CAPABILITIES.length),
  reason: Token,                       // machine-readable explanation of the state
  projectsEnabled: Count,              // projects whose policy enables it
  checkedAt: Iso
});

export const IntegrationsInput = z.strictObject({ refresh: z.boolean().default(false) });
export const INTEGRATIONS_INPUT_KEYS = Object.freeze(['refresh']);

export const IntegrationsOutput = z.strictObject({
  observedAt: Iso,
  app: App,
  providers: z.array(Provider).max(12)
});

export const parseIntegrationsOutput = v => IntegrationsOutput.safeParse(v).data ?? null;
