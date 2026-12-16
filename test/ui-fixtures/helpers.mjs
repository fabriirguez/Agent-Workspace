// Shared helpers of the v1.0 panel tests (simulated host + fake backend).
import assert from 'node:assert/strict';
import { startHost, tick, waitFor } from '../ui-host.mjs';
import { createBackend, registryFor } from './backend.mjs';

/**
 * Starts the simulated host with the fake backend registered on the real
 * server and waits for the capability read. `backend` options go to
 * createBackend, everything else to startHost.
 */
export async function openPanel({ backend: backendOptions = {}, project = 'woodland', tab = null, ...hostOptions } = {}) {
  const backend = createBackend(backendOptions);
  const h = await startHost({ modules: backend.modules, registry: registryFor(), ...hostOptions });
  await h.ready();
  if (project) await h.view.selectProject(project);
  if (tab) h.view.selectTab(tab);
  await tick(10);
  return { h, backend };
}

export const emptyReason = (h, id) => h.$(id).querySelector('[data-empty]')?.dataset.empty;
export const optionsIn = (h, id) => [...h.$(id).querySelectorAll('[role=option]')];
export const optionKeys = (h, id) => optionsIn(h, id).map(o => o.dataset.key);
export const action = (h, root, name) => h.$(root).querySelector(`[data-action="${name}"]`);
export const active = h => h.window.document.activeElement;

/** No placeholder leaks ("null", "undefined", "NaN", "[object …]") anywhere in the document. */
export const assertCleanText = h => assert.doesNotMatch(h.window.document.body.textContent, /\bnull\b|undefined|NaN|\[object /);

/** Waits until `n` calls of `name` reached the fake backend. */
export const callsOf = (backend, name, n = 1, message = name) => waitFor(() => backend.named(name).length >= n, { message, timeout: 3000 });

export { tick, waitFor };
