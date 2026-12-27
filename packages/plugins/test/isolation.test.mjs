/**
 * @file packages/plugins/test/isolation.test.mjs
 * @description 最小可用版：callIsolated（worker 故障隔离 / process + 权限模型）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { hasCode } from './fixtures/errors.mjs';
import { callIsolated as rawCallIsolated, startIsolated, IsolationCode } from '../src/isolation.mjs';

const TARGET = fileURLToPath(new URL('./fixtures/isolated/targets.mjs', import.meta.url));

/**
 * ★ 调用预算包装：给【没显式传 timeoutMs】的调用补一个宽预算。
 *
 * 动机：`callIsolated` 的计时器从 `spawn()` 起算（`isolation.mjs` 的 `awaitReply`），
 * **起 worker / fork 子进程的时间算进调用预算**。本机实测首次 **30ms（worker）/ 71ms（process）**，
 * 但 CI 的 `windows-latest` runner 实测要 **3664ms / 3005ms** —— 慢两个数量级，一次就把默认
 * **3000ms** 吃穿 ⇒ 期望「正常返回」的用例拿到 `call_timeout`（`test #17` 就是这样红的：
 * 同一次运行的 windows/Node 22 与 26 全绿，只有 Node 24 那一格踩中）。
 *
 * ★ 只放宽【预算】，不碰被测语义：被测函数、入参、返回值、错误码、断言一律不变。
 * ★ 不用「失败重试」替代 —— 重试会把真实回归也吞掉。
 */
const CALL_BUDGET_MS = 20000;
const callIsolated = (target, fn, args, options) => rawCallIsolated(target, fn, args, withCallBudget(options));

function withCallBudget(options) {
  if (options === undefined) return { timeoutMs: CALL_BUDGET_MS };
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return options;
  let descs;
  // 用描述符探测而不展开：展开会【触发 getter】，把「有毒选项袋」那条的被测路径兜没了。
  try { descs = Object.getOwnPropertyDescriptors(options); } catch { return options; }
  // ① 有毒袋（getter / 抛错的 Proxy）原样交进去 —— 被测的就是「入口能否带码拒绝它」
  // ② 显式传了 timeoutMs 的一律不动（含 300 / 100 / Infinity / 20000 那些用例）
  if (Object.values(descs).some(d => 'get' in d) || 'timeoutMs' in descs) return options;
  return { ...options, timeoutMs: CALL_BUDGET_MS };
}
const OUTSIDE = fileURLToPath(new URL('../package.json', import.meta.url));   // 目标模块目录之外

for (const mode of ['worker', 'process']) {
  test(`${mode}：正常调用（同步 / 异步 / default 导出）`, async () => {
    assert.equal(await callIsolated(TARGET, 'add', [1, 2], { mode }), 3);
    assert.equal(await callIsolated(TARGET, 'later', ['x'], { mode }), 'x');
    assert.equal(await callIsolated(TARGET, undefined, ['c'], { mode }), 'hello c');
  });

  test(`${mode} ★ 同步死循环被超时真正打断（callWithTimeout 做不到）`, async () => {
    const started = Date.now();
    await assert.rejects(callIsolated(TARGET, 'spin', [], { mode, timeoutMs: 300, pluginId: 'hog' }), hasCode('call_timeout', /hog/));
    assert.ok(Date.now() - started < 5000, '超时后必须及时返回，宿主事件循环没被占住');
  });

  test(`${mode}：插件抛错 ⇒ isolated_call_failed，原错误名 / code 进报文`, async () => {
    await assert.rejects(callIsolated(TARGET, 'boom', [], { mode }), hasCode('isolated_call_failed', /boom.*plugin_boom|plugin_boom.*boom/));
    await assert.rejects(callIsolated(TARGET, 'notAFunction', [], { mode }), hasCode('isolated_call_failed', /not a function/));
    await assert.rejects(callIsolated(TARGET, 'giveFunction', [], { mode }), hasCode('isolated_call_failed', /result_not_cloneable|DataClone/));
  });

  test(`${mode} ★ 隔离内代码发的【无 nonce 伪消息】不得顶掉真实返回值（回包按 nonce 关联）`, async () => {
    // 被隔离代码与 runner 同处一个 worker / 进程，能自行 postMessage / process.send。
    // 修复前：父侧把「第一条消息」当结果 ⇒ 这里会拿到 'FORGED'。
    // ★ 判据的边界（据实）：本夹具发的是**不带 nonce** 的伪消息。父侧只认带对 nonce 的回包 ⇒ 挡的是「意外串扰」。
    //   worker 档里被隔离代码**读得到 `workerData.nonce`** ⇒ 蓄意伪造（读 nonce 再回带）挡不住 ——
    //   隔离档是**故障隔离**、非安全沙箱（见 isolation.mjs 文件头口径）。
    assert.equal(await callIsolated(TARGET, 'forgeResult', [], { mode }), 'REAL',
      '被隔离代码 postMessage 一条无 nonce 伪结果 ⇒ 父侧必须仍拿到真实返回值');
  });
}

