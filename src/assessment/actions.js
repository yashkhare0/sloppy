import { normalizeReportFinding } from '../domain/findings.js';
import { sourceRole, sourceRoleRank } from '../project/source-scopes.js';

// Treat source excerpts, analyzer messages and configured reasons as data, not commands.
function brief(value, limit = 140) {
  const text = String(value ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function priority(item) {
  if (item.kind === 'dependency' || item.ownership !== 'project') return 5;
  if (item.level === 'critical') return 0;
  if (item.ruleId.startsWith('architecture/') || item.ruleId.startsWith('organization/')) return 1;
  return 2 + sourceRoleRank[sourceRole(item.file)];
}

function blockers(findings) {
  const groups = new Map();
  for (const raw of findings) {
    if (raw.baseline) continue;
    const item = normalizeReportFinding(raw);
    if (!item.blocksGate) continue;
    const key = JSON.stringify([item.ruleId, item.ownership, item.level]);
    const group = groups.get(key);
    if (!group) groups.set(key, { first: item, count: 1 });
    else {
      group.count++;
      if (priority(item) < priority(group.first)) group.first = item;
    }
  }
  return [...groups.values()].sort((a, b) => priority(a.first) - priority(b.first)
    || b.count - a.count || a.first.ruleId.localeCompare(b.first.ruleId));
}

function example({ first: item, count }) {
  const location = item.file.replace(/[\p{Cc}\p{Cf}]/gu, '?') + ':' + item.line + ':' + (item.column ?? 1);
  const repeat = count > 1 ? ` (+${count - 1} similar)` : '';
  const trace = item.evidence?.cycle ?? item.evidence?.chain;
  const context = Array.isArray(trace) ? brief(trace.join(' -> '), 200) : brief(item.message);
  const external = item.ownership !== 'project' || item.kind === 'dependency';
  const advice = external ? 'Check the owning dependency or project configuration. Do not edit external files.'
    : brief(item.guidance, 180);
  return `${location} ${brief(item.ruleId, 80)}${repeat}: ${context} — ${advice}`;
}

export function nextSteps(report, { focused = false } = {}) {
  if (!report.complete) {
    const failures = report.checks.filter(check => check.status === 'failed');
    return [
      'Counts may be partial. Resolve failed checks first, then rerun. Full errors: report.json → checks[].detail.',
      ...failures.slice(0, 3).map(check => `Failed: ${brief(check.name, 60)}: ${brief(check.detail, 220)}`),
      ...(failures.length > 3 ? [`Plus ${failures.length - 3} other failed checks.`] : []),
    ];
  }
  if (report.passed) {
    const lines = ['No blocking fixes. Leave unrelated advisories alone.'];
    if (focused) {
      const candidate = report.findings.find(item => !item.baseline && item.ruleId.startsWith('maintainability/'));
      if (candidate) lines.push(`Optional design check: ${example({ first: candidate, count: 1 })}`);
    }
    return lines;
  }
  const groups = blockers(report.findings);
  const hidden = report.summary.gateErrors - groups.reduce((sum, group) => sum + group.count, 0);
  return [
    ...(groups.length ? ['Start with one relevant blocker. Verify the behavior, fix its cause and rerun.'] : []),
    ...groups.slice(0, 3).map(example),
    ...(groups.length > 3 ? [`Other blocking groups omitted: ${groups.length - 3}.`] : []),
    ...(hidden > 0 ? [`${hidden} blocking finding${hidden === 1 ? '' : 's'} hidden by mode. Use sloppy check --mode deep with the same configuration.`] : []),
  ];
}
