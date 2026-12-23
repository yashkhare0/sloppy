import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaults, load, CONFIG } from '../../src/project/policies.js';
import { check } from '../../src/assessment/assess-project.js';
import { pythonTypes } from '../../src/analysis/python/type-checking.js';
import { analyzePython } from '../../src/analysis/python/source.js';
import { run } from '../../src/runtime/processes.js';

function fixture(t, sources) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sloppy-prerequisite-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  const config = defaults(root);
  config.checks.pythonLint = false;
  config.checks.pythonUnusedCode = false;
  return { root, config, save: () => fs.writeFileSync(path.join(root, CONFIG), JSON.stringify(config)) };
}

const tsconfig = JSON.stringify({ compilerOptions: {
  strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true,
  module: 'ESNext', moduleResolution: 'Bundler',
}, include: ['src'] });
const cli = path.resolve('src/cli/main.js');

test('validated copies need the same source, matching fields and a passive target', t => {
  const { root, config } = fixture(t, { 'orders.py': `from dataclasses import dataclass
from pydantic import BaseModel

class Order(BaseModel):
    ident: str
    units: int

class Runtime:
    def __init__(self, ident: str, units: int):
        """Store the order."""
        self._ident = ident
        self.units = units

@dataclass
class Snapshot:
    ident: str
    units: int

class Scaled:
    def __init__(self, ident: str, units: int):
        self.ident = ident
        self.units = units * 100

@dataclass
class Normalized:
    ident: str
    units: int

    def __post_init__(self):
        self.ident = self.ident.lower()

def normalize_later(row: Order):
    return Normalized(ident=row.ident, units=row.units)

def to_runtime(raw):
    """Convert an order."""
    row = Order.model_validate(raw)
    return Runtime(ident=row.ident, units=row.units)

def repeated(raw):
    return Snapshot(ident=Order.model_validate(raw).ident, units=Order.model_validate(raw).units)

def different(raw):
    row = Order.model_validate(raw)
    return Scaled(ident=row.ident, units=row.units)

def normalize(raw):
    row = Order.model_validate(raw)
    return Snapshot(ident=row.ident.strip(), units=row.units)

def mixed(raw):
    return Snapshot(ident=Order.model_validate(raw).ident, units=Order.model_validate(other).units)
` });
  const copies = analyzePython(root, ['orders.py'], config).filter(f => f.ruleId === 'maintainability/mirrored-model');
  assert.deepEqual(copies.map(f => f.message.split(' ')[0]), ['to_runtime', 'repeated']);
  assert.ok(copies.every(f => !f.blocksGate && f.confidence === 'low' && !f.autoFix));
});

test('a focused quick pass distinguishes exact model copies from real transformations', t => {
  const { root, save } = fixture(t, {
    'models.py': `from dataclasses import dataclass
from pydantic import BaseModel

class Request(BaseModel):
    ident: int
    label: str

@dataclass(frozen=True)
class Record:
    ident: int
    label: str

def to_record(req: Request) -> Record:
    return Record(label=req.label, ident=req.ident)
`,
    'workers.py': 'def publish(value):\n    print(value)\n\ndef _send(value):\n    """Send a value."""\n    return publish(value)\n',
    'adapters.py': `def _number(value):
    return int(value)

def publish(value):
    print(value)

def _normalize(value):
    return publish(value.strip())

@register
def _handler(value):
    return publish(value)
`,
  });
  save();
  const quick = (...args) => run(process.execPath, [cli, 'quick', ...args], root);
  const result = quick('models.py');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Optional design check: .*mirrored-model.*to_record/);
  assert.doesNotMatch(result.stdout, /pass-through-wrapper/);
  assert.match(quick('workers.py').stdout, /pass-through-wrapper/);
  assert.doesNotMatch(quick('adapters.py').stdout, /pass-through-wrapper/);
  assert.doesNotMatch(quick().stdout, /Optional design check/);
  const model = path.join(root, 'models.py');
  fs.writeFileSync(model, fs.readFileSync(model, 'utf8').replace('label=req.label', 'label=req.label.strip()'));
  assert.doesNotMatch(quick('models.py').stdout, /mirrored-model/);
});

