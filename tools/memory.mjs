// Memory tool module (v1.0): project memory, proposals, context packages and
// handoff packages. Registered by server.mjs through tools/index.mjs.
//
//   workspace_memory          model + app   search approved records, list proposals
//   workspace_memory_propose  model + app   create a proposal (never a record)
//   workspace_context         model + app   bounded context package from approved memory
//   workspace_handoff         model + app   Markdown handoff package (returned, never sent)
//   workspace_memory_write    app only      approve, reject, add, update, archive, restore, delete
//
// Context dependencies: registry, dataDir, appMeta; optional deps.memoryStore
// (tests), deps.taskResults(project, handles) (tasks workstream) and deps.now.
import { WorkspaceError, resolveProject, validateProject } from '../core.mjs';
import { t } from '../i18n/en.mjs';
import {
  CONTEXT_INPUT_KEYS, CONTEXT_TOOL, ContextInput, ContextOutput, HANDOFF_INPUT_KEYS, HANDOFF_TOOL, HandoffInput, HandoffOutput,
  MEMORY_INPUT_KEYS, MEMORY_PROPOSE_INPUT_KEYS, MEMORY_PROPOSE_TOOL, MEMORY_TOOL, MEMORY_WRITE_INPUT_KEYS, MEMORY_WRITE_TOOL,
  MemoryInput, MemoryOutput, MemoryProposeInput, MemoryProposeOutput, MemoryWriteInput, MemoryWriteOutput
} from '../shared/memory-contract.mjs';
import { assembleContext } from '../memory/context.mjs';
import { buildHandoff } from '../memory/handoff.mjs';
import { MemoryError, createMemoryStore } from '../memory/store.mjs';

const FIELDS = ['type', 'title', 'body', 'tags'];
// Required and accepted fields of each panel operation (besides project and op).
export const WRITE_OPERATIONS = Object.freeze({
  approve: { needs: ['proposal'], allows: FIELDS },
  reject: { needs: ['proposal'], allows: [] },
  add: { needs: ['type', 'title'], allows: ['body', 'tags'] },
  update: { needs: ['record'], allows: FIELDS },
  archive: { needs: ['record'], allows: [] },
  restore: { needs: ['record'], allows: [] },
  delete: { needs: ['record'], allows: [] }
});

/** Maps store errors to dictionary errors that are safe to return to the host. */
export function memoryFailure(e) {
  if (e instanceof MemoryError) return new WorkspaceError(`memory.errors.${e.code}`);
  return e;
}

function checkOperation(args) {
  const spec = WRITE_OPERATIONS[args.op];
  const given = Object.keys(args).filter(k => k !== 'project' && k !== 'op' && args[k] !== undefined);
  const ok = spec.needs.every(k => given.includes(k)) && given.every(k => spec.needs.includes(k) || spec.allows.includes(k));
  if (!ok) throw new WorkspaceError('memory.errors.operation', { op: args.op, needs: spec.needs.join(', ') });
  if (args.op === 'update' && !FIELDS.some(k => given.includes(k))) throw new WorkspaceError('memory.errors.emptyUpdate');
}

