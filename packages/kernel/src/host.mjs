/**
 * @file packages/kernel/src/host.mjs
 * @description 通用微内核宿主运行时 (CordiumHost) - 零业务逻辑
 *
 * 类内按「// ════ 区块名 ════」分段（按职责，不按公开 / 私有）。已抽出的独立职责：
 * action-registry / ui-registry / scope-tree / service-handle / host-util /
 * dependency-graph / service-resolution / diagnostics-projection（见各文件头）。
 *
 * ── 导航（区块 → 方法，与源码顺序一致；搜区块名即可跳过去）──────────────
 * 由 `host-notes.test.mjs` 对照源码校验：区块或方法增删、挪动而这里没跟上 ⇒ 红。
 *   · 内部状态与只读属性 — hostVersion booted maxLogSize maxErrorLogSize maxManifestDiagnostics
 *       defaultActionTimeoutMs lifecycleTimeoutMs maxInFlightActions events
 *   · 构造 — constructor
 *   · 审计日志 / manifest 诊断 — log #enqueueLog #drainLogQueue #deliverLog #logSinkFailed #logFailure
 *       recordManifestDiagnostic
 *   · 宿主声明：服务契约 / 权限词表 — declareServiceContract declarePermissions declareUIContributionTypes
 *       #assertPermissionDeclared declareServiceContracts
 *   · 插件表：注册 / 拓扑 — registerPlugin #snapshotAuthority #assertNoNewCycle #nextRoundStart #swapPlugin
 *       replacePlugin #resolveTopologicalOrder #unresolvedDependencies #dependencyGraph
 *   · 生命周期：boot / 激活 / 停用 / 移除 — #hasReadyDependency #activateReadyDependencies boot #setBooted
 *       #serializeLifecycle #queuedLifecycleHint activatePlugin #assertDependenciesActive #dependentsOf
 *       #stopDependents #resumeCascaded #activatePluginNow deactivatePlugin #deactivatePluginNow unregisterPlugin
 *   · 插件 ctx（插件能拿到的全部能力都从这里出） — #buildPluginCtx
 *   · 服务：提供 / 撤销 — #registerService #unregisterService #releaseRegistration
 *   · 服务：取用 / 解析 / 鉴权 — getService #getService getInternalService #resolveProvider #assertServiceAccess
 *   · 通知：订阅 / 服务变更 — #subscribeForPlugin #watchPluginStateForPlugin #setState #announcePresence
 *       #touchRegistry #watchServiceForPlugin
 *   · 动作 / UI 贡献（委托 ActionRegistry / UIRegistry） — #registerAction dispatchAction dispatchActionAsHost
 *       #activateAllReady #registerUIContribution #unregisterUIContribution getUIContributions
 *   · 诊断快照 — watchRegistry getPluginState getDiagnostics
 *
 * 篇幅较长的内部说明（设计理由、踩过的坑、实测记录）在同目录的 `host.notes.md`，
 * 源码原处留首句和 `详见 host.notes.md §N`；公开 API 的 JSDoc 与 typedef 仍在本文件（它们会进 `.d.mts`）。
 */

import {
  LifecycleState, ServiceAccess, validateManifest, diffManifestFields, PLUGIN_ID_PATTERN, HOST_CALLER,
  // ★ 服务契约的「白名单重建丢字段」判定 —— 与 manifest 共用同一条知识
  diffServiceContractFields,
  // ★ access 成员校验（拼错值 ⇒ 静默 fail-open，必须挡在写表之前）
  SERVICE_ACCESS_VALUES, isValidServiceAccess,
  // ★ log 级别成员校验（同款坑：拼错的 error 级不进 recentErrors、不带栈、零报错）
  LOG_LEVEL_VALUES, isValidLogLevel,
  // ★ 激活时机（按需激活：boot 跳过 lazy 插件，置 ready 等触发）
  ActivationPolicy,
  // ★ 诊断快照的稳定性契约 —— schemaVersion 由它带出（唯一真相源，不另写一份字面量）
  DIAGNOSTICS_CONTRACT
} from './types.mjs';
import { CordiumError, ErrorCode } from './errors.mjs';
import { EffectScope } from './scope.mjs';
import { MessageChannel, DispatchMode } from './channel.mjs';
import { UIRegistry } from './ui-registry.mjs';
import { ActionRegistry } from './action-registry.mjs';
// ★ satisfiesSemVer 已抽到零依赖的【中立模块】——
//   原先是本地定义，导致插件层反向 import 本文件（1600+ 行）只为拿这一个纯函数。
//   现在内核与插件【都依赖 semver.mjs】，依赖方向回到稳定侧（SDP）。
import { satisfiesSemVer, isValidSemVer } from './semver.mjs';
import {
  dependencyGraph, unresolvedDependencies, resolveTopologicalOrder,
  assertDependenciesActive, dependentsOf, hasReadyDependency, hasCycleWithReplacement
} from './dependency-graph.mjs';
import { resolveProvider, assertCallerAndInternalAccess, assertServiceAccess } from './service-resolution.mjs';
import { formatFailure } from './failure-report.mjs';
import { pluginSnapshot, pluginStateSnapshot, serviceSnapshot, freshCounters } from './diagnostics-projection.mjs';
// ★ 不读宿主状态的模块级函数已搬出（原样，零行为变化）
import {
  freezeManifestForPlugin, snapshotDetails, copyLogEntry, MAX_TIMER_MS, describeValue, describeError, readOptions, runWithTimeout,
  // ★ 生命周期门禁单点实现（3 处登记口共用：registerAction / UI / registerService）
  assertScopeLive
} from './host-util.mjs';
import {
  optionalUnavailable, isTerminated, wrapServiceHandle, normalizeContractMethods, missingMethods,
  // ★ 存活态判定（一处定义、五处共用）与「已跑完 activate」判定
  //   —— 按需激活引入 `ready` 后二者必须分开，见各自注释
  isLiveState, hasRunActivate
} from './service-handle.mjs';

/**
 * 服务变更通知的事件名。
 * 详见 host.notes.md §1。
 */
const SERVICE_CHANGE = Symbol('cordium.service-change');

/**
 * 插件状态变更通知的事件名。**模块私有 symbol**，理由同 `SERVICE_CHANGE`：
 * 插件拿不到它 ⇒ 发不出伪造的「某插件已停用」，也订不到别人的状态流。
 */
const PLUGIN_STATE = Symbol('cordium.plugin-state');

/**
 * 「注册表变了」的轻信号（`host.watchRegistry`）。**模块私有 symbol**，理由同上：
 * 只有宿主能发；载荷只有 `{ revision }`，要内容自己去 `getDiagnostics()` 拉（list-watch）。
 */
const REGISTRY_CHANGE = Symbol('cordium.registry-change');

/**
 * 统一的「没有配置」值 —— 冻结的空对象，`registerPlugin` 路径下 activate 的第二参。
 * ★ 冻结：插件改它无效（与 `loadPlugins` 路径交付的 config 同一口径）；
 *   共享单例：它是只读的，不需要每个插件各造一份。
 */
const EMPTY_CONFIG = Object.freeze({});

/**
 * 插件 `activate(ctx, config)` 收到的**冻结上下文对象**。
 *
 * ★ 成员清单与运行时 `#buildPluginCtx` 返回的对象**逐项对应**（19 项），
 *   也与 `PLUGIN_GUIDE.md` §3 的三档清单一致：
 *   · 主干 8：pluginId / manifest / provideService / getService / registerAction /
 *     dispatchAction / on / log
 *   · 作用域 3：scope / scoped / privateScope
 *   · 通道与观察 8：once / emit / parallel / serial / waterfall / watchService /
 *     watchPluginState / registerUIContribution
 *   ⚠️ 运行时的唯一真相源仍是 `#buildPluginCtx` 的返回对象；本 typedef 是它的类型投影，
 *     改一处必须同步另一处。
 *
 * ★★ `manifest` 用 `FrozenPluginManifest`（深只读），不是可写的 `PluginManifest`：
 *   交出去的是 `freezeManifestForPlugin` 的深冻结副本。若声明成可写，插件写
 *   `ctx.manifest.provides.push('x')` 会**过类型检查、运行期抛 TypeError**
 *   （实测 `Cannot add property 0, object is not extensible`）—— 类型在骗人。
 *   ⚠️ 字段表由 `typedef-drift` 门禁比对：每个 `@property` 必须**独占一行且紧跟上一个**，
 *      中间插说明会把表截断（本条即为此挪到 typedef 之外）。
 *
 * @typedef {object} PluginContext
 * @property {string} pluginId
 * @property {import('./types.mjs').FrozenPluginManifest} manifest **深只读**的 manifest 副本
 * @property {import('./scope.mjs').EffectScope} scope 本次激活的资源作用域
 * @property {(name: string, impl: object) => void} provideService
 * @property {(name: string) => unknown} getService 服务句柄（成员由服务契约声明，内核无从预知 ⇒ 任意）
 * @property {(name: string, listener: (change: { name: string, providerId: string, scopeKey: string | symbol | null, action: string, epoch: number | null }) => void) => (() => boolean)} watchService 返回退订函数
 * @property {(listener: (change: { id: string, from: string | null, to: string | null, revision: number }) => void) => (() => boolean)} watchPluginState 返回退订函数；`revision` 与 `getDiagnostics().revision` 对账
 * @property {(label: string) => PluginContext} scoped
 * @property {() => PluginContext} privateScope
 * @property {(name: string, listener: (...args: any[]) => any, options?: object) => (() => boolean)} on 返回退订函数
 * @property {(name: string, listener: (...args: any[]) => any, options?: object) => (() => boolean)} once 返回退订函数
 * @property {(name: string, ...args: unknown[]) => void} emit
 * @property {(name: string, ...args: unknown[]) => Promise<unknown>} parallel
 * @property {(name: string, ...args: unknown[]) => Promise<unknown>} serial
 * @property {(name: string, ...args: unknown[]) => unknown} waterfall
 * @property {(name: string, options?: object) => void} registerAction
 * @property {(name: string, payload?: unknown) => Promise<unknown>} dispatchAction
 * @property {(contribution: object | string) => void} registerUIContribution
 * @property {(level: string, message: unknown, details?: unknown) => void} log
 */

/**
 * 装配层事件入口（`host.events`）—— 宿主**以自身身份**用的窄事件面。
 *
 * ── 为什么需要（这是「通道私有化」漏掉的一格）──────────────────────────
 *   `#channel` 私有化的目的是**不让插件绕过作用域隔离**（插件必须走 `ctx.on/emit`）。
 *   但装配层（外壳）**不是插件** —— 它没有 ctx，却合法地需要「以根作用域发布 / 订阅」：
 *   它要派发 agent 事件给插件观察，也要订阅这些事件来驱动 UI。
 *   私有化把这一格一并关掉了 ⇒ 装配层此前只能读一个**已不存在**的 `host.channel`
 *   （实测 `undefined`）⇒ 事件端口恒为 `null` ⇒ 整条事件机制在产线静默失效。
 *
 * ── 与 `ctx` 的关系 ──────────────────────────────────────────────
 *   等价于「**根作用域** ctx 的事件三件套」：`scopeLabel` 为 `null`（无标签）——
 *   发布按根作用域派发（`dispatchKey === undefined` ⇒ 无标签监听器收得到），
 *   订阅是无标签监听器（按放行表，任何派发键都收得到）。
 *   ★ 只给事件三件套，**不给** `provideService` / `registerAction` 等：那些宿主已有
 *     `getInternalService` / `dispatchActionAsHost`，无需在事件入口里重复
 *     （本仓口径：没有消费者的能力不预先建设）。
 *
 * ── 归属 ──────────────────────────────────────────────────────────
 *   订阅的监听器出错时 `owner` 记 `HOST_CALLER`（`'@host'`）—— 与 `dispatchActionAsHost`
 *   同一诚实口径，审计里认得出「这条是宿主自己干的」，而不是某个被借身份的插件。
 *
 * @typedef {object} HostEvents
 * @property {(name: string, ...args: unknown[]) => void} emit 以根作用域**广播**（不等回执）；单个监听器抛错不阻断其他，错误进审计。
 * @property {(name: string, ...args: unknown[]) => unknown} waterfall 中间件派发：`waterfall(name, ...args, fallback)`，最后一个参数是兜底函数。
 * @property {(name: string, listener: (...args: any[]) => any) => () => boolean} subscribe 订阅（无标签监听器），返回退订函数。★ 宿主没有 EffectScope ⇒ 调用方须自行保管退订。
 */

/** 超时类选项：不传 ⇒ 用默认；0 / 负数 = 不限；正数须 ≤ MAX_TIMER_MS（超出 Node 会改成 1ms ⇒ 立即超时） */
function assertTimeoutOption(label, value) {
  if (value !== undefined && (typeof value !== 'number' || Number.isNaN(value) || value > MAX_TIMER_MS)) {
    throw new CordiumError(ErrorCode.INVALID_OPTION,
      `${label} must be a number ≤ ${MAX_TIMER_MS} (0 or negative = unlimited), got ${describeValue(value)}`);
  }
}

/** 公开方法的字符串参数门：错类型在入口就给 invalid_argument，不让它流到报文拼接处炸成裸 TypeError */
function assertStringArg(method, name, value) {
  if (typeof value !== 'string') {
    throw new CordiumError(ErrorCode.INVALID_ARGUMENT, `CordiumHost.${method}: ${name} must be a string, got ${describeValue(value)}`);
  }
}

/** 把原始 manifest 顶层字段一次性读成快照，防止校验与丢字段诊断之间二次触发 Proxy / getter */
function snapshotRawManifest(rawManifest) {
  if (!rawManifest || typeof rawManifest !== 'object') {
    throw new CordiumError(ErrorCode.INVALID_MANIFEST, 'Plugin manifest must be an object');
  }
  try {
    return { ...rawManifest };
  } catch (err) {
    throw new CordiumError(ErrorCode.INVALID_MANIFEST, `Plugin manifest could not be read: ${describeError(err)}`, { cause: err });
  }
}


export class CordiumHost {
  // ════════════════ 内部状态与只读属性 ════════════════