test('new workspace configs separate product, API and worker sources from downloaded repositories', t => {
  const { root, config, save } = fixture(t, {
    'apps/api/pyproject.toml': '', 'apps/worker/pyproject.toml': '', 'packages/py/product/pyproject.toml': '',
    'apps/api/src/api/route.py': 'import worker.start\n',
    'apps/worker/src/worker/start.py': 'import product.policy\n',
    'packages/py/product/src/product/policy.py': 'import api.route\n',
    'packages/py/cli/src/cli/start.py': 'import worker.start\n',
    '.mistral/repositories/catalog/package.json': '{malformed',
    '.mistral/repositories/catalog/tsconfig.json': '{}',
    '.mistral/runtime/session/pyproject.toml': '',
  });
  assert.equal(config.project.typescript, false);
  assert.deepEqual(config.python.extraPaths, ['apps/api/src', 'apps/worker/src', 'packages/py/product/src', 'src']);
  save();
  const result = run(process.execPath, [cli, 'quick'], root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /packages\/py\/product\/src\/product\/policy.py:1:1 architecture\/import-boundary:/);
  assert.doesNotMatch(result.stdout, /similar/);
  assert.match(result.stdout, /architecture\/circular-import/);
});

test('workspace imports enforce ownership and cycles across nested Python roots', async t => {
  const product = 'packages/product/src/product/model.py';
  const api = 'apps/api/src/api/route.py';
  const { root, config, save } = fixture(t, {
    'packages/product/pyproject.toml': '', 'apps/api/pyproject.toml': '',
    [product]: 'from api.route import handler\n', [api]: 'import product.model\n',
  });
  config.boundaries = [{ from: ['packages/**'], disallow: ['apps/**'], reason: 'Keep HTTP in the API.' }];
  config.checks.pythonTypes = false;
  save();
  const report = await check(root, path.join(root, 'report'));
  assert.equal(report.complete, true);
  const violation = report.findings.find(f => f.ruleId === 'architecture/import-boundary');
  assert.equal(violation?.evidence.target, api);
  assert.equal(violation.file, product);
  assert.ok(report.findings.some(f => f.ruleId === 'architecture/circular-import'));
});

test('quick uses configured roots and checks focused files without replacing the full report', t => {
  const product = 'src/product.py';
  const { root, config, save } = fixture(t, {
    [product]: 'import worker.job\n', 'custom/worker/job.py': 'import product\n',
    'src/ok.py': 'ok = True\n', '.sloppy/report.json': 'sentinel',
  });
  config.python.extraPaths = ['custom'];
  config.boundaries = [{ from: ['src/**'], disallow: ['custom/**'], reason: 'Keep jobs in the worker.' }];
  save();
  const quick = (...args) => run(process.execPath, [cli, 'quick', ...args], root);
  const broken = quick(product);
  assert.equal(broken.status, 1, broken.stderr);
  assert.match(broken.stdout, /src\/product.py:1.*architecture\/import-boundary.*Keep jobs in the worker/);
  assert.match(broken.stdout, /architecture\/circular-import/);
  assert.match(quick('custom/worker/job.py').stdout, /architecture\/import-boundary/);
  assert.equal(quick('src/ok.py').status, 0);
  assert.equal(quick('src/typo.py').status, 2);
  assert.equal(quick().status, 1);
  config.python.executable = 'missing-sloppy-python';
  save();
  assert.equal(quick().status, 2);
  assert.equal(fs.readFileSync(path.join(root, '.sloppy/report.json'), 'utf8'), 'sentinel');
});

test('quick reports ownership violations and rejects a missing baseline without invoking typed lint', t => {
  const { root, config, save } = fixture(t, {
    'src/utils.ts': 'import { id } from "uninstalled"; export const value = id();',
  });
  save();
  const quick = () => run(process.execPath, [cli, 'quick', '--root', root, 'src/utils.ts'], root);
  const result = quick();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /organization\/vague-module-name/);
  assert.match(result.stdout, /Lint, types and tests not run/);
  config.baseline = 'missing-baseline.json';
  save();
  assert.equal(quick().status, 2);
});

test('CLI reports major advisory severity while retaining exit zero', context => {
  const { root, config, save } = fixture(context, {
    'src/loops.py': 'def aggregate(values: list[list[int]]) -> int:\n    total = 0\n    for row in values:\n        for value in row:\n            total += value\n    return total\n',
  });
  config.checks.pythonTypes = false;
  save();
  const result = run(process.execPath, [cli, 'check', '--root', root, '--out', path.join(root, 'report')], root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^PASS: 1 finding; 0 critical, 1 major, 0 minor, 0 info\./);
  assert.match(result.stdout, /Tags: \[review\] 1; \[blocking\] 0, \[advisory\] 1\./);
});

test('CLI reports incomplete severity totals without hiding setup failure', context => {
  const { root, config, save } = fixture(context, { 'src/main.py': 'value = 1\n' });
  config.python.executable = 'missing-sloppy-python';
  config.checks.pythonTypes = false;
  save();
  const result = run(process.execPath, [cli, 'check', '--root', root, '--out', path.join(root, 'report')], root);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /^INCOMPLETE: 0 findings; 0 critical, 0 major, 0 minor, 0 info\./);
  assert.match(result.stderr, /python-structure:.*missing-sloppy-python/);
});