// ─────────── `err.cause.code`：第二码域（隔离端自产码）的契约 ───────────
// 外层 `code` 管归属（`isolated_call_failed`），`cause` 里的 `code` 管语义。
// ★ 本表【不完备】：插件抛出的 code 由隔离端原样透传、结构上不可枚举 ⇒ 只钉「自产的这两个」。

test('★ 隔离端自产码表定稿（增删改 = 破坏性变更，同 ErrorCode 口径）', () => {
  assert.ok(Object.isFrozen(IsolationCode));
  assert.deepEqual(Object.values(IsolationCode).sort(), ['not_a_function', 'result_not_cloneable']);
  for (const [k, v] of Object.entries(IsolationCode)) assert.equal(k, v.toUpperCase());
});

for (const mode of ['worker', 'process']) {
  test(`${mode} ★ 真实产出与码表一致；插件自报码【不进】表（第二码域开放的判别性证据）`, async () => {
    const fail = (fn, args) => callIsolated(TARGET, fn, args, { mode }).then(() => null, e => e);

    const notFn = await fail('notAFunction', []);
    assert.equal(notFn.cause.code, IsolationCode.NOT_A_FUNCTION, '★ 隔离端自产码必须与表逐字一致');

    const badClone = await fail('giveFunction', []);
    assert.equal(badClone.cause.code, IsolationCode.RESULT_NOT_CLONEABLE, '★ 隔离端自产码必须与表逐字一致');

    const boom = await fail('boom', []);
    assert.equal(boom.cause.code, 'plugin_boom', '★ 插件自报码必须原样带回（信息不得被信封吞掉）');
    assert.equal(Object.values(IsolationCode).includes(boom.cause.code), false,
      '★ 插件自报码不得出现在表里 —— 这正是「本表不完备」的判别性证据');
  });
}

test('★ isolation-runner 不得写裸 code 字面量：自产码一律走 IsolationCode（新增码必须入表）', () => {
  const src = fs.readFileSync(new URL('../src/isolation-runner.mjs', import.meta.url), 'utf8');
  const bare = [...src.matchAll(/code:\s*'([^']*)'/g)].map(m => m[1]);
  assert.deepEqual(bare, [], '\n隔离端自产码必须是 IsolationCode.X（否则新增的码进不了契约、也没门禁保护）：\n' + bare.join('\n'));
  // ★ 非恒真：扫描必须确实看到了 code: 字段，否则「全绿」只是空扫
  assert.ok(/code:\s*IsolationCode\./.test(src), '隔离端一条 IsolationCode 都没用上 —— 扫描或接线疑似失效');
});

test('★ process：默认禁读目标模块目录之外的文件；显式 allowFsRead 后放行', async () => {
  await assert.rejects(callIsolated(TARGET, 'readFile', [OUTSIDE], { mode: 'process' }), hasCode('isolated_call_failed', /ERR_ACCESS_DENIED/));
  const n = await callIsolated(TARGET, 'readFile', [OUTSIDE], { mode: 'process', allowFsRead: [path.dirname(OUTSIDE)] });
  assert.ok(n > 0);
});

test('worker 档不限制文件系统（它只管故障隔离，文档如实写明）', async () => {
  assert.ok(await callIsolated(TARGET, 'readFile', [OUTSIDE], { mode: 'worker' }) > 0);
});

