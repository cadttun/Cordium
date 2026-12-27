/**
 * @file scripts/browser-smoke.mjs
 * @description Browser-condition transitive ESM graph check and runtime smoke test.
 *
 * 1. Statically walks the full transitive import graph starting from `@cordium/kernel` (`.`)
 *    and `@cordium/plugins` (`./loader`, `./runtime`, `./ecosystem`, `./catalog`) with the
 *    `"browser"` condition, asserting zero `node:*` imports and zero missing files.
 * 2. Runs a child Node process under `--conditions=browser` exercising `CordiumHost`, `boot`,
 *    `getPluginState`, `dispatchActionAsHost`, and `loadPlugins` protocol handling.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fs.realpathSync.native(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const PACKAGES = new Map([
  ['@cordium/kernel', readPackage('packages/kernel')],
  ['@cordium/plugins', readPackage('packages/plugins')]
]);

function readPackage(relDir) {
  const dir = path.join(ROOT, relDir);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return { dir, pkg };
}

function pickCondition(target) {
  if (typeof target === 'string') return target;
  if (target && typeof target === 'object') {
    for (const key of ['browser', 'import', 'default']) {
      if (Object.hasOwn(target, key)) {
        const picked = pickCondition(target[key]);
        if (picked) return picked;
      }
    }
  }
  return null;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function extractSpecifiers(source) {
  const cleaned = stripComments(source);
  const specs = new Set();
  const patterns = [
    /^[ \t]*(?:import|export)\s+(?:type\s+)?[^;'"`]*?\bfrom\s*['"]([^'"]+)['"]/gm,
    /^[ \t]*import\s+['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      specs.add(match[1]);
    }
  }
  return [...specs];
}

function ownerPackage(filePath) {
  for (const info of PACKAGES.values()) {
    if (filePath.startsWith(info.dir + path.sep)) return info;
  }
  throw new Error(`File outside known packages: ${filePath}`);
}

function resolveExport(pkgName, subpath) {
  const info = PACKAGES.get(pkgName);
  assert.ok(info, `Unknown workspace package: ${pkgName}`);
  const entry = info.pkg.exports?.[subpath];
  const rel = pickCondition(entry);
  assert.ok(rel, `Missing export '${subpath}' in ${pkgName}`);
  return path.resolve(info.dir, rel);
}

function resolveSpecifier(fromFile, spec) {
  if (spec.startsWith('node:')) {
    return { kind: 'node', spec };
  }
  if (spec.startsWith('./') || spec.startsWith('../')) {
    return { kind: 'file', file: path.resolve(path.dirname(fromFile), spec) };
  }
  if (spec.startsWith('#')) {
    const info = ownerPackage(fromFile);
    const rel = pickCondition(info.pkg.imports?.[spec]);
    assert.ok(rel, `Cannot resolve subpath import '${spec}' from ${fromFile}`);
    return { kind: 'file', file: path.resolve(info.dir, rel) };
  }
  for (const pkgName of PACKAGES.keys()) {
    if (spec === pkgName) {
      return { kind: 'file', file: resolveExport(pkgName, '.') };
    }
    if (spec.startsWith(pkgName + '/')) {
      return { kind: 'file', file: resolveExport(pkgName, './' + spec.slice(pkgName.length + 1)) };
    }
  }
  return { kind: 'external', spec };
}

const ENTRYPOINTS = [
  ['@cordium/kernel', '.'],
  ['@cordium/plugins', './loader'],
  ['@cordium/plugins', './runtime'],
  ['@cordium/plugins', './ecosystem'],
  ['@cordium/plugins', './catalog']
];

const visited = new Set();
const nodeImports = [];
const queue = ENTRYPOINTS.map(([pkg, sub]) => resolveExport(pkg, sub));

while (queue.length > 0) {
  const file = queue.shift();
  if (visited.has(file)) continue;
  assert.ok(fs.existsSync(file), `Missing module in browser import graph: ${file}`);
  visited.add(file);
  const source = fs.readFileSync(file, 'utf8');
  for (const spec of extractSpecifiers(source)) {
    const resolved = resolveSpecifier(file, spec);
    if (resolved.kind === 'node') {
      nodeImports.push({ from: path.relative(ROOT, file), spec: resolved.spec });
    } else if (resolved.kind === 'file') {
      if (!visited.has(resolved.file)) queue.push(resolved.file);
    } else {
      throw new Error(`Unexpected external import '${spec}' from ${path.relative(ROOT, file)}`);
    }
  }
}

assert.deepEqual(
  nodeImports,
  [],
  `Browser import graph must contain zero node:* imports, found: ${JSON.stringify(nodeImports)}`
);

const kernelUrl = pathToFileURL(resolveExport('@cordium/kernel', '.')).href;
const loaderUrl = pathToFileURL(resolveExport('@cordium/plugins', './loader')).href;

const smokeCode = `
import assert from 'node:assert/strict';
import { CordiumHost, CordiumError } from ${JSON.stringify(kernelUrl)};
import { loadPlugins } from ${JSON.stringify(loaderUrl)};

const host = new CordiumHost();
await loadPlugins(host, [
  { module: 'https://example.invalid/plugin-a.mjs' }
], {
  importModule: async (href) => {
    assert.equal(href, 'https://example.invalid/plugin-a.mjs');
    return {
      manifest: { id: 'smoke.https', name: 'HTTPS', version: '1.0.0', apiVersion: '1.0.0' },
      activate(ctx) {
        ctx.registerAction('smoke.ping', { handler: (p) => ({ ok: true, echo: p }) });
      }
    };
  }
});

const dataUrl = 'data:text/javascript,' + encodeURIComponent(
  'export const manifest = { id: "smoke.data", name: "Data", version: "1.0.0", apiVersion: "1.0.0" }; export function activate() {}'
);
await loadPlugins(host, [{ module: dataUrl }]);

await loadPlugins(host, [
  { module: 'app://builtin/plugin-c.mjs' }
], {
  allowedProtocols: ['app:'],
  importModule: async (href) => {
    assert.equal(href, 'app://builtin/plugin-c.mjs');
    return { manifest: { id: 'smoke.app', name: 'App', version: '1.0.0', apiVersion: '1.0.0' }, activate() {} };
  }
});

await host.boot();
const state = host.getPluginState('smoke.https');
assert.equal(state?.state, 'active');
assert.deepEqual(await host.dispatchActionAsHost('smoke.ping', 42), { ok: true, echo: 42 });
assert.equal(host.getPluginState('smoke.data')?.state, 'active');
assert.equal(host.getPluginState('smoke.app')?.state, 'active');

for (const bad of ['file:///tmp/evil.mjs', '/abs/path.mjs', 'app://denied/p.mjs']) {
  const err = await loadPlugins(new CordiumHost(), [{ module: bad }]).then(() => null, e => e);
  assert.ok(err instanceof CordiumError && err.code === 'invalid_argument', 'Expected invalid_argument for ' + bad);
}
console.log('browser-smoke-ok');
`;

const output = execFileSync(
  process.execPath,
  ['--conditions=browser', '--input-type=module', '-e', smokeCode],
  { encoding: 'utf8', timeout: 15_000 }
).trim();

assert.equal(output, 'browser-smoke-ok');
console.log(`browser-smoke passed (${visited.size} modules walked, 0 node:* imports)`);