for (const extension of ['ts', 'js']) {
  test(`${extension} unused lint suppressions fail with exit 1, not incomplete`, t => {
    const { root, save } = fixture(t, {
      'tsconfig.json': tsconfig,
      [`src/request.${extension}`]: '// eslint-disable-next-line no-debugger -- Retained to reproduce an unused lint suppression.\nexport const request = 1;\n',
    });
    save();
    const output = path.join(root, 'report');
    const result = run(process.execPath, [cli, 'check', '--root', root, '--out', output], root);
    const report = JSON.parse(fs.readFileSync(path.join(output, 'report.json')));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^FAIL: 1 finding; 0 critical, 1 major, 0 minor, 0 info\./);
    assert.doesNotMatch(result.stdout, /gate blockers|Rule levels/);
    assert.equal(report.complete, true);
    const issue = report.findings.find(item => item.message.startsWith('Unused eslint-disable directive'));
    assert.equal(issue.ruleId, 'eslint/directive');
    assert.equal(issue.autoFix, true);
    assert.doesNotMatch(issue.guidance, /syntax|TypeScript project/);
  });

  test(`${extension} fatal lint parsing still produces an incomplete assessment`, async t => {
    const { root, save } = fixture(t, {
      'tsconfig.json': tsconfig,
      [`src/request.${extension}`]: 'export const request = ;\n',
    });
    save();
    const report = await check(root, path.join(root, 'report'));
    assert.equal(report.complete, false);
    assert.ok(report.findings.some(item => item.ruleId === 'eslint/parse'));
  });
}

test('generated .gen.ts clients are excluded by default but can be selected explicitly', async t => {
  const { root, config, save } = fixture(t, {
    'tsconfig.json': tsconfig,
    'src/request.ts': 'export const request = 1;\n',
    'src/types.gen.ts': '// eslint-disable-next-line no-debugger -- Generated client retains an unused suppression.\nexport const response = 1;\n',
  });
  save();
  const report = await check(root, path.join(root, 'report'));
  assert.equal(report.passed, true);
  assert.equal(report.summary.files, 1);
  assert.ok(report.findings.every(item => item.file !== 'src/types.gen.ts'));
  config.exclude = config.exclude.filter(pattern => pattern !== '**/*.gen.*');
  save();
  const selected = await check(root, path.join(root, 'report'));
  assert.equal(selected.complete, true);
  assert.equal(selected.passed, false);
  assert.ok(selected.findings.some(item => item.file === 'src/types.gen.ts' && item.ruleId === 'eslint/directive'));
});

test('missing TypeScript imports are setup failures without cascading typed lint findings', async t => {
  const { root, save } = fixture(t, {
    'tsconfig.json': tsconfig,
    'src/request.ts': 'import { request } from "./client";\nexport const response: string = request();\n',
  });
  save();
  const output = path.join(root, 'report');
  const missing = await check(root, output);
  assert.equal(missing.complete, false);
  assert.ok(missing.findings.some(item => item.ruleId === 'typescript/TS2307'));
  assert.ok(missing.findings.every(item => !item.ruleId.includes('no-unsafe')));
  assert.match(missing.checks.find(item => item.name === 'typescript-types').detail, /import.*resol|resol.*import/i);
  fs.writeFileSync(path.join(root, 'src/client.ts'), 'export function request(): string { return "ready"; }\n');
  const resolved = await check(root, output);
  assert.equal(resolved.complete, true);
  assert.equal(resolved.passed, true, JSON.stringify(resolved.findings));
});

test('missing imports in one TypeScript project do not discard another project findings', async t => {
  const { root, config, save } = fixture(t, {
    'apps/client/tsconfig.json': tsconfig,
    'apps/client/src/request.ts': 'import { request } from "./client";\nexport const response = request();\n',
    'apps/server/tsconfig.json': tsconfig,
    'apps/server/src/handler.ts': 'export function handle(value: any) { return value.request(); }\n',
  });
  config.typescript.projects = ['apps/client/tsconfig.json', 'apps/server/tsconfig.json'];
  save();
  const report = await check(root, path.join(root, 'report'));
  assert.equal(report.complete, false);
  assert.ok(report.findings.some(item => item.file === 'apps/client/src/request.ts' && item.ruleId === 'typescript/TS2307'));
  assert.ok(report.findings.some(item => item.file === 'apps/server/src/handler.ts' && item.ruleId === 'eslint/@typescript-eslint/no-unsafe-call'));
  assert.ok(report.findings.every(item => item.file !== 'apps/client/src/request.ts' || !item.ruleId.includes('no-unsafe')));
});

