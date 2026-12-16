// Consolidated task reports (workspace_report). Deterministic: the same tasks
// in the same order give the same sections and Markdown (apart from the
// generation time). Provider text is untrusted: it is escaped so that it
// cannot inject HTML or break the report's tables, and the Markdown is
// bounded; the structured sections carry the full (already bounded) results.
import { LIMITS, SEVERITIES } from '../shared/tasks-contract.mjs';
import { t } from '../i18n/en.mjs';
import { cleanLine, cut } from './results.mjs';

const SEVERITY_ORDER = [...SEVERITIES].reverse();   // critical first
const rank = s => SEVERITY_ORDER.indexOf(s);

/** Escapes text for Markdown prose: no raw HTML. */
export const escapeMd = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Escapes text for a Markdown table cell (single line, no pipes). */
const cell = s => escapeMd(cleanLine(s, 200).text).replace(/\|/g, '\\|');
const code = s => `\`${String(s).replace(/`/g, "'")}\``;
const indent = (s, by) => s.split('\n').map(l => (l.length ? by + l : l)).join('\n');

/** "`abcdef123456` (branch)" for a recorded revision, else a note. */
export const revisionText = rev => (rev ? `${code(rev.commit.slice(0, 12))}${rev.branch ? ` (${escapeMd(rev.branch)})` : ''}` : t('tasks.report.revisionUnknown'));

export function sectionOf(record) {
  return { task: record.handle, title: record.title, provider: record.provider, state: record.state, revision: record.revision ?? null, result: record.result };
}

function findingsMarkdown(result) {
  const sorted = result.findings.map((f, i) => ({ f, i })).sort((a, b) => rank(a.f.severity) - rank(b.f.severity) || a.i - b.i);
  return sorted.map(({ f }, n) => {
    const lines = [`${n + 1}. **[${t(`tasks.severity.${f.severity}`)}] ${escapeMd(f.title)}**`];
    if (f.detail.trim()) lines.push(indent(escapeMd(f.detail.trim()), '   '));
    for (const e of f.evidence) {
      lines.push(`   - ${t('tasks.report.evidence')}: ${code(e.file)}${e.lines ? ` ${e.lines}` : ''} (${t(e.verified ? 'tasks.report.verified' : 'tasks.report.notVerified')})`);
    }
    return lines.join('\n');
  }).join('\n');
}

/**
 * `records`: stored tasks in the requested order. Returns the contract's
 * report object (title, generatedAt, sections, markdown).
 */
export function buildReport({ title, projectLabel, generatedAt, records }) {
  const sections = records.map(sectionOf);
  const head = [
    `# ${escapeMd(title)}`,
    '',
    `${t('tasks.report.project')}: ${escapeMd(projectLabel)}  `,
    `${t('tasks.report.generated')}: ${generatedAt}  `,
    `${t('tasks.report.tasks')}: ${records.length}`,
    '',
    `| ${t('tasks.report.task')} | ${t('tasks.report.title')} | ${t('tasks.report.provider')} | ${t('tasks.report.state')} | ${t('tasks.report.result')} | ${t('tasks.report.findings')} |`,
    '| --- | --- | --- | --- | --- | --- |',
    ...records.map(r => `| ${r.handle} | ${cell(r.title)} | ${t(`integrations.providers.${r.provider}`)} | ${t(`tasks.state.${r.state}`)} | ${r.result ? t(`tasks.resultStatus.${r.result.status}`) : t('tasks.report.none')} | ${r.result ? r.result.findings.length : 0} |`)
  ];
  const totals = Object.fromEntries(SEVERITY_ORDER.map(s => [s, 0]));
  for (const r of records) for (const f of r.result?.findings ?? []) totals[f.severity] += 1;
  if (Object.values(totals).some(n => n > 0)) {
    head.push('', `## ${t('tasks.report.bySeverity')}`, '', ...SEVERITY_ORDER.map(s => `- ${t(`tasks.severity.${s}`)}: ${totals[s]}`));
  }
  const parts = [head.join('\n')];
  for (const r of records) {
    const lines = [
      `## ${r.handle}: ${escapeMd(r.title)}`,
      '',
      `${t('tasks.report.provider')}: ${t(`integrations.providers.${r.provider}`)} · ${t('tasks.report.kind')}: ${t(`tasks.kind.${r.kind}`)} · ${t('tasks.report.state')}: ${t(`tasks.state.${r.state}`)}${r.stateReason !== 'none' ? ` (${t(`tasks.reason.${r.stateReason}`)})` : ''}  `,
      `${t('tasks.report.revision')}: ${revisionText(r.revision)}`
    ];
    if (r.result) {
      lines.push(`${t('tasks.report.result')}: ${t(`tasks.resultStatus.${r.result.status}`)}${r.result.truncated ? ` (${t('tasks.report.resultTruncated')})` : ''}`, '');
      lines.push(r.result.summary.trim() ? escapeMd(r.result.summary.trim()) : t('tasks.report.noSummary'));
      if (r.result.findings.length) lines.push('', `### ${t('tasks.report.findings')}`, '', findingsMarkdown(r.result));
    } else {
      lines.push('', t('tasks.report.noResult'));
    }
    parts.push(lines.join('\n'));
  }
  let markdown = parts.join('\n\n') + '\n';
  if (markdown.length > LIMITS.reportMarkdownMax) {
    const note = `\n\n${t('tasks.report.markdownTruncated')}\n`;
    markdown = cut(markdown, LIMITS.reportMarkdownMax - note.length) + note;
  }
  return { title, generatedAt, sections, markdown };
}