test('入参校验在起隔离环境之前（fail-loud，零副作用）', async () => {
  await assert.rejects(callIsolated('./relative.mjs', 'add'), hasCode('invalid_argument'));
  await assert.rejects(callIsolated(TARGET, 'add', 'nope'), hasCode('invalid_argument'));
  await assert.rejects(callIsolated(TARGET, 'add', [], { mode: 'vm' }), hasCode('invalid_argument'));
  await assert.rejects(callIsolated(TARGET, 'add', [], { timeoutMs: Infinity }), hasCode('invalid_timeout'));
  await assert.rejects(callIsolated(TARGET, 'add', [() => 1]), hasCode('invalid_argument', /cloneable/));
  await assert.rejects(callIsolated(TARGET, 'add', [], { mode: 'process', allowFsRead: ['rel'] }), hasCode('invalid_argument'));
});

// ── process 档此前走 fork 默认的 JSON 序列化 —— 与 worker 档语义不一致 ──
test('★ worker / process 同一传值语义（结构化克隆）：Map / TypedArray / Date / BigInt / undefined 原样到达', async () => {
  const args = [new Map([[1, 2]]), new Uint8Array(3), new Date(0), 10n, undefined];
  const expected = ['[object Map]:1', '[object Uint8Array]', '[object Date]', '[object BigInt]', '[object Undefined]'];
  for (const mode of ['worker', 'process']) {
    assert.deepEqual(await callIsolated(TARGET, 'kinds', args, { mode }), expected, mode);
  }
});

test('★ 同时存活的隔离环境 ≤ CPU 核数：超出排队，全部完成，排队不吃超时预算', async () => {
  const { availableParallelism } = await import('node:os');
  const n = availableParallelism() * 4;
  const t0 = Date.now();
  // 4 批 × 400ms、超时 1000ms：若排队时间也算进超时，后几批必然 call_timeout
  const results = await Promise.all(Array.from({ length: n }, () => callIsolated(TARGET, 'sleep', [400], { timeoutMs: 1000 })));
  assert.equal(results.length, n);
  assert.ok(results.every(v => v === 400));
  assert.ok(Date.now() - t0 >= 4 * 400, '4 倍核数的任务至少分 4 批 ⇒ 总耗时不可能只有一批的时间');
});

// ── 大数据：worker 档零拷贝 ──
test('★ worker：transfer 把 ArrayBuffer 移交过去（零拷贝，调用方那块被清空）', async () => {
  const buf = new Uint8Array(1024).buffer;
  assert.equal(await callIsolated(TARGET, 'byteLen', [buf], { transfer: [buf] }), 1024);
  assert.equal(buf.byteLength, 0, '移交后本地不再持有这块内存');
  const kept = new Uint8Array(16).buffer;
  assert.equal(await callIsolated(TARGET, 'byteLen', [kept]), 16);
  assert.equal(kept.byteLength, 16, '不传 transfer ⇒ 照常复制，本地不受影响');
});

test('★ worker：返回值里的二进制原样取回（自动移交，内容正确）', async () => {
  const u8 = await callIsolated(TARGET, 'makeBytes', [8]);
  assert.ok(u8 instanceof Uint8Array);
  assert.deepEqual([...u8], [7, 7, 7, 7, 7, 7, 7, 7]);
  const obj = await callIsolated(TARGET, 'makeBytesObj', [4]);
  assert.equal(obj.label, 'x');
  assert.deepEqual([...obj.data], [9, 9, 9, 9]);
});

test('transfer 参数校验：非 ArrayBuffer / process 档 ⇒ invalid_argument', async () => {
  await assert.rejects(callIsolated(TARGET, 'byteLen', [1], { transfer: [new Uint8Array(1)] }), hasCode('invalid_argument', /ArrayBuffer/));
  const b = new ArrayBuffer(1);
  await assert.rejects(callIsolated(TARGET, 'byteLen', [b], { mode: 'process', transfer: [b] }), hasCode('invalid_argument', /worker/));
  assert.equal(b.byteLength, 1, '被拒的调用不得移交走调用方的内存');
});

