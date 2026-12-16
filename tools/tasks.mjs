// Task tools (v1.0, roadmap v0.3): create, list, detail, cancel, decide
// (app-only) and report. Also exports `providerStates(context)` for the
// integrations tool (combined by the lead with Graphify and vault detection).
//
// Inputs choose among fixed providers, kinds, profiles and access levels only:
// no tool accepts a path, a command or a free-form tool list. Project ids are
// validated against the registry; providers and access against the project's
// local policy; profiles against the configured agent profiles. Outputs never
// contain absolute paths or raw session ids: the stored session pseudonym is
// shown only as a display handle when `context.deps.sessionHandle` resolves it.
import { resolveProject, validateProject, WorkspaceError } from '../core.mjs';
import { t } from '../i18n/en.mjs';
import { SESSION_HANDLE } from '../shared/agents-contract.mjs';
import {
  REPORT_INPUT_KEYS, REPORT_TOOL, ReportInput, ReportOutput, TASK_CANCEL_TOOL, TASK_CREATE_INPUT_KEYS, TASK_CREATE_TOOL,
  TASK_DECIDE_INPUT_KEYS, TASK_DECIDE_TOOL, TASK_DETAIL_TOOL, TASK_REF_INPUT_KEYS, TASK_STATES, TASKS_INPUT_KEYS, TASKS_TOOL,
  TaskCreateInput, TaskDecideInput, TaskOutput, TaskRefInput, TasksInput, TasksOutput
} from '../shared/tasks-contract.mjs';
import { codexAllowed } from '../providers/codex.mjs';
import { createDetector, createProviders } from '../providers/index.mjs';
import { UnsafePathError } from '../tasks/fsafe.mjs';
import { LockBusyError } from '../tasks/lock.mjs';
import { policyDenial, providerAllowed } from '../tasks/policy.mjs';
import { KIND_ROLE } from '../tasks/prompt.mjs';
import { buildReport } from '../tasks/report.mjs';
import { createScheduler, GLOBAL_CAP } from '../tasks/scheduler.mjs';
import { createTaskStore, TaskStateError } from '../tasks/store.mjs';

export const TASK_TOOLS = Object.freeze([TASK_CREATE_TOOL, TASKS_TOOL, TASK_DETAIL_TOOL, TASK_CANCEL_TOOL, TASK_DECIDE_TOOL, REPORT_TOOL]);

const DENIAL_ERRORS = Object.freeze({
  'read-only-disabled': 'tasks.errors.readOnlyDisabled',
  'write-disabled': 'tasks.errors.writeDisabled',
  'provider-disabled': 'tasks.errors.providerDisabled',
  'codex-write': 'tasks.errors.codexWrite'
});

// One store, scheduler and set of adapters per server context.
const services = new WeakMap();

/**
 * Task services of a server context. Test seams in `context.deps.tasks`:
 * `{ providerOptions, adapters, globalCap, pollMs, timeoutMs, onServices }`.
 */
export function servicesFor(context) {
  let s = services.get(context);
  if (s) return s;
  const opts = context.deps?.tasks ?? {};
  const registry = context.registry;
  const store = createTaskStore({ dataDir: context.dataDir });
  const adapters = opts.adapters ?? createProviders({ home: registry.home, options: opts.providerOptions ?? {} });
  const scheduler = createScheduler({
    store, registry, adapters, dataDir: context.dataDir, configFile: registry.file, deps: context.deps ?? {},
    globalCap: opts.globalCap ?? GLOBAL_CAP, pollMs: opts.pollMs ?? 1000, timeoutMs: opts.timeoutMs ?? null, home: registry.home
  });
  const detector = createDetector({ adapters, registry, dataDir: context.dataDir });
  s = { store, adapters, scheduler, detector };
  services.set(context, s);
  opts.onServices?.(s);
  return s;
}

/**
 * Provider[] entries (shared/integrations-contract.mjs) for claude-code,
 * codex, trae and chatgpt. Detection results are cached for a few minutes;
 * `refresh: true` detects again.
 */
export async function providerStates(context, { refresh = false } = {}) {
  return servicesFor(context).detector.states({ refresh });
}

