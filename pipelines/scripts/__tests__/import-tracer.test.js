'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { extractImportPaths, resolveImport, traceImports, buildImportGraph } = require('../lib/import-tracer.js');

test('extractImportPaths finds ES imports from added lines', () => {
  const patch = [
    "+import { foo } from './utils';",
    "+import bar from '../lib/bar';",
    "-import old from './old';",
  ].join('\n');
  const result = extractImportPaths(patch);
  assert.ok(result.includes('./utils'));
  assert.ok(result.includes('../lib/bar'));
  assert.ok(!result.includes('./old'));
});

test('extractImportPaths finds require() calls', () => {
  const patch = "+const x = require('./helper');";
  const result = extractImportPaths(patch);
  assert.ok(result.includes('./helper'));
});

test('extractImportPaths deduplicates', () => {
  const patch = "+import a from './x';\n+const b = require('./x');";
  const result = extractImportPaths(patch);
  assert.equal(result.filter((s) => s === './x').length, 1);
});

test('extractImportPaths returns empty for null/empty', () => {
  assert.deepEqual(extractImportPaths(null), []);
  assert.deepEqual(extractImportPaths(''), []);
});

test('resolveImport resolves relative path with extension', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'src', 'helper.js'), 'module.exports = {}');
  const result = resolveImport('./helper', 'src/main.js', tmp);
  assert.equal(result, 'src/helper.js');
  fs.rmSync(tmp, { recursive: true });
});

test('resolveImport tries extensions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'src', 'util.ts'), 'export const a = 1');
  const result = resolveImport('./util', 'src/main.js', tmp);
  assert.equal(result, 'src/util.ts');
  fs.rmSync(tmp, { recursive: true });
});

test('resolveImport returns null for package imports', () => {
  assert.equal(resolveImport('lodash', 'src/main.js', '/tmp'), null);
  assert.equal(resolveImport('node:fs', 'src/main.js', '/tmp'), null);
});

test('traceImports reads imported files and excludes changed files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'src', 'dep.js'), 'module.exports = { ok: true }');
  fs.writeFileSync(path.join(tmp, 'src', 'changed.js'), '// changed');

  const diffs = [
    { path: 'src/main.js', patch: "+const dep = require('./dep');\n+const c = require('./changed');" },
    { path: 'src/changed.js', patch: '+// modified' },
  ];

  const { imports } = traceImports(diffs, tmp);
  assert.equal(imports.length, 1);
  assert.equal(imports[0].path, 'src/dep.js');
  assert.ok(imports[0].content.includes('ok: true'));
  fs.rmSync(tmp, { recursive: true });
});

// --- #82: traced imports are redacted with the SEC-4 diff redactor, and honour paths.exclude ---

test('traceImports redacts connection-string credentials via the diff redactor', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'config'));
  fs.writeFileSync(
    path.join(tmp, 'config', 'db.js'),
    "module.exports = { url: 'postgres://app:s3cretpass@db:5432/prod' };\n",
  );

  const diffs = [{ path: 'src/app.js', patch: "+const db = require('../config/db');" }];
  const { imports, totalRedacted } = traceImports(diffs, tmp);

  assert.equal(imports.length, 1);
  assert.equal(imports[0].path, 'config/db.js');
  assert.ok(!imports[0].content.includes('s3cretpass'), 'password survived redaction');
  assert.ok(imports[0].content.includes('[REDACTED]'));
  assert.ok(totalRedacted > 0, 'redaction count not reported');
  fs.rmSync(tmp, { recursive: true });
});

test('traceImports redacts token shapes the log redactor misses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(
    path.join(tmp, 'src', 'creds.js'),
    [
      "const gh = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';",
      "const gl = 'glpat-ABCDEFGHIJKLMNOPQRST';",
      "const pw = process.env.DB_PASSWORD;",
      'const password = "hunter2hunter2hunter2";',
      '',
    ].join('\n'),
  );

  const diffs = [{ path: 'src/main.js', patch: "+const c = require('./creds');" }];
  const { imports, totalRedacted } = traceImports(diffs, tmp);

  const content = imports[0].content;
  assert.ok(!content.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
  assert.ok(!content.includes('glpat-ABCDEFGHIJKLMNOPQRST'));
  assert.ok(!content.includes('hunter2hunter2hunter2'));
  assert.ok(totalRedacted >= 3, `expected >= 3 redactions, got ${totalRedacted}`);
  fs.rmSync(tmp, { recursive: true });
});