test('★★ transfer 项必须在 args 里可达 ⇒ 否则带码拒绝（不在 args 里的 buffer 会被静默 detach 成数据丢失）', async () => {
  // 复现的坑（改前）：transfer 传一个不在 args 里的 buffer ⇒ Node 照样 detach 它 ——
  //   宿主侧 byteLength 静默变 0、worker 从未收到、**零报错**。⇒ 现在必须带码拒绝。
  const stray = new ArrayBuffer(64);
  await assert.rejects(callIsolated(TARGET, 'byteLen', [new ArrayBuffer(8)], { transfer: [stray] }),
    hasCode('invalid_argument', /appear in args/));
  assert.equal(stray.byteLength, 64, '被拒的调用不得动那块越界 buffer');

  // 正向对照（规矩 42）：可达的三种形态都照常移交（不误伤）
  const direct = new ArrayBuffer(32);
  assert.equal(await callIsolated(TARGET, 'byteLen', [direct], { transfer: [direct] }), 32);
  assert.equal(direct.byteLength, 0, '直接作 args[0] ⇒ 照常移交');

  const viaView = new ArrayBuffer(24);
  await callIsolated(TARGET, 'kinds', [new Uint8Array(viaView)], { transfer: [viaView] });
  assert.equal(viaView.byteLength, 0, '作为 TypedArray 的 .buffer 可达 ⇒ 照常移交');

  const nested = new ArrayBuffer(16);
  await callIsolated(TARGET, 'kinds', [{ inner: nested }], { transfer: [nested] });
  assert.equal(nested.byteLength, 0, '嵌在对象里可达 ⇒ 照常移交');
});

test('不可克隆的参数（process 档）⇒ invalid_argument，且不留挂起的子进程', async () => {
  await assert.rejects(callIsolated(TARGET, 'add', [() => 1], { mode: 'process' }), hasCode('invalid_argument', /cloneable/));
});

test('transferables：取顶层与一层成员里的 ArrayBuffer（去重），跳过共享内存与更深层', async () => {
  const { transferables } = await import('../src/transferables.mjs');
  const a = new ArrayBuffer(1), b = new Uint8Array(2), c = new Uint8Array(3);
  const shared = new Uint8Array(new SharedArrayBuffer(4));
  assert.deepEqual(transferables(a), [a]);
  assert.deepEqual(transferables(b), [b.buffer]);
  assert.deepEqual(transferables([a, b, a]), [a, b.buffer], '数组成员 + 去重');
  assert.deepEqual(transferables({ x: c, y: 1, s: shared }), [c.buffer], '普通对象成员；SharedArrayBuffer 不可移交');
  assert.deepEqual(transferables({ deep: { c } }), [], '只看一层：更深的照常复制');
  assert.deepEqual(transferables(null), []);
  assert.deepEqual(transferables('s'), []);
});

// ── 多 agent 同时灌大数据：排队 / 在途字节 / 单环境内存 三道闸 ──
async function withLimits(next, fn) {
  const { configureIsolation } = await import('../src/isolation.mjs');
  const before = configureIsolation();
  configureIsolation(next);
  try { return await fn(); } finally { configureIsolation(before); }
}

test('★ 排队满 ⇒ 立即 isolation_busy（不无限堆积）；已接收的照常完成', async () => {
  await withLimits({ maxConcurrent: 1, maxQueued: 1 }, async () => {
    const running = callIsolated(TARGET, 'sleep', [200]);
    const queued = callIsolated(TARGET, 'sleep', [10]);
    await assert.rejects(callIsolated(TARGET, 'add', [1, 2], { pluginId: 'agent-3' }), hasCode('isolation_busy', /queued/));
    assert.deepEqual(await Promise.all([running, queued]), [200, 10]);
    assert.equal(await callIsolated(TARGET, 'add', [1, 2]), 3, '腾出位置后可重试成功');
  });
});

test('★ 在途字节超限 ⇒ isolation_busy；单个超大调用在空闲时仍放行；结束后额度归还', async () => {
  await withLimits({ maxPendingBytes: 1000 }, async () => {
    const big = callIsolated(TARGET, 'byteLen', [new ArrayBuffer(4000)]);   // 独占：大于上限也放行
    await assert.rejects(callIsolated(TARGET, 'byteLen', [new ArrayBuffer(10)]), hasCode('isolation_busy', /maxPendingBytes/));
    assert.equal(await big, 4000);
    assert.equal(await callIsolated(TARGET, 'byteLen', [new ArrayBuffer(10)]), 10, '额度已归还');
  });
});