  // ★ 私有字段防止插件绕过API直接访问内部状态
  /**
   * ★ 记录形状的 `@type` 必须写在**字段声明处**（这里），不能写在构造函数里的
   *   `this.#plugins = …` 上 —— tsc 取类字段声明的类型，构造函数里的 `@type`
   *   对私有字段是**空操作**（本项目已踩：诊断快照 `plugins[].state` 一直是 `any`）。
   * ★ 这也是「孤儿 JSDoc」的**第三种形态**（前两种见 jsdoc-attachment.test.mjs 的堆叠 / 再导出）：
   *   文档没挂错，只是挂在了**一个不产生类型的位置**上，静默无感。
   * @type {Map<string, {
   *   manifest: import('./types.mjs').PluginManifest,
   *   entry: any,
   *   state: string,
   *   scope: EffectScope | null,
   *   lifecycleTimeoutMs: number | null,
   *   activationMs: number | null,
   *   pending: number,
   *   transition: Promise<void>,
   *   disabledByUser: boolean,
   *   stoppedByCascade: boolean,
   *   stoppedWhileReady: boolean,
   *   counters: import('./diagnostics-projection.mjs').PluginCounters,
   *   error?: Error
   * }>}
   */
  #plugins = new Map();
  /** @type {Map<string, number>} 各插件最近一轮计数的起点，只留以后还可能撞上的（见 #nextRoundStart） */
  #roundStarts = new Map();
  /** EffectScope 释放令牌：只有宿主能 dispose 插件的 scope / 登记宿主自有释放（见 scope.mjs #releaseKey）。须先于 #actionHandlers 初始化 */
  #scopeReleaseKey = Symbol('cordium.scope-release');
  /**
   * ★ 契约记录形状 —— 同 `#plugins`，`@type` 写在**字段声明处**（构造函数里的 `@type` 是空操作）。
   *   此前完全无 `@type` ⇒ 诊断快照 `services[].name / access / requiredPermission / methods /
   *   activeProvider / providerCount`（**全在稳定面**）退化成 `any`。
   * @type {Map<string, {
   *   access: string,
   *   requiredPermission: string | null,
   *   optionalProvider: string | null,
   *   methods: readonly string[] | null,
   *   declaredBy: string,
   *   providers: Map<string, any>,
   *   epochSeq: number,
   *   providerEpochs: Map<string, number>,
   *   providerScopes: Map<string, EffectScope>,
   *   scopedProviders: Map<string | symbol, Map<string, any>>
   * }>}
   */
  #serviceContracts = new Map();
  // ★ 动作表抽成内部类 ActionRegistry；鉴权事实（插件状态 / 权限快照）仍留在宿主，只注入窄查询。
  #actionHandlers = new ActionRegistry({
    // ★ 宿主是**常驻的信任根**（与 getInternalService() 同一口径）：
    //   它不需要「活着」被检查，也不受 requiredPermission 约束。见 types.mjs 的 HOST_CALLER。
    isCallerLive: (id) => {
      if (id === HOST_CALLER) return true;
      const caller = this.#plugins.get(id);
      // ★ 用共用判定，不手写 `=== ACTIVE || === ACTIVATING` —— 按需激活引入 `ready` 后
      //   手写版会漏（漏的表现是某一处不认 ready 的插件，见 isLiveState 的注释）
      return !!caller && isLiveState(caller.state);
    },
    hasPermission: (id, perm) => id === HOST_CALLER || (this.#pluginPermissions.get(id)?.has(perm) ?? false),
    assertPermissionDeclared: (name, where) => this.#assertPermissionDeclared(name, where),
    defaultTimeoutMs: () => this.#defaultActionTimeoutMs,
    maxInFlight: () => this.#maxInFlightActions,
    releaseKey: this.#scopeReleaseKey,
    log: (level, message, details) => this.log(level, message, details),
    // ★ actionsCount 在稳定面 ⇒ 增删都记账（激活后在运行期注册 / 注销的动作也算）
    onChange: () => this.#touchRegistry(),
    // ★ 派发计数在插件记录上；宿主自己（HOST_CALLER）没有记录 ⇒ null
    statsOf: (id) => this.#plugins.get(id)?.counters ?? null
  });
  // 注入窄查询（同 ActionRegistry 的口径）：注册表只问「这个 type 算不算合法」，
  // 不拿宿主引用、读不到也改不了别的状态。闭包延迟求值 ⇒ 与 #uiTypes 的初始化顺序无关。
  #uiContributions = new UIRegistry({
    isKnownType: (type) => this.#uiTypes.has(type),
    knownTypes: () => [...this.#uiTypes],
    onChange: () => this.#touchRegistry()
  });
  /**
   * ★★ UI 贡献 `type` 的【合法值集】—— 由装配方登记，缺省空集（= 不校验）。
   * 详见 host.notes.md §2。
   */
  #uiTypes = new Set();
  #pluginPermissions = new Map();
  #pluginDependencies = new Map();
  #pluginOptionalDependencies = new Map();
  /**
   * ★ 权限词表（由宿主装配层登记）。
   * 详见 host.notes.md §3。
   *
   * @type {Set<string>}
   */
  #permissions = new Set();
  /**
   * ★ 以下原为公开可写字段 —— 拿到 host 的代码可 `auditLogs.length = 0` 清空审计、
   *   可换掉 `channel` 的钩子、可把 `booted` 改回 false。现全部硬私有：
   *   日志 / 诊断经 getDiagnostics() 读副本；配置与状态经下方只读 getter。
   * @type {MessageChannel}
   */
  #channel;
  /**
   * ★★ 装配层事件入口（`host.events`）—— 宿主以自身身份发布 / 订阅。
   *   与 `#channel` 一样硬私有：外部只能经 `get events()` 拿到这个【窄】对象，
   *   拿不到通道本身（改不了钩子 / 上限 / 作用域表）。详见 `HostEvents` typedef。
   * @type {HostEvents}
   */
  #events;
  /** @type {Array<import('./host-util.mjs').LogEntry>} */
  #auditLogs;
  /** @type {Array<import('./host-util.mjs').LogEntry>} */
  #errorLogs;
  /** @type {number} 上一条日志的序号（`LogEntry.seq`） */
  #logSeq = 0;
  /** @type {((entry: import('./host-util.mjs').LogEntry) => any) | null} 构造选项 `onLog` */
  #logSink = null;
  /** @type {Array<import('./host-util.mjs').LogEntry>} 等着交给 `onLog` 的日志（上限同 maxLogSize） */
  #logQueue = [];
  /** @type {number} 送达前就被挤掉的条数（下一轮补记一条 warn） */
  #logQueueDropped = 0;
  #logDrainScheduled = false;
  /** 正在调 `onLog`：期间同步记的日志不再送回给它 */
  #inLogSink = false;
  /** `onLog` 正在连续失败：不重复记 */
  #logSinkFailing = false;
  /** @type {Array<{ path: string, pluginId: string, fields: string[], severity: string, timestamp: number }>} */
  #manifestDiagnostics;
  /** @type {number} 因超出留存上限而被丢弃的 manifest 诊断条数 */
  #manifestDiagnosticsDropped;
  /** @type {string} */
  #hostVersion;
  /** @type {number} */
  #maxLogSize;
  /** @type {number} */
  #maxErrorLogSize;
  /** @type {number} */
  #maxManifestDiagnostics;
  /** @type {number} */
  #defaultActionTimeoutMs;
  /** @type {number} */
  #lifecycleTimeoutMs;
  /** @type {number} */
  #maxInFlightActions;
  /** @type {boolean} */
  #booted;
  /**
   * ★ 注册表的逻辑版本号（`getDiagnostics().revision`）—— 只经 `#touchRegistry` 递增。
   *   不用时间戳：时钟会回拨、会重复（K8s `resourceVersion` 同理，是逻辑版本不是物理时间）。
   * @type {number}
   */
  #revision = 0;

  /** 宿主应用自身的版本（只读）
   * @returns {string}
   */
  get hostVersion() { return this.#hostVersion; }
  /** 是否已成功 boot（只读；boot 失败回滚后为 false）
   * @returns {boolean}
   */
  get booted() { return this.#booted; }
  /** 审计日志环形缓冲上限（只读，构造时定）
   * @returns {number}
   */
  get maxLogSize() { return this.#maxLogSize; }
  /** 错误日志独立留存上限（只读，构造时定）
   * @returns {number}
   */
  get maxErrorLogSize() { return this.#maxErrorLogSize; }
  /** Manifest 诊断留存上限（只读，构造时定）
   * @returns {number}
   */
  get maxManifestDiagnostics() { return this.#maxManifestDiagnostics; }
  /** 动作默认执行上限毫秒数（只读，构造时定；0 或负数 = 不限）
   * @returns {number}
   */
  get defaultActionTimeoutMs() { return this.#defaultActionTimeoutMs; }
  /** 生命周期钩子（activate / deactivate + 清理回调）的默认执行上限毫秒数（只读，构造时定；0 或负数 = 不限）
   * @returns {number}
   */
  get lifecycleTimeoutMs() { return this.#lifecycleTimeoutMs; }
  /** 同时在途的动作派发数上限（只读，构造时定）
   * @returns {number}
   */
  get maxInFlightActions() { return this.#maxInFlightActions; }
  /**
   * ★★ 装配层事件入口 —— 宿主**以自身身份**发布 / 订阅（形状详见 `HostEvents`）。
   *
   * ── 修的洞（「通道私有化」漏掉的一格）─────────────────────────────────
   *   `#channel` 私有化是为了**不让插件绕过作用域隔离**，但**装配层不是插件**：
   *   它没有 ctx，却合法地需要「以根作用域发布 / 订阅」。
   *   私有化把这一格一并关掉了 ⇒ 装配层读 `host.channel` 得 `undefined`
   *   ⇒ 事件端口恒为 `null` ⇒ 整条事件机制在产线**静默失效**
   *   （分发侧与订阅侧都写了代码，中间那根线是断的）。本入口把那一格补回来。
   *
   * ★ 与 `dispatchActionAsHost` / `getInternalService` **同一族**：宿主以自身身份的诚实出口。
   * @returns {HostEvents}
   */
  get events() { return this.#events; }

  // ════════════════ 构造 ════════════════

  /**
   * @param {object} [options]
   * @param {string} [options.hostVersion='1.0.0']
   * @param {number} [options.maxLogSize=500]
   * @param {number} [options.maxErrorLogSize=100] 错误日志独立留存上限
   * @param {number} [options.actionTimeoutMs=30000] 动作默认执行上限（0 / 负数 = 不限）
   * @param {number} [options.lifecycleTimeoutMs=30000] 生命周期钩子默认上限（0 / 负数 = 不限）
   * @param {number} [options.maxInFlightActions=10000] 同时在途动作派发数上限
   * @param {number} [options.maxManifestDiagnostics=200] manifest 诊断留存上限
   * @param {(entry: import('./host-util.mjs').LogEntry) => void | Promise<void>} [options.onLog]
   *   日志出口：每记一条，在当前同步代码跑完后交一份副本给它（环形缓冲照旧）。它抛错或返回的 promise 被拒都不影响宿主
   */
  constructor(options) {
    // null / undefined 视同不传；字符串 / 数组 / 数字 ⇒ invalid_option（此前静默展开后全部落回默认值）
    options = readOptions(options, 'CordiumHost', ['hostVersion', 'maxLogSize', 'maxErrorLogSize', 'actionTimeoutMs', 'lifecycleTimeoutMs', 'maxInFlightActions', 'maxManifestDiagnostics', 'onLog'], ErrorCode.INVALID_OPTION);
    // ★ 构造参数校验 —— 此前 `maxLogSize: -1` 之类被原样收下，日志缓冲行为失常而无报错。
    //   缺省（undefined）仍取默认值；显式传入非法值 ⇒ 响亮失败。
    const positiveInt = (name, value, fallback) => {
      if (value === undefined) return fallback;
      if (!Number.isInteger(value) || value <= 0) {
        throw new CordiumError(ErrorCode.INVALID_OPTION, `CordiumHost option '${name}' must be a positive integer, got ${String(value)}`);
      }
      return value;
    };
    if (options.hostVersion !== undefined && !isValidSemVer(options.hostVersion)) {
      throw new CordiumError(ErrorCode.INVALID_OPTION, `CordiumHost option 'hostVersion' must be valid SemVer, got ${String(options.hostVersion)}`);
    }
    // 0 / 负数 = 不限；正数须 ≤ MAX_TIMER_MS（超出 Node 会改成 1ms ⇒ 每个动作立即超时）
    for (const name of ['actionTimeoutMs', 'lifecycleTimeoutMs']) {
      assertTimeoutOption(`CordiumHost option '${name}'`, options[name]);
    }
    /** 宿主应用自身的版本（诊断用；插件兼容性看 manifest.apiVersion 与 KERNEL_API_VERSION） */
    this.#hostVersion = options.hostVersion || '1.0.0';
    this.#maxLogSize = positiveInt('maxLogSize', options.maxLogSize, 500);
    /**
     * 错误日志的独立留存上限。
     * ★ 为什么要独立：审计缓冲是共享的 500 槽环形，一个话多的 info 插件就能把
     *   「出过事」冲掉。错误单独留一份，且这一份**只被错误挤掉**。
     */
    this.#maxErrorLogSize = positiveInt('maxErrorLogSize', options.maxErrorLogSize, 100);
    // ★ 日志出口只给装配方（构造选项），不挂到 ctx 上：插件之间不该互看日志 —— 消息带插件名，还可能带业务数据
    if (options.onLog !== undefined && typeof options.onLog !== 'function') {
      throw new CordiumError(ErrorCode.INVALID_OPTION, `CordiumHost option 'onLog' must be a function, got ${describeValue(options.onLog)}`);
    }
    this.#logSink = options.onLog ?? null;

    // 动作处理器默认执行上限（毫秒）。单条注册可用 timeoutMs 覆盖。
    // 设为 0 或负数表示不限制（不推荐：插件处理器挂起会连带卡住调用方）。
    this.#defaultActionTimeoutMs = options.actionTimeoutMs ?? 30000;

    /**
     * 生命周期钩子上限（毫秒）：activate()、deactivate() 与插件清理回调（后两者共用一份预算）。
     * 详见 host.notes.md §4。
     */
    this.#lifecycleTimeoutMs = options.lifecycleTimeoutMs ?? 30000;

    /**
     * 同时在途的动作派发数上限。
     * 详见 host.notes.md §5。
     */
    this.#maxInFlightActions = positiveInt('maxInFlightActions', options.maxInFlightActions, 10000);

    this.#plugins = new Map();
    // ★ 信息中转层 —— 内核里【只负责搬运消息】的那一层。
    // 详见 host.notes.md §6。
    this.#channel = new MessageChannel();

    // 监听器异常与泄漏都进审计日志 —— 否则"一个坏插件静默吃掉所有人的通知"无从发现。
    this.#channel.onListenerError = (name, error, owner) => {
      this.#logFailure('warn', `Channel listener for '${String(name)}'${owner ? ` (plugin '${owner}')` : ''} threw`, error, owner);
    };
    this.#channel.onListenerOverflow = (name, count) => {
      this.log('warn', `Channel '${String(name)}' has ${count} listeners — possible listener leak (each plugin should unsubscribe on unload; scope disposal handles this automatically)`);
    };
    // ★ 作用域位置冲突也要留痕：作用域的位置在【首次创建时】定死，加入者不能改写。
    //   请求的层级与实际不符时照常返回实际那个（否则会误伤"只想引用一下"的合法用法），
    //   但必须写进审计 —— 否则调用方拿到的是"不是它以为的那个层级"而毫无线索。
    this.#channel.onScopeConflict = (key, actualParent, requestedParent) => {
      this.log(
        'warn',
        `Scope '${String(key)}' is already declared at `
        + `'${actualParent === null ? 'top-level' : String(actualParent)}'; the request to place it under `
        + `'${requestedParent === null ? 'top-level' : String(requestedParent)}' was ignored `
        + `(a scope position is fixed at first creation — later users can only join, never re-parent)`
      );
    };

    // ★★ 装配层事件入口（见 get events / HostEvents typedef）。
    // 详见 host.notes.md §7。
    this.#events = Object.freeze({
      emit: (name, ...args) => {
        assertStringArg('host.events.emit', 'name', name);
        return this.#channel.emit(name, ...args);
      },
      waterfall: (name, ...args) => {
        assertStringArg('host.events.waterfall', 'name', name);
        return this.#channel.waterfall(name, ...args);
      },
      subscribe: (name, listener) => {
        assertStringArg('host.events.subscribe', 'name', name);
        // ★ owner 记 HOST_CALLER：监听器出错时审计认得出是宿主自己挂的，而非某个被借身份的插件。
        return this.#channel.subscribe(name, listener, { scopeLabel: null, owner: HOST_CALLER });
      }
    });

    this.#auditLogs = [];

    /**
     * ★ 错误的独立留存（不被 info 冲掉，且带栈）。见 log() 的说明。
     */
    this.#errorLogs = [];

    // ★★ Manifest 字段诊断（结构化，带归属）。
    // 详见 host.notes.md §8。
    this.#manifestDiagnostics = [];

    // Manifest 诊断的留存上限。
    // 详见 host.notes.md §9。
    this.#maxManifestDiagnostics = positiveInt('maxManifestDiagnostics', options.maxManifestDiagnostics, 200);

    // 因超限而被丢弃的 Manifest 诊断条数。
    // ★ 它存在本身就是一个信号：非 0 ⇒ 丢字段问题**规模异常**，
    //   此时「丢了多少」比「每条是什么」更有信息量。
    this.#manifestDiagnosticsDropped = 0;

    this.#booted = false;
  }

  // ════════════════ 审计日志 / manifest 诊断 ════════════════

  /**
   * 记录运行时审计日志 (有上限，防止内存无限膨胀)
   *
   * ★ 级别【成员校验】（写表之前）—— 此前 `log('Error')` / `log('err')` / `log('fatal')`
   *   全部照收，实测后果：**不进 `recentErrors`、不带栈、零报错** ⇒
   *   「拼错值静默落成最宽松的那个」，与 `ServiceAccess` / `PluginKind` 同一个坑（本仓第三次）。
   *
   * ⚠️ 归属说明：`ctx.log` 的级别来自**插件**，但校验点在这里（宿主自己的日志入口）。
   *   宿主内部调用一律写 `ErrorCode.X` 之类的字面量，不受影响。
   *
   * ★ `details` 是【可选】的：宿主内部多处 `this.log('info', '…')` 只传两参（如
   *   `Plugin registered` 那条）。此前 JSDoc 无 `@param` ⇒ 生成的 `.d.mts` 把 `details` 标成
   *   **必需**（`details: any`）⇒ 消费方 `host.log('info', msg)` 报 `TS2554`（消费方实测）。
   *   补 `[details]` 让产物转出 `details?: unknown`（用 `unknown` 而非 `object`：`ctx.log`
   *   的转发 `data` 是 `unknown`，收 `object` 会让内核自身报 `TS2345`）。
   *
   * @param {string} level 日志级别（成员校验：须是 `LogLevel` 取值之一）
   * @param {unknown} message 日志正文（任意值，内部 `describeValue` 转字符串）
   * @param {unknown} [details] 附加诊断细节（可选；存【快照】不存引用）
   */
  log(level, message, details) {
    if (!isValidLogLevel(level)) {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
        `Log level must be one of ${LOG_LEVEL_VALUES.join(', ')}, got ${describeValue(level)}`);
    }
    // ★ details 存【快照】不存引用：此前原样存入 ⇒ 调用方（插件经 ctx.log）
    //   记完日志后改自己手里的对象，就能回头改写审计记录。
    // message 一律转成字符串：非字符串（对象）此前原样存引用，调用方事后改它就改了审计记录；symbol 在 ctx.log 的模板里直接抛
    // ★ seq 在级别校验之后才取：被拒的调用不占号 ⇒ 导出的 seq 连续，就说明一条没漏
    const entry = { seq: ++this.#logSeq, timestamp: Date.now(), level, message: describeValue(message), details: snapshotDetails(details) };
    // ★ 错误自带栈：排查时「哪一行抛的」比「抛了什么」值钱得多，
    //   而栈抓取只在错误路径上付一次代价。
    // ★ 不构造错误对象 —— 这里没有「失败」，只要一份栈；借 captureStackTrace 挂到普通对象上，
    //   并把 log() 自身这一帧裁掉（栈顶就是调用方）。
    if (level === 'error') {
      const holder = { name: 'Log', message: entry.message };
      Error.captureStackTrace(holder, this.log);
      entry.stack = holder.stack;
    }

    if (this.#auditLogs.length >= this.#maxLogSize) {
      this.#auditLogs.shift();
    }
    this.#auditLogs.push(entry);

    // ★★ 错误【单独留存】：500 槽的环形缓冲是共享的，一个话多的 info 插件
    //    就能把「出过事」这件事从诊断里冲掉 —— 而那可是一条永久的、不可再生的证据。
    //    （依据：本项目一贯口径「宁可红也不给假绿」，诊断同理：
    //      不能让"没有记录"等价于"没有发生」。）
    if (level === 'error') {
      if (this.#errorLogs.length >= this.#maxErrorLogSize) this.#errorLogs.shift();
      this.#errorLogs.push(entry);
    }
    if (this.#logSink) this.#enqueueLog(entry);
  }

  /**
   * 排队等着交给 `onLog`。
   * ★ `onLog` 执行期间同步记的日志只进环形缓冲、不排队：否则「收一条记一条」的回调会无限循环。
   * ★ 队列上限同 maxLogSize：送达前被挤掉的，环形缓冲里也已经没有了；丢了几条在下一轮补记一条 warn，seq 的断处可见。
   * @param {import('./host-util.mjs').LogEntry} entry
   */
  #enqueueLog(entry) {
    if (this.#inLogSink) return;
    if (this.#logQueue.length >= this.#maxLogSize) {
      this.#logQueue.shift();
      this.#logQueueDropped += 1;
    }
    this.#logQueue.push(entry);
    if (!this.#logDrainScheduled) {
      this.#logDrainScheduled = true;
      queueMicrotask(() => this.#drainLogQueue());
    }
  }

  /**
   * ★ 放到微任务里送，不在 log() 里同步回调：log() 常在内核操作做到一半时被调（派发的 catch 里、换实现的过程中），
   *   同步回调里再调宿主，就会在状态还没落定时重入。
   */
  #drainLogQueue() {
    while (this.#logQueue.length > 0) {
      const batch = this.#logQueue;
      const dropped = this.#logQueueDropped;
      this.#logQueue = [];
      this.#logQueueDropped = 0;
      if (dropped > 0) {
        this.log('warn', `${dropped} log entries were dropped before reaching onLog (logged faster than they could be delivered); the gap shows in seq`, { dropped });
      }
      for (const entry of batch) this.#deliverLog(entry);
    }
    this.#logDrainScheduled = false;
  }

  /**
   * 交一份副本给 `onLog`。同步抛错与返回的 promise 被拒都接住：异步拒绝没人接会成为 unhandledRejection，Node 默认直接退出进程。
   * @param {import('./host-util.mjs').LogEntry} entry
   */
  #deliverLog(entry) {
    this.#inLogSink = true;
    try {
      const result = /** @type {(entry: import('./host-util.mjs').LogEntry) => any} */ (this.#logSink)(copyLogEntry(entry));
      if (result && typeof result.then === 'function') {
        result.then(() => { this.#logSinkFailing = false; }, (error) => this.#logSinkFailed(error));
      } else {
        this.#logSinkFailing = false;
      }
    } catch (error) {
      this.#logSinkFailed(error);
    } finally {
      this.#inLogSink = false;
    }
  }

  /**
   * `onLog` 失败：在环形缓冲里记一条 warn，但不送回给它（一个总在抛错的回调否则会无限循环）。
   * ★ 连续失败只记第一次；成功送达一次后复位。
   * @param {unknown} error
   */
  #logSinkFailed(error) {
    if (this.#logSinkFailing) return;
    this.#logSinkFailing = true;
    const outer = this.#inLogSink;
    this.#inLogSink = true;
    try {
      this.#logFailure('warn', 'onLog callback failed (the entry is still in the host log)', error);
    } finally {
      this.#inLogSink = outer;
    }
  }

  /**
   * ★ 兜底定位：后台失败（emit 监听器 / 清理回调 / 生命周期钩子 / 启动回滚）【没有调用方能 catch】，
   *   只能进日志 —— 所以日志必须自己能回答「哪个插件、什么码、哪一行」。
   * 详见 host.notes.md §10。
   *
   * @param {'warn' | 'error'} level
   * @param {string} what 发生了什么（不含原因，原因由本函数拼）
   * @param {unknown} err
   * @param {string | null} [pluginId] 归属插件（宿主已知的真实身份）
   */
  #logFailure(level, what, err, pluginId = null) {
    const { level: lv, message, details } = formatFailure(level, what, err, pluginId);
    this.log(lv, message, details);
  }
  /**
   * ★★ 记录一条 Manifest 字段诊断（结构化留存 + 即时日志）。
   *
   * 两个通道**互补**，都要走：
   *   · **诊断快照**（`getDiagnostics().manifestDiagnostics`）—— 随时可查、不被冲掉；
   *   · **宿主 log**（warn 级）—— 装插件那一刻即时可见。
   * 只做前者会「事后才发现」，只做后者会被环形缓冲冲掉。
   *
   * @param {{ path: string, pluginId: string, fields: readonly string[], severity?: string }} diagnostic
   */
  recordManifestDiagnostic(diagnostic) {
    if (!diagnostic || !Array.isArray(diagnostic.fields) || diagnostic.fields.length === 0) return;
    // ★ severity 入口校验后【降级不抛】：非法值落回 'warn'。
    // 详见 host.notes.md §11。
    const severity = isValidLogLevel(diagnostic.severity) ? diagnostic.severity : 'warn';
    const entry = {
      path: String(diagnostic.path || ''),
      pluginId: String(diagnostic.pluginId || ''),
      fields: [...diagnostic.fields],
      severity,
      timestamp: Date.now()
    };
    this.#manifestDiagnostics.push(entry);
    // ★ 有界：满则丢【最旧】的一条，并**记账**。
    // 详见 host.notes.md §12。
    if (this.#manifestDiagnostics.length > this.#maxManifestDiagnostics) {
      this.#manifestDiagnostics.shift();
      this.#manifestDiagnosticsDropped += 1;
    }
    // ★ 措辞刻意【不写死 "Manifest"】：本方法现已被三个层次共用
    //   （`kernel` / `plugin` 两套 manifest schema + `service-contract` 契约字段）。
    // 详见 host.notes.md §13。
    this.log(entry.severity, `字段被丢弃 [${entry.path}] ${entry.pluginId}: ${entry.fields.join(', ')}`, {
      path: entry.path,
      pluginId: entry.pluginId,
      fields: entry.fields
    });
  }

  // ════════════════ 宿主声明：服务契约 / 权限词表 ════════════════

  /**
   * 声明一个服务的契约（★ 只能由宿主装配代码调用）
   *
   * 插件无权决定自己提供的服务的安全级别 —— 否则它能把本该敏感的服务降级为
   * public，或把 requiredPermission 置空来取消权限门。
   * 安全级别的决定权必须与服务的提供者分离。
   *
   * @param {string} serviceName
   * @param {{ access?: string, requiredPermission?: string | null, optionalProvider?: string | null,
   *           methods?: readonly string[] }} [options]
   *   `methods`：提供者实现必须具备的方法名；不写 ⇒ 不查形状。
   */
  declareServiceContract(serviceName, options) {
    // ★ 服务名是跨插件的公开标识符，与插件 id 同一级别 —— 此前只有插件 id 有格式校验
    //   （`declareServiceContract(null)` 会注册出名叫 'null' 的契约）。复用 PLUGIN_ID_PATTERN，不另造模式。
    if (typeof serviceName !== 'string' || !PLUGIN_ID_PATTERN.test(serviceName)) {
      throw new CordiumError(ErrorCode.INVALID_CONTRACT,
        `Service Violation: contract name '${describeValue(serviceName)}' is not a valid service identifier `
        + `(expected lowercase segments joined by . _ -)`);
    }
    // ★ null / 非对象 options 此前在下一行读 .access 时抛引擎 TypeError（无码）；
    // 详见 host.notes.md §14。
    options = readOptions(options, `Service Violation: contract '${serviceName}'`, null, ErrorCode.INVALID_CONTRACT);
    // ★★ 门禁必须在【写表之前】（同形已出现三次：registerAction / registerService /
    //    ctx.ui.registerContribution —— 都是「先写表后 addDisposer」留下的幽灵条目）。
    // 详见 host.notes.md §15。
    if (options.access !== undefined && options.access !== null && !isValidServiceAccess(options.access)) {
      throw new CordiumError(ErrorCode.INVALID_CONTRACT,
        `Service Violation: contract '${serviceName}' declares unknown access level `
        + `'${describeValue(options.access)}' (expected one of: ${SERVICE_ACCESS_VALUES.join(', ')})`
      );
    }
    // ★ optionalProvider 类型门（写表之前）—— 此前零校验：非字符串或拼错的插件 id 会**静默落表**
    //   ⇒ 取服务时该 provider 永远「未安装」⇒ 调用方只当是「可选依赖恰好缺席」，看不出 id 写错了。
    //   与同函数 access 的成员校验同一口径；判据用 plugin id 规则（它就是**一个插件 id**）。
    if (options.optionalProvider !== undefined && options.optionalProvider !== null
        && (typeof options.optionalProvider !== 'string' || !PLUGIN_ID_PATTERN.test(options.optionalProvider))) {
      throw new CordiumError(ErrorCode.INVALID_CONTRACT,
        `Service Violation: contract '${serviceName}' declares invalid optionalProvider `
        + `'${describeValue(options.optionalProvider)}' (expected a plugin id)`
      );
    }
    if (options.requiredPermission !== undefined && options.requiredPermission !== null
        && (typeof options.requiredPermission !== 'string' || !PLUGIN_ID_PATTERN.test(options.requiredPermission))) {
      throw new CordiumError(ErrorCode.INVALID_PERMISSION,
        `Service Violation: contract '${serviceName}' declares invalid requiredPermission `
        + `'${describeValue(options.requiredPermission)}' (expected lowercase segments joined by . _ -)`
      );
    }
    // ★ 接口形状（可选）。同样只在显式传值时校验，且在写表之前 ——
    //   写错的方法表若静默落表，注册期校验会拿一张错表去拒绝正当实现（或放过错误实现）。
    const methods = normalizeContractMethods(serviceName, options.methods);
    // ★★ 契约记录同样是【白名单重建】—— `options` 里只列出的键会被保留，
    //    其余**静默丢弃且零报错**（实测：传 `{ futureField: 'X' }` ⇒ 记录里没有该字段，无任何提示）。
    // 详见 host.notes.md §16。
    const record = {
      // ★ 默认取最严格级别：忘记声明不等于放行
      access: options.access || ServiceAccess.SENSITIVE,
      requiredPermission: options.requiredPermission ?? null,
      // ★ 可选提供者：声明后，提供者未安装时取服务会返回 code='optional_unavailable'。
      //   ⚠️ 这里同样是【白名单重建】—— 新契约字段必须一并列出，否则会被静默丢弃。
      optionalProvider: options.optionalProvider || null,
      // ★ 接口形状 —— 提供者注册时必须具备这些方法（null = 不查）。冻结：诊断读出的是同一份。
      methods,
      declaredBy: 'host',
      providers: new Map(),
      // ★ 注册代次：每次注册从【契约级单调计数器】领一个新号，**永不复用** ⇒ 注销后重新注册必然换号，
      // 详见 host.notes.md §17。
      epochSeq: 0,
      providerEpochs: new Map(),
      // ★ 所有权记录：providerId → 注册它的 EffectScope【对象身份】。
      //   注销时按"scope 是不是我"反查，而不是相信一个可被改写的字符串。
      //   这是「注册即记录」——把归属事实存在宿主自己这边，插件改不到。
      providerScopes: new Map(),
      // ★ 作用域实现表：scopeKey → Map<providerId, { impl, epoch, scope }>（epoch 即该次注册的号）
      //   —— 即「全局那三个 Map 的所有内容，按作用域各存一份」。
      // 详见 host.notes.md §18。
      scopedProviders: new Map()
    };

    const droppedContract = diffServiceContractFields(serviceName, options, record);
    if (droppedContract) this.recordManifestDiagnostic(droppedContract);

    if (this.#serviceContracts.has(serviceName)) return;
    // ★ 契约由宿主声明 ⇒ 其 requiredPermission 本身就是宿主对这个权限名的定义，自动入词表。
    //   放在幂等短路之后，避免被忽略的重复声明把权限名泄漏进全局词表。
    if (record.requiredPermission !== null) this.declarePermissions([record.requiredPermission]);
    this.#serviceContracts.set(serviceName, record);
    this.#touchRegistry();
  }

  /**
   * 登记权限名（宿主装配阶段调用，须早于注册申请这些权限的插件）。
   * 幂等；名字须与插件 id 同一字符集（小写段以 . _ - 连接）。
   *
   * ★ 收 `readonly string[]`（**只读**，本函数只遍历不修改）—— 此前写 `string[]` ⇒
   *   消费方传 `Object.freeze([...])` 的权限表报 `TS4104`（消费方实测）。
   * @param {readonly string[]} names
   */
  declarePermissions(names) {
    if (!Array.isArray(names)) throw new CordiumError(ErrorCode.INVALID_ARGUMENT, 'declarePermissions requires an array of permission names');
    for (const name of names) {
      if (typeof name !== 'string' || !PLUGIN_ID_PATTERN.test(name)) {
        throw new CordiumError(ErrorCode.INVALID_PERMISSION, `Permission name '${String(name)}' is invalid (expected lowercase segments joined by . _ -)`);
      }
    }
    for (const name of names) this.#permissions.add(name);
  }

  /**
   * ★ 声明本应用用到的 UI 贡献 `type` 值集（UI 贡献 `type` 的成员校验）。
   *
   * 与 `declarePermissions` / `declareServiceContracts` **同一位置、同一口径**：
   * 由装配方在 boot 前一次性登记，插件不得自造。
   * ⚠️ 不调它 ⇒ 不校验（保持现有行为）；调了 ⇒ 登记之外的值在**注册 UI 贡献时**抛错。
   *
   * @param {readonly string[]} types
   */
  declareUIContributionTypes(types) {
    if (!Array.isArray(types)) {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT, 'declareUIContributionTypes requires an array of type names');
    }
    for (const type of types) {
      // ★ 与 `normalizeContractMethods` 同一口径：类型名是【精确匹配的键】，**不静默 trim** ——
      // 详见 host.notes.md §19。
      if (typeof type !== 'string' || !type.trim() || type !== type.trim()) {
        throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
          `UI contribution type must be a non-empty string without surrounding whitespace, got ${describeValue(type)}`);
      }
    }
    for (const type of types) this.#uiTypes.add(type);
  }

  /** 断言权限名已由宿主登记 —— 未登记即抛错（禁止插件自造权限名） */
  #assertPermissionDeclared(name, where) {
    if (!this.#permissions.has(name)) {
      throw new CordiumError(ErrorCode.UNDECLARED_PERMISSION,
        `${where} uses undeclared permission '${name}' — permissions must be declared by the host via host.declarePermissions()`
      );
    }
  }

  /**
   * 批量声明服务契约（宿主装配阶段调用：由上层应用在 boot 前一次性登记全部契约）
   * @param {Record<string, { access?: string, requiredPermission?: string | null, optionalProvider?: string | null, methods?: readonly string[] }>} table
   */
  declareServiceContracts(table) {
    // ★ 先判类型 —— Object.entries('ab') / Object.entries(['a']) 都产出下标键，
    //   此前会静默注册 '0' / '1' 这类假契约。null / undefined 仍按「没有契约」处理（与原 `table || {}` 一致）。
    if (table === null || table === undefined) return;
    if (typeof table !== 'object' || Array.isArray(table)) {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
        `declareServiceContracts expects an object table { [serviceName]: contract }, got ${Array.isArray(table) ? 'array' : typeof table}`);
    }
    for (const [serviceName, spec] of Object.entries(table)) {
      this.declareServiceContract(serviceName, spec);
    }
  }

  // ════════════════ 插件表：注册 / 拓扑 ════════════════

  /**
   * 发现并注册插件。
   *
   * `rawManifest` 是**调用方自报的原始 manifest，形状未校验**（可能是任意对象 / 带 getter 的对象 / Proxy），
   * 故参数类型是 `unknown`；本方法经 `validateManifest` 把它判成并归一化为 `PluginManifest`。
   *
   * @param {unknown} rawManifest 调用方自报的 manifest，形状未校验
   * @param {{ activate?: (ctx: PluginContext, config?: object) => void | Promise<void>, deactivate?: () => void | Promise<void>, config?: object } | null} [entry] 插件执行入口（可选对象，含 activate / deactivate / config）
   * @param {{ lifecycleTimeoutMs?: number }} [options] 宿主侧对【这一个】插件的设置（装配方写，不是插件自己写）
   */
  registerPlugin(rawManifest, entry = null, options) {
    const { lifecycleTimeoutMs } = readOptions(options, 'CordiumHost.registerPlugin', ['lifecycleTimeoutMs'], ErrorCode.INVALID_OPTION);
    assertTimeoutOption("registerPlugin option 'lifecycleTimeoutMs'", lifecycleTimeoutMs);
    const snapshot = snapshotRawManifest(rawManifest);
    const manifest = validateManifest(snapshot);
    // ★★ 白名单重建会【静默丢弃】未列出的字段 —— 本项目已因此踩过两次坑。
    //   此处把「输入有、输出没有」的字段显式记入结构化诊断（宿主 log + 诊断快照）。
    //   复用入口快照，避免二次读取 Proxy / getter 抛出无码错误。
    const droppedDiagnostic = diffManifestFields('kernel', snapshot, manifest, manifest.id);
    if (droppedDiagnostic) {
      this.recordManifestDiagnostic(droppedDiagnostic);
    }
    if (this.#plugins.has(manifest.id)) {
      throw new CordiumError(ErrorCode.DUPLICATE_PLUGIN, `Plugin '${manifest.id}' is already registered`);
    }
    for (const perm of manifest.permissions) {
      this.#assertPermissionDeclared(perm, `Plugin '${manifest.id}'`);
    }

    this.#plugins.set(manifest.id, {
      manifest,
      entry,
      state: LifecycleState.DISCOVERED,
      scope: null,
      // 生命周期钩子上限：null ⇒ 用宿主默认 lifecycleTimeoutMs
      lifecycleTimeoutMs: lifecycleTimeoutMs ?? null,
      // 最近一次激活耗时（毫秒；诊断用，供装配方判断该放宽谁）
      activationMs: null,
      // 派发计数（不稳定面 plugins[].counters）：挂在记录上 ⇒ 移除插件时随记录一起消失
      counters: freshCounters(this.#nextRoundStart(manifest.id)),
      // ★ 生命周期迁移队列（见 #serializeLifecycle）：
      //   pending = 在途 + 排队的调用数；0 表示空闲。
      //   transition = 队列尾 promise（初始已解决 ⇒ 空闲）。
      pending: 0,
      transition: Promise.resolve(),
      // ★ 停用来源 —— 用户显式停用（boot 跳过） vs 因依赖被停而级联停用（提供者回来时恢复）
      disabledByUser: false,
      stoppedByCascade: false,
      // ★ 级联停用时它是否**正停在「等触发」**（`ready`）—— 只对懒插件有意义。
      //   恢复动作取决于被连累时在哪个状态，而 ready / active 级联后都变成 `disabled`，
      //   所以必须在级联那一刻记下来（见 #stopDependents / #resumeCascaded）。
      stoppedWhileReady: false
    });

    this.#snapshotAuthority(manifest);

    // ★ 名单变更也是一次「注册表变更」—— 订阅方（例如按注册表渲染界面的装配层）
    //   需要知道**有了一个新插件**，而不是只关心已有插件的状态迁移。
    //   `from` = null 表示「之前不在表里」。
    this.#announcePresence(manifest.id, null, LifecycleState.DISCOVERED);
    this.log('info', `Plugin registered: ${manifest.id} v${manifest.version}`);
  }

  /**
   * ★ 鉴权依据必须快照到宿主自己的记录里（注册 / 替换时各做一次）。
   *   不能每次鉴权去读 record.manifest —— 那个对象会被交给插件（ctx.manifest），
   *   插件往里 push 一个权限字符串就能给自己提权。
   */
  #snapshotAuthority(manifest) {
    this.#pluginPermissions.set(manifest.id, new Set(manifest.permissions));
    this.#pluginDependencies.set(manifest.id, new Set([
      ...Object.keys(manifest.dependencies),
      ...Object.keys(manifest.optionalDependencies)
    ]));
    this.#pluginOptionalDependencies.set(
      manifest.id,
      new Map(Object.entries(manifest.optionalDependencies))
    );
  }

  /**
   * 替换后的必需依赖不得绕回自己（A 依赖 B 时把 B 换成依赖 A）。
   * 注册时不查环（boot 的拓扑排序会报）；替换发生在运行期，等到下次 boot 才报就晚了。
   */
  #assertNoNewCycle(id, manifest) {
    if (hasCycleWithReplacement(this.#plugins, id, manifest)) {
      throw new CordiumError(ErrorCode.CYCLIC_DEPENDENCY, `Cannot replace plugin '${id}': its new dependencies lead back to itself`, { pluginId: id });
    }
  }

  /**
   * 给插件开新一轮计数时的起点（`counters.since`）。
   * 详见 host.notes.md §20。
   *
   * @param {string} id
   * @returns {number}
   */
  #nextRoundStart(id) {
    const now = Date.now();
    for (const [key, at] of this.#roundStarts) if (at < now) this.#roundStarts.delete(key);
    const prev = this.#roundStarts.get(id);
    const since = prev === undefined ? now : prev + 1;
    this.#roundStarts.set(id, since);
    return since;
  }

  /** 换掉记录里的代码与 manifest（含鉴权快照），返回换下来的那份（回滚用） */
  #swapPlugin(record, next) {
    const previous = { manifest: record.manifest, entry: record.entry, lifecycleTimeoutMs: record.lifecycleTimeoutMs };
    record.manifest = next.manifest;
    record.entry = next.entry;
    record.lifecycleTimeoutMs = next.lifecycleTimeoutMs;
    // ★ 换了实现就开新一轮计数：旧实现的失败不得算到新实现头上（失败回滚、换回旧代码也是新一轮）。
    //   执行中的调用在开始时已取定旧的计数对象，迟到的结果记在旧一轮上（见 ActionRegistry.dispatch）。
    record.counters = freshCounters(this.#nextRoundStart(next.manifest.id));
    // ★ 换代码后【上一版的失败结论作废】—— 否则窗口期诊断把旧版本的 `error` 归到新版本头上
    //   （实测：替换一个 `failed` 插件，state 仍是 failed、error 仍是上一版那条）。
    //   ⇒ 清 error；原态是终态 `failed` 时退回「尚未尝试」（lazy 退回 `ready`）——
    //     新代码还没跑过，不该顶着旧结论。其余状态（用户停用 `disabled` 等）保持不动。
    this.#snapshotAuthority(next.manifest);
    if (record.state === LifecycleState.FAILED) {
      record.error = null;
      this.#setState(record, record.manifest.activation === ActivationPolicy.LAZY ? LifecycleState.READY : LifecycleState.DISCOVERED);
    } else {
      // ★ 状态没变也要记账：manifest 投影（plugins[].version 等）在稳定面，换代码就是变了
      this.#touchRegistry();
    }
    return previous;
  }

  /**
   * 原地替换一个已注册插件的 manifest 与代码（同 id）—— 升级插件、开发期热重载都走这里。
   *
   * ★ 为什么不是 unregister + register：插件有必需依赖方时 unregisterPlugin 拒绝（见其注释）；
   *   而替换不改变「谁依赖谁」，只换实现 ⇒ 依赖方先级联停下，换完再按依赖顺序拉回来（同 deactivate / activate）。
   * 流程（与其他生命周期迁移同一队列串行）：
   *   ① 入口同步校验：manifest 合法、id 已注册、权限已登记、新版本仍满足每个必需依赖方的范围（零副作用，失败同步抛出）；
   *   ② 原来 ACTIVE ⇒ 级联停依赖方 → 停自己；
   *   ③ 换 manifest / entry / 时限（未传 lifecycleTimeoutMs ⇒ 回到宿主默认）与鉴权快照；
   *   ④ 原来 ACTIVE ⇒ 用新代码激活；失败 ⇒ **换回旧代码并重新激活**，再抛出新代码的原始错误；
   *   ⑤ 恢复被级联停下的依赖方（它们拿到的是新实例：旧服务句柄已失效，须重新 getService）。
   * ★ 原来不是 ACTIVE（未启动 / 已停用 / 失败）⇒ 只换不启，状态与「用户停用」标记原样保留。
   * ⚠️ 错误通道同 unregisterPlugin：入口校验失败**同步抛出**；排队后失败是 Promise 拒绝。
   *   ★ 调用方用 `try { await … } catch` 可统一接住两者 —— 但 `assert.rejects(() => …)` **接不住同步抛**：
   *     Node 官方逐字「If `asyncFn` is a function and it throws an error synchronously, `assert.rejects()`
   *     will return a rejected `Promise` with that error. … **In both cases the error handler is skipped.**」
   *     ⇒ 匹配器**根本不会被求值**，测试以原始错误判失败（看不出本来想断言什么）。测试里包一层
   *     `async () => …` 把同步抛转成拒绝，才走正常断言路径。
   *
   * @param {unknown} rawManifest 调用方自报的 manifest，形状未校验（与 `registerPlugin` 对齐）
   * @param {{ activate?: (ctx: PluginContext, config?: object) => void | Promise<void>, deactivate?: () => void | Promise<void>, config?: object } | null} [entry]
   * @param {{ lifecycleTimeoutMs?: number }} [options]
   */
  replacePlugin(rawManifest, entry = null, options) {
    const { lifecycleTimeoutMs } = readOptions(options, 'CordiumHost.replacePlugin', ['lifecycleTimeoutMs'], ErrorCode.INVALID_OPTION);
    assertTimeoutOption("replacePlugin option 'lifecycleTimeoutMs'", lifecycleTimeoutMs);
    const snapshot = snapshotRawManifest(rawManifest);
    const manifest = validateManifest(snapshot);
    const id = manifest.id;
    const record = this.#plugins.get(id);
    if (!record) throw new CordiumError(ErrorCode.PLUGIN_NOT_FOUND, `Plugin '${id}' not found (replacePlugin only replaces a registered plugin)`);
    for (const perm of manifest.permissions) this.#assertPermissionDeclared(perm, `Plugin '${id}'`);
    const assertDependentsSatisfied = () => {
      for (const depId of this.#dependentsOf(id)) {
        const range = this.#plugins.get(depId).manifest.dependencies[id];
        if (!satisfiesSemVer(manifest.version, range)) {
          throw new CordiumError(ErrorCode.DEPENDENCY_VERSION_MISMATCH,
            `Cannot replace plugin '${id}' with v${manifest.version}: '${depId}' requires ${range}`, { pluginId: id });
        }
      }
    };
    assertDependentsSatisfied();
    this.#assertNoNewCycle(id, manifest);
    const droppedDiagnostic = diffManifestFields('kernel', snapshot, manifest, id);
    if (droppedDiagnostic) this.recordManifestDiagnostic(droppedDiagnostic);

    const run = this.#serializeLifecycle(id, async () => {
      // ★ 排队期间可能已被移除 / 重新注册，或有新依赖方注册 ⇒ 任务体内重新校验
      if (this.#plugins.get(id) !== record) throw new CordiumError(ErrorCode.PLUGIN_NOT_FOUND, `Plugin '${id}' not found`);
      assertDependentsSatisfied();
      this.#assertNoNewCycle(id, manifest);
      const wasActive = record.state === LifecycleState.ACTIVE;
      if (wasActive) {
        await this.#stopDependents(id);
        await this.#deactivatePluginNow(id);
      }
      this.#assertNoNewCycle(id, manifest);
      const previous = this.#swapPlugin(record, { manifest, entry, lifecycleTimeoutMs: lifecycleTimeoutMs ?? null });
      this.log('info', `Plugin replaced: ${id} v${previous.manifest.version} -> v${manifest.version}`);
      if (!wasActive) return;
      try {
        await this.#activatePluginNow(id);
      } catch (err) {
        // ★ 新代码起不来 ⇒ 换回旧代码重新激活：宿主回到替换前的样子，而不是留下一个 failed 的空位
        this.#swapPlugin(record, previous);
        try {
          await this.#activatePluginNow(id);
          this.log('warn', `Plugin '${id}' rolled back to v${previous.manifest.version} after the replacement failed to activate`);
        } catch (rollbackError) {
          this.#logFailure('error', `Rollback of plugin '${id}' failed`, rollbackError, id);
        }
        throw err;
      }
    });
    // 成功或回滚成功后，提供者都已 ACTIVE ⇒ 把级联停下的依赖方拉回来（提供者没起来时 #resumeCascaded 什么都不做）
    return run.then(() => this.#resumeCascaded(id), err => this.#resumeCascaded(id).then(() => { throw err; }));
  }

  /**
   * 拓扑排序解析插件加载顺序，并检查循环/缺失依赖
   * @returns {string[]} 拓扑排序后的插件 ID 列表
   */
  #resolveTopologicalOrder() {
    return resolveTopologicalOrder(this.#plugins);
  }
  /**
   * ★★ 必需依赖里**不满足**的那些 —— 纯查询：不改状态、不抛错。
   * 详见 host.notes.md §21。
   *
   * @returns {import('./dependency-graph.mjs').UnresolvedEntry[]}
   */
  #unresolvedDependencies(id, manifest, reach) {
    return unresolvedDependencies(this.#plugins, id, manifest, reach, this.#booted);
  }
  /**
   * 依赖图 —— 纯查询，不改任何状态。
   * 边集与 `#orderingEdges` **一致**（必需依赖 + 已注册且版本满足的可选依赖），
   * 否则「诊断说没环、拓扑排序说有环」就成了另一种不同源。
   * @returns {{ reach: (id: string) => Set<string> }} `reach(id)` = 从 `id` 出发可达的插件集合
   *   （**不含 `id` 自身**，除非它在环上 —— 这正是判环的用法）。
   */
  #dependencyGraph() {
    return dependencyGraph(this.#plugins);
  }
  // ════════════════ 生命周期：boot / 激活 / 停用 / 移除 ════════════════

  /**
   * ★ 同步预检：`pluginId` 是否有**直接**依赖仍停在 `ready`（= 是否需要走异步收拢）。
   * 详见 host.notes.md §22。
   */
  #hasReadyDependency(pluginId) {
    return hasReadyDependency(this.#plugins, pluginId);
  }
  /**
   * ★★ 按需激活的**依赖收拢**：把 `pluginId` 的必需依赖里仍在等触发的懒插件
   *  （含它们自己的依赖，递归）先拉起来。
   * 详见 host.notes.md §23。
   *
   * @param {string} pluginId
   */
  async #activateReadyDependencies(pluginId) {
    const record = this.#plugins.get(pluginId);
    if (!record) return;
    for (const depId of Object.keys(record.manifest.dependencies)) {
      const dep = this.#plugins.get(depId);
      if (!dep || dep.state !== LifecycleState.READY) continue;
      await this.#activateReadyDependencies(depId);   // 先收拢它自己的依赖（递归，先深后己）
      await this.#serializeLifecycle(depId, async () => {
        if (this.#plugins.get(depId) !== dep || dep.state !== LifecycleState.READY) return;
        await this.#activatePluginNow(depId);
        this.log('info', `Lazy plugin '${depId}' activated as a dependency of '${pluginId}'`);
      });
    }
  }

  /**
   * 启动宿主运行时 (按依赖拓扑依次激活所有已注册插件)
   *
   * ★ `manifest.activation === 'lazy'` 的插件**不激活**：登记后停在 `ready`，等触发
   *   （显式 `activatePlugin`，或首次派发它登记的动作）。不写该字段的插件一律 `eager`
   *   ⇒ **现有行为逐字不变**。
   */
  async boot() {
    this.log('info', 'CordiumHost booting...');
    const order = this.#resolveTopologicalOrder();

    // 部分失败必须回滚：否则某个插件激活失败时，先前已激活的插件会停留在 ACTIVE，
    // 宿主处于半启动状态，调用方重试 boot() 还会因重复注册再次抛错，无法自愈。
    const activated = [];
    const readied = [];
    // ★ 级联停用配套：被【显式停用】的插件不得被 boot 顺手拉起（此前 deactivate a → 注册 b → boot ⇒ a 复活）。
    // 详见 host.notes.md §24。
    const unavailable = new Set();
    const deferred = new Set();
    try {
      for (const id of order) {
        const rec = this.#plugins.get(id);
        // ★ 拓扑序是开跑前的快照：途中被 unregisterPlugin 移除的插件直接跳过。
        if (!rec) continue;
        const deps = Object.keys(rec.manifest.dependencies);
        if (rec.disabledByUser || deps.some(d => unavailable.has(d))) {
          unavailable.add(id);
          continue;
        }
        const isLazy = rec.manifest.activation === ActivationPolicy.LAZY;
        // ★ 已经是活的（重复 boot 到已激活的懒插件）⇒ **不得**改写成 ready，
        // 详见 host.notes.md §25。
        if (isLazy && !isLiveState(rec.state)) {
          // 依赖里若有【永远起不来】的，它连"等触发"都算不上 —— 不置 ready，等条件具备的自然会被拉起
          if (deps.some(d => deferred.has(d) && this.#plugins.get(d)?.manifest.activation !== ActivationPolicy.LAZY)) {
            deferred.add(id);
            continue;
          }
          const beforeReady = rec.state;
          this.#setState(rec, LifecycleState.READY);
          if (beforeReady !== LifecycleState.READY) readied.push([id, rec, beforeReady]);
          deferred.add(id);
          this.log('info', `Plugin '${id}' is ready (lazy: waiting to be triggered)`);
          continue;
        }
        // ★ 急切插件：必需依赖只要还没【跑过 activate】（等触发的懒依赖也算）就不能上线。
        //   否则会以 dependency_inactive 让整次 boot 失败回滚 —— 而那不是错误，只是"还没到时候"。
        if (deps.some(d => deferred.has(d) || !hasRunActivate(this.#plugins.get(d)?.state))) {
          deferred.add(id);
          continue;
        }
        // ★ 只把【本次调用真正启动的】记进回滚清单。
        // 详见 host.notes.md §26。
        const before = rec.state;
        await this.activatePlugin(id);
        if (before !== LifecycleState.ACTIVE) activated.push([id, rec]);
      }
    } catch (error) {
      for (const [id, rec] of activated.reverse()) {
        try {
          // ★ 走内部路径：回滚不是「用户停用」，不得打上 disabledByUser（否则修好后重试 boot 起不来）。
          // ★ 按【本次启动的那条记录】回滚：途中被移除后同 id 重新注册的是另一个插件，不归本次 boot 管。
          await this.#serializeLifecycle(id, async () => {
            if (this.#plugins.get(id) === rec) await this.#deactivatePluginNow(id);
          });
        } catch (rollbackError) {
          this.#logFailure('warn', `Rollback of plugin '${id}' failed`, rollbackError, id);
        }
      }
      for (const [id, rec, priorState] of readied.reverse()) {
        if (this.#plugins.get(id) === rec && rec.state === LifecycleState.READY) {
          this.#setState(rec, priorState);
        }
      }
      this.#setBooted(false);
      this.#logFailure('error', 'CordiumHost boot failed and rolled back', error);
      throw error;
    }

    this.#setBooted(true);
    this.log('info', 'CordiumHost booted successfully');
  }

  /** `booted` 在稳定面 ⇒ 真翻转才记账（重复 boot 成功不该让订阅方白拉一次） */
  #setBooted(value) {
    if (this.#booted === value) return;
    this.#booted = value;
    this.#touchRegistry();
  }

  /**
   * 把同一个插件的生命周期迁移【串行化】。
   * 详见 host.notes.md §27。
   *
   * @param {string} pluginId
   * @param {() => Promise<any>} task
   * @returns {Promise<void>}
   */
  #serializeLifecycle(pluginId, task) {
    const record = this.#plugins.get(pluginId);
    if (!record) return task();   // 交给内层抛出「未注册」的原始错误

    const idle = record.pending === 0;
    record.pending += 1;
    const clear = () => { record.pending -= 1; };

    const previous = record.transition;
    let resolve, reject;
    /** @type {Promise<void>} */
    const run = new Promise((res, rej) => { resolve = res; reject = rej; });
    // 任务会同步广播状态，监听器重入前必须先占住队尾。
    record.transition = run.then(clear, clear);
    try {
      // 空闲时同步起步；排队时等上一条结束，上一条失败也不阻断后续任务。
      resolve(idle ? task() : previous.then(task, task));
    } catch (err) {
      reject(err);
    }
    return run;
  }

  /**
   * 生命周期超时报文的补充说明：同一插件后面还有排队的启停请求时，钩子可能正在等它们（见 #serializeLifecycle）。
   * 详见 host.notes.md §28。
   *
   * @param {{ pending: number }} record
   */
  #queuedLifecycleHint(record) {
    const queued = record.pending - 1;
    if (queued <= 0) return '';
    return `; ${queued} lifecycle request(s) for this plugin are queued behind it — `
      + `a hook that awaits one of them waits for itself (the hook keeps running after the timeout)`;
  }

  /**
   * 激活单个插件及其生命周期
   * @param {string} pluginId
   */
  activatePlugin(pluginId) {
    assertStringArg('activatePlugin', 'pluginId', pluginId);
    // ★ 捕获【调用时刻】的记录：排队期间该 id 可能被移除、甚至重新注册，
    //   旧调用不得作用到新记录上（按 id 重查会拿到另一个插件）。
    const record = this.#plugins.get(pluginId);
    const run = this.#serializeLifecycle(pluginId, async () => {
      if (this.#plugins.get(pluginId) !== record) throw new CordiumError(ErrorCode.PLUGIN_NOT_FOUND, `Plugin '${pluginId}' not found`);
      // ★ 按需激活：显式激活一个懒插件时，它自己的懒依赖也要跟着起来
      // 详见 host.notes.md §29。
      if (this.#hasReadyDependency(pluginId)) await this.#activateReadyDependencies(pluginId);
      await this.#activatePluginNow(pluginId);
      record.disabledByUser = false;
    });
    // ★ 提供者回来了 ⇒ 把当初被【级联】停掉的依赖方按依赖顺序拉回来。
    return run.then(() => this.#resumeCascaded(pluginId));
  }

  /**
   * 依赖检查：插件的每个【必需】依赖都必须已注册、版本满足、且处于 ACTIVE。
   * 详见 host.notes.md §30。
   */
  #assertDependenciesActive(pluginId, record) {
    return assertDependenciesActive(this.#plugins, pluginId, record);
  }
  /** 直接依赖 pluginId（必需依赖）的插件 ID 列表 */
  #dependentsOf(pluginId) {
    return dependentsOf(this.#plugins, pluginId);
  }
  /**
   * ★ 级联停用 —— 先停依赖方（递归），再停提供者。
   *   被级联停掉的插件打上 stoppedByCascade，提供者重新激活时会被拉回来。
   */
  async #stopDependents(pluginId) {
    const isLive = (rec) => !!rec && isLiveState(rec.state);
    // ★ 一轮停完要重新取名单，直到没有活的依赖方：停用途中提供者仍是 ACTIVE，
    //   期间新注册 / 新激活的依赖方不在上一轮名单里 ⇒ 只跑一轮会留下依赖已下线却仍 ACTIVE 的插件。
    for (let live = this.#dependentsOf(pluginId); live.some(id => isLive(this.#plugins.get(id)));
      live = this.#dependentsOf(pluginId)) {
      for (const depId of live) {
        const dep = this.#plugins.get(depId);
        // ★ 循环里有 await：后面的依赖方可能已被移除（dep 为空），或排队期间被移除后同 id 重新注册。
        if (!isLive(dep)) continue;
        await this.#serializeLifecycle(depId, async () => {
          if (this.#plugins.get(depId) !== dep) return;
          await this.#stopDependents(depId);
          // ★ `ready` 的依赖方没有东西可拆，但要记住「它被级联停过」：
          //   提供者回来时才能把它放回 `ready`（否则它会永远留在 `disabled`，
          //   而它本来只是「还没触发」而已）。
          if (!isLiveState(dep.state)) return;
          if (dep.state === LifecycleState.READY) {
            this.#setState(dep, LifecycleState.DISABLED);
            dep.stoppedByCascade = true;
            // ★ 记住「它是在【等触发】的状态下被连累的」——否则恢复时无从分辨
            //   它原本是 ready 还是 active（两者都会变成 disabled），
            //   而这两种情况的正确恢复动作**不同**（回 ready vs 重新激活）。
            dep.stoppedWhileReady = true;
            this.log('info', `Lazy plugin '${depId}' was moved back to disabled because its dependency '${pluginId}' was deactivated`);
            return;
          }
          await this.#deactivatePluginNow(depId);
          dep.stoppedByCascade = true;
          dep.stoppedWhileReady = false;
          this.log('info', `Plugin '${depId}' stopped because its dependency '${pluginId}' was deactivated`);
        });
      }
    }
  }

  /** 提供者重新上线后，恢复被级联停用的依赖方（依赖仍不齐的留在原地，不报错） */
  async #resumeCascaded(pluginId) {
    for (const depId of this.#dependentsOf(pluginId)) {
      const dep = this.#plugins.get(depId);
      // ★ 同 #stopDependents：循环里有 await，后面的依赖方可能已被移除。
      if (!dep || !dep.stoppedByCascade || dep.disabledByUser) continue;
      // ★ 依赖必须【真的跑过 activate】才算就绪 —— `hasRunActivate` 而非 `isLiveState`：
      //   一个 `ready` 的提供者被当成已上线，消费者取服务时才炸（见 hasRunActivate 的注释）。
      const ready = Object.keys(dep.manifest.dependencies)
        .every(d => hasRunActivate(this.#plugins.get(d)?.state));
      if (!ready) continue;
      // ★★ `stoppedByCascade` 的语义是「**它只是被连累，该恢复原样**」——
      //   所以这里对懒插件**不能**一律退回 `ready`。
      // 详见 host.notes.md §31。
      const wasWaiting = dep.stoppedWhileReady === true;
      dep.stoppedByCascade = false;
      dep.stoppedWhileReady = false;
      if (dep.manifest.activation === ActivationPolicy.LAZY && wasWaiting) {
        this.#setState(dep, LifecycleState.READY);
        this.log('info', `Lazy plugin '${depId}' is ready again after its dependency '${pluginId}' came back`);
        continue;
      }
      // 已激活过的懒插件走下面的正常激活路径 ⇒ 恢复激活（不是「退回等触发」）
      try {
        await this.activatePlugin(depId);   // 递归恢复它自己的级联依赖方
      } catch (err) {
        this.#logFailure('warn', `Failed to resume plugin '${depId}' after '${pluginId}' came back`, err, depId);
      }
    }
  }

  async #activatePluginNow(pluginId) {
    const record = this.#plugins.get(pluginId);
    if (!record) {
      throw new CordiumError(ErrorCode.PLUGIN_NOT_FOUND, `Plugin '${pluginId}' not found`);
    }
    if (record.state === LifecycleState.ACTIVE) return;

    try {
      this.#assertDependenciesActive(pluginId, record);
    } catch (err) {
      // ★ 先写 error 再迁移：#setState 会广播，监听器同步拉快照必须看到失败原因
      record.error = err;
      this.#setState(record, LifecycleState.FAILED);
      this.#logFailure('error', `Plugin '${pluginId}' failed to activate`, err, pluginId);
      throw err;
    }

    this.#setState(record, LifecycleState.ACTIVATING);
    const scope = new EffectScope(pluginId, {
      // ★ 注入释放回调而不是交出宿主引用：scope 会作为 ctx.scope 交给插件，
      //   它只需要「按 scope 身份释放」这两个能力，不需要认识宿主的形状。
      releaseService: (name, owner) => this.#releaseRegistration(name, owner),
      releaseUIContribution: (id, ownerId) => this.#unregisterUIContribution(id, ownerId),
      // 清理回调抛错进宿主日志（与 channel 的 onListenerError 同一口径），不再只到 console
      onDisposeError: (ownerId, err) => this.#logFailure('error', `Dispose hook of plugin '${ownerId}' threw`, err, ownerId)
    }, this.#scopeReleaseKey);
    // 私有字段仍可更新；冻结外壳防止插件伪造 active 或替换清理方法。
    Object.freeze(scope);
    record.scope = scope;

    const budget = record.lifecycleTimeoutMs ?? this.#lifecycleTimeoutMs;
    const started = Date.now();
    try {
      if (record.entry && typeof record.entry.activate === 'function') {
        const ctx = this.#buildPluginCtx(pluginId, scope, null);
        // ★★ 第二参【一律】传 —— 没有配置时传 `{}`，不传 `undefined`。
        // 详见 host.notes.md §32。
        const config = record.entry.config ?? EMPTY_CONFIG;
        await runWithTimeout(() => record.entry.activate(ctx, config), budget, () => new CordiumError(ErrorCode.LIFECYCLE_TIMEOUT,
          `Plugin '${pluginId}' activate() did not finish within ${budget}ms (it may still be running; its scope is released, so later registrations are rejected)${this.#queuedLifecycleHint(record)}`,
          { pluginId }));
        // ★ 防御纵深 —— **本检查在当前代码路径上不可达**，保留是刻意的。按本仓既有口径，
        //   纵深防御要标清【防什么 / 代价 / 不可达的证据】三者（见 design/ 与测试目录里另外四处同形记录）：
        // 详见 host.notes.md §33。
        if (!scope.active) {
          throw new CordiumError(ErrorCode.SCOPE_OWNED_BY_HOST,
            `Plugin '${pluginId}' disposed its own scope during activate() — `
            + `a plugin must not release the scope the host owns`
          );
        }
      }
      record.activationMs = Date.now() - started;
      this.#setState(record, LifecycleState.ACTIVE);
      // ★ 成功后必须清掉上一次的失败痕迹，否则 getDiagnostics() 会出现
      //   「state=active 却还挂着旧 error」的自相矛盾输出，误导排障。
      record.error = undefined;
      this.log('info', `Plugin activated: ${pluginId}`);
    } catch (err) {
      record.activationMs = Date.now() - started;
      // ★ 先写 error 再迁移：#setState 会广播，监听器同步拉快照时 failed 记录必须带着这次的原因
      //   （反过来写，回调里读到的 error 是 describeError(undefined) ⇒ 字符串 "undefined"）
      record.error = err;
      this.#setState(record, LifecycleState.FAILED);
      await scope.dispose(this.#scopeReleaseKey, { timeoutMs: budget });
      record.scope = null;
      this.#logFailure('error', `Plugin '${pluginId}' failed to activate`, err, pluginId);
      throw err;
    }
  }

  /**
   * 停用单个插件并彻底清理作用域
   * @param {string} pluginId
   */
  deactivatePlugin(pluginId) {
    assertStringArg('deactivatePlugin', 'pluginId', pluginId);
    // ★ 未知 id 响亮拒绝（此前静默返回 undefined）—— 与 activatePlugin / unregisterPlugin 口径一致。
    //   静默成功会把「id 拼错」伪装成「停用成功」，是本仓反复出现的「拼错值静默失效」同形。
    const record = this.#plugins.get(pluginId);
    if (!record) throw new CordiumError(ErrorCode.PLUGIN_NOT_FOUND, `Plugin '${pluginId}' not found`);
    // ★ 捕获调用时刻的记录：排队期间被移除 / 重新注册 ⇒ 旧调用作废（空操作）。
    return this.#serializeLifecycle(pluginId, () => {
      if (this.#plugins.get(pluginId) !== record) return undefined;
      // ★ 显式停用 = 用户意图：boot() 不得再顺手拉起它；级联恢复也不碰它。
      record.disabledByUser = true;
      record.stoppedByCascade = false;
      // ★★ 从未启动过的插件（`discovered`）也要落 `disabled`。
      // 详见 host.notes.md §34。
      if (record.state === LifecycleState.DISCOVERED) {
        this.#setState(record, LifecycleState.DISABLED);
        return;
      }
      // ★ 没有活着的依赖方时【同步】进入停用（不多加一跳微任务）——
      //   保持「调用返回那一刻 state 已是 stopping」这条既有契约（见 #serializeLifecycle 注释）。
      const live = this.#dependentsOf(pluginId).some(id => isLiveState(this.#plugins.get(id).state));
      if (!live) return this.#deactivatePluginNow(pluginId);
      return this.#stopDependents(pluginId).then(() => this.#deactivatePluginNow(pluginId));
    });
  }

  async #deactivatePluginNow(pluginId) {
    const record = this.#plugins.get(pluginId);
    if (!record) return;
    // ★★ `ready` 的插件也要能停 —— 它什么都没跑过（没有 scope、没有挂钩子），
    //   直接落 `disabled` 即可，**不能**走下面的 STOPPING 流程去 dispose 一个 null scope。
    // 详见 host.notes.md §35。
    if (record.state === LifecycleState.READY) {
      this.#setState(record, LifecycleState.DISABLED);
      this.log('info', `Plugin deactivated while waiting to be triggered: ${pluginId}`);
      return;
    }
    if (record.state !== LifecycleState.ACTIVE) return;

    this.#setState(record, LifecycleState.STOPPING);
    this.log('info', `Deactivating plugin: ${pluginId}`);

    // deactivate() 与清理回调共用一份预算 ⇒ 停用在预算内【一定】走到 disabled
    const budget = record.lifecycleTimeoutMs ?? this.#lifecycleTimeoutMs;
    const deadline = budget > 0 ? Date.now() + budget : Infinity;
    try {
      if (record.entry && typeof record.entry.deactivate === 'function') {
        await runWithTimeout(() => record.entry.deactivate(), budget, () => new CordiumError(ErrorCode.LIFECYCLE_TIMEOUT,
          `Plugin '${pluginId}' deactivate() did not finish within ${budget}ms (it may still be running)${this.#queuedLifecycleHint(record)}`, { pluginId }));
      }
    } catch (err) {
      this.#logFailure('warn', `Error during plugin deactivate hook for ${pluginId}`, err, pluginId);
    } finally {
      if (record.scope) {
        // 预算用尽也给清理回调一个最小窗口（1ms）；宿主自有释放不受预算影响，一定执行
        const left = deadline === Infinity ? 0 : Math.max(1, deadline - Date.now());
        await record.scope.dispose(this.#scopeReleaseKey, { timeoutMs: left });
        record.scope = null;
      }
      this.#setState(record, LifecycleState.DISABLED);
      this.log('info', `Plugin deactivated and scope released: ${pluginId}`);
    }
  }

  /**
   * 移除插件：停用（若 ACTIVE）→ 从宿主删除全部记录；之后同 id 可重新注册。
   *
   * ★ 有【必需】依赖方时拒绝，报出名单 —— 不级联移除（同 VS Code 卸载不级联，#12957）。
   *   cordis 守的是同一不变式（提供者卸载时不得留有活的依赖方），但做法是先把依赖方卸回待定态；
   *   本内核没有「待定」态，依赖缺席即 boot 报 `Missing dependency` ⇒ 只能拒绝，不能代删。
   * ★ 可选依赖方不阻断：它们按「缺席」设计，移除后取服务得 `optional_unavailable`。
   * ★ 刻意保留：manifest 诊断（历史事实，不随插件消失）。注册代次来自契约级单调计数器，
   *   重新注册必然换号，旧句柄不会「复活」。
   * ★ 停用钩子期间若注册了新的必需依赖方 ⇒ 拒绝删除，插件保持【已停用】（不回滚激活）。
   * ⚠️ 错误通道有两种：入口处的 not found / 有依赖方是【同步抛出】（零副作用）；
   *   排队后在任务体内复验失败的是【Promise 拒绝】。
   *   ★ 调用方用 `try { await … } catch` 可统一接住两者；但**测试里**写 `assert.rejects(() => …)`
   *     **接不住同步抛** —— Node 官方逐字「In both cases the error handler is skipped」，
   *     匹配器不会被求值。包一层 `async () => …` 才走正常断言路径（同 replacePlugin 的注释）。
   *
   * @param {string} pluginId
   */
  unregisterPlugin(pluginId) {
    assertStringArg('unregisterPlugin', 'pluginId', pluginId);
    const record = this.#plugins.get(pluginId);
    if (!record) throw new CordiumError(ErrorCode.PLUGIN_NOT_FOUND, `Plugin '${pluginId}' not found`);
    const assertNoDependents = () => {
      const dependents = this.#dependentsOf(pluginId);
      if (dependents.length > 0) {
        throw new CordiumError(ErrorCode.PLUGIN_HAS_DEPENDENTS,
          `Cannot unregister plugin '${pluginId}': required by ${dependents.map(id => `'${id}'`).join(', ')}`
        );
      }
    };
    assertNoDependents();

    return this.#serializeLifecycle(pluginId, async () => {
      // ★ 排队期间可能已被移除，或有新依赖方注册 ⇒ 任务体内重新校验
      if (this.#plugins.get(pluginId) !== record) throw new CordiumError(ErrorCode.PLUGIN_NOT_FOUND, `Plugin '${pluginId}' not found`);
      assertNoDependents();

      await this.#deactivatePluginNow(pluginId);
      // ★ 停用钩子是插件代码，可能在期间注册新的依赖方 ⇒ 删除前再验一次（失败则保持已停用、不删除）。
      assertNoDependents();
      const lastState = record.state;
      this.#plugins.delete(pluginId);
      this.#pluginPermissions.delete(pluginId);
      this.#pluginDependencies.delete(pluginId);
      this.#pluginOptionalDependencies.delete(pluginId);
      // ★ `to` = null 表示「已不在表里」。★ 位置在删除【之后】—— 通知必须晚于事实，
      //   否则监听器回调里去查 `getDiagnostics()` 还会看到这个插件。
      this.#announcePresence(pluginId, lastState, null);
      this.log('info', `Plugin unregistered: ${pluginId}`);
    });
  }

  // ════════════════ 插件 ctx（插件能拿到的全部能力都从这里出） ════════════════

  /**
   * 构造插件 ctx。
   * 详见 host.notes.md §36。
   *
   * @param {string} pluginId
   * @param {import('./scope.mjs').EffectScope} scope
   * @param {string | symbol | null} scopeKey 作用域键；`null` = 全局，symbol = 私有作用域
   * @returns {PluginContext}
   */
  #buildPluginCtx(pluginId, scope, scopeKey) {
    const record = this.#plugins.get(pluginId);

    const publish = (mode, name, args) => {
      if (!scope.active) {
        throw new CordiumError(ErrorCode.SCOPE_DISPOSED, `Plugin '${pluginId}' cannot publish '${name}': its scope is already disposed`);
      }
      return this.#channel.dispatch(mode, name, scopeKey ?? undefined, args);
    };
    // ★ 取用侧同样要过【这个 ctx 自己的】生命周期门：宿主侧的鉴权只按 id 查状态，
    //   同 id 重新激活后旧 ctx 会被当成新插件放行（旧 ctx 属于已结束的那一次激活）。
    const assertLive = (what) => {
      if (!scope.active) {
        throw new CordiumError(ErrorCode.SCOPE_DISPOSED, `Plugin '${pluginId}' cannot ${what}: its scope is already disposed`);
      }
    };

    // 同名子作用域复用 ctx，让链式 scoped() 的后续子作用域也只登记一次。
    const joined = new Map();

    // ★ ctx 本身浅冻结 —— 与 manifest 同一口径（内核交给插件的一切都不可变）。
    //   scope 的外壳也已冻结，内部私有字段仍可维护生命周期；其余值都是函数 / 已冻结的 manifest。
    //   插件改 ctx 本就提不了权（身份、作用域键都走闭包），这里防的是「把 ctx 当储物柜 / 替换方法」的自伤与不一致。
    return Object.freeze({
      pluginId,
      // ★ 交付【冻结副本】。宿主鉴权读的是 pluginPermissions / pluginDependencies，
      //   与此对象无关 —— 插件改它既提不了权，也不会污染宿主的诊断输出。
      manifest: freezeManifestForPlugin(record.manifest),
      scope,
      // ★ 第三参 selectAsActive 已随「选主」一并移除：一个名字一个提供者，注册者即活动提供者。
      //   作用域实现由 scoped(ctx) 提供，注册进的是【该作用域自己那一格】。
      provideService: (name, impl) => this.#registerService(name, pluginId, impl, scope, scopeKey),
      // ★ 身份由【闭包】注入，插件无法自证为别人（与 dispatch 的既有模式一致）
      getService: (name) => { assertStringArg('ctx.getService', 'serviceName', name); assertLive(`get service '${name}'`); return this.#getService(name, pluginId, scopeKey, scope); },
      /**
       * 订阅一个服务名的生命周期变化。
       * 详见 host.notes.md §37。
       */
      watchService: (name, listener) => this.#watchServiceForPlugin(pluginId, scope, name, listener),
      /**
       * 订阅**任意插件**的状态变更（启用 / 停用 / 激活失败 / 进入等触发…）。
       * 详见 host.notes.md §38。
       *
       * @param {(change: {id: string, from: string | null, to: string | null, revision: number}) => void} listener 收到冻结的轻量元数据
       * @returns {() => boolean} 退订函数（作用域会托管它，插件停用后自动摘除）
       */
      watchPluginState: (listener) => this.#watchPluginStateForPlugin(pluginId, scope, listener),

      // ───────── 作用域 ─────────
      /**
       * 派生一个绑定了作用域的 ctx。
       * 详见 host.notes.md §39。
       *
       * @param {string} label
       * @returns {PluginContext} 新的 ctx
       */
      scoped: (label) => {
        if (typeof label !== 'string' || !label) {
          throw new CordiumError(ErrorCode.INVALID_ARGUMENT, `ctx.scoped(label) requires a non-empty string label`);
        }
        // ★★ 用 ensureScope 而不是 declareScope：**加入不改写**。
        // 详见 host.notes.md §40。
        const joinedCtx = joined.get(label);
        if (joinedCtx !== undefined) {
          assertLive(`derive scope '${label}'`);
          return joinedCtx;
        }
        const requested = scopeKey ?? null;
        const binding = this.#channel.ensureScope(label, requested);
        // 请求的层级与实际不符 ⇒ 照常返回实际那个，但留痕（不改写、也不打红）
        if (!binding.created && binding.parent !== requested) {
          this.#channel.onScopeConflict(label, binding.parent, requested);
        }
        // ★ 加入/新建都是【效果】：随插件停用自动释放（引用计数 -1，归零才真正回收）。
        //   失败必须回滚计数 —— 否则计数虚高，这个键就永远回收不掉了。
        try {
          // ★ 一次性：同一次声明只能归还一次（插件即使拿到这个闭包反复调用也无效）
          let released = false;
          scope.addHostDisposer(() => {
            if (released) return;
            released = true;
            this.#channel.releaseScope(binding.key);
          }, this.#scopeReleaseKey);
        } catch (error) {
          this.#channel.releaseScope(binding.key);
          throw error;
        }
        const childCtx = this.#buildPluginCtx(pluginId, scope, binding.key);
        joined.set(label, childCtx);
        return childCtx;
      },

      /**
       * ★ 派生一个【私有】作用域 —— 每次调用都是全新的一格，别的【作用域】蹭不到。
       * 详见 host.notes.md §41。
       *
       * @returns {PluginContext} 绑定到新私有作用域的新 ctx
       */
      privateScope: () => {
        // ★ 生命周期门禁：与 `scoped()` 对齐。
        // 详见 host.notes.md §42。
        if (!scope.active) {
          throw new CordiumError(ErrorCode.SCOPE_DISPOSED, `Scope for ${pluginId} is already disposed (privateScope rejected)`);
        }
        return this.#buildPluginCtx(pluginId, scope, Symbol('cordium.private-scope'));
      },

      // ───────── 信息中转层入口 ─────────
      // 详见 host.notes.md §43。
      on: (name, listener, options) => this.#subscribeForPlugin(pluginId, scope, name, listener, options, scopeKey),
      once: (name, listener, options) => {
        if (((typeof name === 'string' && name) || typeof name === 'symbol') && typeof listener !== 'function') {
          throw new CordiumError(ErrorCode.INVALID_ARGUMENT, `MessageChannel.subscribe('${describeValue(name)}') requires a function listener`);
        }
        let off = null;
        let fired = false;
        off = this.#subscribeForPlugin(pluginId, scope, name, (...args) => {
          if (fired) return undefined;
          fired = true;
          if (off) off();
          return listener(...args);
        }, options, scopeKey);
        return off;
      },
      // 发布侧不需要 disposer（它不持有任何东西），但【派发键】必须带上 ——
      // 否则作用域监听器收不到自己作用域的事件，而无关监听器反而全都能收到。
      // 详见 host.notes.md §44。
      emit: (name, ...args) => publish(DispatchMode.EMIT, name, args),
      parallel: (name, ...args) => publish(DispatchMode.PARALLEL, name, args),
      serial: (name, ...args) => publish(DispatchMode.SERIAL, name, args),
      waterfall: (name, ...args) => publish(DispatchMode.WATERFALL, name, args),
      registerAction: (action, options) => this.#registerAction(action, pluginId, options, scope),
      // 插件内部发起 Action 调度时，强制绑定该插件的实际真实身份，严禁外部字符串伪造
      dispatchAction: async (action, payload) => { assertStringArg('ctx.dispatchAction', 'action', action); assertLive(`dispatch '${action}'`); return this.dispatchAction(pluginId, action, payload); },
      registerUIContribution: (contribution) => this.#registerUIContribution(contribution, pluginId, scope),
      // 已删除 `ctx.ui` / `bindUIHost()`：UI 能力走普通服务契约，理由见 design/removed-apis.md §2
      log: (level, msg, data) => this.log(level, `[${pluginId}] ${describeValue(msg)}`, data)
    });
  }

  // ════════════════ 服务：提供 / 撤销 ════════════════

  /**
   * 注册服务实现
   *
   * @param {string} serviceName
   * @param {string} providerId 提供者插件 ID
   * @param {any} implementation
   * @param {import('./scope.mjs').EffectScope | null} scope
   * @param {string | symbol | null} [scopeKey] 该实现服务的逻辑作用域；null = 全局（兜底），symbol = 私有作用域。
   *   来源是 ctx.scoped(label) 的【闭包注入】，不是插件能改的字段。
   */
  #registerService(serviceName, providerId, implementation, scope, scopeKey = null) {
    // ★ 服务名类型门 —— ctx.provideService 经闭包直调本方法（此前 Symbol 抛裸 TypeError）。
    assertStringArg('provideService', 'serviceName', serviceName);
    const contract = this.#serviceContracts.get(serviceName);
    // ★ 禁止「先注册先得」自动建契约：未由宿主登记的服务一律拒绝注册。
    //   否则插件能靠抢先注册，替宿主决定该服务的安全级别。
    if (!contract) {
      throw new CordiumError(ErrorCode.UNDECLARED_SERVICE,
        `Service '${serviceName}' has no host-declared contract `
        // ★ 只指向【公开 API 角色名】，不写产品装配层的物理路径。
        // 详见 host.notes.md §45。
        + `(declare it in the host assembly layer via host.declareServiceContracts)`
      );
    }

    // ★ 生命周期门禁（放在最前）：已停用的 scope 不得再登记任何实现。
    // 详见 host.notes.md §46。
    assertScopeLive(scope,
      `Service Violation: plugin '${providerId}' cannot provide '${serviceName}' — `
      + `its scope is already disposed (a disposed plugin must not register anything)`);

    // ★ 注册端校验：提供者必须在自己 manifest 的 provides 里声明过这个服务名。
    //   没有这一条，任何插件都能拿别人的服务名注册实现，把既有提供者挤掉。
    const provider = this.#plugins.get(providerId);
    if (!provider) {
      throw new CordiumError(ErrorCode.PLUGIN_NOT_FOUND, `Provider plugin '${providerId}' is not registered`);
    }
    if (!provider.manifest.provides.includes(serviceName)) {
      throw new CordiumError(ErrorCode.PROVIDE_NOT_DECLARED,
        `Service Violation: plugin '${providerId}' is not allowed to provide '${serviceName}' `
        + `(not declared in its manifest.provides)`
      );
    }
    // ★ 接口形状门（写表之前）—— 契约声明了 methods，实现就必须全都具备。
    //   此前拼错方法名的实现照样注册成功，消费者调用时才拿到不带 code、不指向提供者的引擎级 TypeError。
    //   全局槽与作用域实现走同一判定（两者都经本函数）。
    if (contract.methods) {
      // 实现可以是 Proxy：查方法时它的陷阱抛错 ⇒ 同样算「不合契约」，不让裸错误漏出（实测）
      let missing;
      try { missing = missingMethods(implementation, contract.methods); } catch (err) {
        throw new CordiumError(ErrorCode.INVALID_IMPLEMENTATION,
          `Service Violation: plugin '${providerId}' cannot provide '${serviceName}' — inspecting the implementation threw: ${describeError(err)}`,
          { pluginId: providerId, cause: err });
      }
      if (missing.length > 0) {
        throw new CordiumError(ErrorCode.INVALID_IMPLEMENTATION,
          `Service Violation: plugin '${providerId}' cannot provide '${serviceName}' — `
          + `implementation lacks method(s) ${missing.map(n => `'${n}'`).join(', ')}`,
          { pluginId: providerId }
        );
      }
    }
    // ★ 一个名字一个提供者：撞名即拒绝（同一个 providerId 重新注册放行）。
    // 详见 host.notes.md §47。
    let bucket;
    if (scopeKey === null) {
      bucket = contract.providers;
    } else {
      bucket = contract.scopedProviders.get(scopeKey);
      if (!bucket) {
        bucket = new Map();
        contract.scopedProviders.set(scopeKey, bucket);
      }
    }

    const existingProvider = Array.from(bucket.keys()).find(pid => pid !== providerId);
    if (existingProvider) {
      throw new CordiumError(ErrorCode.PROVIDER_CONFLICT,
        `Service Violation: service '${serviceName}' is already provided by plugin `
        // ★ String(scopeKey) 不可省：私有作用域的 scopeKey 是 **Symbol**，
        // 详见 host.notes.md §48。
        + `'${existingProvider}'${scopeKey === null ? '' : ` in scope '${String(scopeKey)}'`} — plugin `
        + `'${providerId}' cannot provide it too `
        + `(one owner per service; use a registry service for multi-contribution)`,
        { pluginId: providerId }   // ★ 归因到【发起本次注册】的提供者（冲突由它引起）
      );
    }

    // ★ 本次注册的代次：契约级单调计数器领新号（见 declareServiceContract 的 epochSeq 说明）。
    //   「同 ID 重新激活后注册的新实现」与「旧实现」靠号码区分 —— 只看「在不在册 + 是否 active」做不到。
    const nextEpoch = ++contract.epochSeq;

    if (scopeKey === null) {
      contract.providers.set(providerId, implementation);
      contract.providerEpochs.set(providerId, nextEpoch);
    } else {
      bucket.set(providerId, { impl: implementation, epoch: nextEpoch, scope });
    }

    if (scope) {
      scope.trackService(serviceName);
      // ★ 归属事实记在【宿主自己这边】，记的是 scope 对象身份而非它的名字。
      //   插件能改 scope 上的字符串，但改不了宿主手里的这张表。
      if (scopeKey === null) contract.providerScopes.set(providerId, scope);
    }

    // ★ 服务变更本身也是一条【信息】—— 通过通道广播出去。
    // 详见 host.notes.md §49。
    this.#touchRegistry();
    this.#channel.broadcast(SERVICE_CHANGE, Object.freeze({
      name: serviceName,
      providerId,
      scopeKey,
      action: 'registered',
      epoch: nextEpoch
    }));
  }

  /**
   * 注销服务实现
   *
   * @param {string} serviceName
   * @param {string} providerId
   * @param {string | null} [scopeKey] 该实现所属的作用域；null = 全局槽。
   */
  #unregisterService(serviceName, providerId, scopeKey = null) {
    const contract = this.#serviceContracts.get(serviceName);
    if (!contract) return;

    let had;
    let epoch = null;
    if (scopeKey === null) {
      had = contract.providers.has(providerId);
      epoch = contract.providerEpochs.get(providerId) ?? null;
      contract.providers.delete(providerId);
      // ★ 所有权记录与代次同步清理（代次来自单调计数器，删了也不会被复用）。
      contract.providerScopes.delete(providerId);
      contract.providerEpochs.delete(providerId);
    } else {
      const scoped = contract.scopedProviders.get(scopeKey);
      had = scoped ? scoped.has(providerId) : false;
      if (scoped) {
        epoch = scoped.get(providerId)?.epoch ?? null;
        scoped.delete(providerId);
        // 空桶要收掉，否则 scopedProviders 会长期残留一堆空作用域，
        // 而 #resolveProvider 每解析一次都要在这些空桶上走一遍。
        if (scoped.size === 0) contract.scopedProviders.delete(scopeKey);
      }
    }

    // 只在实际摘掉了一个提供者时才广播 —— 避免"注销根本不存在的服务"也发通知，
    // 那会让订阅者做无谓的重建。
    if (had) {
      this.#touchRegistry();
      this.#channel.broadcast(SERVICE_CHANGE, Object.freeze({
        name: serviceName,
        providerId,
        scopeKey,
        action: 'unregistered',
        epoch
      }));
    }
  }

  /**
   * 按 scope【对象身份】反查并注销该 scope 注册过的服务。
   * 详见 host.notes.md §50。
   *
   * @param {string} serviceName
   * @param {import('./scope.mjs').EffectScope | null} scope
   */
  #releaseRegistration(serviceName, scope) {
    const contract = this.#serviceContracts.get(serviceName);
    if (!contract || !scope) return;

    // 先收集再删除：避免边遍历 Map 边改它。
    // ★ 两个槽都要扫：只扫全局槽的话，作用域实现会在插件停用时【残留成幽灵】——
    //   插件已经卸载，它的实现却还在服务表里对同作用域的其他调用方可见。
    const owned = [];
    for (const [pid, owner] of contract.providerScopes) {
      if (owner === scope) owned.push([pid, null]);
    }
    for (const [scopeKey, bucket] of contract.scopedProviders) {
      for (const [pid, entry] of bucket) {
        if (entry.scope === scope) owned.push([pid, scopeKey]);
      }
    }
    for (const [pid, scopeKey] of owned) {
      this.#unregisterService(serviceName, pid, scopeKey);
    }
  }

  // ════════════════ 服务：取用 / 解析 / 鉴权 ════════════════

  /**
   * 插件取服务入口 —— 带访问门禁，调用方身份【必须显式传入】。
   *
   * 身份由 ctx.getService 的闭包注入（见 activatePlugin），插件无法伪造成别的插件；
   * 宿主装配代码请改用 getInternalService()，不要从这里走。
   *
   * @param {string} serviceName
   * @param {string} callerPluginId 调用方插件 ID（缺省即拒绝，不得默认放行）
   * @param {string | null} [scopeKey] 调用方的作用域；null = 全局。
   *   来源是 ctx.scoped(label) 的【闭包注入】，不是插件能传的参数。
   */
  getService(serviceName, callerPluginId, scopeKey = null) {
    return this.#getService(serviceName, callerPluginId, scopeKey, null);
  }

  /**
   * @param {import('./scope.mjs').EffectScope | null} consumerScope 经 ctx 取用时为【这一次激活】的 scope。
   *   ★ 句柄失效判定此前只按 id 查消费者状态 ⇒ 同 id 重新激活后，上一次激活拿到的
   *   旧句柄复活（与 ctx 的 assertLive「旧 ctx 不得当成新激活」口径矛盾）。带上 scope 后按对象身份判。
   *   宿主直接调公开 getService 时为 null（没有 ctx 可言），退回按 id 判。
   */
  #getService(serviceName, callerPluginId, scopeKey, consumerScope) {
    // ★ 服务名类型门 —— ctx.getService 经闭包直调本方法，绕过了公开 getService 的入口门（此前 Symbol 抛裸 TypeError）。
    assertStringArg('getService', 'serviceName', serviceName);
    const contract = this.#serviceContracts.get(serviceName);
    if (!contract) {
      throw new CordiumError(ErrorCode.UNDECLARED_SERVICE, `Service '${serviceName}' is not declared by host`);
    }
    // ★ 身份缺失不得放行：否则「不传身份」就成了布尔豁免的马甲。
    if (!callerPluginId) {
      throw new CordiumError(ErrorCode.IDENTITY_REQUIRED,
        `Service '${serviceName}' requires an explicit caller identity; `
        + `host assembly code must use getInternalService() instead of getService()`
      );
    }
    // ★ 身份类型门：**truthy 非字符串**（Symbol / 对象 / 数字）此前直落下面各处的
    //   `'${callerPluginId}'` 模板字面量 ⇒ 引擎级 TypeError（无码）。本仓口径「公开 API 的非法输入
    //   一律带码」。falsy 仍走上面的 identity_required，语义不变 —— 故门放在这条之后。
    assertStringArg('getService', 'callerPluginId', callerPluginId);
    // 先检查调用方状态与 internal 契约，避免未注册调用方或插件从 no_provider 推断内部服务是否有提供者。
    assertCallerAndInternalAccess({
      serviceName,
      contract,
      callerPluginId,
      caller: this.#plugins.get(callerPluginId)
    });
    // ★ 可选依赖的提供者【不可用】⇒ 统一返回 optional_unavailable。
    // 详见 host.notes.md §51。
    if (contract.optionalProvider) {
      const providerId = contract.optionalProvider;
      const providerPlugin = this.#plugins.get(providerId);
      if (!providerPlugin) {
        throw optionalUnavailable(serviceName, `provider '${providerId}' is not installed`);
      }
      // 版本兼容性由【调用方自己声明的可选范围】决定；读宿主快照，不读插件可改的对象
      const expectedRange = this.#pluginOptionalDependencies.get(callerPluginId)?.get(providerId);
      if (expectedRange && !satisfiesSemVer(providerPlugin.manifest.version, expectedRange)) {
        throw optionalUnavailable(
          serviceName,
          `provider '${providerId}' v${providerPlugin.manifest.version} does not satisfy `
          + `the declared optional range '${expectedRange}'`
        );
      }
    }

    // 走到这里说明它不是「可选依赖不可用」，那就是真异常：根本没有提供者。
    // 详见 host.notes.md §52。
    const resolved = this.#resolveProvider(contract, scopeKey);
    if (!resolved) {
      // ★ 可选提供者【已安装但未激活】（例如被用户停用）同样是「可选依赖不可用」——
      //   此前这里报通用错误，调用方拿不到约定的 optional_unavailable，无法按设计降级。
      //   ⚠️ 只看「未激活」：已 ACTIVE 却没注册服务仍是【真异常】，不得被降级吞掉
      //   （service-access「版本兼容且已安装」用例守护）。
      const optional = contract.optionalProvider && this.#plugins.get(contract.optionalProvider);
      if (optional && optional.state !== LifecycleState.ACTIVE) {
        throw optionalUnavailable(serviceName, `provider '${contract.optionalProvider}' is not active`);
      }
      throw new CordiumError(ErrorCode.NO_PROVIDER, `Service '${serviceName}' has no active providers`);
    }

    // ★ 门禁用【解析出来的那个提供者】判依赖声明，与下面拿到的是同一个。
    this.#assertServiceAccess(serviceName, contract, callerPluginId, resolved.providerId);

    // ★ 位置 3：捕获【该提供者】的代次，以及它落在哪个槽 —— 两者共同构成"我拿到的是哪一份注册"。
    const { providerId, impl, epoch, slotKey } = resolved;

    // ★ 返回【包装句柄】而非裸实现：提供者注销 / 重新注册 / 提供者或消费者停用后，
    //   之前发出去的句柄都必须失效 —— 否则停用的插件仍能拿着旧引用继续操作世界。
    return wrapServiceHandle(serviceName, impl, () => {
      const current = this.#serviceContracts.get(serviceName);
      if (!current) return `service '${serviceName}' is gone`;
      // ★ 顺序要紧：先判"还在不在"，再判"是不是同一代"。
      // 详见 host.notes.md §53。
      const slotAlive = slotKey === null
        ? current.providers.has(providerId)
        : (current.scopedProviders.get(slotKey)?.has(providerId) ?? false);
      if (!slotAlive) {
        return `provider '${providerId}' was unregistered`;
      }
      // 纵深防御：我这一格还在，不代表解析还会落到我头上 ——
      // 作用域链上的拓扑变了（比如旁边新开了个更近的作用域注册了同服务的实现）也会把我挤掉。
      const still = this.#resolveProvider(current, scopeKey);
      if (!still || still.providerId !== providerId || still.slotKey !== slotKey) {
        return `provider '${providerId}' is no longer the active provider`;
      }
      if (still.epoch !== epoch) {
        return `provider '${providerId}' was re-registered (epoch ${epoch} → ${still.epoch})`;
      }
      // 只拒绝【终态】（disabled / failed）：ACTIVATING / ACTIVE / STOPPING 都允许。
      // 详见 host.notes.md §54。
      const provider = this.#plugins.get(providerId);
      if (!provider || isTerminated(provider.state)) {
        return `provider '${providerId}' is no longer active`;
      }
      const consumer = this.#plugins.get(callerPluginId);
      if (!consumer || isTerminated(consumer.state)) {
        return `consumer '${callerPluginId}' is no longer active`;
      }
      if (consumerScope && !consumerScope.active) {
        return `consumer '${callerPluginId}' obtained this handle in an earlier activation`;
      }
      return null;
    }, providerId);
  }

  /**
   * 内部装配入口 —— 不走插件门禁。
   *
   * 【不接受】调用方身份参数：边界由【方法所属对象】决定，而不是靠传参或开关。
   * 若两个入口是「同一个函数加 internal 开关」，那只是布尔豁免的马甲。
   *
   * @param {string} serviceName
   * @param {string | symbol | null} [scopeKey] 按哪个作用域解析；null = 全局
   */
  getInternalService(serviceName, scopeKey = null) {
    assertStringArg('getInternalService', 'serviceName', serviceName);
    const contract = this.#serviceContracts.get(serviceName);
    if (!contract) {
      throw new CordiumError(ErrorCode.UNDECLARED_SERVICE, `Service '${serviceName}' is not declared by host`);
    }
    // ★ 装配代码也可以按作用域取实现（例如宿主为某个 agent 组装专属工作流时）；
    //   不传即全局，与原行为一致。
    //   ★ 第二参是【作用域键】不是身份：传一个插件 ID 进来只会被当成作用域名解析，不做鉴权（有行为门禁）。
    const resolved = this.#resolveProvider(contract, scopeKey);
    if (!resolved) {
      throw new CordiumError(ErrorCode.NO_PROVIDER, `Service '${serviceName}' has no active providers`);
    }
    return resolved.impl;
  }

  /**
   * 解析服务的活动实现（两个入口共用）
   * 详见 host.notes.md §55。
   *
   * @param {{ access: string, requiredPermission?: string, providers: Map<string, any>, providerEpochs: Map<string, number>, scopedProviders: Map<string | symbol, Map<string, any>> }} contract
   * @param {string | symbol | null} scopeKey 调用方的作用域；null = 全局，symbol = 私有作用域
   * @returns {{ providerId: string, impl: any, epoch: number, slotKey: string | symbol | null } | null}
   *   没有实现时返回 null（由调用方决定报什么错）。
   *   ★ `slotKey` 是这个实现【实际所在的槽】，它未必等于调用方的 scopeKey ——
   *     兜底到全局时 slotKey 是 null，沿祖先链命中时 slotKey 是那个祖先。
   *     句柄的"还在不在"必须按 slotKey 查，按调用方 scopeKey 查会在兜底路径上误报「已注销」。
   */
  #resolveProvider(contract, scopeKey = null) {
    return resolveProvider(contract, scopeKey, key => this.#channel.scopeAncestors(key));
  }
  /**
   * 按契约声明的 access 级别校验调用方是否有权取用该服务。
   * 详见 host.notes.md §56。
   */
  #assertServiceAccess(serviceName, contract, callerPluginId, providerId) {
    return assertServiceAccess({
      serviceName, contract, callerPluginId, providerId,
      caller: this.#plugins.get(callerPluginId),
      declaredDeps: this.#pluginDependencies.get(callerPluginId),
      grantedPerms: this.#pluginPermissions.get(callerPluginId)
    });
  }
  // 已删除 `selectActiveProvider`（全局可变单点），理由与替代方案见 design/removed-apis.md §3

  // ════════════════ 通知：订阅 / 服务变更 ════════════════

  /**
   * 插件侧订阅事件 —— 把 disposer 登记进【调用方自己的 scope】（注册即效果）。
   * 详见 host.notes.md §57。
   *
   * @param {string} pluginId 订阅者（ctx 闭包注入，出错时报归属用）
   * @param {import('./scope.mjs').EffectScope} scope
   * @param {string | symbol} name 事件名（宿主内部通知用模块私有 symbol）
   * @param {(...args: any[]) => any} listener 监听器；`Function` 是官方禁止项（typescript-eslint `no-unsafe-function-type`）
   * @param {{ prepend?: boolean, global?: boolean }} [options]
   * @param {string | symbol | null} [scopeKey] 调用方作用域，由 ctx 闭包提供
   */
  #subscribeForPlugin(pluginId, scope, name, listener, options, scopeKey) {
    // ★ scopeLabel 由【闭包】决定，并放在展开之后覆盖插件传的值 ——
    // 详见 host.notes.md §58。
    const opts = readOptions(options, 'ctx.on', ['prepend', 'global', 'scopeLabel', 'owner'], ErrorCode.INVALID_OPTION);
    const off = this.#channel.subscribe(name, listener, {
      ...opts,
      global: false,
      scopeLabel: scopeKey ?? null,
      owner: pluginId   // ★ 同理由宿主注入（ctx 闭包里的身份）：监听器出错时报的是真实归属，插件冒充不了别人
    });
    let undo;
    try {
      undo = scope.addHostDisposer(off, this.#scopeReleaseKey);   // ★ 已 dispose 的 scope 会在这里抛错
    } catch (error) {
      // ★ 登记失败必须【回滚订阅】—— 否则监听器就成了没人回收的孤儿，
      //   而这类泄漏恰恰是最难查的（功能看着正常，只是慢慢涨）。
      off();
      throw error;
    }
    // ★ 插件主动退订（或 once 触发）时，一并归还 scope 里的 disposer。
    //   此前只摘了通道里的记录，disposer 闭包留在 scope ⇒ 常驻插件反复 on/off 内存无上限增长
    //   （实测 1000 次 on/off 后 scope 里残留 1000 个 disposer）。
    return () => {
      undo();
      return off();
    };
  }

  /**
   * ★★ 插件状态变更的窄接口 —— 插件用它订阅任意插件的启停。
   * 详见 host.notes.md §59。
   *
   * @param {string} pluginId 订阅方（闭包注入，不可伪造）
   * @param {import('./scope.mjs').EffectScope} scope
   * @param {(change: {id: string, from: string | null, to: string | null, revision: number}) => void} listener
   */
  #watchPluginStateForPlugin(pluginId, scope, listener) {
    if (typeof listener !== 'function') {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT, 'watchPluginState requires a function listener');
    }
    // ★ 同 watchService：观察面事件经 `channel.broadcast` 发 ⇒ 不按作用域过滤，传 null 如实表达
    //   （传调用方 scopeKey 会写下一个永不生效的装饰性标签）。作用域只经 `scope` 决定退订托管。
    return this.#subscribeForPlugin(pluginId, scope, PLUGIN_STATE, listener, {}, null);
  }

  /**
   * ★★ 状态迁移的**唯一写入口**：改状态 + 广播。
   * 详见 host.notes.md §60。
   *
   * @param {{ state: string, manifest: import('./types.mjs').PluginManifest }} record 插件记录
   * @param {string} next 新状态
   */
  #setState(record, next) {
    const from = record.state;
    if (from === next) return;
    record.state = next;
    const revision = this.#touchRegistry();
    this.#channel.broadcast(PLUGIN_STATE, Object.freeze({ id: record.manifest.id, from, to: next, revision }));
  }

  /** 插件表**增删**同样是一次「注册表变更」—— 订阅方需要知道名单变了（from / to 为 null） */
  #announcePresence(id, from, to) {
    const revision = this.#touchRegistry();
    this.#channel.broadcast(PLUGIN_STATE, Object.freeze({ id, from, to, revision }));
  }

  /**
   * ★★ 注册表变更的**唯一记账点**：`#revision` +1，并发 `REGISTRY_CHANGE` 轻信号。
   * 详见 host.notes.md §61。
   *
   * @returns {number} 本次变更后的 revision
   */
  #touchRegistry() {
    const revision = ++this.#revision;
    this.#channel.broadcast(REGISTRY_CHANGE, Object.freeze({ revision }));
    return revision;
  }

  /**
   * 插件侧的窄服务变更订阅。
   * 详见 host.notes.md §62。
   *
   * @param {string} pluginId 订阅者（ctx 闭包注入，出错时报归属用）
   * @param {import('./scope.mjs').EffectScope} scope
   * @param {string} serviceName
   * @param {(change: { name: string, providerId: string, scopeKey: string | symbol | null, action: string, epoch: number | null }) => void} listener
   * @returns {() => boolean}
   */
  #watchServiceForPlugin(pluginId, scope, serviceName, listener) {
    // ★ 服务名类型门 —— ctx.watchService 经闭包直调本方法（此前 Symbol 抛裸 TypeError）。
    assertStringArg('watchService', 'serviceName', serviceName);
    if (!this.#serviceContracts.has(serviceName)) {
      throw new CordiumError(ErrorCode.UNDECLARED_SERVICE, `Service '${serviceName}' is not declared by host`);
    }
    if (typeof listener !== 'function') {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT, `watchService('${serviceName}') requires a function listener`);
    }
    return this.#subscribeForPlugin(
      pluginId,
      scope,
      SERVICE_CHANGE,
      change => {
        if (change.name === serviceName) listener(change);
      },
      {},
      // ★ 传 null 而非调用方作用域：本入口是【观察面】，事件经 `channel.broadcast` 发（不看 scopeLabel）
      // 详见 host.notes.md §63。
      null
    );
  }

  // ════════════════ 动作 / UI 贡献（委托 ActionRegistry / UIRegistry） ════════════════

  // ★ 动作表已抽成内部类 ActionRegistry（action-registry.mjs），这里只委托。
  #registerAction(action, ownerId, options, scope) {
    this.#actionHandlers.register(action, ownerId, options, scope);
  }

  /**
   * 执行安全受控动作调度 (严格基于调用方权限声明鉴权)
   * @param {string} callerPluginId
   * @param {string} action
   * @param {any} payload
   */
  async dispatchAction(callerPluginId, action, payload) {
    // ★ 入口字符串门：此前 Symbol / 无原型对象会流进 `Action '${action}'` 等模板字面量 ⇒ 引擎级 TypeError（无码）。
    //   本仓口径「公开 API 的非法输入一律带码」（见 error-model.test.mjs），这里补齐。
    assertStringArg('dispatchAction', 'action', action);
    assertStringArg('dispatchAction', 'callerPluginId', callerPluginId);
    // ★★ 按需激活的触发点：**首次派发一个还没有处理器的动作**时，
    //   先把所有仍在等触发的懒插件拉起来，再重试一次。
    // 详见 host.notes.md §64。
    let result;
    try {
      result = await this.#actionHandlers.dispatch(callerPluginId, action, payload);
    } catch (err) {
      if (err?.code !== ErrorCode.ACTION_NOT_FOUND) throw err;
      const woken = await this.#activateAllReady(`action '${action}' was dispatched`);
      if (woken === 0) throw err;        // 没有懒插件可拉 ⇒ 保持原来的 action_not_found 语义
      result = await this.#actionHandlers.dispatch(callerPluginId, action, payload);
    }
    return result;
  }

  /**
   * ★ 宿主**以自身身份**派发一个动作 —— `callerPluginId === HOST_CALLER`。
   *
   * ── 为什么需要这个入口 ──────────────────────────────────────────────
   *   `dispatchAction(callerPluginId, …)` 要求宿主**报一个插件 id**，而派发前会查
   *   `isCallerLive` —— 宿主自己没有插件身份，于是**只能借一个正在跑的插件**，
   *   审计日志里记下的便是那个**被借的**身份。本入口让「宿主自己干的」有**一条诚实的路**。
   *   ★ 这与 `getService` / `getInternalService` 的分工**同构**，不再是不对称的一对。
   *
   * ── 什么时候**不要**用它 ────────────────────────────────────────────
   *   需要「**代表某个插件**」时，那是**委派**（delegation），语义不同 —— 审计要能同时看到
   *   「谁在做」与「代表谁」。用 `dispatchAction(pluginId, …)` 并**如实记录你在代表谁**。
   *   ⚠️ 别把「代表某插件」做成一个**调用方自由填的字符串**：那等于把归属判据交回调用方，
   *      正是本仓第一原则①与 CWE-441（confused deputy）的同一形态。
   *
   * @param {string} action
   * @param {any} [payload]
   * @returns {Promise<any>}
   */
  async dispatchActionAsHost(action, payload) {
    return this.dispatchAction(HOST_CALLER, action, payload);
  }

  /**
   * ★ 把所有仍在等触发的懒插件拉起来（依赖按递归收拢），返回真正启动了几个。
   * 详见 host.notes.md §65。
   *
   * @param {string} reason 记日志用（说明是什么触发的）
   * @returns {Promise<number>} 成功激活的个数
   */
  async #activateAllReady(reason) {
    const wasReady = [];
    for (const [id, rec] of this.#plugins) {
      if (rec.state === LifecycleState.READY) wasReady.push([id, rec]);
    }
    for (const [id, rec] of wasReady) {
      if (this.#plugins.get(id) !== rec || rec.state !== LifecycleState.READY) continue;
      try {
        await this.activatePlugin(id);
        this.log('info', `Lazy plugin '${id}' activated because ${reason}`);
      } catch (err) {
        // 不吞：失败的懒插件进 failed，原因进日志；其它懒插件继续尝试
        this.#logFailure('warn', `Failed to activate lazy plugin '${id}' (${reason})`, err, id);
      }
    }
    // 统计整个过程里真正从 ready 走到 active 的插件数（含传递激活的懒依赖，即使依赖方自身激活失败）。
    let woken = 0;
    for (const [id, rec] of wasReady) {
      if (this.#plugins.get(id) === rec && rec.state === LifecycleState.ACTIVE) woken += 1;
    }
    return woken;
  }

  // ★ UI 贡献表已抽成内部类 UIRegistry（ui-registry.mjs），这里只委托。
  #registerUIContribution(contribution, ownerId, scope) {
    this.#uiContributions.register(contribution, ownerId, scope);
  }

  #unregisterUIContribution(contributionId, ownerId) {
    this.#uiContributions.unregister(contributionId, ownerId);
  }

  /**
   * 获取当前所有可见的 UI 贡献（副本）
   *
   * @param {string} [type] 可选。按 `type` **精确相等**过滤；**省略 ⇒ 返回全部**。
   *   「全部」是**消费者侧概念** —— 内核只做「按字符串相等过滤」，不认识任何具体 `type`
   *   （合法值由装配方登记，见 `UIRegistryQueries`）。
   * @returns {any[]} 贡献项的**副本**（逐条浅拷贝，外部改动不回写内部表）；
   *   传 `type` 时为匹配项，省略时为全部。
   */
  getUIContributions(type) {
    return this.#uiContributions.list(type);
  }

  // ════════════════ 诊断快照 ════════════════

  /**
   * ★★ 订阅「注册表变了」—— 宿主 / 装配层的 list-watch 入口（插件侧用 `ctx.watchPluginState`）。
   *
   * 载荷只有 `{ revision }`（诊断快照的不稳定面）：告诉你「现在是第 N 版」，内容自己去 `getDiagnostics()` 拉，
   *   拉到的快照 `revision >= N` 即已包含这次变化（与 K8s list → watch from resourceVersion 同形）。
   *   不推初始状态 —— 先拉一次快照，再订阅。
   *
   * ★ 为什么在宿主上：`host.events.subscribe` 只收字符串，内部信号是模块私有 symbol ⇒
   *   此前宿主**没有任何**监听注册表的路径（只能写转发插件或轮询）。
   * ⚠️ 同步送达；监听器抛错不阻断其他监听器、也不阻断触发它的那次变更（进错误日志）。
   *   送达顺序不保证与 revision 同序（见 `#touchRegistry`）⇒ 按 revision 比大小，不按到达顺序。
   *
   * @param {(change: { revision: number }) => void} listener
   * @returns {() => boolean} 退订函数（幂等；首次退订返回 true）
   */
  watchRegistry(listener) {
    if (typeof listener !== 'function') {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT, 'watchRegistry requires a function listener');
    }
    return this.#channel.subscribe(REGISTRY_CHANGE, listener, { scopeLabel: null, owner: HOST_CALLER });
  }

  /**
   * O(1) 读取单个插件的轻量只读运行态快照（不拷贝 manifest、不建依赖图、不扫描日志）。
   * 返回的对象及其 `counters` 均已冻结；未注册的插件 id 返回 `null`。
   *
   * @param {string} pluginId
   * @returns {import('./diagnostics-projection.mjs').PluginStateSnapshot | null}
   */
  getPluginState(pluginId) {
    assertStringArg('getPluginState', 'pluginId', pluginId);
    const record = this.#plugins.get(pluginId);
    return record ? pluginStateSnapshot(pluginId, record) : null;
  }

  /**
   * 获取当前运行时完整诊断拓扑 (可用于空内核自检或可视化呈现)
   *
   * ★★ **稳定性契约**（allowlist 形态，与 k6 的措辞同一口径：
   *   「Only APIs **specifically mentioned within this document** are covered by our
   *     stability guarantees. Any API not explicitly included… may be subject to breaking changes.」）
   *
   *   本快照**分成两档**，点名的那部分才承诺兼容 —— 详见 `DIAGNOSTICS_CONTRACT`：
   *     · **稳定面**（`DIAGNOSTICS_CONTRACT.stable`，按**路径**逐层给）：
   *       点名的路径与键不删、不改名、不改类型；**枚举值可增不可改**
   *       （与 OTel / K8s 一致：加一个 `state` 取值不算破坏，改掉既有字面量才是）。
   *     · **不稳定面**（`DIAGNOSTICS_CONTRACT.unstable`）：随时可改，**不承诺**。
   *       人类可读文本与条数都在这一档 —— 与 K8s 同判：官方的**人类可读输出**不是稳定的
   *       机器契约（机器读走 `-o json`）。⚠️ 本文件此前引过一句声称是 K8s 原文的英文，
   *       联网复核在**一手页面查无**（只见于第三方转述），已删 —— 不拿二手转述冒充满一手引文。
   *   ★ 未点名的路径/键**一律不承诺** —— 不是「大概稳定」，是**明确不承诺**。
   *
   * ★★ **消费方契约**：只读稳定面点名的路径，**忽略未知字段**（Tolerant Reader）。
   *   内核加字段不改契约、也不该打到消费方；反过来消费方读了不稳定面，后果自负。
   *
   * ★ `schemaVersion` 随快照交出，供消费方判「这份快照按哪版契约读」；
   *   它本身**不在稳定面**（承诺它等于承诺「版本号不会变」，自相矛盾）。
   *   ★ 稳定面发生**不兼容**改动时才递增；**增字段不算**（增字段对守约的消费方无感）。
   */
  getDiagnostics() {
    // ★ 依赖图**只建一次**：此前每个插件的 `#unresolvedDependencies` 各建一遍整图 + 各算一遍可达
    //   ⇒ 快照整体是 O(P²)（P = 插件数）。图是纯查询、与遍历顺序无关 ⇒ 提到循环外复用。
    const { reach } = this.#dependencyGraph();
    return {
      // ★★ 契约版本随快照一起交出 —— 「这份快照按哪版契约读」是**消费方**需要的，
      //   不能只写在文档里（文档不会跟着 API 调用走）。取值来自契约表，不另写字面量。
      //   ⚠️ 它本身**不在稳定面**：稳定面发生不兼容改动时它才递增，承诺它等于承诺它不变。
      schemaVersion: DIAGNOSTICS_CONTRACT.schemaVersion,
      // ★ 注册表逻辑版本号（不稳定面）：与 watchRegistry / watchPluginState 载荷里的 revision 对账
      revision: this.#revision,
      hostVersion: this.#hostVersion,
      booted: this.#booted,
      totalPlugins: this.#plugins.size,
      // ⚠️ 不再解构 `id`：它已在 MANIFEST_FIELD_TABLE.kernel 里，由下面的投影带出。
      // 详见 host.notes.md §66。
      plugins: /** @type {Array<import('./types.mjs').PluginManifest & {
        state: string, error: string | null, activationMs: number,
        unresolvedDependencies: import('./dependency-graph.mjs').UnresolvedEntry[],
        counters: import('./diagnostics-projection.mjs').PluginCounters
      }>} */ (
        Array.from(this.#plugins.entries()).map(([id, p]) =>
          pluginSnapshot(id, p, (pid, manifest) => this.#unresolvedDependencies(pid, manifest, reach))
        )
      ),
      services: Array.from(this.#serviceContracts.entries()).map(([name, c]) => serviceSnapshot(name, c)),
      actionsCount: this.#actionHandlers.size,
      permissions: [...this.#permissions].sort(),
      uiContributionsCount: this.#uiContributions.size,
      // ★ 条目逐个浅拷贝：此前交出的是审计日志条目本身，外部改 message 即篡改审计记录。
      // 详见 host.notes.md §67。
      recentLogs: this.#auditLogs.slice(-20).map(copyLogEntry),
      // ★ 错误单独给一份（带栈）：recentLogs 是共享环形，可能已被 info 冲掉
      recentErrors: this.#errorLogs.slice(-20).map(copyLogEntry),
      errorLogCount: this.#errorLogs.length,
      // ★★ Manifest 字段诊断：带 path/pluginId 归属。
      //    它【不与审计/错误日志共享环形】—— 话多的 info 插件冲不掉它；
      //    但它【有自己的上限】（maxManifestDiagnostics），超出部分丢最旧并计入 dropped。
      manifestDiagnostics: this.#manifestDiagnostics.map(d => ({ ...d, fields: [...d.fields] })),
      // ★ 超限丢弃计数：非 0 即「丢字段问题规模异常」的信号。
      //   暴露它是为了让「有界」不变成「静默」。
      manifestDiagnosticsDropped: this.#manifestDiagnosticsDropped,
      // ★ channel 私有化后的只读摘要 —— 此前外部（含测试）直读 host.channel，
      //   同时也就能改它的钩子 / 上限 / 作用域表。这里只交计数与层级，不交通道本身。
      //   作用域键可能是 symbol（私有作用域）⇒ 一律 String() 渲染，只供观察、不可回用。
      channel: {
        listeners: this.#channel.eventNames().map(name => ({ name: String(name), count: this.#channel.listenerCount(name) })),
        scopes: this.#channel.scopeKeys().map(key => {
          const parent = this.#channel.scopeParentOf(key);
          return { key: String(key), parent: parent === null ? null : String(parent) };
        })
      }
    };
  }

  // 不设测试专用访问器（见 design/removed-apis.md §4）；测试观察工具在 test/fixtures/inspect.mjs
}