test('traceImports skips files matching paths.exclude', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'config'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'config', 'db.js'), 'module.exports = {}');
  fs.writeFileSync(path.join(tmp, 'src', 'ok.js'), 'module.exports = { ok: 1 }');

  const diffs = [{
    path: 'src/main.js',
    patch: "+const db = require('../config/db');\n+const ok = require('./ok');",
  }];

  const { imports, excluded } = traceImports(diffs, tmp, { excludePatterns: ['config/**'] });

  assert.deepEqual(imports.map((i) => i.path), ['src/ok.js']);
  assert.deepEqual(excluded, ['config/db.js']);
  fs.rmSync(tmp, { recursive: true });
});

test('traceImports reports zero redactions for clean content', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'src', 'dep.js'), 'module.exports = { ok: true }');

  const { imports, totalRedacted, excluded } = traceImports(
    [{ path: 'src/main.js', patch: "+require('./dep');" }], tmp,
  );

  assert.equal(imports.length, 1);
  assert.equal(totalRedacted, 0);
  assert.deepEqual(excluded, []);
  fs.rmSync(tmp, { recursive: true });
});

test('traceImports redacts a PEM private key stored in an imported file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(
    path.join(tmp, 'src', 'key.js'),
    [
      'const key = `',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn',
      '-----END RSA PRIVATE KEY-----',
      '`;',
      '',
    ].join('\n'),
  );

  const { imports, totalRedacted } = traceImports(
    [{ path: 'src/main.js', patch: "+const k = require('./key');" }], tmp,
  );

  assert.ok(!imports[0].content.includes('MIIEpA'), 'private key body leaked');
  assert.ok(imports[0].content.includes('[REDACTED-PEM-BEGIN]'));
  assert.equal(totalRedacted, 1);
  fs.rmSync(tmp, { recursive: true });
});

test('traceImports redacts an inline (escaped) PEM in an imported file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'config'));
  fs.writeFileSync(
    path.join(tmp, 'config', 'keys.js'),
    'module.exports = { cert: "-----BEGIN RSA PRIVATE KEY-----\\nMIIEpAIBAAKCAQEA0Z3VS5JJ\\n-----END RSA PRIVATE KEY-----" };\n',
  );

  const { imports, totalRedacted } = traceImports(
    [{ path: 'src/main.js', patch: "+const k = require('../config/keys');" }], tmp,
  );

  assert.ok(!imports[0].content.includes('MIIEpAIBAAKCAQEA0Z3VS5JJ'), 'key body leaked');
  assert.ok(imports[0].content.includes('[REDACTED-PEM]'));
  assert.equal(totalRedacted, 1);
  fs.rmSync(tmp, { recursive: true });
});

test('traceImports respects maxFiles limit', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'src', 'a.js'), 'a');
  fs.writeFileSync(path.join(tmp, 'src', 'b.js'), 'b');
  fs.writeFileSync(path.join(tmp, 'src', 'c.js'), 'c');

  const diffs = [{
    path: 'src/main.js',
    patch: "+require('./a');\n+require('./b');\n+require('./c');",
  }];

  const { imports } = traceImports(diffs, tmp, { maxFiles: 2 });
  assert.equal(imports.length, 2);
  fs.rmSync(tmp, { recursive: true });
});

test('resolveImport blocks traversal outside repo root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  assert.equal(resolveImport('../../etc/passwd', 'src/main.js', tmp), null);
  assert.equal(resolveImport('../../../.env', 'src/main.js', tmp), null);
  fs.rmSync(tmp, { recursive: true });
});

test('resolveImport rejects absolute specifiers', () => {
  assert.equal(resolveImport('/etc/passwd', 'src/main.js', '/tmp'), null);
  assert.equal(resolveImport('/home/user/.ssh/id_rsa', 'src/main.js', '/tmp'), null);
});

test('resolveImport enforces extension whitelist on direct match', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'src', 'secrets.json'), '{"key":"val"}');
  assert.equal(resolveImport('./secrets.json', 'src/main.js', tmp), null);
  fs.rmSync(tmp, { recursive: true });
});

