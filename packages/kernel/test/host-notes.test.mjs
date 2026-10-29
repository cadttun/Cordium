// 门禁：host.mjs 的「注释附录」与「文件头导航」不得与源码漂移。
// ★ 长篇内部说明挪到了同目录的 host.notes.md，原处只留 `详见 host.notes.md §N`；
//   导航表列「区块 → 方法」。两者都是手写的指路牌 —— 没有门禁，下一次增删方法就静默过期。
//   判据：
//   ① 源码里每条 §N 指针都能在附录里找到对应标题，附录里每个标题都恰好被源码引用一次（无悬空、无孤儿、无重号）；
//   ② 导航表的区块与源码 `// ════ 区块名 ════` 分节线【逐个、同序】一致；
//   ③ 每个区块下列的方法与该区块里实际声明的方法【逐个、同序】一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const read = name => fs.readFileSync(path.join(SRC, name), 'utf8').split('\r\n').join('\n');
const HOST = read('host.mjs');
const NOTES = read('host.notes.md');
const LINES = HOST.split('\n');

const SECTION = /^\s*\/\/ ═+ (.+?) ═+\s*$/;
// 类成员声明行：类体缩进 2 格 + 可选修饰词 + 名字 + `(`（只认方法 / getter，不认字段）
const MEMBER = /^ {2}(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?(#?[A-Za-z_$][\w$]*)\s*\(/;
const NOT_MEMBER = new Set(['if', 'for', 'while', 'switch', 'return']);

/** 源码实际的「区块 → 方法」，按出现顺序 */
function actualSections() {
  const out = [];
  for (const line of LINES) {
    const s = line.match(SECTION);
    if (s) { out.push({ name: s[1], members: [] }); continue; }
    const m = line.match(MEMBER);
    if (m && out.length && !NOT_MEMBER.has(m[1])) out[out.length - 1].members.push(m[1]);
  }
  return out;
}

/** 文件头导航表：`· 区块名 — 方法 …`，续行缩进更深、不带 `·` */
function navSections() {
  const header = HOST.slice(0, HOST.indexOf('*/'));
  const body = header.split('── 导航')[1];
  assert.ok(body, '文件头缺「── 导航」段');
  const out = [];
  for (const raw of body.split('\n').map(l => l.replace(/^\s*\*\s?/, ''))) {
    const item = raw.match(/^\s+· (.+?) — (.+)$/);
    if (item) { out.push({ name: item[1], members: item[2].trim().split(/\s+/) }); continue; }
    if (!raw.trim()) { if (out.length) break; continue; }
    if (out.length && /^\s{4,}\S/.test(raw)) out[out.length - 1].members.push(...raw.trim().split(/\s+/));
  }
  return out;
}

test('★ §N 指针与附录标题一一对应（无悬空、无孤儿、无重号）', () => {
  const refs = [...HOST.matchAll(/详见 host\.notes\.md §(\d+)/g)].map(m => Number(m[1]));
  const heads = [...NOTES.matchAll(/^### §(\d+) /gm)].map(m => Number(m[1]));
  assert.ok(refs.length > 0, '源码里一条指针都没有 —— 判据失效');
  const dup = (xs) => xs.filter((x, i) => xs.indexOf(x) !== i);
  assert.deepEqual(dup(refs), [], '源码里同一编号被引用了多次');
  assert.deepEqual(dup(heads), [], '附录里有重复编号');
  assert.deepEqual(refs.filter(n => !heads.includes(n)), [], '源码指针在附录里找不到（悬空）');
  assert.deepEqual(heads.filter(n => !refs.includes(n)), [], '附录条目没有被源码引用（孤儿）');
});

test('★ 导航表的区块与源码分节线逐个同序一致', () => {
  const actual = actualSections();
  assert.ok(actual.length >= 10, '分节线少得可疑 —— 判据失效');
  assert.deepEqual(navSections().map(s => s.name), actual.map(s => s.name));
});

test('★ 导航表每个区块下的方法与源码逐个同序一致', () => {
  const nav = new Map(navSections().map(s => [s.name, s.members]));
  for (const { name, members } of actualSections()) {
    assert.deepEqual(nav.get(name), members, `区块「${name}」的方法清单与源码不一致`);
  }
});

test('判据自检：导航解析器认得续行，也认得出漏列', () => {
  const nav = navSections();
  const lifecycle = nav.find(s => s.name.startsWith('生命周期'));
  assert.ok(lifecycle.members.includes('unregisterPlugin'), '续行没被并进上一个区块');
  const actual = actualSections().find(s => s.name === lifecycle.name).members;
  assert.notDeepEqual(lifecycle.members.slice(1), actual, '少列一个方法时比对必须不等');
});