function mapError(e) {
  if (e instanceof WorkspaceError) return e;
  if (e instanceof TaskStateError) {
    if (e.code === 'not-found') return new WorkspaceError(e.detail === 'reference' ? 'tasks.errors.referenceNotFound' : 'tasks.errors.notFound');
    if (e.code === 'illegal-transition') return new WorkspaceError(/decision$/.test(e.detail ?? '') ? 'tasks.errors.notAwaitingApproval' : 'tasks.errors.alreadyFinished');
  }
  if (e instanceof LockBusyError) return new WorkspaceError('tasks.errors.busy');
  if (e instanceof UnsafePathError) return new WorkspaceError('tasks.errors.storeUnavailable');
  return e;
}

const unique = list => [...new Set(list)];

function summaryView(r) {
  return {
    handle: r.handle, title: r.title, kind: r.kind, provider: r.provider, profile: r.profile, access: r.access,
    priority: r.priority, state: r.state, stateReason: r.stateReason, createdAt: r.createdAt, updatedAt: r.updatedAt,
    startedAt: r.startedAt, finishedAt: r.finishedAt, createdBy: r.createdBy, dependsOn: r.dependsOn,
    resultStatus: r.result?.status ?? null
  };
}

async function sessionOf(r, context) {
  const resolve = context.deps?.sessionHandle;
  if (!r.sessionPseudonym || typeof resolve !== 'function') return null;
  try {
    const handle = await resolve(r.project, r.sessionPseudonym);
    return typeof handle === 'string' && SESSION_HANDLE.test(handle) ? handle : null;
  } catch {
    return null;
  }
}

async function taskView(r, context) {
  return {
    ...summaryView(r),
    instructions: r.instructions, contextFrom: r.contextFrom, includeMemory: r.includeMemory, approvedAt: r.approvedAt,
    limits: r.limits, session: await sessionOf(r, context), revision: r.revision ?? null, usage: r.usage, progress: r.progress, result: r.result
  };
}