test('被拒 / 出错的调用都归还名额与额度（不泄漏）', async () => {
  await withLimits({ maxConcurrent: 1, maxQueued: 0, maxPendingBytes: 100 }, async () => {
    await assert.rejects(callIsolated(TARGET, 'boom', [new ArrayBuffer(50)]), hasCode('isolated_call_failed'));
    await assert.rejects(callIsolated(TARGET, 'add', [() => 1]), hasCode('invalid_argument'));
    await assert.rejects(callIsolated(TARGET, 'spin', [], { timeoutMs: 100 }), hasCode('call_timeout'));
    assert.equal(await callIsolated(TARGET, 'byteLen', [new ArrayBuffer(90)]), 90, '名额 1 / 排队 0 / 额度 100 仍完整可用');
  });
});

test('configureIsolation：只读 / 局部修改 / 校验；调大并发立刻放行排队中的调用', async () => {
  const { configureIsolation } = await import('../src/isolation.mjs');
  const now = configureIsolation();
  assert.ok(Object.isFrozen(now) && now.maxConcurrent >= 1 && now.maxQueued >= 0 && now.maxPendingBytes >= 1);
  for (const bad of [null, [], 1, { maxConcurrent: 0 }, { maxQueued: -1 }, { maxPendingBytes: 1.5 }, { nope: 1 }]) {
    assert.throws(() => configureIsolation(bad), hasCode('invalid_argument'));
  }
  assert.deepEqual(configureIsolation(), now, '校验失败不改任何值');
  await withLimits({ maxConcurrent: 1 }, async () => {
    // ★★ 判据【不看墙钟】—— 此前是 `Date.now() - t0 < 550`（违反本仓规矩 79：跨环境的墙钟阈值不是判据）。
    //   改成**同机相对顺序**：`a` 睡 500、`b` 睡 100 ⇒ 若 b 真被放行并与 a 并发，b 会**先于 a 完成**；
    //   若 b 只是排队等 a（并发闸没被调大生效），b 会**后于 a 完成**。⇒ 断言「b 结算时 a 尚未结算」。
    let aDone = false;
    const a = callIsolated(TARGET, 'sleep', [500]).then(() => { aDone = true; });
    const b = callIsolated(TARGET, 'sleep', [100]);
    await new Promise(r => setTimeout(r, 50));
    configureIsolation({ maxConcurrent: 2 });
    await b;
    assert.equal(aDone, false, 'b 被放行后与 a 并发（b 先完成）—— 不必等 a 跑完');
    await a;
  });
});

for (const mode of ['worker', 'process']) {
  test(`★ ${mode}：堆超 maxMemoryMb ⇒ 只终止该环境，isolated_call_failed，宿主无恙`, async () => {
    // ★★ 判据【不看墙钟】。此前这里写的是 `Date.now() - t0 < 3000` —— 它把「runner 慢」判成了
    //   「内存闸失效」。实测：本机 266ms、CI windows/Node 24 是 527ms、
    //   ubuntu 是 1.8–2.2s、windows/Node 26 是 **4481ms**（唯一变红的那格）；而本机「没有闸」
    //   也只要 8637ms ⇒ 阈值 3000 落在分布中间，**任何绝对墙钟阈值都不可能同时适配**：
    //   CI 上「有闸」的 4.5s 已经越过本机「无闸」8.6s 所能划出的判别区间的下半。
    //   ⇒ 改用【有界】分配器 `heapFill`：它会不会死，只取决于上限装不装得下，与机器快慢无关。
    const N = 2_000_000;   // ≈ 64–128 MB 的 JS 对象；标定见 fixtures/isolated/targets.mjs

    // ① 【接线】上限装不下 ⇒ 必死。
    //   ★ 这条才是真正的门禁：若 `maxMemoryMb` 没接线（子进程走默认堆 ≈4GB），N 个对象装得下
    //     ⇒ 这里会【成功】⇒ 本用例变红。且判定不依赖任何计时。
    await assert.rejects(
      callIsolated(TARGET, 'heapFill', [N], { mode, maxMemoryMb: 32, timeoutMs: 20000 }),
      hasCode('isolated_call_failed'),
      `上限 32MB 装不下 ${N} 个对象 ⇒ 必须报 isolated_call_failed`);

    // ② 【正向对照】（规矩 42）：同一段代码、同一批对象，上限给足 ⇒ 必须【成功】。
    //   没有这条，① 可能只是因为 `heapFill` 自己总抛错 —— 那样它恒真，什么也证明不了。
    assert.equal(await callIsolated(TARGET, 'heapFill', [N], { mode, maxMemoryMb: 256, timeoutMs: 20000 }), N,
      `上限 256MB 装得下 ${N} 个对象 ⇒ 必须正常返回`);

    // ③ 【无界分配】`heapHog` 永远撞上限 ⇒ 同样必须报 isolated_call_failed，而不是拖到 call_timeout。
    //   ⚠️ 如实说明：这条的判别力**弱于** ① —— 摘掉接线它也会死（只是慢），本机实测无闸 8637ms
    //      仍在 20s 预算内 ⇒ **它拦不住「接线被摘掉」这个变异体**，别把它当接线门禁用。
    await assert.rejects(callIsolated(TARGET, 'heapHog', [], { mode, maxMemoryMb: 32, timeoutMs: 20000 }),
      hasCode('isolated_call_failed'));

    // ④ 宿主无恙：被闸掉的环境收干净之后，同 mode 的调用照常。
    assert.equal(await callIsolated(TARGET, 'add', [1, 2], { mode }), 3);
  });
}