test('extractImportPaths skips comment lines', () => {
  const patch = [
    "+// import './legacy';",
    "+  * import './jsdoc-example';",
    "+import { real } from './actual';",
  ].join('\n');
  const result = extractImportPaths(patch);
  assert.ok(!result.includes('./legacy'));
  assert.ok(!result.includes('./jsdoc-example'));
  assert.ok(result.includes('./actual'));
});

// --- buildImportGraph tests ---

test('buildImportGraph creates bidirectional edges for mutual imports', () => {
  const diffs = [
    { path: 'src/a.js', patch: "+const b = require('./b');" },
    { path: 'src/b.js', patch: "+const a = require('./a');" },
  ];
  const graph = buildImportGraph(diffs);
  assert.ok(graph.get('src/a.js')?.has('src/b.js'));
  assert.ok(graph.get('src/b.js')?.has('src/a.js'));
});

test('buildImportGraph ignores imports to files outside diff set', () => {
  const diffs = [
    { path: 'src/a.js', patch: "+const ext = require('./external');" },
    { path: 'src/b.js', patch: '+// no imports' },
  ];
  const graph = buildImportGraph(diffs);
  assert.equal(graph.get('src/a.js')?.size ?? 0, 0);
});

test('buildImportGraph returns empty map when no relative imports', () => {
  const diffs = [
    { path: 'src/a.js', patch: "+const fs = require('node:fs');" },
    { path: 'src/b.js', patch: "+import lodash from 'lodash';" },
  ];
  const graph = buildImportGraph(diffs);
  assert.equal(graph.size, 0);
});

// ---- Java and Python imports ----

const {
  extractJavaImports,
  extractPythonImports,
  resolveJavaImport,
  resolvePythonImport,
} = require('../lib/import-tracer.js');

function mkRepo(files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trace-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), body);
  }
  return tmp;
}

test('extractJavaImports reads added imports, static imports and skips wildcards', () => {
  const patch = [
    '+import org.keycloak.models.ClientModel;',
    '+import static org.keycloak.util.Strings.isEmpty;',
    '+import static org.keycloak.util.Constants.*;',
    '+import java.util.*;',
    '-import org.keycloak.old.Gone;',
    '+// import org.keycloak.commented.Out;',
  ].join('\n');
  const result = extractJavaImports(patch);
  assert.ok(result.includes('org.keycloak.models.ClientModel'));
  assert.ok(result.includes('org.keycloak.util.Strings'), 'static member is dropped');
  assert.ok(result.includes('org.keycloak.util.Constants'), 'static wildcard keeps the class');
  assert.ok(!result.some((s) => s.startsWith('java.util')), 'plain wildcard is skipped');
  assert.ok(!result.includes('org.keycloak.old.Gone'));
  assert.ok(!result.includes('org.keycloak.commented.Out'));
});

test('extractJavaImports returns empty for null', () => {
  assert.deepEqual(extractJavaImports(null), []);
});

test('resolveJavaImport finds a class in the same source root', () => {
  const tmp = mkRepo({
    'services/src/main/java/org/keycloak/models/ClientModel.java': 'class ClientModel {}',
  });
  const r = resolveJavaImport('org.keycloak.models.ClientModel', 'services/src/main/java/org/keycloak/a/B.java', tmp);
  assert.equal(r, 'services/src/main/java/org/keycloak/models/ClientModel.java');
  fs.rmSync(tmp, { recursive: true });
});

test('resolveJavaImport finds a class in another module, preferring src/main', () => {
  const tmp = mkRepo({
    'server-spi/src/main/java/org/keycloak/models/RealmModel.java': 'interface RealmModel {}',
    'server-spi/src/test/java/org/keycloak/models/RealmModel.java': 'class T {}',
    'services/src/main/java/org/keycloak/a/B.java': 'class B {}',
  });
  const r = resolveJavaImport('org.keycloak.models.RealmModel', 'services/src/main/java/org/keycloak/a/B.java', tmp);
  assert.equal(r, 'server-spi/src/main/java/org/keycloak/models/RealmModel.java');
  fs.rmSync(tmp, { recursive: true });
});

test('resolveJavaImport resolves an inner class to its outer file and ignores JDK imports', () => {
  const tmp = mkRepo({ 'src/main/java/org/x/Outer.java': 'class Outer { class Inner {} }' });
  assert.equal(resolveJavaImport('org.x.Outer.Inner', 'src/main/java/org/x/A.java', tmp), 'src/main/java/org/x/Outer.java');
  assert.equal(resolveJavaImport('java.util.List', 'src/main/java/org/x/A.java', tmp), null);
  fs.rmSync(tmp, { recursive: true });
});

