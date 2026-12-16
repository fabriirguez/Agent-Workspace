// Turns raw hook payload steps into normalized records in memory (no files),
// with a fixed key, for projection and reader tests.
import { normalizeHookPayload, pseudonymizer } from '../../events/normalize.mjs';
import { BASE_TIME } from './agent-traces.mjs';

export const TEST_KEY = Buffer.alloc(32, 7);
export const pseudo = pseudonymizer(TEST_KEY);

let counter = 0;
export function toRecords(steps, { project = 'woodland', base = BASE_TIME } = {}) {
  return steps.map(({ atMs, payload }) => normalizeHookPayload(payload, {
    pseudo,
    project,
    id: (++counter).toString(16).padStart(16, '0'),
    receivedAt: new Date(base + atMs).toISOString()
  })).filter(Boolean);
}
