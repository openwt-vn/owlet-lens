// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { redactDiffSecrets } = require('./diff-secret-redact.js');
const { createExcludeMatcher } = require('./path-exclude-filter.js');

const IMPORT_PATTERNS = [
  // ES import: import ... from './foo'
  /from\s+['"]([^'"]+)['"]/g,
  // require(): require('./foo')
  /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

const RESOLVE_EXTENSIONS = ['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '.go', '.java', '.rs'];

/**
 * Extract import/require specifiers from a diff patch string. Only looks
 * at added lines (+) so we trace what the new code depends on, not removed deps.
 * Skips comment lines (// and * prefixed) to reduce false positives.
 *
 * @param {string} patch
 * @returns {string[]} raw specifiers (may be relative, package, or stdlib)
 */
function extractImportPaths(patch) {
  if (!patch) return [];
  const addedLines = patch
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1))
    .filter((l) => {
      const trimmed = l.trimStart();
      return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('#');
    });
  const text = addedLines.join('\n');
  const seen = new Set();
  for (const re of IMPORT_PATTERNS) {
    const pattern = new RegExp(re.source, re.flags);
    let m;
    while ((m = pattern.exec(text)) !== null) {
      const spec = m[1];
      if (spec && !seen.has(spec)) seen.add(spec);
    }
  }
  return [...seen];
}

/**
 * Check that resolved path is safely within repo root.
 * @param {string} resolved - absolute path
 * @param {string} absRoot - absolute repo root
 * @returns {boolean}
 */
function isInsideRepo(resolved, absRoot) {
  try {
    const real = fs.realpathSync(resolved);
    const realRoot = fs.realpathSync(absRoot);
    return real.startsWith(realRoot + path.sep) || real === realRoot;
  } catch {
    const rel = path.relative(absRoot, resolved);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  }
}

/**
 * Resolve a relative import specifier to an absolute file path, trying
 * common extensions. Returns null if unresolvable (package imports, stdlib,
 * absolute paths, or paths escaping the repo root).
 *
 * @param {string} specifier
 * @param {string} fromFile - repo-relative path of the importing file
 * @param {string} repoRoot - absolute path to the repo checkout
 * @returns {string|null} repo-relative path or null
 */
function resolveImport(specifier, fromFile, repoRoot) {
  if (!specifier.startsWith('.')) return null;

  const dir = path.dirname(path.join(repoRoot, fromFile));
  const base = path.resolve(dir, specifier);
  const absRoot = path.resolve(repoRoot);

  if (!isInsideRepo(base, absRoot)) return null;

  if (path.extname(base) && RESOLVE_EXTENSIONS.includes(path.extname(base)) && fs.existsSync(base)) {
    return path.relative(repoRoot, base).replace(/\\/g, '/');
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = base + ext;
    if (fs.existsSync(candidate) && isInsideRepo(candidate, absRoot)) {
      return path.relative(repoRoot, candidate).replace(/\\/g, '/');
    }
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = path.join(base, `index${ext}`);
    if (fs.existsSync(candidate) && isInsideRepo(candidate, absRoot)) {
      return path.relative(repoRoot, candidate).replace(/\\/g, '/');
    }
  }

  return null;
}

/** Directories the Java source-file index never descends into. */
const INDEX_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'target', 'build', 'dist', 'out', '.gradle', '.idea', '.venv', 'venv', '__pycache__',
]);
const INDEX_MAX_FILES = 300_000;

/**
 * Added source lines of a patch, without the leading `+`, comment lines removed.
 * @param {string|null|undefined} patch
 * @param {string[]} commentPrefixes
 * @returns {string[]}
 */
function addedCodeLines(patch, commentPrefixes) {
  if (!patch) return [];
  return patch
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1))
    .filter((l) => {
      const t = l.trimStart();
      return !commentPrefixes.some((c) => t.startsWith(c));
    });
}

/**
 * Fully qualified class names imported by the added lines of a Java patch.
 * A static import keeps the class (the member is dropped). A plain wildcard
 * import names a package, not a file, so it is skipped.
 *
 * @param {string|null|undefined} patch
 * @returns {string[]}
 */
