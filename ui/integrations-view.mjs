// Integrations panel (v1.0): one card per provider from workspace_integrations
// with its truthful state (available, configured, connected, limited,
// unavailable, requires authorization), version, capabilities and the reason
// reported by the server. Re-checking is a read (refresh: true); nothing here
// enables a provider: that is a local admin CLI decision.
import { strings } from '../i18n/en.mjs';
import { INTEGRATIONS_TOOL } from '../shared/integrations-contract.mjs';
import { chip, fields, fill, formatDateTime, h, memo, signature } from './dom.mjs';
import { blocker, labelOf, resourceBlocker, stateCard } from './kit.mjs';

const V = strings.integrations.view;

export function createIntegrationsPanel(ctx) {
  const { doc, on } = ctx;
  const el = id => doc.getElementById(id);
  const cardsMemo = memo();

  function fillStaticText() {
    const map = { 'int-heading': V.heading, 'int-intro': V.intro, 'int-refresh': V.refresh };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    render();
  }

  function render() {
    const blocked = blocker(ctx, [INTEGRATIONS_TOOL], strings.shell.features.integrations);
    const state = ctx.resources.integrations.state;
    el('int-refresh').hidden = Boolean(blocked);
    el('int-refresh').disabled = ctx.resources.integrations.busy;
    cardsMemo(signature([blocked, state.status, state.error, state.data]), () => {
      const container = el('int-cards');
      const empty = blocked ?? resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); return; }
      const providers = state.data.providers;
      if (!providers.length) { fill(container, stateCard(doc, ['empty', V.empty, ''])); return; }
      const F = V.fields;
      fill(container, h(doc, 'ul', { class: 'cards plain' }, providers.map(p => h(doc, 'li', { class: 'card provider', dataset: { provider: p.id, state: p.state } },
        h(doc, 'div', { class: 'row-main' }, h(doc, 'strong', { text: p.label }), chip(doc, labelOf(V.state, p.state), { pstate: p.state })),
        h(doc, 'p', { class: 'sub', text: labelOf(V.stateHelp, p.state) }),
        fields(doc, [
          [F.version, p.version ?? V.unknownVersion],
          [F.capabilities, p.capabilities.length ? h(doc, 'span', { class: 'chips' }, p.capabilities.map(c => chip(doc, labelOf(V.capability, c), { capability: c }))) : V.none],
          // The reason is a machine-readable token reported by the server; it is shown verbatim.
          [F.reason, h(doc, 'code', { text: p.reason })],
          [F.projects, String(p.projectsEnabled)],
          [F.checked, formatDateTime(p.checkedAt)]
        ])))));
    });
  }

  on(el('int-refresh'), 'click', () => ctx.reload.integrations({ refresh: true }));

  return {
    fillStaticText,
    render,
    activate() { if (ctx.has(INTEGRATIONS_TOOL)) ctx.reload.integrations({ ifIdle: true }); },
    refresh() { if (ctx.has(INTEGRATIONS_TOOL)) ctx.reload.integrations({}); }
  };
}
