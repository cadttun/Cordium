/**
 * 诊断快照里 `unresolvedDependencies[].reason` 的**类型精度**门禁。
 *
 * ── 守的是什么 ──────────────────────────────────────────────────────
 *   运行时的 reason 只会是 `UnresolvedReason` 的四个取值之一；类型也必须这么说。
 *   投影（`pluginSnapshot`）和宿主（`getDiagnostics`）各有注解描述这个形状，
 *   任何一处手写成 `{ id: string, reason: string }`，消费方看到的就退回 `string` ——
 *   运行时完全不变，运行时测试全绿。⇒ 判据只能建在类型层。
 *
 * ★ 两层判据，缺一不可：
 *   ① 生成的声明（`types/*.d.mts`）：不再出现手写的宽松形状，每个 `unresolvedDependencies` 字段都引用 `UnresolvedEntry`；
 *   ② 跑一次真正的 `tsc`，检查 `test/fixtures/diagnostics-reason-types.mjs` 的正反两向断言。
 *   ① 管「交出去的声明」，② 管「源码注解推出来的类型」—— 只做一边，另一边会悄悄漂。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');

/** 剥注释（JSDoc 正文里会出现旧写法，注释不算声明）并把空白压成单个空格 */
const norm = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, ' ');
/** tsc 把手写的 `{ id: string, reason: string }[]` 输出成这个形状 */
const LOOSE_SHAPE = /\{ id: string; reason: string; \}\[\]/;
const ENTRY_REF = /^import\(['"]\.\/dependency-graph\.mjs['"]\)\.UnresolvedEntry\[\]$/;
const fieldTypes = (code) => [...code.matchAll(/unresolvedDependencies: ([^;]+);/g)].map((m) => m[1].trim());

test('★★ 生成的声明：投影与宿主的 unresolvedDependencies 都引用 UnresolvedEntry，没有手写的宽松形状', () => {
  for (const file of ['diagnostics-projection.d.mts', 'host.d.mts']) {
    const code = norm(fs.readFileSync(path.join(HERE, '../types', file), 'utf8'));
    assert.doesNotMatch(code, LOOSE_SHAPE, `★ ${file} 里又出现了手写的 { id: string; reason: string; }[] —— reason 会退回宽类型`);
    const types = fieldTypes(code);
    assert.ok(types.length > 0, `${file} 里找不到 unresolvedDependencies 字段 —— 判据没有落到实处`);
    for (const t of types) assert.match(t, ENTRY_REF, `★ ${file} 的 unresolvedDependencies 没有引用 UnresolvedEntry：${t}`);
  }
});

test('★★ 类型层判别：tsc 检查夹具里的正反两向断言', () => {
  const r = spawnSync(process.execPath, [
    path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', path.join(ROOT, 'tsconfig.tests.json')
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0,
    '★ 类型夹具未通过 —— 若报错落在 diagnostics-reason-types.mjs，说明 reason 退回了宽类型或收得过窄：\n'
    + `${r.stdout || ''}${r.stderr || ''}`);
});

test('★ 门禁自检：判据认得出退化形态（否则是恒真的假绿）', () => {
  const bad = norm('x: {\n    unresolvedDependencies: {\n        id: string;\n        reason: string;\n    }[];\n}');
  const good = norm("x: { unresolvedDependencies: import('./dependency-graph.mjs').UnresolvedEntry[]; }");
  assert.match(bad, LOOSE_SHAPE);
  assert.doesNotMatch(good, LOOSE_SHAPE);
  assert.match(fieldTypes(good)[0], ENTRY_REF);
  assert.doesNotMatch(fieldTypes(bad)[0], ENTRY_REF);
  assert.equal(norm('/* reason: string; */ y').includes('reason'), false, '注释里的写法不算数');
});
