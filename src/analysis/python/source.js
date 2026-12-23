import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { run } from "../../runtime/processes.js";
import { fileLimits, fileNaming, matches } from "../../project/policies.js";
import { importCycles } from "../../domain/import-cycles.js";
import { finding, metric } from "../../domain/findings.js";

export function analyzePython(root, files, config) {
  const script = fileURLToPath(new URL("./parser/parse.py", import.meta.url));
  const sourceRoot = path.resolve(path.dirname(script), '../../..');
  const configuredExecutable = config.python.executable;
  const executable = /[\\/]/.test(configuredExecutable) && !path.isAbsolute(configuredExecutable)
    ? path.resolve(root, configuredExecutable)
    : configuredExecutable;
  const result = run(executable, ['-m', 'analysis.python.parser.parse'], sourceRoot, JSON.stringify({
    root, files,
    maxActivityLines: config.python.maxActivityLines,
    maxInlinePromptLines: config.python.maxInlinePromptLines,
  }));
  if (result.status !== 0) throw new Error(result.stderr || 'Python AST parser failed');
  const data = JSON.parse(result.stdout), findings = [], graph = new Map(), runtimeGraph = new Map();
  const resolve = moduleResolver(root, config.python.extraPaths);
  for (const file of files) {
    const item = data[file];
    if (item.error) {
      findings.push(finding('python/syntax', { file: file, line: item.line, column: 1, message: item.error, guidance: 'Fix Python syntax before evaluating this file.' })); continue;
    }
    inspectParsedSource(file, item, config, findings);
    const { edges, runtimeEdges } = resolvePythonImports({ file, config, findings, resolve }, item.imports);
    graph.set(file, edges);
    runtimeGraph.set(file, runtimeEdges);
  }
  findings.push(...importCycles(graph, runtimeGraph));
  return findings;
}

function moduleResolver(root, extraPaths) {
  const bases = [...new Set([root, path.join(root, 'src'),
    ...(extraPaths ?? []).map(directory => path.resolve(root, directory))])];
  const absolute = new Map();
  return (file, level, module) => {
    if (level) {
      const base = path.resolve(root, path.dirname(file), ...Array(level - 1).fill('..'));
      return findModule(root, [base], module);
    }
    if (!absolute.has(module)) absolute.set(module, findModule(root, bases, module));
    return absolute.get(module);
  };
}

function findModule(root, bases, module) {
  for (const base of bases) {
    const name = path.join(base, module.replaceAll('.', path.sep));
    for (const candidate of [`${name}.py`, path.join(name, '__init__.py')]) {
      const target = path.relative(root, candidate).replaceAll('\\', '/');
      if (!target.startsWith('../') && fs.existsSync(candidate)) return target;
    }
  }
}

function resolvePythonImports(context, imports) {
  const { file, config, findings, resolve } = context;
  const edges = [], runtimeEdges = [];
  for (const entry of imports) {
    const names = (entry.names ?? []).filter(name => name !== '*');
    const modules = [entry.module, ...names.map(name => entry.module ? `${entry.module}.${name}` : name)];
    for (const module of modules) {
      const target = resolve(file, entry.level, module);
      if (!target || (!module && target === file)) continue;
      edges.push(target);
      if (!entry.typeOnly) runtimeEdges.push(target);
      inspectImportBoundary({ file, target, module, entry, config, findings });
    }
  }
  return { edges, runtimeEdges };
}

function inspectParsedSource(file, item, config, findings) {
    for (const issue of item.codeHealth ?? []) findings.push(finding(issue.rule, { file: file, line: issue.line, column: issue.column, message: issue.message, guidance: issue.guidance, ...{ severity: issue.severity, evidence: issue.evidence } }));
    inspectTargetedIssues(file, item.targeted ?? [], config, findings);
    for (const suppression of item.suppressions) findings.push(finding('python/suppression-reason', { file: file, line: suppression.line, column: suppression.column, message: 'Suppression lacks a justification after --', guidance: 'Specify the rule being suppressed and append -- followed by a meaningful reason of at least 10 characters.' }));
    for (const value of item.metrics) {
      const issue = metric(value.kind, value.value, fileLimits(file, config), { file, line: value.line, column: value.column, symbol: value.symbol });
      if (issue) findings.push(issue);
    }
    if (fileNaming(file, config).files && !/^[a-z_][a-z0-9_]*\.py$/.test(path.basename(file))) findings.push(finding('naming/file', { file: file, line: 1, column: 1, message: 'Python module name must be snake_case', guidance: 'Rename the module and update its imports.' }));
}

function inspectTargetedIssues(file, issues, config, findings) {
  for (const issue of issues) {
    if (issue.rule === 'python/inline-client' && matches(file, config.python.clientBoundaries ?? ['**/services/**'])) continue;
    findings.push(finding(issue.rule, {
      file, line: issue.line, column: issue.column, symbol: issue.symbol,
      message: issue.message, guidance: issue.guidance,
      level: config.python.severities[issue.rule], evidence: issue.evidence,
    }));
  }
}

function inspectImportBoundary(context) {
  const { file, target, module, entry, config, findings } = context;
        for (const boundary of config.boundaries) if (matches(file, boundary.from) && matches(target, boundary.disallow)) findings.push(finding('architecture/import-boundary', { file: file, line: entry.line, column: 1, message: `Import '${module}' crosses a configured boundary`, guidance: boundary.reason || 'Correct the dependency direction.', ...{ evidence: { target, specifier: module } } }));
}