export function memoryTools(context) {
  const { registry, appMeta, deps = {} } = context;
  const store = deps.memoryStore ?? createMemoryStore({ dataDir: context.dataDir });
  const now = deps.now ?? (() => new Date());
  const projectOf = requested => validateProject(resolveProject(requested, registry), registry);
  const base = info => ({ project: info.id, projectLabel: info.label, observedAt: now().toISOString(), app: appMeta });
  const options = (info, source) => ({ source, retentionDays: info.memory.retentionDays });
  const guarded = handler => async (args, extra) => {
    try {
      return await handler(args, extra);
    } catch (e) {
      throw memoryFailure(e);
    }
  };

  return [
    {
      name: MEMORY_TOOL,
      title: t('memory.tools.memoryTitle'),
      description: t('memory.tools.memoryDescription'),
      input: MemoryInput,
      inputKeys: MEMORY_INPUT_KEYS,
      output: MemoryOutput,
      visibility: ['model', 'app'],
      readOnly: true,
      handler: guarded(async ({ project, query, type, includeArchived, limit }) => {
        const info = projectOf(project);
        const listed = store.list(info.id, { query, type, includeArchived, limit, retentionDays: info.memory.retentionDays });
        return { ...base(info), ...listed, retentionDays: info.memory.retentionDays };
      })
    },
    {
      name: MEMORY_PROPOSE_TOOL,
      title: t('memory.tools.proposeTitle'),
      description: t('memory.tools.proposeDescription'),
      input: MemoryProposeInput,
      inputKeys: MEMORY_PROPOSE_INPUT_KEYS,
      output: MemoryProposeOutput,
      visibility: ['model', 'app'],
      readOnly: false,
      idempotent: false,
      handler: guarded(async ({ project, type, title, body, tags, task }) => {
        const info = projectOf(project);
        const proposal = await store.propose(info.id, { type, title, body, tags, task }, options(info, 'model'));
        return { ...base(info), proposal };
      })
    },
    {
      name: MEMORY_WRITE_TOOL,
      title: t('memory.tools.writeTitle'),
      description: t('memory.tools.writeDescription'),
      input: MemoryWriteInput,
      inputKeys: MEMORY_WRITE_INPUT_KEYS,
      output: MemoryWriteOutput,
      visibility: ['app'],
      readOnly: false,
      destructive: true,
      idempotent: false,
      handler: guarded(async args => {
        const info = projectOf(args.project);
        checkOperation(args);
        const opts = options(info, 'panel');
        const fields = Object.fromEntries(FIELDS.filter(k => args[k] !== undefined).map(k => [k, args[k]]));
        let record;
        switch (args.op) {
          case 'approve': record = await store.approve(info.id, args.proposal, fields, opts); break;
          case 'reject': record = await store.reject(info.id, args.proposal, opts); break;
          case 'add': record = await store.add(info.id, { body: '', tags: [], ...fields }, opts); break;
          case 'update': record = await store.update(info.id, args.record, fields, opts); break;
          case 'archive': record = await store.archive(info.id, args.record, opts); break;
          case 'restore': record = await store.restore(info.id, args.record, opts); break;
          case 'delete': record = await store.remove(info.id, args.record, opts); break;
        }
        return { ...base(info), op: args.op, record };
      })
    },
    {
      name: CONTEXT_TOOL,
      title: t('memory.tools.contextTitle'),
      description: t('memory.tools.contextDescription'),
      input: ContextInput,
      inputKeys: CONTEXT_INPUT_KEYS,
      output: ContextOutput,
      visibility: ['model', 'app'],
      readOnly: true,
      handler: guarded(async ({ project, purpose, maxBytes }) => {
        const info = projectOf(project);
        const records = store.records(info.id, { retentionDays: info.memory.retentionDays });
        return { ...base(info), context: assembleContext(records, { label: info.label, purpose, maxBytes, now: now() }) };
      })
    },
    {
      name: HANDOFF_TOOL,
      title: t('memory.tools.handoffTitle'),
      description: t('memory.tools.handoffDescription'),
      input: HandoffInput,
      inputKeys: HANDOFF_INPUT_KEYS,
      output: HandoffOutput,
      visibility: ['model', 'app'],
      readOnly: true,
      handler: guarded(async ({ project, target, tasks, includeMemory, purpose }) => {
        const info = projectOf(project);
        const records = includeMemory ? store.records(info.id, { retentionDays: info.memory.retentionDays }) : [];
        const handoff = await buildHandoff({
          project: info.id, label: info.label, target, purpose, tasks, includeMemory, records,
          taskResults: deps.taskResults, appMeta, now: now()
        });
        return { ...base(info), handoff };
      })
    }
  ];
}