test('maxMemoryMb 校验', async () => {
  for (const bad of [0, 15, 1.5, '64', Infinity]) {
    await assert.rejects(callIsolated(TARGET, 'add', [1, 2], { maxMemoryMb: bad }), hasCode('invalid_argument', /maxMemoryMb/));
  }
});

test('payloadBytes：二进制按整个底层 buffer 计且去重；字符串按长度；大容器有界', async () => {
  const { payloadBytes, PAYLOAD_SCAN_NODES } = await import('../src/payload.mjs');
  const buf = new ArrayBuffer(1000);
  assert.equal(payloadBytes([new Uint8Array(buf, 0, 10)]), 1000, '视图克隆时复制整块 buffer');
  assert.equal(payloadBytes([buf, new Uint8Array(buf), buf]), 1000, '同一块只计一次');
  assert.equal(payloadBytes(['abcd', 1, null]), 4 + 8 + 8, '容器本身不计，标量各 8');
  assert.equal(payloadBytes({ m: new Map([['k', new ArrayBuffer(5)]]), s: new Set(['xy']) }), 1 + 1 + 1 + 5 + 2);
  const cyc = { a: 'z' }; cyc.self = cyc;
  assert.equal(payloadBytes(cyc), 1 + 1 + 4, '环只走一次（含对象键名长度）');
  const t0 = Date.now();
  assert.ok(payloadBytes(new Array(2_000_000).fill(1)) <= PAYLOAD_SCAN_NODES * 8 + 8);
  assert.ok(Date.now() - t0 < 500, '100 万级容器不逐项展开');
  let visited = 0;
  const huge = new Array(1_000_000).fill(0);
  huge[Symbol.iterator] = function* () { for (let i = 0; i < this.length; i++) { visited += 1; yield 0; } };
  payloadBytes([huge]);
  assert.ok(visited <= PAYLOAD_SCAN_NODES + 1, `最多展开 PAYLOAD_SCAN_NODES 项，实际 ${visited}`);
  const hostile = new Proxy({}, { ownKeys() { throw new Error('x'); } });
  assert.equal(typeof payloadBytes([hostile]), 'number', '怪对象不抛');
});

// ── 隔离端抛出的「怪值」不得打崩宿主 ──
for (const mode of ['worker', 'process']) {
  test(`★ ${mode}：目标函数抛 undefined / null / symbol / 数字 / message / name / code 抛错的对象 ⇒ isolated_call_failed`, async () => {
    for (const kind of ['undefined', 'null', 'symbol', 'number', 'badMessage', 'badName', 'badCode']) {
      // 必须是隔离端【正常回报】的失败（call failed），不是隔离端在整理错误时自己崩了（crashed / exited）
      await assert.rejects(callIsolated(TARGET, 'throwValue', [kind], { mode }), hasCode('isolated_call_failed', /isolated call failed/), `${mode} ${kind}`);
    }
  });
}

