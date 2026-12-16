// Handoff packages (workspace_handoff): one Markdown document the owner can
// download or copy into another assistant (ChatGPT, Claude, Codex, TRAE or a
// generic recipient). It holds a short target-specific header, the project,
// the purpose, the approved memory context and the results of the tasks the
// caller selected. Nothing is sent anywhere: the document is returned.
//
// Task results come from the tasks workstream through an injected
// `taskResults(project, handles)` returning [{ handle, title, kind?, state,
// result }] (shared/tasks-contract.mjs shapes). Only the selected handles are
// used, unknown fields are dropped, and without that dependency (or when it
// fails) the package lists the tasks as unavailable instead of failing.
import { z } from 'zod/v4';
import { redactSensitive } from '../shared/redact.mjs';
import { t } from '../i18n/en.mjs';
import { Line, TaskHandle } from '../shared/common-contract.mjs';
import { HANDOFF_TARGETS, LIMITS } from '../shared/memory-contract.mjs';
import { TASK_KINDS, TASK_STATES, TaskResult } from '../shared/tasks-contract.mjs';
import { byteLength, cutBytes, escapeInline, fitBytes, quote, renderMemory } from './context.mjs';

const TaskForHandoff = z.object({
  handle: TaskHandle,
  title: Line(120),
  kind: z.enum(TASK_KINDS).optional(),
  state: z.enum(TASK_STATES),
  result: TaskResult.nullable().optional()
});

const PURPOSE_DISPLAY_MAX = 300;
const TASK_MIN_BYTES = 1500;

const stamp = iso => iso.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/** File name of a handoff package, e.g. agent-workspace-handoff-woodland-codex-20261213-101500.md */
export const handoffFileName = (project, target, now) => `agent-workspace-handoff-${project}-${target}-${stamp(now.toISOString())}.md`;