test('Python source roots are discovered from nested project manifests', t => {
  const { root, config, save } = fixture(t, {
    'pyproject.toml': '',
    'apps/backend/pyproject.toml': '',
    'apps/backend/src/main.py': 'value = 1\n',
    'packages/client/pyproject.toml': '',
    'packages/client/src/workspace_client/__init__.py': 'value = 1\n',
  });
  assert.deepEqual(config.python.extraPaths, ['apps/backend/src', 'packages/client/src', 'src']);
  save();
  assert.deepEqual(load(root).python.extraPaths, config.python.extraPaths);
  config.python.extraPaths = ['../outside'];
  save();
  assert.throws(() => load(root), /extraPaths.*inside/);
  config.python.extraPaths = 'src';
  save();
  assert.throws(() => load(root), /extraPaths/);
});

test('Python workspace roots resolve imports and missing imports remain actionable setup failures', async t => {
  const { root, config, save } = fixture(t, {
    'apps/backend/pyproject.toml': '',
    'apps/backend/src/main.py': 'from workspace_client import request\nresponse: str = request()\n',
    'packages/client/pyproject.toml': '',
    'packages/client/src/workspace_client/__init__.py': 'def request() -> str:\n    return "ready"\n',
  });
  save();
  const output = path.join(root, 'report');
  const resolved = await check(root, output);
  assert.equal(resolved.passed, true, JSON.stringify(resolved.findings));
  fs.writeFileSync(path.join(root, 'apps/backend/src/main.py'), 'from missing_sloppy_dependency import request\nresponse: str = request()\n');
  const missing = await check(root, output);
  assert.equal(missing.complete, false);
  assert.equal(missing.checks.find(item => item.name === 'python-types').status, 'failed');
  assert.ok(missing.findings.some(item => item.ruleId === 'pyright/reportMissingImports'));
  assert.ok(missing.findings.every(item => !item.ruleId.startsWith('pyright/reportUnknown')));
  assert.match(missing.findings.find(item => item.ruleId === 'pyright/reportMissingImports').guidance, /python\.executable.*python\.extraPaths/);
  assert.ok(fs.readdirSync(root).every(file => !file.startsWith('.sloppy-pyright-')));
  assert.equal(config.python.typeCheckingMode, 'strict');
});

test('inherited Pyright execution environments are preserved', t => {
  const { root, config } = fixture(t, {
    'pyrightconfig.json': JSON.stringify({ executionEnvironments: [{ root: 'apps/backend', extraPaths: ['vendor'] }] }),
    'apps/backend/main.py': 'from workspace_client import request\nresponse: str = request()\n',
    'vendor/workspace_client/__init__.py': 'def request() -> str:\n    return "ready"\n',
  });
  assert.equal(config.python.extraPaths, null);
  assert.deepEqual(pythonTypes(root, ['apps/backend/main.py'], config), []);
});

test('legacy Python configurations discover workspace roots without rewriting configuration', async t => {
  const { root, config, save } = fixture(t, {
    'apps/backend/pyproject.toml': '',
    'apps/backend/src/main.py': 'from workspace_client import request\nresponse: str = request()\n',
    'packages/client/pyproject.toml': '',
    'packages/client/src/workspace_client/__init__.py': 'def request() -> str:\n    return "ready"\n',
  });
  delete config.python.extraPaths;
  save();
  const original = fs.readFileSync(path.join(root, CONFIG), 'utf8');
  const report = await check(root, path.join(root, 'report'));
  assert.equal(report.passed, true, JSON.stringify(report.findings));
  assert.equal(fs.readFileSync(path.join(root, CONFIG), 'utf8'), original);
});

test('TypeScript project coverage includes imported mts modules outside explicit include patterns', async context => {
  const { root, save } = fixture(context, {
    'tsconfig.json': JSON.stringify({ compilerOptions: {
      strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true,
      module: 'ESNext', moduleResolution: 'Bundler', allowImportingTsExtensions: true,
    }, include: ['src/**/*.ts'] }),
    'src/entry.ts': 'import { value } from "./model.mts"; export const result = value;\n',
    'src/model.mts': 'export const value = 1;\n',
  });
  save();
  const report = await check(root, path.join(root, 'report'));
  assert.equal(report.complete, true, JSON.stringify(report.checks));
  assert.equal(report.passed, true, JSON.stringify(report.findings));
});