test('★ worker：异步里未捕获地抛 undefined / null / symbol / 数字 ⇒ isolated_call_failed（此前 undefined / null 让宿主进程崩溃）', async () => {
  for (const kind of ['undefined', 'null', 'symbol', 'number']) {
    await assert.rejects(callIsolated(TARGET, 'throwLater', [kind]), hasCode('isolated_call_failed', /crashed/), kind);
  }
});

test('★ 选项 / pluginId / 模块 URL 的怪值 ⇒ 入口处带码拒绝（此前或漏裸错误，或在回调里打崩宿主）', async () => {
  await assert.rejects(callIsolated(TARGET, 'add', [], { get mode() { throw new Error('g'); } }), hasCode('invalid_argument', /options/));
  await assert.rejects(callIsolated(TARGET, 'boom', [], { pluginId: { toString() { throw new Error('ts'); } } }), hasCode('invalid_argument', /pluginId/));
  // ★ 判据：`process` 档下，一个【不是可用本地路径】的 file: URL ⇒ 入口带码拒绝（/local file/）。
  //   此前整条断言套在 `if (process.platform === 'win32')` 里 ⇒ POSIX CI 上**静默不执行**。
  //   改为按平台取【各自**真的**非法】的输入 —— 两平台都真的跑这条断言（不是 skip）：
  //   Windows：无盘符 URL 不是合法本地路径；POSIX：带主机名 URL 的 host 必须为空或 localhost。
  const notLocal = process.platform === 'win32' ? 'file:///no-drive/x.mjs' : 'file://host/x.mjs';
  await assert.rejects(callIsolated(notLocal, 'default', [], { mode: 'process' }), hasCode('invalid_argument', /local file/));
});