function renderTask(task, budget) {
  let truncated = false;
  const head = `### ${task.handle} · ${escapeInline(task.title)}\n`;
  const meta = t('memory.handoff.taskMeta', {
    kind: task.kind ?? t('memory.handoff.unknown'),
    state: task.state,
    status: task.result?.status ?? t('memory.handoff.none')
  });
  let text = `${head}_${meta}_\n\n`;
  if (!task.result) return { text: `${text}${t('memory.handoff.noResult')}\n\n`, truncated };
  const summary = fitBytes(task.result.summary || t('memory.handoff.noSummary'), Math.max(200, Math.floor(budget / 2)));
  truncated ||= summary.cut || task.result.truncated;
  text += `${quote(summary.text)}\n\n`;
  const findings = task.result.findings;
  if (findings.length) {
    text += `#### ${t('memory.handoff.findings')}\n\n`;
    let shown = 0;
    for (const f of findings) {
      const evidence = f.evidence.length
        ? `\n  ${t('memory.handoff.evidence', { files: f.evidence.map(e => `\`${e.file}${e.lines ? `:${e.lines}` : ''}\`${e.verified ? '' : ` (${t('memory.handoff.unverified')})`}`).join(', ') })}`
        : '';
      const detail = fitBytes(f.detail, 600);
      const item = `- **${f.severity}** ${escapeInline(f.title)}${evidence}${detail.text ? `\n\n${quote(detail.text).replace(/^/gm, '  ')}` : ''}\n`;
      if (byteLength(text) + byteLength(item) > budget - 120) break;
      truncated ||= detail.cut;
      text += item;
      shown += 1;
    }
    if (shown < findings.length) {
      truncated = true;
      text += `\n_${t('memory.handoff.moreFindings', { count: findings.length - shown })}_\n`;
    }
    text += '\n';
  }
  if (byteLength(text) > budget) {
    truncated = true;
    text = cutBytes(text, budget - 2) + '\n\n';
  }
  return { text, truncated };
}

async function loadTasks(project, handles, taskResults) {
  if (handles.length === 0) return { tasks: [], missing: [] };
  if (typeof taskResults !== 'function') return { tasks: [], missing: handles };
  let rows;
  try {
    rows = await taskResults(project, [...handles]);
  } catch {
    return { tasks: [], missing: handles };
  }
  const byHandle = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const parsed = TaskForHandoff.safeParse(row);
    if (parsed.success && handles.includes(parsed.data.handle) && !byHandle.has(parsed.data.handle)) byHandle.set(parsed.data.handle, parsed.data);
  }
  return { tasks: handles.filter(h => byHandle.has(h)).map(h => byHandle.get(h)), missing: handles.filter(h => !byHandle.has(h)) };
}

/**
 * Builds a handoff package. Returns the HandoffOutput `handoff` object:
 * { markdown, bytes, sources, truncated, target, title, fileName }.
 */
export async function buildHandoff({
  project, label, target = 'generic', purpose, tasks = [], includeMemory = true, records = [], taskResults, appMeta, now = new Date()
}) {
  if (!HANDOFF_TARGETS.includes(target)) throw new TypeError('unknown handoff target');
  const handles = [...new Set(tasks)].slice(0, 20);
  const total = LIMITS.contextBytesMax;
  const targetLabel = t(`memory.handoff.targets.${target}`);
  const title = cutBytes(t('memory.handoff.title', { project: label, target: targetLabel }), 160);

  let header = `# ${escapeInline(title)}\n\n${t(`memory.handoff.intro.${target}`)}\n\n`;
  header += `- ${t('memory.handoff.project', { label: escapeInline(label), id: project })}\n`;
  header += `- ${t('memory.handoff.purpose', { purpose: purpose ? escapeInline(fitBytes(purpose, PURPOSE_DISPLAY_MAX).text) : t('memory.handoff.noPurpose') })}\n`;
  header += `- ${t('memory.handoff.generated', { time: now.toISOString(), name: appMeta.name, version: appMeta.version })}\n\n`;
  const footer = `---\n\n_${t('memory.handoff.provenance')}_\n`;
  const note = `_${t('memory.handoff.truncatedNote')}_\n\n`;
  let remaining = total - byteLength(header) - byteLength(footer) - byteLength(note);
  let truncated = false;
  const sources = [];

  // Task results first, so the selected work is never crowded out by memory.
  let tasksText = '';
  if (handles.length) {
    const { tasks: rows, missing } = await loadTasks(project, handles, taskResults);
    tasksText = `## ${t('memory.handoff.tasksHeading')}\n\n`;
    const missingLine = missing.length
      ? `_${t(typeof taskResults === 'function' ? 'memory.handoff.tasksMissing' : 'memory.handoff.tasksUnavailable', { handles: missing.join(', ') })}_\n\n`
      : '';
    const share = includeMemory ? Math.floor(remaining / 2) : remaining;
    let budget = share - byteLength(tasksText) - byteLength(missingLine);
    for (const [i, task] of rows.entries()) {
      const per = Math.max(TASK_MIN_BYTES, Math.floor(budget / (rows.length - i)));
      if (budget < 400) { truncated = true; break; }
      const block = renderTask(task, Math.min(per, budget));
      truncated ||= block.truncated;
      tasksText += block.text;
      budget -= byteLength(block.text);
      sources.push({ kind: 'task', ref: task.handle });
    }
    tasksText += missingLine;
    remaining -= byteLength(tasksText);
  }

  let memoryText = `## ${t('memory.handoff.memoryHeading')}\n\n`;
  if (includeMemory) {
    const rendered = renderMemory(records, { purpose, budget: remaining - byteLength(memoryText) - 64, level: 3, maxSources: 200 - sources.length });
    truncated ||= rendered.truncated;
    memoryText += rendered.sources.length ? rendered.text : `_${t('memory.context.empty')}_\n\n`;
    sources.unshift(...rendered.sources.map(ref => ({ kind: 'memory', ref })));
  } else {
    memoryText += `_${t('memory.handoff.memoryExcluded')}_\n\n`;
  }

  // Handoffs are pasted into other assistants: mask credentials and paths.
  let markdown = redactSensitive(header + memoryText + tasksText) + (truncated ? note : '') + footer;
  if (byteLength(markdown) > total) {
    markdown = cutBytes(markdown, total);
    truncated = true;
  }
  return {
    markdown,
    bytes: byteLength(markdown),
    sources,
    truncated,
    target,
    title: redactSensitive(title),
    fileName: handoffFileName(project, target, now)
  };
}
