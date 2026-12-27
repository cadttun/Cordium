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
export type PluginContext = {
    pluginId: string;
    /**
     * **深只读**的 manifest 副本
     */
    manifest: import('./types.mjs').FrozenPluginManifest;
    /**
     * 本次激活的资源作用域
     */
    scope: import('./scope.mjs').EffectScope;
    provideService: (name: string, impl: object) => void;
    /**
     * 服务句柄（成员由服务契约声明，内核无从预知 ⇒ 任意）
     */
    getService: (name: string) => unknown;
    /**
     * 返回退订函数
     */
    watchService: (name: string, listener: (change: {
        name: string;
        providerId: string;
        scopeKey: string | symbol | null;
        action: string;
        epoch: number | null;
    }) => void) => (() => boolean);
    /**
     * 返回退订函数；`revision` 与 `getDiagnostics().revision` 对账
     */
    watchPluginState: (listener: (change: {
        id: string;
        from: string | null;
        to: string | null;
        revision: number;
    }) => void) => (() => boolean);
    scoped: (label: string) => PluginContext;
    privateScope: () => PluginContext;
    /**
     * 返回退订函数
     */
    on: (name: string, listener: (...args: any[]) => any, options?: object) => (() => boolean);
    /**
     * 返回退订函数
     */
    once: (name: string, listener: (...args: any[]) => any, options?: object) => (() => boolean);
    emit: (name: string, ...args: unknown[]) => void;
    parallel: (name: string, ...args: unknown[]) => Promise<unknown>;
    serial: (name: string, ...args: unknown[]) => Promise<unknown>;
    waterfall: (name: string, ...args: unknown[]) => unknown;
    registerAction: (name: string, options?: object) => void;
    dispatchAction: (name: string, payload?: unknown) => Promise<unknown>;
    registerUIContribution: (contribution: object | string) => void;
    log: (level: string, message: unknown, details?: unknown) => void;
};
export type HostEvents = {
    /**
     * 以根作用域**广播**（不等回执）；单个监听器抛错不阻断其他，错误进审计。
     */
    emit: (name: string, ...args: unknown[]) => void;
    /**
     * 中间件派发：`waterfall(name, ...args, fallback)`，最后一个参数是兜底函数。
     */
    waterfall: (name: string, ...args: unknown[]) => unknown;
    /**
     * 订阅（无标签监听器），返回退订函数。★ 宿主没有 EffectScope ⇒ 调用方须自行保管退订。
     */
    subscribe: (name: string, listener: (...args: any[]) => any) => () => boolean;
};
export declare class CordiumHost {
    #private;
    /** 宿主应用自身的版本（只读）
     * @returns {string}
     */
    get hostVersion(): string;
    /** 是否已成功 boot（只读；boot 失败回滚后为 false）
     * @returns {boolean}
     */
    get booted(): boolean;
    /** 审计日志环形缓冲上限（只读，构造时定）
     * @returns {number}
     */
    get maxLogSize(): number;
    /** 错误日志独立留存上限（只读，构造时定）
     * @returns {number}
     */
    get maxErrorLogSize(): number;
    /** Manifest 诊断留存上限（只读，构造时定）
     * @returns {number}
     */
    get maxManifestDiagnostics(): number;
    /** 动作默认执行上限毫秒数（只读，构造时定；0 或负数 = 不限）
     * @returns {number}
     */
    get defaultActionTimeoutMs(): number;
    /** 生命周期钩子（activate / deactivate + 清理回调）的默认执行上限毫秒数（只读，构造时定；0 或负数 = 不限）
     * @returns {number}
     */
    get lifecycleTimeoutMs(): number;
    /** 同时在途的动作派发数上限（只读，构造时定）
     * @returns {number}
     */
    get maxInFlightActions(): number;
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
    get events(): HostEvents;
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
    constructor(options?: {
        hostVersion?: string;
        maxLogSize?: number;
        maxErrorLogSize?: number;
        actionTimeoutMs?: number;
        lifecycleTimeoutMs?: number;
        maxInFlightActions?: number;
        maxManifestDiagnostics?: number;
        onLog?: (entry: import('./host-util.mjs').LogEntry) => void | Promise<void>;
    });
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
    log(level: string, message: unknown, details?: unknown): void;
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
    recordManifestDiagnostic(diagnostic: {
        path: string;
        pluginId: string;
        fields: readonly string[];
        severity?: string;
    }): void;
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
    declareServiceContract(serviceName: string, options?: {
        access?: string;
        requiredPermission?: string | null;
        optionalProvider?: string | null;
        methods?: readonly string[];
    }): void;
    /**
     * 登记权限名（宿主装配阶段调用，须早于注册申请这些权限的插件）。
     * 幂等；名字须与插件 id 同一字符集（小写段以 . _ - 连接）。
     *
     * ★ 收 `readonly string[]`（**只读**，本函数只遍历不修改）—— 此前写 `string[]` ⇒
     *   消费方传 `Object.freeze([...])` 的权限表报 `TS4104`（消费方实测）。
     * @param {readonly string[]} names
     */
    declarePermissions(names: readonly string[]): void;
    /**
     * ★ 声明本应用用到的 UI 贡献 `type` 值集（UI 贡献 `type` 的成员校验）。
     *
     * 与 `declarePermissions` / `declareServiceContracts` **同一位置、同一口径**：
     * 由装配方在 boot 前一次性登记，插件不得自造。
     * ⚠️ 不调它 ⇒ 不校验（保持现有行为）；调了 ⇒ 登记之外的值在**注册 UI 贡献时**抛错。
     *
     * @param {readonly string[]} types
     */
    declareUIContributionTypes(types: readonly string[]): void;
    /**
     * 批量声明服务契约（宿主装配阶段调用：由上层应用在 boot 前一次性登记全部契约）
     * @param {Record<string, { access?: string, requiredPermission?: string | null, optionalProvider?: string | null, methods?: readonly string[] }>} table
     */
    declareServiceContracts(table: Record<string, {
        access?: string;
        requiredPermission?: string | null;
        optionalProvider?: string | null;
        methods?: readonly string[];
    }>): void;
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
    registerPlugin(rawManifest: unknown, entry?: {
        activate?: (ctx: PluginContext, config?: object) => void | Promise<void>;
        deactivate?: () => void | Promise<void>;
        config?: object;
    } | null, options?: {
        lifecycleTimeoutMs?: number;
    }): void;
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
    replacePlugin(rawManifest: unknown, entry?: {
        activate?: (ctx: PluginContext, config?: object) => void | Promise<void>;
        deactivate?: () => void | Promise<void>;
        config?: object;
    } | null, options?: {
        lifecycleTimeoutMs?: number;
    }): Promise<void>;
    /**
     * 启动宿主运行时 (按依赖拓扑依次激活所有已注册插件)
     *
     * ★ `manifest.activation === 'lazy'` 的插件**不激活**：登记后停在 `ready`，等触发
     *   （显式 `activatePlugin`，或首次派发它登记的动作）。不写该字段的插件一律 `eager`
     *   ⇒ **现有行为逐字不变**。
     */
    boot(): Promise<void>;
    /**
     * 激活单个插件及其生命周期
     * @param {string} pluginId
     */
    activatePlugin(pluginId: string): Promise<void>;
    /**
     * 停用单个插件并彻底清理作用域
     * @param {string} pluginId
     */
    deactivatePlugin(pluginId: string): Promise<void>;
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
    unregisterPlugin(pluginId: string): Promise<void>;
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
    getService(serviceName: string, callerPluginId: string, scopeKey?: string | null): any;
    /**
     * 内部装配入口 —— 不走插件门禁。
     *
     * 【不接受】调用方身份参数：边界由【方法所属对象】决定，而不是靠传参或开关。
     * 若两个入口是「同一个函数加 internal 开关」，那只是布尔豁免的马甲。
     *
     * @param {string} serviceName
     * @param {string | symbol | null} [scopeKey] 按哪个作用域解析；null = 全局
     */
    getInternalService(serviceName: string, scopeKey?: string | symbol | null): any;
    /**
     * 执行安全受控动作调度 (严格基于调用方权限声明鉴权)
     * @param {string} callerPluginId
     * @param {string} action
     * @param {any} payload
     */
    dispatchAction(callerPluginId: string, action: string, payload: any): Promise<any>;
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
    dispatchActionAsHost(action: string, payload?: any): Promise<any>;
    /**
     * 获取当前所有可见的 UI 贡献（副本）
     *
     * @param {string} [type] 可选。按 `type` **精确相等**过滤；**省略 ⇒ 返回全部**。
     *   「全部」是**消费者侧概念** —— 内核只做「按字符串相等过滤」，不认识任何具体 `type`
     *   （合法值由装配方登记，见 `UIRegistryQueries`）。
     * @returns {any[]} 贡献项的**副本**（逐条浅拷贝，外部改动不回写内部表）；
     *   传 `type` 时为匹配项，省略时为全部。
     */
    getUIContributions(type?: string): any[];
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
    watchRegistry(listener: (change: {
        revision: number;
    }) => void): () => boolean;
    /**
     * O(1) 读取单个插件的轻量只读运行态快照（不拷贝 manifest、不建依赖图、不扫描日志）。
     * 返回的对象及其 `counters` 均已冻结；未注册的插件 id 返回 `null`。
     *
     * @param {string} pluginId
     * @returns {import('./diagnostics-projection.mjs').PluginStateSnapshot | null}
     */
    getPluginState(pluginId: string): import('./diagnostics-projection.mjs').PluginStateSnapshot | null;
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
    getDiagnostics(): {
        schemaVersion: 1;
        revision: number;
        hostVersion: string;
        booted: boolean;
        totalPlugins: number;
        plugins: Array<import('./types.mjs').PluginManifest & {
            state: string;
            error: string | null;
            activationMs: number;
            unresolvedDependencies: import('./dependency-graph.mjs').UnresolvedEntry[];
            counters: import('./diagnostics-projection.mjs').PluginCounters;
        }>;
        services: {
            name: string;
            access: string;
            requiredPermission: string | null | undefined;
            methods: string[] | null;
            activeProvider: string | null;
            providerCount: number;
            scopedProviderCount: number;
            scopedProviders: Array<{
                scopeKey: string;
                providerId: string | null;
            }>;
        }[];
        actionsCount: number;
        permissions: string[];
        uiContributionsCount: number;
        recentLogs: import("./host-util.mjs").LogEntry[];
        recentErrors: import("./host-util.mjs").LogEntry[];
        errorLogCount: number;
        manifestDiagnostics: {
            path: string;
            pluginId: string;
            severity: string;
            timestamp: number;
            fields: string[];
        }[];
        manifestDiagnosticsDropped: number;
        channel: {
            listeners: {
                name: string;
                count: number;
            }[];
            scopes: {
                key: string;
                parent: string;
            }[];
        };
    };
}