export function tasksModule(context) {
  const { registry, appMeta } = context;
  const projectOf = requested => validateProject(resolveProject(requested, registry), registry);
  const base = info => ({ project: info.id, projectLabel: info.label, observedAt: new Date().toISOString(), app: appMeta });
  const guarded = fn => async (args, extra) => {
    try { return await fn(args, extra); } catch (e) { throw mapError(e); }
  };

  async function create(args) {
    const info = projectOf(args.project);
    const { scheduler } = servicesFor(context);
    let profile = null;
    if (args.profile !== undefined) {
      profile = registry.agentProfiles().find(p => p.id === args.profile) ?? null;
      if (!profile) throw new WorkspaceError('tasks.errors.unknownProfile');
      if (profile.projects && !profile.projects.includes(info.id)) throw new WorkspaceError('tasks.errors.profileProject');
      if (args.provider !== undefined && args.provider !== profile.provider) throw new WorkspaceError('tasks.errors.profileProvider');
      if (args.access === 'write' && profile.access !== 'write') throw new WorkspaceError('tasks.errors.profileAccess');
    }
    const provider = args.provider ?? profile?.provider ?? (args.kind === 'review' && codexAllowed(info) ? 'codex' : 'claude-code');
    const denial = policyDenial(info, { provider, access: args.access });
    if (denial) throw new WorkspaceError(DENIAL_ERRORS[denial]);
    if (registry.absoluteRoots(info.id).length === 0) throw new WorkspaceError('tasks.errors.noRoot');
    const role = profile?.role ?? KIND_ROLE[args.kind];
    const record = await scheduler.create(info.id, {
      title: args.title,
      instructions: args.instructions,
      kind: args.kind,
      provider,
      profile: profile?.id ?? null,
      agent: { role, model: profile?.model ?? null, instructions: profile?.instructions ?? '', subagents: role === 'coordinator' },
      access: args.access,
      priority: args.priority,
      createdBy: 'model',
      dependsOn: unique(args.dependsOn),
      contextFrom: unique(args.contextFrom),
      includeMemory: args.includeMemory,
      limits: { timeoutMinutes: info.policy.timeoutMinutes, maxBudgetUsd: info.policy.maxBudgetUsd, maxTurns: info.policy.maxTurns }
    });
    return { ...base(info), task: await taskView(record, context) };
  }

  async function list({ project, state, limit }) {
    const info = projectOf(project);
    const { store, scheduler, adapters } = servicesFor(context);
    await scheduler.tick();
    const { records, truncated: scanTruncated } = store.list(info.id);
    const counts = Object.fromEntries(TASK_STATES.map(s => [s, 0]));
    for (const r of records) counts[r.state] += 1;
    const selected = (state ? records.filter(r => r.state === state) : records)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.handle < b.handle ? 1 : -1));
    const load = scheduler.load(info.id, info);
    const usable = id => adapters[id].installed() && providerAllowed(info, id);
    return {
      ...base(info),
      tasks: selected.slice(0, limit).map(summaryView),
      truncated: scanTruncated || selected.length > limit,
      counts,
      scheduler: { running: counts.running, queued: counts.queued, slots: Math.min(8, load.slots), executionAvailable: usable('claude-code') || usable('codex') }
    };
  }

  async function detail({ project, task }) {
    const info = projectOf(project);
    const { store, scheduler } = servicesFor(context);
    await scheduler.tick();
    const record = store.read(info.id, task);
    if (!record) throw new WorkspaceError('tasks.errors.notFound');
    return { ...base(info), task: await taskView(record, context) };
  }

  async function cancel({ project, task }) {
    const info = projectOf(project);
    const record = await servicesFor(context).scheduler.cancel(info.id, task);
    return { ...base(info), task: await taskView(record, context) };
  }

  async function decide({ project, task, decision }) {
    const info = projectOf(project);
    const record = await servicesFor(context).scheduler.decide(info.id, task, decision, info);
    return { ...base(info), task: await taskView(record, context) };
  }

  async function report({ project, tasks, title }) {
    const info = projectOf(project);
    const { store, scheduler } = servicesFor(context);
    await scheduler.tick();
    const records = unique(tasks).map(h => {
      const r = store.read(info.id, h);
      if (!r) throw new WorkspaceError('tasks.errors.notFound');
      return r;
    });
    const at = new Date().toISOString();
    return { ...base(info), observedAt: at, report: buildReport({ title: title ?? t('tasks.report.defaultTitle'), projectLabel: info.label, generatedAt: at, records }) };
  }

  return [
    {
      name: TASK_CREATE_TOOL, title: t('tasks.tools.createTitle'), description: t('tasks.tools.createDescription'),
      input: TaskCreateInput, inputKeys: TASK_CREATE_INPUT_KEYS, output: TaskOutput,
      visibility: ['model', 'app'], readOnly: false, destructive: false, idempotent: false, handler: guarded(create)
    },
    {
      name: TASKS_TOOL, title: t('tasks.tools.listTitle'), description: t('tasks.tools.listDescription'),
      input: TasksInput, inputKeys: TASKS_INPUT_KEYS, output: TasksOutput,
      visibility: ['model', 'app'], readOnly: true, destructive: false, idempotent: true, handler: guarded(list)
    },
    {
      name: TASK_DETAIL_TOOL, title: t('tasks.tools.detailTitle'), description: t('tasks.tools.detailDescription'),
      input: TaskRefInput, inputKeys: TASK_REF_INPUT_KEYS, output: TaskOutput,
      visibility: ['model', 'app'], readOnly: true, destructive: false, idempotent: true, handler: guarded(detail)
    },
    {
      name: TASK_CANCEL_TOOL, title: t('tasks.tools.cancelTitle'), description: t('tasks.tools.cancelDescription'),
      input: TaskRefInput, inputKeys: TASK_REF_INPUT_KEYS, output: TaskOutput,
      visibility: ['model', 'app'], readOnly: false, destructive: true, idempotent: true, handler: guarded(cancel)
    },
    {
      name: TASK_DECIDE_TOOL, title: t('tasks.tools.decideTitle'), description: t('tasks.tools.decideDescription'),
      input: TaskDecideInput, inputKeys: TASK_DECIDE_INPUT_KEYS, output: TaskOutput,
      visibility: ['app'], readOnly: false, destructive: false, idempotent: false, handler: guarded(decide)
    },
    {
      name: REPORT_TOOL, title: t('tasks.tools.reportTitle'), description: t('tasks.tools.reportDescription'),
      input: ReportInput, inputKeys: REPORT_INPUT_KEYS, output: ReportOutput,
      visibility: ['model', 'app'], readOnly: true, destructive: false, idempotent: true, handler: guarded(report)
    }
  ];
}

export default tasksModule;