function extractJavaImports(patch) {
  const seen = new Set();
  for (const line of addedCodeLines(patch, ['//', '*', '/*'])) {
    const m = /^\s*import\s+(static\s+)?([\w.]+?)(\.\*)?\s*;/.exec(line);
    if (!m) continue;
    const [, isStatic, fqn, wildcard] = m;
    if (wildcard && !isStatic) continue;
    const parts = fqn.split('.');
    seen.add(isStatic && !wildcard ? parts.slice(0, -1).join('.') : fqn);
  }
  seen.delete('');
  return [...seen];
}

/**
 * @typedef {{ module: string, level: number, names: string[] }} PythonImport
 */

/**
 * Python imports of the added lines. `level` is the number of leading dots of
 * a relative import. `names` are the imported names of a from-import (a name
 * may be a submodule).
 *
 * @param {string|null|undefined} patch
 * @returns {PythonImport[]}
 */
function extractPythonImports(patch) {
  /** @type {PythonImport[]} */
  const out = [];
  for (const line of addedCodeLines(patch, ['#'])) {
    const from = /^\s*from\s+(\.*)([\w.]*)\s+import\s+(.*)$/.exec(line);
    if (from) {
      const names = from[3]
        .replace(/#.*$/, '')
        .replace(/[()]/g, '')
        .split(',')
        .map((n) => n.trim().split(/\s+as\s+/)[0].trim())
        .filter((n) => /^\w+$/.test(n));
      out.push({ module: from[2], level: from[1].length, names });
      continue;
    }
    const plain = /^\s*import\s+([\w., ]+)/.exec(line);
    if (plain) {
      for (const part of plain[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/)[0].trim();
        if (/^[\w.]+$/.test(mod)) out.push({ module: mod, level: 0, names: [] });
      }
    }
  }
  return out;
}

/**
 * Ancestor directories of a repo-relative file, from the repo root down to the
 * file's own directory. The repo root is the empty string.
 * @param {string} fromFile
 * @returns {string[]}
 */
function ancestorDirs(fromFile) {
  const parts = path.posix.dirname(fromFile.replace(/\\/g, '/')).split('/').filter((p) => p && p !== '.');
  const dirs = [''];
  for (let i = 1; i <= parts.length; i += 1) dirs.push(parts.slice(0, i).join('/'));
  return dirs;
}

/**
 * Index of the `.java` files in a repo by file name, built once per scan.
 * @param {string} repoRoot
 * @returns {Map<string, string[]>}
 */
function buildJavaIndex(repoRoot) {
  /** @type {Map<string, string[]>} */
  const index = new Map();
  let visited = 0;
  /** @param {string} rel */
  const walk = (rel) => {
    let entries;
    try { entries = fs.readdirSync(path.join(repoRoot, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (visited >= INDEX_MAX_FILES) return;
      if (e.isDirectory()) {
        if (!INDEX_SKIP_DIRS.has(e.name)) walk(rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile() && e.name.endsWith('.java')) {
        visited += 1;
        const list = index.get(e.name) ?? [];
        list.push(rel ? `${rel}/${e.name}` : e.name);
        index.set(e.name, list);
      }
    }
  };
  walk('');
  return index;
}

/**
 * Pick the best of several same-named candidates: production code first, then
 * the shortest path, then alphabetical order, so the choice is stable.
 * @param {string[]} candidates
 * @returns {string}
 */
function preferMainSource(candidates) {
  const score = (/** @type {string} */ p) => (/(^|\/)src\/main\//.test(p) ? 0 : /(^|\/)(src\/)?tests?\//.test(p) ? 2 : 1);
  return [...candidates].sort((a, b) => score(a) - score(b) || a.length - b.length || a.localeCompare(b))[0];
}

/**
 * Resolve a Java class name to a repo file. Tries the importing file's own
 * source root first, then a scan of the whole repo by file name. An inner
 * class such as `a.b.Outer.Inner` resolves to the file of `a.b.Outer`.
 *
 * @param {string} fqn
 * @param {string} fromFile - repo-relative path of the importing file
 * @param {string} repoRoot
 * @param {{ index?: Map<string, string[]> | null }} [cache] - lazy file index shared across calls
 * @returns {string|null}
 */
function resolveJavaImport(fqn, fromFile, repoRoot, cache = {}) {
  const parts = fqn.split('.');
  const absRoot = path.resolve(repoRoot);
  for (let n = parts.length; n >= 2; n -= 1) {
    if (!/^[A-Z]/.test(parts[n - 1])) continue;
    const rel = `${parts.slice(0, n).join('/')}.java`;
    for (const dir of ancestorDirs(fromFile)) {
      const candidate = dir ? `${dir}/${rel}` : rel;
      const abs = path.join(repoRoot, candidate);
      if (fs.existsSync(abs) && isInsideRepo(abs, absRoot)) return candidate;
    }
    if (!cache.index) cache.index = buildJavaIndex(repoRoot);
    const hits = (cache.index.get(path.posix.basename(rel)) ?? []).filter((p) => p === rel || p.endsWith(`/${rel}`));
    if (hits.length > 0) return preferMainSource(hits);
  }
  return null;
}

/**
 * Resolve one Python import to repo files: the module file or package
 * `__init__.py`, plus each imported name that is itself a submodule. Relative
 * imports resolve from the importing file's directory; absolute imports from
 * every ancestor directory of the importing file (so a `src/` layout works).
 *
 * @param {PythonImport} imp
 * @param {string} fromFile - repo-relative path of the importing file
 * @param {string} repoRoot
 * @returns {string[]}
 */
function resolvePythonImport(imp, fromFile, repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const ancestors = ancestorDirs(fromFile);
  let bases;
  if (imp.level > 0) {
    const up = ancestors.length - imp.level;
    bases = up >= 0 ? [ancestors[up]] : [];
  } else {
    bases = [...ancestors].reverse();
  }
  const modPath = imp.module ? imp.module.replace(/\./g, '/') : '';
  const exists = (/** @type {string} */ rel) => {
    const abs = path.join(repoRoot, rel);
    return fs.existsSync(abs) && fs.statSync(abs).isFile() && isInsideRepo(abs, absRoot);
  };
  const join = (/** @type {string[]} */ ...segs) => segs.filter(Boolean).join('/');
  for (const base of bases) {
    /** @type {string[]} */
    const found = [];
    if (modPath) {
      for (const rel of [join(base, `${modPath}.py`), join(base, modPath, '__init__.py')]) {
        if (exists(rel)) found.push(rel);
      }
    } else if (exists(join(base, '__init__.py'))) {
      found.push(join(base, '__init__.py'));
    }
    for (const name of imp.names) {
      const rel = join(base, modPath, `${name}.py`);
      if (exists(rel)) found.push(rel);
    }
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * Repo files that the added lines of one diff file import, by language: Java
 * and Python by their own import syntax, everything else by the JS/TS
 * relative-import rules.
 *
 * @param {{ path: string, patch?: string }} d
 * @param {string} repoRoot
 * @param {{ index?: Map<string, string[]> | null }} cache
 * @returns {string[]}
 */
function resolveDiffImports(d, repoRoot, cache) {
  const ext = path.extname(d.path).toLowerCase();
  if (ext === '.java') {
    return extractJavaImports(d.patch)
      .map((fqn) => resolveJavaImport(fqn, d.path, repoRoot, cache))
      .filter((r) => r !== null);
  }
  if (ext === '.py') {
    return extractPythonImports(d.patch).flatMap((imp) => resolvePythonImport(imp, d.path, repoRoot));
  }
  return extractImportPaths(d.patch)
    .map((spec) => resolveImport(spec, d.path, repoRoot))
    .filter((r) => r !== null);
}

/**
 * For a set of diff files, extract imports from their patches, resolve to
 * repo files, read content, and return as context entries. Deduplicates and
 * skips files that are already in the diff set or that `paths.exclude` keeps
 * out of the review.
 *
 * Traced file bodies go through the same `redactDiffSecrets` (SEC-4) pass as
 * the diffs they ride next to, so a secret hidden from the review prompt
 * cannot reappear via an import. The redactor is the diff one, not the log
 * one: it also covers token prefixes (ghp_/glpat-/AKIA/xox*), key=value
 * assignments, connection-string credentials and PEM blocks.
 *
 * `totalRedacted` counts the files actually read - i.e. the returned
 * `imports`. When `maxFiles` stops the scan early, the files never read were
 * never redacted either, so the count describes exactly the payload that was
 * sent.
 *
 * @param {{ path: string, patch?: string }[]} diffs
 * @param {string} repoRoot
 * @param {{ maxFiles?: number, maxBytesPerFile?: number, excludePatterns?: string[] }} [opts]
 * @returns {{ imports: { path: string, content: string }[], totalRedacted: number, excluded: string[] }}
 */
function traceImports(diffs, repoRoot, opts = {}) {
  const maxFiles = opts.maxFiles ?? 10;
  const maxBytesPerFile = opts.maxBytesPerFile ?? 32_000;
  const isExcluded = createExcludeMatcher(opts.excludePatterns);
  const changedPaths = new Set(diffs.map((d) => d.path));
  const seen = new Set();
  const result = [];
  /** @type {string[]} */
  const excluded = [];
  let totalRedacted = 0;

  /** @type {{ index?: Map<string, string[]> | null }} */
  const cache = {};
  for (const d of diffs) {
    for (const resolved of resolveDiffImports(d, repoRoot, cache)) {
      if (changedPaths.has(resolved) || seen.has(resolved)) continue;
      seen.add(resolved);

      if (isExcluded && isExcluded(resolved)) {
        excluded.push(resolved);
        continue;
      }

      const absPath = path.join(repoRoot, resolved);
      try {
        const stat = fs.statSync(absPath);
        if (stat.size > maxBytesPerFile) continue;
        const { redacted, count } = redactDiffSecrets(fs.readFileSync(absPath, 'utf8'));
        totalRedacted += count;
        result.push({ path: resolved, content: redacted });
        if (result.length >= maxFiles) return { imports: result, totalRedacted, excluded };
      } catch { /* unreadable — skip */ }
    }
  }

  return { imports: result, totalRedacted, excluded };
}

/**
 * Build an undirected import graph among the files in a diff set. Uses only
 * diff patches (no fs). A relative specifier from file A is resolved
 * heuristically against the diff set paths (with RESOLVE_EXTENSIONS).
 *
 * @param {{ path: string, patch?: string }[]} diffs
 * @returns {Map<string, Set<string>>}
 */
function buildImportGraph(diffs) {
  const diffPaths = new Set(diffs.map((d) => d.path));
  /** @type {Map<string, Set<string>>} */
  const graph = new Map();
  const ensure = (/** @type {string} */ p) => { if (!graph.has(p)) graph.set(p, new Set()); };

  for (const d of diffs) {
    if (!d.patch) continue;
    const specifiers = extractImportPaths(d.patch);
    const fromDir = path.posix.dirname(d.path.replace(/\\/g, '/'));
    for (const spec of specifiers) {
      if (!spec.startsWith('.')) continue;
      const joined = path.posix.normalize(fromDir + '/' + spec).replace(/\\/g, '/');
      const target = resolveInDiffSet(joined, diffPaths);
      if (target && target !== d.path) {
        ensure(d.path); ensure(target);
        graph.get(d.path).add(target);
        graph.get(target).add(d.path);
      }
    }
  }
  return graph;
}

/**
 * Match a normalized specifier (no extension) against the diff set, trying
 * each known extension. Returns the matching diff path or null.
 *
 * @param {string} base - normalized posix path without extension
 * @param {Set<string>} diffPaths
 * @returns {string|null}
 */
function resolveInDiffSet(base, diffPaths) {
  if (diffPaths.has(base)) return base;
  for (const ext of RESOLVE_EXTENSIONS) {
    if (diffPaths.has(base + ext)) return base + ext;
  }
  return null;
}

module.exports = {
  extractImportPaths,
  resolveImport,
  traceImports,
  buildImportGraph,
  extractJavaImports,
  extractPythonImports,
  resolveJavaImport,
  resolvePythonImport,
};