test('extractPythonImports reads from-imports, plain imports and relative imports', () => {
  const patch = [
    '+from sentry.models.group import Group, GroupStatus as GS',
    '+import sentry.utils.json',
    '+from .helpers import thing',
    '+from . import sibling',
    '+from ..core import (',
    '-from sentry.old import gone',
    '+# from sentry.commented import out',
  ].join('\n');
  const r = extractPythonImports(patch);
  const find = (m, lvl) => r.find((x) => x.module === m && x.level === lvl);
  assert.deepEqual(find('sentry.models.group', 0).names, ['Group', 'GroupStatus']);
  assert.ok(find('sentry.utils.json', 0));
  assert.deepEqual(find('helpers', 1).names, ['thing']);
  assert.deepEqual(find('', 1).names, ['sibling']);
  assert.ok(find('core', 2));
  assert.ok(!r.some((x) => x.module === 'sentry.old'));
  assert.ok(!r.some((x) => x.module === 'sentry.commented'));
});

test('resolvePythonImport resolves absolute modules under a src root and packages', () => {
  const tmp = mkRepo({
    'src/sentry/models/group.py': 'class Group: pass',
    'src/sentry/utils/__init__.py': '',
    'src/sentry/utils/json.py': 'def dumps(): pass',
    'src/sentry/api/endpoint.py': 'x = 1',
  });
  const from = 'src/sentry/api/endpoint.py';
  assert.deepEqual(resolvePythonImport({ module: 'sentry.models.group', level: 0, names: ['Group'] }, from, tmp), [
    'src/sentry/models/group.py',
  ]);
  const pkg = resolvePythonImport({ module: 'sentry.utils', level: 0, names: ['json'] }, from, tmp);
  assert.ok(pkg.includes('src/sentry/utils/__init__.py'));
  assert.ok(pkg.includes('src/sentry/utils/json.py'), 'imported submodule is included');
  fs.rmSync(tmp, { recursive: true });
});

test('resolvePythonImport resolves relative imports and ignores stdlib', () => {
  const tmp = mkRepo({
    'pkg/a/main.py': '',
    'pkg/a/helpers.py': '',
    'pkg/core.py': '',
  });
  assert.deepEqual(resolvePythonImport({ module: 'helpers', level: 1, names: ['t'] }, 'pkg/a/main.py', tmp), ['pkg/a/helpers.py']);
  assert.deepEqual(resolvePythonImport({ module: 'core', level: 2, names: [] }, 'pkg/a/main.py', tmp), ['pkg/core.py']);
  assert.deepEqual(resolvePythonImport({ module: 'os.path', level: 0, names: [] }, 'pkg/a/main.py', tmp), []);
  fs.rmSync(tmp, { recursive: true });
});

test('traceImports follows Java and Python imports, skips files already in the diff', () => {
  const tmp = mkRepo({
    'm/src/main/java/org/k/Perm.java': 'class Perm { void check() {} }',
    'm/src/main/java/org/k/Diffed.java': 'class Diffed {}',
    'm/src/main/java/org/k/Client.java': 'class Client {}',
    'app/models.py': 'class Model: pass',
    'app/views.py': '',
  });
  const diffs = [
    { path: 'm/src/main/java/org/k/Client.java', patch: '+import org.k.Perm;\n+import org.k.Diffed;' },
    { path: 'm/src/main/java/org/k/Diffed.java', patch: '+// changed' },
    { path: 'app/views.py', patch: '+from app.models import Model' },
  ];
  const { imports } = traceImports(diffs, tmp);
  const paths = imports.map((i) => i.path).sort();
  assert.deepEqual(paths, ['app/models.py', 'm/src/main/java/org/k/Perm.java']);
  fs.rmSync(tmp, { recursive: true });
});

test('traceImports keeps JS behaviour for TS files', () => {
  const tmp = mkRepo({ 'src/util.ts': 'export const a = 1', 'src/main.ts': '' });
  const { imports } = traceImports([{ path: 'src/main.ts', patch: "+import { a } from './util';" }], tmp);
  assert.deepEqual(imports.map((i) => i.path), ['src/util.ts']);
  fs.rmSync(tmp, { recursive: true });
});
