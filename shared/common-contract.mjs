// Shared schema primitives for the v1.0 domain contracts. Browser-safe.
import { z } from 'zod/v4';
import { ProjectId } from './contract.mjs';

export { ProjectId };
export const Iso = z.iso.datetime();
export const Token = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
export const App = z.strictObject({ name: z.string().min(1).max(80), version: z.string().min(1).max(40) });
export const Count = z.number().int().min(0).max(100_000_000);

// Text without control characters other than tab and newline.
export const Text = (max, min = 0) => z.string().min(min).max(max).refine(s => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s));
// Single-line label.
export const Line = (max, min = 1) => z.string().min(min).max(max).refine(s => !/[\u0000-\u001f]/.test(s));
// A path relative to a project root or vault: no leading slash, no "..".
export const RelativePath = z.string().min(1).max(400).refine(p => !p.startsWith('/') && !p.split('/').some(s => s === '..' || s === '') && !/[\u0000-\u001f]/.test(p));

const handle = (prefix, n) => new RegExp(`^${prefix}-[A-Z2-7]{${n}}$`);
export const TASK_HANDLE = handle('T', 8);
export const MEMORY_ID = handle('M', 8);
export const PROPOSAL_ID = handle('P', 8);
export const TaskHandle = z.string().regex(TASK_HANDLE);
export const MemoryId = z.string().regex(MEMORY_ID);
export const ProposalId = z.string().regex(PROPOSAL_ID);

/** Every domain response carries the project, its label, the time and the app version. */
export const responseBase = {
  project: ProjectId,
  projectLabel: z.string().min(1).max(80),
  observedAt: Iso,
  app: App
};