// ★ 兜底定位：隔离端的原始栈跨线程 / 进程带回，报文附插件位置
for (const mode of ['worker', 'process']) {
  test(`${mode}：插件抛错 ⇒ 报文带插件文件行号，cause 保留语义码与隔离端原始栈`, async () => {
    const err = await callIsolated(TARGET, 'boom', [], { mode }).then(() => null, e => e);
    assert.equal(err?.code, 'isolated_call_failed');
    assert.match(err.message, /\(at file:.*targets\.mjs:6:\d+\)$/);
    assert.match(err.cause.stack, /targets\.mjs:6/);
    // ★★ 与 action 路径【同一口径】：底层语义码必须在 cause 里原样保留，不得被信封吞掉。
    //   这条此前只钉在进程内那条路径（action / service 的信封）上，隔离路径**漏了** ——
    //   而隔离路径恰恰是唯一跨边界的：`code` 能活着回来，靠的正是隔离端把它抽成普通对象
    //   （真 Error 过 structuredClone 会丢自定义属性）。所以这一行是「DTO 形态」的判别性证据。
    assert.equal(err.cause.code, 'plugin_boom', '★ 底层语义码必须在 cause 里原样保留（与 action 路径同一口径）');
    assert.equal(err.cause.name, 'Error');
    assert.equal(err.cause.message, 'boom');
    const notFn = await callIsolated(TARGET, 'notAFunction', [], { mode }).then(() => null, e => e);
    assert.equal(notFn.cause.stack, null);
    assert.equal(notFn.cause.code, 'not_a_function', '★ 隔离端自产的码同样要带回来');
    assert.doesNotMatch(notFn.message, /\(at /);
  });
}

// ── ★ 取消：capability 句柄，两阶段各一条判别性用例 ──
//
// ★ 为什么形态是 `{ promise, cancel }` 而不是 `options.signal`：
//   `AbortSignal` **不可结构化克隆** ⇒ 过不了 worker / process 边界。
//   而 `callIsolated` 本身就是那条边界。业界口径（跨线程取消）一致：
//   队列阶段直接摘除，运行阶段由宿主收掉环境 —— 两者都是**宿主侧**的动作，
//   所以判据必须是一个**宿主侧的能力**（闭包），不是一个跨不过去的信号对象。

test('★ 取消·排队阶段：从队列摘除，一格 CPU 都没花；名额照常归还', async () => {
  await withLimits({ maxConcurrent: 1, maxQueued: 8 }, async () => {
    // a 占住唯一的并发槽（睡 300ms）；b 排队；c 排队后立刻取消。
    const a = callIsolated(TARGET, 'sleep', [300]);
    const b = callIsolated(TARGET, 'sleep', [10]);
    const c = startIsolated(TARGET, 'add', [1, 2], { pluginId: 'queued-victim' });
    // ★ 取消必须发生在 b 也还在排队时（否则 c 可能已经拿到槽）
    assert.equal(c.cancel('caller changed its mind'), true, '排队中的句柄必须可取消');
    await assert.rejects(c.promise, hasCode('call_cancelled', /queued-victim.*cancelled/));
    // ★ 判别性：c 是 add，若它真跑过会返回 3；这里必须**没有**返回值
    assert.deepEqual(await Promise.all([a, b]), [300, 10], '取消一个排队项不得影响其他项');
    // ★ 名额没泄漏：并发 1 的情况下还能正常跑
    assert.equal(await callIsolated(TARGET, 'add', [1, 2]), 3);
  });
});

test('★ 取消·运行阶段：真的终止隔离环境（不是只不等待）', async () => {
  // ★ 用 spin（同步死循环）—— 它**没有协作点**，任何「通知式取消」都拦不住它。
  //   只有宿主侧终止环境才可能让它不再占 CPU。这条正是判别「终止式 vs 协作式」的用例。
  const op = startIsolated(TARGET, 'spin', [], { timeoutMs: 30000, pluginId: 'runner' });
  // 给它一点时间真的跑起来（spawn 之后才可能终止）
  await new Promise(r => setTimeout(r, 150));
  assert.equal(op.cancel('stop it'), true, '运行中的句柄必须可取消');
  await assert.rejects(op.promise, hasCode('call_cancelled', /runner.*cancelled/));
  // ★ 判别性：宿主事件循环没被占住（spin 若还在跑，这一行会卡住）
  assert.equal(await callIsolated(TARGET, 'add', [1, 2]), 3, '取消后环境必须真的收掉，名额已归还');
});

test('★ 取消的边界：已结束的调用返回 false；重复取消幂等', async () => {
  const done = startIsolated(TARGET, 'add', [1, 2]);
  assert.equal(await done.promise, 3);
  assert.equal(done.cancel(), false, '已完成 ⇒ false（不是"假装取消了"）');

  const op = startIsolated(TARGET, 'sleep', [200]);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(op.cancel(), true);
  assert.equal(op.cancel(), false, '重复取消 ⇒ false（幂等，不抛）');
  await assert.rejects(op.promise, hasCode('call_cancelled'));
});

test('★ 取消与超时是【两个码】（混成一个码，消费方分不清谁喊的停）', async () => {
  const timedOut = await callIsolated(TARGET, 'spin', [], { timeoutMs: 100 }).then(() => null, e => e);
  assert.equal(timedOut.code, 'call_timeout');

  const op = startIsolated(TARGET, 'spin', [], { timeoutMs: 30000 });
  await new Promise(r => setTimeout(r, 120));
  op.cancel();
  const cancelled = await op.promise.then(() => null, e => e);
  assert.equal(cancelled.code, 'call_cancelled');
  assert.notEqual(cancelled.code, timedOut.code);
});

test('★ 两个入口并存：callIsolated 保持纯 Promise，startIsolated 给句柄（零破坏）', async () => {
  // ★ 为什么不是一个入口：`async function` 的返回值必然被包成新 Promise，
  //   挂在上面的 `cancel` 取不到（实测）。硬塞会得到一个「有时能取消」的 API，比没有更糟。
  assert.equal(await callIsolated(TARGET, 'add', [20, 22]), 42, '旧入口语义逐字不变');

  // ★ 同步抛的入口校验仍必须是【拒绝的 Promise】，不是同步异常 ——
  //   否则 `.catch()` 接不住（`await` 接得住，但那是两种不同的调用方写法）。
  const rejected = callIsolated(TARGET, 'add', [], { mode: 'nope' });
  assert.ok(rejected instanceof Promise, '必须返回 Promise');
  assert.equal(typeof rejected.catch, 'function');
  await assert.rejects(rejected, hasCode('invalid_argument'));

  const op = startIsolated(TARGET, 'add', [1, 1]);
  assert.equal(typeof op.cancel, 'function');
  assert.equal(typeof op.promise.then, 'function');
  assert.equal(await op.promise, 2);
  assert.deepEqual(Object.keys(op).sort(), ['cancel', 'promise']);
});
