// ★★ 类型层的判别性夹具 —— **只用于 `tsc`**，运行期不会被 import。
//
// 守的是：`getDiagnostics().plugins[].unresolvedDependencies[].reason` 声明为
// `UnresolvedReason` 的四值联合，而不是宽类型 `string`。
// 运行时取值一直只有这四个；投影或宿主的注解里只要有一处手写成 `reason: string`，
// 消费方看到的类型就退回 `string`，而运行时一个字节都不变 ⇒ 只有类型层的判据拦得住。
//
// ⇒ 两个方向都判：
//   · 退回宽类型 ⇒「赋给联合」那行报错，`@ts-expect-error` 那行因为没有错误而报 TS2578；
//   · 收得过窄（漏掉某个取值）⇒ 与那个取值的比较报「没有重叠」。
//
// ⚠️ 由 `diagnostics-reason-type.test.mjs` 跑 `tsc -p tsconfig.tests.json` 纳入检查。

import { UnresolvedReason } from '../../src/index.mjs';

/** @typedef {(typeof UnresolvedReason)[keyof typeof UnresolvedReason]} ReasonUnion */

/**
 * @param {import('../../src/host.mjs').CordiumHost} host
 */
export function probeDiagnosticsReason(host) {
  const reason = host.getDiagnostics().plugins[0].unresolvedDependencies[0].reason;

  // ── 正向：必须能赋给四值联合（宽类型 `string` 在这里报错）──
  /** @type {ReasonUnion} */ const narrowed = reason;

  // ── 正向：四个取值都必须可比较（漏掉任何一个都会报「没有重叠」）──
  const known = [
    reason === UnresolvedReason.MISSING,
    reason === UnresolvedReason.VERSION_MISMATCH,
    reason === UnresolvedReason.CYCLE,
    reason === UnresolvedReason.NOT_RUNNING
  ];

  // ── 反向：取值域之外的字面量必须报「没有重叠」──
  // @ts-expect-error 'bogus' 不在 UnresolvedReason 里
  const unknown = reason === 'bogus';

  return { narrowed, known, unknown };
}

export const __probe = probeDiagnosticsReason;
