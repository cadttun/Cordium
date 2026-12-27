# Changelog

本文件记录 `@cordium/kernel` 与 `@cordium/plugins` 的有意变更（两包版本同步）。

格式基于 [Keep a Changelog 1.1](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer 2.0](https://semver.org/lang/zh-CN/)。
1.0 之前：有意的 API 变更升 minor，纯文档 / 注释 / 内部修正升 patch。
破坏兼容的改动必须走 minor —— 0.x 的 patch 位会被下游的 `^0.x.0` 自动纳入，承载不了破坏性变更。
`KERNEL_API_VERSION`（插件接口版本）独立演进，不随包版本走。

小节约定：除 Added / Changed / Deprecated / Removed / Fixed / Security 外，另用两个约定段 ——

- **`### Deprecated`**：已废弃但**仍可用**的接口。每条**必须写明将在哪个版本移除**
  （依据 OpenTelemetry 成熟度模型对 Deprecated 档的要求：*"They also MUST communicate in which version they will be removed"*）。
- **`### Migration`**：**破坏性变更**配套的迁移段，写清「改了什么 / 迁移步骤 / 判据」。

两段都只在**确有**废弃 / 破坏时出现，**不预置空段**。
（依据 [Keep a Changelog 1.1](https://keepachangelog.com/zh-CN/1.1.0/) 对「deprecations, removals, and any breaking changes」的列举要求。）

## [Unreleased]

## [0.8.1] - 2026-12-27

> 相对 `0.8.0`：仅含内部重构、类型收紧与边界修复，**零 API 增删、零破坏性变更** ⇒ 按 SemVer 升 `patch`。

### Changed

- 抽出内部类 `packages/kernel/src/audit-log.mjs`（不经主入口或 `./internal` 导出），承接审计日志环形缓冲、错误独立留存、`onLog` 微任务投递队列与字段丢弃诊断；`CordiumHost` 保留既有公开接口与 `host.notes.md` 约定并改为委托调用。
- `tsconfig.json` 与 `tsconfig.tests.json` 开启 `strictNullChecks: true` 并清零相关空值检查告警（同步补充 `activationMs` 在激活完成前可为 `null` 的类型标注）；CI `lint` 任务新增 `npm run typecheck` 与 `node scripts/browser-smoke.mjs`。

### Fixed

- `CordiumError` 写入不可枚举品牌标记并自定义 `Symbol.hasInstance`（仍要求 `value instanceof Error` 并保留子类语义），避免同一进程因路径大小写或软链差异加载多份模块时 `instanceof CordiumError` 误判。
- `scripts/run-tests.mjs` 规范化仓库根路径（`fs.realpathSync.native`）并新增 `--hook` 参数模式（普通调用仅透传 `-` 开头的 flag），避免 Windows 盘符大小写差异与 `pre-push` 钩子透传的远端位置参数干扰 `node --test`。
- 抽离零 `node:*` 依赖的内部模块 `packages/plugins/src/protocol-allowlist.mjs` 供 Node / 浏览器两端共用，去除 `module-href.mjs` 与 `module-href.browser.mjs` 中的重复实现，并消除 `types/entry.d.mts` 中对 `#module-href` 的子路径导入残留。
- `isolation` 的 `process` 档改为 `terminateChild`（先发 `SIGTERM`，超时后升级 `SIGKILL` 并等待退出，附 `unref()` 安全上限计时器），避免子进程捕获 `SIGTERM` 时并发槽提前归还而进程残留。

## [0.8.0] - 2026-12-27

> 相对 `0.7.0`：**纯新增**（原型方法 +1：`host.getPluginState`；`@cordium/plugins` 新增 `"browser"` 条件内部导入映射与 `loadPlugins` 可选 `allowedProtocols` 选项），**删除 0、破坏性变更 0** ⇒ 按 SemVer 升 `minor`。

### Added

- `CordiumHost.prototype.getPluginState(pluginId)`：O(1) 读取单个插件的轻量只读运行态快照（冻结的 `{ id, state, error, activationMs, counters }`，未注册返回 `null`），避免为单插件状态查询深拷贝并冻结整份 `getDiagnostics()` 快照。
- `@cordium/plugins` 新增原生 `"browser"` 条件内部导入映射（`#module-href` 与 `#syntax-location`）：浏览器与嵌入 WebView 环境下 `loader` 链零 `node:*` 依赖，默认放行 `http:` / `https:` / `data:` / `blob:` 及安全的 `globalThis.location.protocol`（拒绝 `file:` 与危险协议），`locateSyntaxError` 退化为返回 `Promise.resolve(null)`。
- `loadPlugins` 新增可选 `allowedProtocols` 选项（如 `['app:']`），用于显式放行自定义协议的模块 URL（空清单时也做协议校验，非法或被禁协议抛 `invalid_argument`）。

### Changed

- 生命周期超时报文在同一插件后面还有排队的启停请求时追加一句提示（排了几个、钩子在等它们就是在等自己、超时后钩子仍在跑）；错误码与 `details` 不变。排查「钩子里 `await` 本插件启停请求」这类死锁用。
- 随下方「占住队尾」的修正，`lifecycleTimeoutMs: 0` 下钩子里 `await` 本插件的启停请求会永久挂起（0.7.0 下该请求被静默丢掉、钩子照常返回）；时限大于 0 时与 0.7.0 相同，都以 `lifecycle_timeout` 收场。只发起、不 `await` 不受影响，见 PLUGIN_GUIDE §8。

### Fixed

- `getDiagnostics().plugins[].unresolvedDependencies[].reason` 的类型恢复为 `UnresolvedReason` 的四值联合：诊断投影与宿主的注解改为引用 `UnresolvedEntry`，不再手写成 `string`。运行时取值不变。
- 注册动作先登记释放回调再通知注册表监听器；监听器同步停用属主时，不再残留停用后仍可执行的动作。
- 生命周期任务执行前先占住队尾；状态监听器内发起的启停不再越过正在执行的任务，避免停用请求失效或启停交错。
- 大数字预发布标识符改用 BigInt 精确比较，避免不同版本被判为相等，导致依赖范围误放行或目录索引允许降级。
- 冻结宿主持有的 scope 外壳，禁止通过重新定义 `active` 或覆盖清理方法绕过停用；内部私有状态与资源回收照常工作。
- 复用同名派生上下文，避免反复调用 `ctx.scoped('parent').scoped('child')` 时持续积累子作用域的引用计数和释放回调。
- `startIsolated` 在空闲池及出队微任务窗口内调用 `cancel(reason)` 现在能真正阻止环境启动并返回 `true`；运行期取消保留自定义 `reason`；收到回包后、`await kill()` 结束前调用 `cancel()` 不再谎报 `true`；`Worker` 显式传 `execArgv: []` 避免继承宿主的 `--input-type=module` 等启动参数；`process` 档 `fork()` 同步抛错统一转为 `isolated_call_failed`；`reachableBuffers` 加上节点上限；隔离失败的 `err.cause` 只保留清洗后的 DTO 字段（移除 `nonce` 与额外字段）。
- `wrapServiceHandle` 为函数服务补上 `apply` / `construct` 陷阱（停用后拒绝调用，抛错与 Promise 拒绝统一套 `service_failed`）；访问器描述符的 `set` 改为只读拒绝；访问器 getter 抛错统一套 `service_failed`。
- `measureValue` 补齐对对象键名长度、`Error`（`message` / `stack` / `cause` / `errors`）、`RegExp` 与 `Blob` 的计量，防止绕过日志与隔离在途字节预算。
- `host.log('error', …)` 抓栈改为使用已字符串化的 `entry.message`，不再因 `Symbol` 或无原型对象抛裸 `TypeError` 并导致 `seq` 断号。
- `loadPlugins` 回滚改为直接读取宿主内已注册插件的归一化依赖表，避免带空白依赖键的清单回滚残留或被失败条目的抛错 getter 中断；重复非字符串 `manifest.id` 不再抛裸 `TypeError`。
- `boot()` 失败回滚时把本次新置为 `ready` 的懒插件恢复为置 `ready` 之前的原状态（如 `discovered` 或 `failed`）；`#activateAllReady` 正确统计传递激活的懒依赖，避免首次 `dispatchAction` 误报 `action_not_found`。
- `unregisterPlugin` 广播的 `from` 改为删除前的真实状态，不再对 `discovered` / `failed` 固定上报 `disabled`。
- `replacePlugin` 的环检测纳入版本满足的 `optionalDependencies`，并在生命周期队列任务体内复验以挡住并发替换成环；`dependencyGraph` 与拓扑排序一致跳过 `disabledByUser`，避免诊断对活跃依赖方误报 `not_running`。
- `declareServiceContract` 在幂等短路之后才把 `requiredPermission` 写入词表，并对显式传入的非字符串、空串或非法格式权限名直接抛 `invalid_permission`；`access` 非法值改用 `describeValue` 格式化，传入无原型对象不再抛裸 `TypeError`。
- `ctx.once` 在订阅期校验 `listener` 为函数；`ctx.on` / `ctx.once` 的选项经 `readOptions` 校验（拒未知键与抛错 getter，同时仍强制覆盖 `global` / `scopeLabel` / `owner`）。
- `copyDeepFrozen` 改用 `Object.defineProperty` 写键，保留 `ctx.manifest.optionalDependencies` 中的 `'__proto__'` 自有键。
- `getService` 在解析提供者之前先检查调用方状态与 `internal` 契约，避免向未注册调用方或插件暴露 `no_provider`。
- `reloadPlugin` / `watchPlugins` 校验 `force` 为布尔值与 `debounceMs` 上限；`freshHref` 改用 `URL` 保持 `#fragment`；`reloadPlugin` 兼容并发注销；`watchPlugins` 在大小写不敏感文件系统上忽略文件名大小写差异。
- 统一补齐多处公开 API 非法输入下的带码错误：`ui-registry`（非字符串 `id` / `BigInt` `type`）、`EffectScope.dispose(key, null)`、`MessageChannel.declareScope` 注册 symbol 父键、`validateManifest` / `validatePluginManifestDetailed` 入口单次快照避免 Proxy 二次读取、`validatePluginManifest` 兜底异常转换、`callWithTimeout` 的 `args` / `pluginId` 校验、`toModuleHref` 对 `URL` 对象的协议限制。
- 修复 `type-surface.test.mjs` 注释泄漏检查未实际遍历 `@cordium/plugins` 的问题，并同步修正 `PLUGIN_GUIDE.md` 与 `packages/plugins/src/testing.mjs` 的过时描述。

## [0.7.0] - 2026-10-21

> 相对 `0.6.0`：**纯新增**（原型方法 +1、`./internal` 导出 +1、载荷字段 +1、不稳定面字段 +2、日志条目字段 +1、日志出口选项 +1），**删除 0、形状变化 0** ⇒ 按 SemVer 只需 `minor`。
>
> | 类别 | 明细 |
> |---|---|
> | 新增原型方法 | `host.watchRegistry(listener)` —— 宿主侧的 list-watch 入口 |
> | 新增 `./internal` 导出 | `DIAGNOSTICS_VERSION_HISTORY` —— 诊断契约的「版本 → 形状」表 |
> | 新增载荷字段 | `watchPluginState` 的事件带 `revision` |
> | 新增不稳定面字段 | `getDiagnostics().revision`、`plugins[].counters` |
> | 新增日志字段 | 日志条目带 `seq` |
> | 新增构造选项 | `onLog` —— 日志出口 |
>
> ★ **`revision` 刻意留在不稳定面**（1.0 之前不进稳定面）：进了就是「永远存在且单调递增」的长期承诺。
> ★ `schemaVersion` 不变（**增字段不算不兼容**）。

### Added

- ★★ **`getDiagnostics().revision`（不稳定面）**：注册表的逻辑版本号：存在、为整数、单调不减；稳定面任一点名字段可能变化时 +1 —— 可以多加，不会漏加；不稳定面（日志、权限清单等）的变化不记账。记账点：插件状态迁移与增删、服务提供者增删、契约声明、动作 / UI 贡献增删、`booted` 翻转、`replacePlugin` 换 manifest。用来与推送对账、丢弃过期快照。1.0 之前不进稳定面（进了就是长期承诺）；`schemaVersion` 不变。
- ★★ **`host.watchRegistry(listener)`**：宿主侧的 list-watch 入口，载荷只有冻结的 `{ revision }`，内容自己去 `getDiagnostics()` 拉。此前宿主没有任何监听注册表的路径（`host.events.subscribe` 只收字符串，内部信号是私有 symbol）。同步送达；监听器抛错不阻断其他监听器与变更本身（warn 级进审计日志）。
- ★ **`ctx.watchPluginState` 载荷新增 `revision`**：与 `getDiagnostics().revision` 同一条序列，收到事件后拉一份 `revision` 不小于它的快照即已包含这次变化。
- ★ **`DIAGNOSTICS_VERSION_HISTORY`（仅 `./internal`）**：诊断契约「版本 → 形状」表，每行记 `schemaVersion` / `release` / `change` / `added`。bump 判据取自 abicheck 的 schema 版本决策记录：旧读取方可能**静默误读**才 bump，纯新增记一行不 bump。门禁要求各行 `added` 之并恰好等于当前稳定面。
- ★★ **动作处理器失败进审计**（`@cordium/kernel`）：处理器抛错时，除了把 `action_failed` 抛给调用方（不变），内核另记一条 warn 级审计，`details` 带 `outcome: 'error'` / `action` / `ownerId` / `callerPluginId` 以及原始错误的码与位置。此前调用方把错误吞掉，这次失败就没有任何痕迹。嵌套派发只在最先失败的那一层记一次（递归风暴不刷屏）；warn 级不进 `recentErrors`。
- ★ **派发路径另外三类审计的 `details` 补齐同一组字段**：超时（`outcome: 'timeout'`）、权限拒绝（`'denied'`，另带 `requiredPermission`）、过载（`'overloaded'`）都带 `action` / `ownerId` / `callerPluginId`，可以按 `outcome` 统一筛选。报文文本不变。
- ★ **按插件的派发计数 `plugins[].counters`（不稳定面）**（`@cordium/kernel`）：每个插件记录多一个计数对象 —— 处理方的 `handled`（处理器被调到的次数，含失败与超时）/ `failed`（以 `action_failed` 结束）/ `timedOut`（本次计时器到点，与 `failed` 不重叠），发起方的 `dispatched`，以及这一轮的起点 `since`（毫秒时间戳）。只数真调到了处理器的派发：没有这个动作、缺权限、调用方不活、过载被拒都不数；宿主自己发起的只记处理方。停用再激活继续累计，`replacePlugin` 清零并换新的 `since`，移除插件随记录消失；同一插件每开一轮（注册或 `replacePlugin`）`since` 都是新值，同一毫秒内连开两轮时顺延 1ms ⇒ 读的人只比 `since` 是否相等，就知道中间有没有重置过。常开、无开关；计数变化不让 `revision` +1。代价：每次派发多两次 Map 查找与两次自增，空处理器实测多约 8～36 ns（2%～6%）。
- ★★ **日志出口：构造选项 `onLog`**（`@cordium/kernel`）：`new CordiumHost({ onLog(entry) { … } })`，内核每记一条日志，在当前同步代码跑完后按 `seq` 顺序交一份副本给它。此前装配方只能轮询 `getDiagnostics().recentLogs`，而快照只给最近 20 条。环形缓冲与 `getDiagnostics()` 不变。回调同步抛错或返回的 promise 被拒都接住：在环形缓冲里记一条 warn、不送回给它，连续失败只记第一次。回调执行期间同步记的日志不送回（防止「收一条记一条」无限循环）。送达前同步记了超过 `maxLogSize` 条时挤掉最旧的，并补记一条 warn 报丢了几条。只给装配方（构造选项），插件拿不到。
- ★ **日志条目带 `seq`**：宿主内从 1 起、每记一条 +1，错误与普通日志共用一条序列，非法级别被拒的调用不占号。`recentLogs` / `recentErrors` / `onLog` 交出的条目都带。用来把快照与推送拼起来时去重，以及核验导出的记录：`seq` 连续就说明一条没漏。

### Fixed

- ★ **激活失败时 `error` 晚于 `failed` 广播写入**：`watchPluginState` 监听器在回调里同步拉快照，会看到 `state: 'failed'` 配 `error: "undefined"`。现先写 `error` 再迁移。
- ★ **嵌套派发里内层的 `action_owner_gone` 原样穿过外层**（`@cordium/kernel`）：A 的处理器派发 B、B 的插件在 B 执行中途被停用 ⇒ A 的调用方收到 `action_owner_gone`，看上去像 A 的插件被停用了，其实 A 好好的；其他内层失败冒到外层都套成外层的 `action_failed`，唯独它不套。现在只有处理器跑完时**它自己的**动作已被撤下才抛 `action_owner_gone`（照旧只计 `handled`、不记审计）；内层冒上来的按普通处理器失败处理：套成 A 的 `action_failed`（`cause` 是内层错误）、计 A 的 `failed`、按「嵌套派发只记一次」记一条审计。重试分类随之与其他内层失败一致（`action_failed` 不可重试）。
- ★ **停用时挂起的清理回调偶尔不被等待、超时不进错误日志**（`@cordium/kernel`）：`deactivate()` 耗尽生命周期预算后，宿主给清理回调只留 1ms；清理阶段算截止时刻与算剩余量各读一次时钟，中间跨过毫秒刻度剩余量就是 0 ⇒ 第一个挂起的清理回调只被调用、不被等待，它的超时也不记进 `recentErrors`。停用照旧走到 `disabled`、登记照旧全部摘除，只是少了这条错误。现在第一个清理回调拿满剩余窗口，之后每跑完一个再按截止时刻重算。

## [0.6.0] - 2026-10-19

> **相对 `0.5.0` 的公开面：纯新增 12 项，删除 0、形状变化 0 ⇒ 按 SemVer 只需 `minor`。**
>
> 用 `v0.5.0` 标签上的旧格式快照（`schemaVersion: 1`，字符串数组）与当前代码比对得出 —— 这同时验证了
> **跨格式双读**是对的：旧快照不必重写，也不会因换格式造假 breaking。
>
> | 类别 | 明细 |
> |---|---|
> | 内核新增导出 | `RetryClass` / `RETRY_CLASS_BY_CODE` / `RETRY_CLASS_VALUES` / `retryClassOf` / `isRetryable`（主入口与 `./internal` 各 5 个） |
> | 新增错误码 | `CALL_CANCELLED` |
> | 插件新增导出 | `startIsolated`（`./isolation`） |
> | 另有（不进公开面快照） | `@cordium/kernel/testing` / `@cordium/plugins/testing` 两个**预览面**子入口 |
>
> ★ **仓内工件**（`public-surface.json` / `type-surface.json`）也变了，但那是**工具产物**，不是包的公开面：
> `schemaVersion 1→2`（记导出种类）+ 新增 `generatorVersion`（区分工具升级与公开面变化）+ 新增类型面快照。
> 两者都**不在** `classifyBump` 的判定里。

> **迁移演练（发布包 → 本版 HEAD）已完成：零破坏性变更，消费方无需任何迁移动作。**
>
> 方向是「上一个已发布版本 → 本版 HEAD」，在**隔离的临时安装**里跑，两个版本各一份、互不污染。
>
> - **公开面**：删除 **0**、形状变化 **0**，全部是**新增**（新增 5 个重试分类导出 + 1 个错误码 + 1 个可取消句柄 + 两个测试夹具子入口）⇒ 按 SemVer 语义只需 **minor**。
> - **功能测试**：消费方 **1155 条**（含两个桌面套件与五组验收）在两个版本上**逐条一致，0 fail**。
> - **装配**：两版均 `booted=true`，诊断快照顶层 15 键、插件投影 16 个 manifest 键**逐字一致**。
> - **两个包之间无隐藏版本耦合**：新旧内核与新旧插件**交叉混装双向通过**。
> - **唯一的差异在类型面，而且来自 `[0.5.0]` 而非本版**：`[0.5.0]` 收紧了 `log` 的 `details`（转可选）、`declarePermissions`（收 `readonly`）与 `getUIContributions` 的 `type`（转可选）⇒「**按新类型写的代码、装 0.4.0 包**」会报 5 个编译错误，而**运行时在 0.4.0 上实测全部正常**（旧实现的校验本来就更宽）。**升级方向不受影响**，无需回补。
> - **本版自身相对 `0.5.0` 的类型面变化**：新增 `retry-class` / `testing` 两份声明与若干类型别名，**只有新增**。
>
> ★ 这次演练同时暴露了公开面快照的**两个盲区**，均已在本版修复：① 快照**只记名字、不记种类**（`async function` 改成普通函数**完全隐形**）⇒ `schemaVersion` 1 → 2，见 Added；② 快照**不覆盖生成的类型声明**（那三处收紧在名字面上是「零变化」）⇒ 新增 `type-surface.json`，见 Added。两者都指向同一件事：**「名字面零变更」≠「类型面零变更」**。

### Added

- ★★ **错误码重试分类表**（`@cordium/kernel`）：`RetryClass` / `RETRY_CLASS_BY_CODE` / `retryClassOf` / `isRetryable`。把**码表里的每一个码**逐一归到三档 —— `retryable_after_backoff`（过载类，退避后再试）/ `retryable_when_state_changes`（调用方自己改得了状态，改完再试）/ `not_retryable`。★ **这里刻意不写码的总数**：本次改动同时新增了 `call_cancelled`，写死数字下一轮就漂；总额由门禁的**双向完备**断言保证。★ **未知码 fail-safe 到 `not_retryable`**（重试会重复一个可能已发生副作用的操作）。★ 表与 `ErrorCode` **双向核对**（漏一个码即静默落进默认档）。★ 刻意**不含「立刻可重试」档** —— 码表里没有一个符合「同参数零等待即可成功」，留空档只会让人猜。★ **未给 `CordiumError` 加 `retryable` 字段**：实例是「发生了什么」，重试是「该怎么办」，策略会变而历史错误对象不该跟着变。

- ★★ **`startIsolated`：隔离调用的可取消句柄**（`@cordium/plugins/isolation`）：返回 `{ promise, cancel }`。`callIsolated` **语义逐字不变**（它是句柄版的等待包装）。★ 形态**不是 `options.signal`** —— `AbortSignal` 不可结构化克隆，过不了 worker / process 边界，而 `callIsolated` 本身就是那条边界；且本仓没有「发起调用的消费方」概念（它不在 `ctx` 上）⇒ 取消权限只能落在「持有句柄」上（capability，不是身份参数）。★ 两阶段都可取消：**排队中**从队列摘除（一格 CPU 都没花）、**运行中**终止隔离环境。

- ★ **新增错误码 `call_cancelled`**（`@cordium/kernel`）：与 `call_timeout` **分开** —— 「我自己喊的停」与「预算用完了」该触发完全不同的上游反应。

- ★★ **公开面快照记录导出「种类」**（`schemaVersion` 1 → 2，仓内工件）：`exports` 从**字符串数组**改为**名字 → 种类**的对象。★ 修的是「`async function f()` 改成 `function f()` 完全隐形」——`Object.keys()` 只能拿到名字。★★ **判据不建在可伪造的信号上**：`Object.prototype.toString` 的 tag **能被 `Symbol.toStringTag` 改写**（实测：普通对象挂上该属性即返回 `[object AsyncFunction]`）⇒ async / generator 改判 `node:util` 的 `types.isAsyncFunction` / `isGeneratorFunction`（读引擎内部 FunctionKind，伪造 tag 无效）。★ class 判据用 `Function.prototype.toString.call(v)` 配 `/^class\b/` —— 不能用 `String(v)`（**会调用用户定义的 `toString`**，实测加一句 `static toString(){return 'D'}` 就把 class 记成 function），也不能用 `startsWith('class ')`（漏掉压缩形态 `class{}`）。★ **arrow 与普通函数、`bind` 后的 async、`Proxy` 包住的 async 在运行时不可区分 ⇒ 刻意不细分**（分不出的硬分只会造出假变化）。★★ **格式演进是安全的**：`classifyBump` 同时吃旧数组与新对象，跨格式**只比名字**（旧版种类未知 ⇒ 不判种类变化）⇒ **历史快照不需要重写，也不会因换格式造出假的 breaking**。★ 种类变化按 `breaking` 报（`changed`），因为它可能改变调用方语义。

- ★ **快照新增 `generatorVersion`：区分「工具升级」与「公开面变化」**（仓内工件）：`schemaVersion` 记的是**工件格式**，这个记的是**取判据的方法**。★ 为什么要分开：改一次 `kindOf` 就可能让快照**全量漂移**，而公开面一个字节没动 —— 没有这个字段，diff 里两类事长得一样。现规则：**`generatorVersion` 变了 + 大面积变化 ⇒ 先按「判据改了」核对**；**没变 + 个别变化 ⇒ 才是真的公开面变了**。★ 它和 `schemaVersion` 一样**不参与 `classifyBump`**（工具版本不是对消费者的承诺）。

- ★★ **新增类型面快照 `type-surface.json`**（两包各一份，仓内工件）：把 `types/*.d.mts` **剥注释、去空白**后入仓，跨版本可 `git diff`。★ 修的是**名字面看不见的那一半**：一次迁移演练里的 5 个编译错误**全部**落在类型面，而名字面报「零变化」。★ 为什么用文本归一化而不是 AST：**TypeScript 7 不提供 Compiler API**（官方公告：*"While TypeScript 7.0 is here, it does not ship with an API"*，2026-07-08），实测 `require('typescript')` 只剩 `version`、`unstable/ast` 也没导出 `parseSourceFile` ⇒ 判据不建在实验性 API 上。★★ **刻意不参与 `classifyBump`**：类型收紧对「按旧类型写的消费方」是破坏、对「按新类型写的」不是 —— 方向性判断没法只从 diff 得出，所以只**如实呈现**，把判断留给发版的人。

- ★ **`IsolationOptions`：隔离调用的选项形状**（`@cordium/plugins/isolation`）：`startIsolated` 与 `callIsolated` **共用**同一个 typedef。★ 修的是一个**类型面退化**：`callIsolated` 的 JSDoc 原写「`@param {object} [options] 同 startIsolated`」——**JSDoc 的「同某某」是散文，`tsc` 解不出结构**，生成的声明退化成裸 `options?: object` ⇒ 消费方**失去全部字段提示与拼写检查**（实测：`{ timeoutMS: 500 }` 与 `{ timeoutMs: '500' }` 都能过类型检查）。现两处都引用同一 typedef，字段只写一遍。**运行时零变化**。

- ★★ **预览面 `@cordium/kernel/testing` / `@cordium/plugins/testing`**：公开可达、**不承诺 semver**、**不进公开面快照**的第三档。内核侧 `createTestHost` / `makeManifest` / `bootTestHost` / `assertErrorCode`；插件侧 `makePluginManifest` / `writePluginModule` / `makePlugin`。★ 刻意不预装插件、不预置服务契约、不自动 boot。★ **显式具名导出**（不用 `export *` —— 那会让将来新加的符号自动变公开，与本层「不承诺」的目的直接冲突）。

- ★★★ **新增《诊断快照消费指南》**（`docs/内核设计/诊断快照消费指南_2026-10-19.md`）：面向上层消费方，讲清 `getDiagnostics()` 的**七个稳定键**、`plugins[]` / `services[]` 的逐字段含义、`watchPluginState` / `watchService` 的 payload 与语义、以及**哪些字段不稳定别依赖**。★ **13 条断言全部实测跑过**。★★ 写指南时实测发现三条此前没成文的事实：① `LifecycleState` **没有** `registered` / `stopped`（实际是 `discovered`/`ready`/`activating`/`active`/`stopping`/`disabled`/`failed`）；② **`boot()` 之后 `registerPlugin` 不会激活插件** —— 停在 `discovered` 且 `provideService` 不执行，要显式 `activatePlugin`；③ **静态装配期缺依赖 ⇒ `boot()` 直接抛** `missing_dependency`，不是变成 `unresolvedDependencies`。★ 并留下一条方法论：**测异步派发时「立即读」得到的空数组不是证据**（第一版探针据此得出过错误结论，已订正）。**纯文档，运行时零变化。**

### Changed

- ★ **`ctx.manifest` 的类型由可写改为深只读**（`@cordium/kernel`）：运行时交出去的一直是 `freezeManifestForPlugin` 的**深冻结副本**，而类型声明是可写的 `PluginManifest` ⇒ 插件写 `ctx.manifest.provides.push('x')` **过类型检查、运行期抛 TypeError**（实测 `Cannot add property 0, object is not extensible`）。现为 `FrozenPluginManifest`（由 `PluginManifest` 递归派生的深只读类型）。★ **为什么不在 `PluginManifest` 上加 `readonly`**：它同时是 `validateManifest` 的返回值，那里宿主还要往上写 —— 两个用途、两种可写性，必须两个类型。**运行时行为零变化**（只改类型声明）。★ 类型成本已实测：`tsc --noEmit --diagnostics` 的 `Instantiations` 由 11930 变为 11733（业界经验警戒线为百万量级）。

- ★ **`resolvePluginDependencies` 的返回类型由 `Array<object>` 收紧为 `PluginDescriptor[]`**（`@cordium/plugins`）：此前消费方拿到的是 `any[]`，只能靠手写 cast 换回真实类型（实测确有一处 `/** @type {…PluginDescriptor[]} *​/`）。**运行时行为零变化**。

- ★ **`PluginDescriptor` / `PluginManifest` 的 `kind` / `activation` 由 `string` 收窄为字面量联合**（两包）：此前注释里写着 `'core' | 'business'` 而类型是 `string` ⇒ 写 `kind: 'coree'` **过类型检查、运行期才抛 `invalid_manifest`**。★ 取值域从内核 `PluginKind` / `ActivationPolicy` **派生**（不重列字面量，避免第二真相源）。★ **两个字段保持可选**：`validatePluginManifest` 接受省略它们的输入并补默认值，标成必需会让消费方跨包报 `TS2739`（实测踩到并已回归）。

- **`host.mjs` 的生命周期超时注释订正**（`@cordium/kernel`）：原文写「激活超时后**可再次 `activatePlugin` 重试**」—— 而预算没变、钩子也没变，**同参数重试必然再超时**。现改为如实说明「真想重来，得先改变其一：放宽 `lifecycleTimeoutMs`，或让钩子更快」。

- **「可重试」措辞收口**（`@cordium/plugins/isolation` 三处）：原文各写一种（「稍后重试」/「据此退避重试」/「可重试」）且没有一处是判据 —— 现统一指向 `retry-class.mjs`，并保留「**未起任何环境**」这一真正对调用方有用的信息。★ 重试语义的唯一权威落点写在 `errors.mjs` 文件头。

## [0.5.0] - 2026-10-14

### Changed

- ★ **`loadPlugins` 回滚不完整的错误码由 `invalid_argument` 改为 `plugin_load_failed`**（`@cordium/plugins`）：回滚失败是**内部状态**失败（宿主可能留半装状态），不是参数错 —— 原码会被调用方读成「输入错、改改重试」，而真相是**必须中止**。★ 同时把**原始注册失败**挂到该错误的 `cause`（此前 `unregisterAll` 一抛，原始错误被**顶掉**，调用方永远看不到「为什么注册失败」）。★ 这是**改码值**（消费方若按 `invalid_argument` 分支会受影响）⇒ 按本文件口径属**破坏兼容**，走 **minor**。
- **`ctx.watchService` / `ctx.watchPluginState` 不再写一个永不生效的 `scopeLabel`**（`@cordium/kernel`）：这两个是**观察面**入口，事件经 `channel.broadcast` 发（不看标签）⇒ 订阅**刻意跨作用域**（同 OSGi `EventAdmin` 模型）。此前把调用方作用域写进订阅记录，**读代码的人会误以为它在过滤** ⇒ 改传 `null` 如实表达。**行为零变化**（标签从不参与派发）；作用域仍经 `scope` 形参决定**退订托管**。
- ★ **执行隔离的 `transfer` 项必须在 `args` 里可达**（`@cordium/plugins`）：不在 `args` 里的 `ArrayBuffer` 会被 Node **静默 detach**（官方逐字：transferring 后「not usable on the sending side … **even if they are not contained in `value`**」）—— 调用方手里那块内存被清空、worker 又从未收到 ⇒ **零报错的数据丢失**（实测：不相关的 buffer 传进 `transfer`，宿主侧 `byteLength` 静默变 0）。现入口校验（可达 = 出现在 args 里，含数组 / 对象 / Map / Set 内，或作为 TypedArray / DataView 的 `.buffer`），越界即带码拒绝。**行为变更**（原本静默 detach 的用法改为报错）。
- ★ **`host.getService` 的第二参（`callerPluginId`）补类型门**（`@cordium/kernel`）：truthy 非字符串（Symbol / 对象 / 数字）此前直落报文模板字面量 ⇒ **裸 TypeError（无码）**；现带码拒绝。falsy 仍走 `identity_required`（语义不变）。
- ★ **`host.deactivatePlugin` 未知 id ⇒ 抛 `plugin_not_found`**（`@cordium/kernel`）：此前**静默返回 `undefined`**，与 `activatePlugin` / `unregisterPlugin` 口径不一致 ⇒ 拼错的 id 会「看起来停用成功」。**行为变更**（原本静默的未知 id 改为抛错）。
- **`declareServiceContract` 的 `optionalProvider` 补校验**（`@cordium/kernel`）：非字符串或非 plugin id 此前**静默落表** ⇒ 取服务时永远「未安装」，看不出 id 写错。现带码拒绝（`invalid_contract`）。
- **事件名补类型门（`channel.emit` / `parallel` / `serial` / `waterfall` 与 `ctx.emit` 系列）**（`@cordium/kernel`）：非字符串非 symbol 的名字（`42` / `{}` / `null` / `''`）此前**静默无匹配**（零监听器命中、零报错）；订阅侧同一个坏名早已带码拒绝 ⇒ 两侧口径统一。symbol 仍是**合法**事件名（与订阅侧一致）。
- **UI 字符串速记的报错点名真因**（`@cordium/kernel`）：`ctx.registerUIContribution('id')` 的速记硬编码 `type:'custom'`，若装配方登记的类型集不含 `custom`，此前报 `unknown type "custom"` —— 而调用方从没写过 `custom`。现报错点名「字符串速记」。**抛出与否不变**（仍拒绝），仅报文更准。
- **`assertSameAsExisting` 补 `provides` 比较**（`@cordium/plugins`）：同一 id 的候选与已装插件此前只比 version / apiVersion / permissions ⇒ 提供不同 `provides` 的候选也能通过「必须同一份」的断言。现纳入实现冲突判定。
- **`replacePlugin` 换代码后作废旧失败结论**（`@cordium/kernel`）：替换一个 `failed` 插件后，此前 `state` 仍 `failed`、`error` 仍是**上一版**那条 ⇒ 窗口期诊断把旧错归到新版本头上。现清 `error`，且原态为 `failed` 时退回「尚未尝试」（lazy 退回 `ready`）。
- **`host.getUIContributions('')` ⇒ 空集**（`@cordium/kernel`）：此前 `list('')` 因空串是假值落进「返回全部」分支，与「按 type 精确相等过滤」的承诺相反。省略 / `null` ⇒ 全部（不变）。
- **`declareUIContributionTypes` 拒绝首尾带空白的类型名**（`@cordium/kernel`）：此前只校验 `trim()` 非空却把**原值**入表 ⇒ 带空白的值能焊死整个类型门。口径同 `normalizeContractMethods`（精确匹配的键，不静默 trim）。
- **隔离环境的启动失败按真因归码**（`@cordium/plugins`）：`Worker` 构造 / `child.send` 的**任何**同步抛此前一律报「args must be structured-cloneable」（把 transfer 写错等引向错误排查方向）。现只有**确实是克隆失败**（`DataCloneError` 或「could not be cloned」报文）才报该码，其余报 `isolated_call_failed` 并挂真错。
- **`PluginContext` 的订阅入口返回类型订正为退订函数**（`@cordium/kernel`）：`on` / `once` / `watchService` / `watchPluginState` 的 typedef 此前标 `=> void`，而运行时返回退订函数（`() => boolean`）⇒ 污染生成的 `.d.mts`。现对齐（纯类型面，`.d.mts` 已重生成）。

### Fixed

- ★ **服务句柄的【访问器属性】此前绕过生命周期门**（`@cordium/kernel`）：句柄 Proxy 的 `get` 陷阱只包**函数值**，而读访问器属性会**直接执行提供者的 getter**（返回常非函数）⇒ 原样返回、**不过门**；`getOwnPropertyDescriptor` 陷阱同样不包 `get` ⇒ `desc.get.call(handle)` 是**裸 getter**。实测：provider 停用后 `handle.acc` 与 `Object.getOwnPropertyDescriptor(handle,'acc').get.call(handle)` 都照跑。★ 读访问器 = 执行提供者的**代码**，与「方法调用」同档 ⇒ 现两条路都过门（`get` 陷阱读前判访问器；描述符的 `get` / `set` 包一层）。**数据属性不受影响**（惰性值，读它不执行任何提供者代码）⇒ 本仓常态（普通对象字面量）行为逐字不变。
- ★ **`recordManifestDiagnostic` 的 `severity` 非法值降级为 `warn`**（`@cordium/kernel`）：此前不校验，非法值会让下游 `log` 抛 `invalid_argument`，而那时条目**已入快照** ⇒ **既记了又抛**（半成品状态）。口径同 `onListenerOverflow` / `onScopeConflict`：**诊断只上报，绝不抛**。仅在传入非法 `severity` 时改变行为（合法值原样保留）。
- ★ **`host.getUIContributions(type)` 的 `type` 参数由「必需」改「可选」**（`@cordium/kernel`）：实现一直把 `type` 当**可选**（不传 ⇒ 返回全部），但公开类型把它标成**必需** —— 因为该方法此前**没有 JSDoc**，`tsc --emitDeclarationOnly` 把参数推成 `any`（必需）⇒ 消费方在类型层面**无法省略** `type`，只能靠断言绕过。现补齐 JSDoc（`@param {string} [type]`），使声明与实现对齐；返回类型仍为 `any[]`（不变）。`UIRegistry.list(type)` 同款修正，保持两者一致。**行为零变化**，纯类型声明订正。
- ★ **`getDiagnostics` 的依赖图由「每插件重建一遍」改为「整快照建一次」**（`@cordium/kernel`）：此前 `#unresolvedDependencies` 对每个插件各建一次整图 + 各算一遍可达 ⇒ 快照整体 O(P²)（P = 插件数）。图是纯查询、与遍历顺序无关 ⇒ 提到循环外复用。零行为变化。
- **登记口的生命周期门禁抽成单点 `assertScopeLive`**（`@cordium/kernel`）：`scope && !scope.active` 这条判定此前以同一形状复制在 3 处（`registerAction` / UI 贡献 / `registerService`）⇒ 收敛为一处（报文仍由各调用点给）。零行为变化。
- **`loader.mjs` 的回滚顺序由递归 DFS 改迭代**（`@cordium/plugins`）：深依赖链此前会栈溢出且顶掉原始错误（`ecosystem.mjs` 的同形早已改迭代）。输出顺序逐字不变。
- **清理两处死代码**：`gatedAccessor` 未用的 `prop` 形参（`@cordium/kernel` 服务句柄）· `parseVersionBase` 无人消费的解析数组（`@cordium/plugins`，改名 `isValidVersionField` 返回布尔）。零行为变化。
- **测试：`isolation.test.mjs` 的绝对墙钟判据改为同机相对顺序**（`@cordium/plugins`）：`Date.now()-t0 < 550` 违反本仓自立的「跨环境墙钟阈值不是判据」；另把一处 `process.platform === 'win32'` 的**静默平台条件断言**改为两平台各取真非法输入（都真的跑，不 skip）。

## [0.4.0] - 2026-10-09

### Added

- ★★ **装配层事件入口 `host.events`**（`{ emit, waterfall, subscribe }`）—— 宿主**以自身身份**发布 / 订阅。
  **修的是「通道私有化」漏掉的一格**：把 `#channel` 私有化的本意是**不让插件绕过作用域隔离**（插件必须走 `ctx.on` / `ctx.emit`），但**装配层（外壳）不是插件** —— 它没有 ctx，却合法地需要「以根作用域发布 / 订阅」（派发 agent 事件给插件观察、并订阅这些事件驱动 UI）。私有化把这一格一并关掉了 ⇒ 消费方读 `host.channel` 得 `undefined` ⇒ 事件端口恒为 `null` ⇒ **整条事件机制在产线静默失效**（分发侧与订阅侧都写了代码，中间那根线是断的；测试用进程内假端口，因此从未抓到）。
  ★ 形状等价于「**根作用域** ctx 的事件三件套」：发布按根作用域派发（`dispatchKey === undefined` ⇒ 无标签监听器收得到），订阅是**无标签**监听器（按放行表任何派发键都收得到）。只给这三件，**不给** `provideService` / `registerAction` —— 那些宿主已有 `getInternalService` / `dispatchActionAsHost`（本仓口径：没有消费者的能力不预先建设）。
  ★ 与 `dispatchActionAsHost` / `getInternalService` **同一族**：宿主以自身身份的诚实出口。订阅监听器出错时 `owner` 记 `HOST_CALLER`（`'@host'`），审计里认得出「这条是宿主自己挂的」，而不是某个被借身份的插件。
  ★ 新增 `HostEvents` 类型投影，并纳入 `typedef-drift` 的**运行时同集**门禁（真相源 = `Object.keys(host.events)`）；`public-surface` 的宿主 getter 清单门禁同步 +1。
  ⚠️ **不升 `KERNEL_API_VERSION`**：插件 ctx 未变（19 项逐字不变），本入口只在**宿主侧**，插件兼容性判据不受影响。

- ★ **包入口的类型投影 `PluginContext` / `HostEvents`**（`@cordium/kernel`）：消费方从此能**从包入口**引用这两个类型。
  **修的是这条死引用**：`PluginContext` 是插件作者唯一必须写对的那个类型（`activate(ctx)` 的参数），`HostEvents` 是 `host.events` 的形状 —— 但它们在 `host.mjs` 里只是 `@typedef`（**不是运行时值**）⇒ 包入口不转出 ⇒ 消费方**取不到**，只能去引用一个**已删除分叉**的类型名（实测消费方有 3 处这样的悬空引用）。
  ★ 写法（实测 TS 7.0.2）：在 `src/index.mjs` 顶层加一行**别名 `@typedef`**，tsc 会把它**自动导出**成 `export type PluginContext = import('./host.mjs').PluginContext;` —— **不产生运行时绑定** ⇒ 对按 `Object.keys()` 取形状的公开面门禁**零影响**（类型不是值）。
  ★ 这是「纯 JS + JSDoc + `tsc --emitDeclarationOnly`」下**唯一**可行的入口类型再导出写法（两路联网取证 + 本机实测一致）：`export { PluginContext } from './host.mjs'` 会在 **ESM 静态链接期** `SyntaxError`（typedef 没有运行时导出）；`export type { ... }` 是 TS 专有语法，而 `.mjs` 原样发布由 Node 直接解析 ⇒ 解析期 `SyntaxError`。
  ★ 判别力两头都验：消费方写 `ctx.pluginId` 通过 / `ctx.noSuchThing` 报 `TS2339`（证明投影出的不是 `any`）。产物进版本库，由 `types-drift` 的逐字节比对钉住（改源码不重生成 ⇒ 门禁红）。

## [0.3.0] - 2026-10-07

### Added

- ★★ **宿主有了自己的调用方身份**：新导出 `HOST_CALLER`（`'@host'`）+ 新方法 `host.dispatchActionAsHost(action, payload)`。
  **修的是这条不对称**：`dispatchAction(callerPluginId, …)` 要求宿主**报一个插件 id**，而派发前会查 `isCallerLive` —— 宿主自己没有插件身份，于是**只能借一个正在跑的插件**，审计日志里记下的便是那个**被借的**身份，不是真实发起方。而 `getService` 那边早就有 `getInternalService()` 这个诚实出口，`dispatchAction` 没有。
  ★ `HOST_CALLER` **伪造不出来**：它含 `@`，而 `PLUGIN_ID_PATTERN` 的字符集不含 `@` ⇒ 任何合法插件 id 都不可能等于它（插件也拿不到 `host` 对象：`ctx` 是闭包注入的）。
  ★ 宿主是**信任根**，不受 `requiredPermission` 约束 —— 与 `getInternalService()` 同一口径。宿主本就持有插件表、能装卸插件，多这一项检查不增加任何实际约束，只会让审计失真。
  ★ 这个问题的标准名字是 **Confused Deputy（CWE-441，Norm Hardy 1988）**：「**没有充分保留请求的原始来源**」。主流系统的做法一致地避免「由调用方传入自己是谁」—— Android 的 `getCallingUid()` 读的是**内核事务元数据**、Chrome 把授权建立在**消息 sender** 上并明确警告不要相信消息体字段。⇒ **别把「代表谁」做成调用方自由填的字符串**；那正是本仓第一原则①的同形。
- ★ **`unresolvedDependencies[].reason` 的取值集合导出**：`UnresolvedReason` + `UNRESOLVED_REASON_VALUES`（`@cordium/kernel`）。此前它是**纯字面量、没导出** ⇒ 消费方想知道「我认全了没有」只能跨仓读实现或暴力探测。同类的 `LifecycleState` / `PluginKind` 早就导出了，唯独它没有。
  ★ **导出之后实现已回改成本常量**（`host.mjs` 的 5 个产出点 + 1 个比较点 + JSDoc 类型），否则导出物与实现各说各话 = **第二真相源**。`UNRESOLVED_REASON_VALUES` 由对象**派生**（`Object.values`），不是另抄一份。
  ★ 判据不是「`Object.values()` 等于一张手写列表」（那是循环论证）：测试**真的构造出四类场景**分别产出，再断言「产出集合 == 导出集合」且「导出的每一个值都确实发生过」。
- **按需激活**：manifest 新字段 `activation`（`'eager'` 缺省 / `'lazy'`）。`lazy` 的插件在 `boot()` 时不激活，停在新的 `ready` 状态，等**被显式激活**或**首次派发一个未命中动作**时激活（后者会先递归拉起它自己的懒依赖）。`eager` 是缺省 ⇒ 不写这个字段的插件行为逐字不变。
  （触发点只有两个，这是**契约约束**而非取舍：`getService` 与 `emit` / `waterfall` 都同步返回，把激活挂上去就得把它们改成 async。只有本就 async 的 `dispatchAction` 能承载激活。）
- `ctx.watchPluginState(listener)`：订阅任意插件的状态变更（含注册与移出、中间态与终态）。此前装配层要拿到这个时机只能包装宿主的注册方法 —— 那是在改别人的对象，内核把方法改成不可写后会静默失效。
- `@cordium/plugins` / `@cordium/kernel` 新导出：`ActivationPolicy` / `ACTIVATION_POLICY_VALUES` / `LogLevel` / `LOG_LEVEL_VALUES`。
- `host.declareUIContributionTypes(types)`：声明 UI 贡献 `type` 的合法值集（与 `declarePermissions` 同口径）。不调 ⇒ 不校验。
- 诊断快照的插件条目新增 `unresolvedDependencies: [{ id, reason }]`（`reason` 为 `'missing'` 或 `'version_mismatch'`）：**必需**依赖没满足时，此前快照只剩 `state: 'discovered'` + `error: null` —— 运维者**事后完全看不出「这个插件为什么没起来」**（`boot()` 当时会抛 `missing_dependency`，但回滚之后线索就没了）。只报 `{ id, reason }`、不带版本号：期望范围在 `dependencies` 里、实际版本在对方的 `version` 里，快照里都已经有了。可选依赖缺席按设计放行，不进这一项。
- `DIAGNOSTICS_CONTRACT`：诊断快照的**稳定性契约**（`@cordium/kernel` 的导出）。按**路径**逐层分区 —— `stable` 点名「不删 / 不改名 / 不改类型」的字段（枚举值可增不可改），`unstable` 显式列出**不承诺**的那些。快照随附 `schemaVersion`（结构版本；发生**不兼容**改动时递增，增字段不算）。
  （**未点名的路径/键一律不承诺** —— 不是「大概稳定」，是明确不承诺。消费方契约：**只读稳定面、忽略未知字段**。依据：allowlist 形态，与 k6 的措辞同一口径；分两档的形态取自 Kubernetes 指标（Alpha「no stability guarantees」/ Stable）与 OpenTelemetry（`/incubating` 子入口）。）

- ★ **内存门禁**（`packages/kernel/test/memory-bounds.test.mjs`）：内核经过若干轮「注册 → 使用 → 停用 → 卸载」后**不得保留本应释放的对象**。判据是**对象存活性计数**（`v8.queryObjects`），不是堆字节阈值 —— 免的是「字节阈值随 GC 时机抖动」那类问题，也不需要「失败重试」（重试会吞掉真回归）。
  ★ 这不是自创野路子：`v8.queryObjects` 正是 Node core 为「泄漏回归测试」这个用途暴露的公共 API（core 内部测试助手用的是同一套计数法），官方文档把用途写死在 API 说明里，且已被标为 stable。它取代的正是 `WeakRef` / `FinalizationRegistry` 那条路 —— 后者官方明说**不宜用来做断言**（回收时机不保证，可能永远不发生）。
  ⚠️ **不写成「与 GC 策略完全无关」**：计数仍受「`queryObjects` 内置的那次 full GC 收不收得干净」影响 —— V8 在对象创建循环让堆增长过快时，兜底 GC 可能不够彻底 ⇒ 计数偏大、假红。这是该方法**已知**的失败模式。本门禁的对策是每轮对象数很小且轮间 `settle()`；将来调大轮数必须补喘气。
  ⚠️ **两条结构性盲区如实写明**：① 发现不了「churn 型」问题（反复创建又释放、对象都回收了但 GC 压力大）—— 那一侧由 `long-running.test.mjs` 的预算断言覆盖；② 跨 realm / 跨 isolate 看不见（`queryObjects` 只数当前执行上下文）。
  ★ **不依赖 `--expose-gc`**：`v8.setFlagsFromString('--expose-gc')` + `vm.runInNewContext('gc')` 免改 CI 就拿到 `gc`；拿不到则**模块加载即抛** —— 判据失效不许静默降级成「跳过」。
  ★ 机制要点（本机 Node v24.16.0 实测 + 官方文档）：`queryObjects` 默认返回 **number**；`{ format: 'summary' }` 返回的是**字符串**数组、**不是实例**；它**自带一次 full GC**（官方原文「…search for objects … in the heap after a full garbage collection」）。★ 但探针**不依赖**这一点 —— `settle()`（让出栈 + 显式 `gc()`）是自己保证的那一步，把判据建在实验性 API 的内部行为上，只会让门禁在别的 Node 版本上假红、而红不出任何内核回归。
  ★ **判别力两头都验**：忠实变异体（同一套探针 + 一个额外持有者）必须报出增长、撤掉后回到基线；**内核侧变异体**（`unregisterPlugin` 忘了移除插件记录）下门禁如实变红，且增量恰为「轮数 × 每轮对象数」。
  ★ 文件头显式写明**故意不覆盖**什么：native / 外部内存看不见；`structuredClone` 的产物丢原型因而数不到；审计日志环形缓冲等「按设计常驻的有界证据」不纳入零增长断言。
- ★ **`PLUGIN_GUIDE` §3 的 ctx 成员表改成三档**（主干 8 / 作用域 3 / 通道与观察 8），并补一道门禁把这张表与**运行时** `Object.keys(ctx)` 钉成同集。此前这张表**零门禁**：加一个 ctx 成员时成员清单门禁会红，但**文档表**可以静默少一行 / 多一行 —— 读者照着写就得到「不是函数」。
  分档依据是消费方实测调用次数（180 个文件：`provideService` 33 / `manifest` 46 / `log` 26 / `on` 17 …，而 `once` / `parallel` / `serial` / `scoped` / `privateScope` / `watchService` / `watchPluginState` **当时全部为零**）。
  ★ **订正（后续）**：`watchPluginState` 后来**有了真实消费者**（生产代码 2 处，用于「插件停用 ⇒ 自动摘除它注册的东西」这类生命周期联动）⇒ 它已从「契约选项」变成「被验证过的能力」。其余六个仍为零。
  ★ 这条订正本身也是个提醒：**「零调用」会过时**，引用前请重新测（判据用 `ctx.<成员>(` 的调用形态，裸词 `grep` 会把注释与同名变量算进来）。
  ★ 判据取自**运行时**、文档是**被测对象**（拿另一份手写清单来比就是循环论证）；「解析不出」与「检查通过」分开报。两个变异体（文档里改一个成员名 / 删一整行）各自变红。

- ★★ **类型声明**（两个包）：`exports` 的各子路径新增 `types` 条件，指向生成出来的 `types/*.d.mts`。消费方的编辑器从此能拿到补全与跳转 —— 此前 TypeScript 会报「找不到声明文件，该模块隐式为 any」，而它**不会**去读源码里现成的 JSDoc（实测：`exports` 里没有 `types` 条件时它解析到 `src/index.mjs`，整包退化成 `any`）。
  ★ **真相源是源码里的 JSDoc**，`types/` 是**产物**。产物之所以能进版本库，是因为「它是不是派的」可以被**机械证明**：每次 `npm test` 重新生成一遍并逐字节比对 —— **手改产物在结构上失效**，漂移在结构上不可能。
  ★ **为什么非要把产物提交**（这条论据经实测改写，原版说漏了一半）：消费方经 `file:` + symlink 直连源码。默认（软链）模式下，`file:` 依赖**既不装它自己的 `dependencies`、也不装它的 `devDependencies`**（本机实测：`is-odd` 与 `left-pad` 两个都缺席，`node_modules` 里只有那条软链），但它**会跑依赖方的 `prepare` 脚本**。⇒ 走 `prepare` 生成这条路，`tsc` 只能从**被链接源仓自己的 `node_modules`** 里找（实测：有则找到，没有则 `MODULE_NOT_FOUND`）；源仓干净 clone 或 CI 用 `--omit=dev` 时它必然失败 —— 而 **`prepare` 失败会让消费方的 `npm install` 整单失败**（实测 exit 3）。★ 换 `--install-links` 也不是出路：它只补上 `dependencies`（实测 `is-odd` 到场），**仍然不装 `devDependencies`**（`left-pad` 依旧缺席）⇒ `tsc` 照样不在。⇒ 不提交产物、改走 `prepare`，是**把风险从消费方的编辑器挪到消费方的安装**。所以：提交产物。
  ★ `typescript` **钉死精确版本**（`7.0.2`，不带 caret）：生成器版本漂移会改变声明 emit 的字节，是这道漂移门禁**唯一**的假红来源（与 `oxlint` 同款口径）。
  ★ **顺序是强制的：先补齐 JSDoc，再发布产物**。实测补齐前生成出来几乎全是 `any`（`validateManifest(manifest: any)`、`compareSemVer: (...args: any[]) => any`）—— 那样的产物会把消费方的「找不到声明」**静默消掉**，换来一个看着有类型、实则没有的面，正是本仓反复在抓的「宣称强于实现」。补齐后：`validateManifest(manifest: unknown): PluginManifest`、`compareSemVer: (a: string, b: string) => number`，公开入口 `index.d.mts` **零 `any`**。
  ★ 端到端实测（造一个消费方，经 junction 直连本仓，与消费方的接法一致）：类型解析走 `exports` 的 `types` 条件，枚举字面量精确保留；摘掉该条件后同一次检查**零报错**（全变 `any`）—— 判别力两头都验过。
  ★ `typescript` 落根 `devDependencies`（与 `oxlint` 同款），**不碰运行时零依赖**（该门禁对 devDependencies 豁免）。新增 `npm run typecheck` / `npm run types:emit`；类型检查本身也纳入 `npm test`（当前 0 错）。
- **`boot()` 的失败半径**写进指南（`PLUGIN_GUIDE` §10）：静态装配期是**原子**的 —— 任一插件的必需依赖不满足，`boot()` 在**激活任何插件之前**就抛错，**整份清单都不启动**（含依赖齐备的插件），宿主停在 `booted === false`，不存在「半启动」；`boot()` **之后**加载的插件则是**隔离**的 —— 只有它自己进 `failed`，宿主照常运行。两个世界不同是有意的：静态清单由装配方自己写，依赖写错启动时就暴露最省事；动态插件来自外部，不该拖垮已经跑起来的宿主。同时给出「装配方要隔离谁」的做法（`boot` 之前读 `unresolvedDependencies` 纯查询一次拿全 —— `boot()` 自身一次只报碰到的第一个 —— 再 `unregisterPlugin`，有必需依赖方时从叶子往上摘）。`boot-failure-radius.test.mjs` 把两侧**一起**钉住：只测一侧的话，把任一侧改成另一侧的语义都照样全绿。

- 诊断字段 `unresolvedDependencies` 的 `reason` 从 2 类扩到 4 类：新增 `'cycle'`（与这个依赖**互相**可达 ⇒ 拓扑排序必然失败）与 `'not_running'`（依赖在、版本也对，但**此刻它跑不起来**：等触发的懒插件 / 被停用 / 已失败 / 它自己也被上游的环挡住）。
  （此前只有 `'missing'` / `'version_mismatch'` ⇒ **环依赖**与**依赖没跑起来**这两种情况下，插件同样停在 `discovered`、`error: null`，而这一项是**空数组** —— 与当初立这个字段要修的症状一模一样，换了个成因又回来了。★ 前两类与 `boot()` 的拒绝同源；后两类**不会**让 `boot()` 抛错，它们回答的是「它为什么没起来」。⚠️ `'not_running'` 只在宿主启动过之后才可能出现 —— `boot()` 之前人人都是 `discovered`，那不是「跑不起来」，否则 boot 前那份纯查询会误报。）

- `@cordium/plugins/isolation` 新导出 `IsolationCode`：隔离端**自己产出**的失败码词表（`not_a_function` / `result_not_cloneable`）。它补的是 `err.cause.code` 这个**第二码域**里**唯一可枚举**的那一半 —— 另一半是**插件自报的码**（插件里 `throw` 出来的 `err.code`），由隔离端**原样透传**，取值任意、结构上不可枚举。
  ★ **本表不完备，这是设计而非疏漏**：此前要认全这些值只能跨仓读实现或暴力探测；现在至少有一份点名的清单，但**不得**用它判断「我认全了没有」（未命中只说明「不是隔离端自产的」）。
  ★ 没有配 `isValidIsolationCode`：本仓的 `isValidXxx` 三件套是给**入口输入**做成员校验的；本表是**输出词表**（同 `LifecycleState` / `DispatchMode`）。而且真给 `cause.code` 加值域校验反而有害 —— 会把插件的合法自报码当非法值吞掉。

### Changed

- ★ `apiVersion` 判据的**破坏边界**改为「版本号里**最左的非零位**」（node-semver 对 caret 的定义原话）：
  major ≥ 1 比 major、`0.x`（x ≥ 1）比 minor、`0.0.x` 比 patch。此前 `0.x` 一律按 major 比，
  **比业界更宽松**（node-semver 与 VS Code 运行时都把 0.x 的 minor 当破坏边界，VS Code 甚至强制作者写出 minor）。
  ⚠️ 当前 `KERNEL_API_VERSION = '1.0.0'` 下两种写法**判定结果完全相同**，差异只在 0.x —— 但 0.x 是**可测的**
  （`isApiVersionCompatible` 是通用判据，描述符层还带 `options.apiVersion` 入口）。
- ★ 上述判据从「两层各写一遍」改为**一份实现共用**（内核 `types.mjs` 的 `isApiVersionCompatible`，经 `internal.mjs` 交给插件包）。
  此前两层各写一遍、靠测试逐值比对兜住；现在这条不变量是**结构上**成立的。
- `activate(ctx, config)` 的第二参**只有一种形状**：`host.registerPlugin` 路径此前完全不传（`undefined`），与 `loadPlugins` 路径（已冻结对象）不一致。现在没配置时传冻结的 `{}`。
  （依据是语言规范：`function activate(ctx, config = {})` 的默认参数在传 `undefined` 时同样生效 ⇒ 两种形状对遵循语言约定的插件逐字等价。）
- `log.level` 改为**成员校验**：只收 `debug` / `info` / `warn` / `error`，其余（含 `'Error'` / `'err'` 这类拼法）在写表之前抛 `invalid_argument`。此前拼错的值照收，后果是**不进专用错误缓冲、不带栈、零报错** —— 出错证据就这么消失了。
- `boot()` 中 `lazy` 插件被标记为「已跳过」：依赖它的急切插件同样不激活（依赖没跑过 `activate`，不能上线）。
- ★ `apiVersion` 的判定从「只比主版本」收紧为「**至少需要哪个 API 版本**」（**两层同步**：内核运行时契约与插件描述符契约）。
  此前内核 `KERNEL_API_VERSION = '1.0.0'` 时，插件写 `'1.99.0'` 会被**静默放行** —— 作者以为前置要求被检查了，其实没有。
  ★ **零迁移（实测）**：真实 manifest 的 `apiVersion` 声明共 **33 处**（本仓 14 + 消费方仓 19），取值**全部**是 `'1.0.0'` —— 逐处过两层校验全数放行，行为逐字不变。
  ⚠️ **行为变更**：插件若声明一个**高于内核**的版本（如 `'1.0.1'`），从此会被拒 —— 这正是修的目的。
- ★ `ctx.registerAction(name, options)` 的 `options` 改为**白名单**（`requiredPermission` / `handler` / `timeoutMs`），未知键在注册时抛 `invalid_option`。
  此前是裸解构 ⇒ 未知键被**静默丢弃**：`requiredPermission` 拼错会让**权限门直接消失**，`timeoutMs` 拼成 `timeout` 会静默回退宿主默认值。
  （口径取自本仓自己的分界线：**选项袋硬拒、声明式字段表才丢弃+诊断** —— 与 `CordiumHost` 构造 / `registerPlugin` / `replacePlugin` 同族。）
  ★ **零迁移（实测）**：消费方 4 处 `registerAction` 全部只传 `requiredPermission` + `handler`。
  ⚠️ **行为变更**：插件若传了未知键（含拼错的键），从此会在 `activate` 期被拒 —— 这正是修的目的。
- `PLUGIN_GUIDE` 澄清 `err.cause` 的形状是**分路径**的：只有「隔离端**回了一条失败报文**」这条路径是 wire DTO；**崩溃**路径挂的是**活体 `Error`**（其 `code` 是 Node / OS 码），**无结果退出**与**超时**路径**根本不挂 `cause`**。
  此前那句话写成了通称，读者会以为「隔离调用失败一律如此」—— 而它只对三条路径中的一条成立。

- ★ `exports` 目标存在性门禁此前假设值是**字符串** —— 条件对象进来会拿一个 object 去 `path.join`，当场 TypeError。现支持两种形状，并补一条「`types` 必须在前、`default` 必须在后」：**顺序是语义不是排版**（Node 官方文档对这两条分别写着 always be included first / always come last）。打包门禁同步放行 `types/*.d.mts`，并新增「每个 `src/*.mjs` 都要有对应的声明」—— 少一个，消费方在那个子路径上就静默退回「无类型」，而包本身看着完全正常。
- ★ 三处**手抄的类型字段表**（`PluginManifest` / `PluginDescriptor` / `PluginContext` 的 `@typedef`）此前**没有任何门禁**保证它们与运行时真相源不漂。`@typedef` 尤其危险：它只活在注释里、**没有任何运行时消费者**，漂了之后连一次报错都不会有，只会让下游 IDE 给出错误补全。现补门禁逐项比对 `MANIFEST_FIELD_TABLE.kernel` / `.plugin` / 运行时 `Object.keys(ctx)`；两个方向（少列 / 多列）各用一个变异体验过变红。

### Removed

- **manifest 的 `config` 字段**：它此前被校验、被深克隆，却**没有任何读取路径**（内核字段表也不认它）—— 插件作者写了默认配置，运行时永远拿到 `{}`。现在写它会被告知为未知字段（`warn` 级诊断）。
  （**加载清单的 `config`（`loadPlugins` 的 `config:`）不受影响** —— 那才是真正生效的配置来源。）
- `LifecycleState` 的 `VALIDATED` / `WAITING_DEPENDENCIES`：**死枚举**（零赋值点、零断言、零下游，随首次提交带进来的残留）。
- `MessageChannel` 的 `bail` 与 `ctx.bail`（**公开面 20 → 19**）：`serial` 的同步版。它唯一的用处是「监听器全是同步函数时省一个 `await`」，为此要养一套分发模式（一个枚举成员 + 通道里两个方法 + `ctx` 上一个成员 + 一份文档表格）。更要紧的是它自带一个**只在运行期才暴露的语义陷阱**：异步监听器返回的 Promise 恒为 truthy，会被判成「已拦截」，于是后面真正有答案的监听器被跳过、调用方拿到一个 Promise 而不是结果 —— 此前靠一道按返回值形状判错的运行时检查兜住，而那道检查本身就是在给一个不该存在的模式兜底。实测**消费方零调用**，本仓自己的用例也全部落在 `serial` 上。
  ★ **`isBailed` 保留**：它是「这个返回值算不算一个回应」的判据，由 `serial` / `waterfall` 共用，与分发模式无关。
  ★ **不升 `KERNEL_API_VERSION`**：删除落在 **0.3.0 内**，而 0.3.0 尚未发版 —— 没有任何**已发布**的契约版本包含它，因此不存在需要迁移的消费者。

### Fixed

- ★ **五条「零行为变更」的文档/注释缺口一次补齐**（它们此前**掉出了索引视野** —— 两份调研的「建议立刻做」表从没进过 `开工中/` 的登记，于是没做的和做了的一起消失）。全部**零行为变更**：
  · **`AsyncLocalStorage` 的倍数复测并补上 Node 24**：注释原写「Node 20 / 22 上慢约 3 倍」。本机 **Node v24.16.0 复测 3.72×**（20 万次 await：裸 15.2ms / ALS 包裹 56.4ms）⇒ 结论仍成立，**但「升个 Node 就好了」不成立**，注释已改成这样说。
  · **`recentLogs` / `recentErrors` 的投影条数 `20`**：此前是裸 `slice(-20)`，无注释无测试解释。现写明它是**有意的固定值**（快照是给人看的窗口，完整历史在环形缓冲里），并点明 **20 与 500 / 100 之间没有比例关系**，别按缓冲区大小去推。
  · **`channel.mjs` 补三段**：五模式**降级为「契约选项」并附消费者证据**（消费方实测 `on` 17 次，而 `once` / `parallel` / `serial` **全为零** —— 别据此以为久经实战，也别因为没人用就删）· **顺序保证**（注册顺序；`parallel` 按序启动但完成序不保证；作用域过滤不改相对顺序）· **重入说明**（每次派发先取快照 ⇒ 派发中退订的**本次仍会被调用**、新注册的**本次不会被调用**；自触发会无限递归，本层**不设**深度闸）。
  · **`PLUGIN_GUIDE` 三处**：① 首句「示例均可直接运行」改成**可验证的**口径（manifest 示例有门禁逐条核对，**其余未在 CI 里真跑**）—— 原文那句要么真跑一遍才能证实，要么只能换成另一个不可验证的说法 ② 示例里的字面量 `'active'` 改用 `LifecycleState.ACTIVE`（文档此前**自相矛盾**：示例用字面量，正文叫读者别用）③ §5 拆成「提供方 / 调用方」两段围栏，并补上调用方需在 manifest 申请 `permissions`。
  · **`isolation.mjs` 两处口径**见上文「隔离档」条。
- ★ **新增两份设计文档**：`docs/内核设计/类型声明_方案与陷阱.md`（把此前只散在 CHANGELOG 与测试文件头里的**判据**收成一份：官方口径的前提是「消费方装 tarball」，而本仓走 `file:` 软链**不满足该前提**；并记下 TS#64312 那个「假绿」陷阱的**实测收窄版** —— 触发条件是**宽泛 `include`**，本仓的显式 `.mjs` glob 不在其中）与 `docs/内核设计/重载与卸载_语义对照.md`（四个操作的对照主表 + ESM 缓存清不掉 ⇒ **生产期换代码 = 换进程**，正好落在既有的 `process` 档）。
- ★★ **诊断契约门禁只验「键存在」，不验「类型」** —— 而契约文本明写承诺稳定面「不删、不改名、**不改类型**」。实测把 `totalPlugins` 从 number 改成 string，契约门禁**六条全绿**（全量里那几条红是别的测试偶然兜住的，不是门禁）。现补**类型签名锁**：稳定面每个键的类型逐字钉住，改类型必须显式改锁与契约文本。
  同处补上**枚举取值锁**：契约承诺 `LifecycleState` 取值「可增不可改」，而守它的**不是** `Object.freeze`（冻结只挡运行时改对象，挡不住改源码里的字面量）—— 现在既有取值逐字钉住、允许新增。
- ★★ **拓扑预检不认「被显式停用」的插件** ⇒ 外壳最顺手的隔离原语形同虚设：`deactivatePlugin` 停用一个依赖缺失的插件后再 `boot()`，**仍会因它抛 `missing_dependency`**，整个宿主起不来。而 `boot()` 的激活循环**是**认 `disabledByUser` 的 —— 同一件事两处判定不一致。
  现在拓扑预检同样跳过被显式停用的插件 ⇒ 「boot 前读 `unresolvedDependencies` → `deactivatePlugin` → `boot`」成为一条**非破坏性**的隔离路径（不必用会移除登记的 `unregisterPlugin`）。
- ★ `deactivatePlugin` 对一个**从未启动过**（`discovered`）的插件只打 `disabledByUser` 标记、**不改状态** ⇒ 装配方用加载清单的 `disabled: true` 登记后，快照里它显示 `discovered`，与「等着启动」**长得一模一样**。现在这类插件落 `disabled`（`LifecycleState.DISABLED` 本就是为这个存在的）。⚠️ 只挂**用户显式停用**这条路径：回滚与级联停用复用内部路径，在那里落 `disabled` 会把「本次没启动它」说成「用户停用了它」。
- `deactivatePlugin` 对一个等待触发的懒插件**完全无效**（内部路径只认 `ACTIVE`）⇒ 用户根本停不掉它。现在 `ready` 的插件可直接停为 `disabled`。
- 存活态判定此前以 `state === ACTIVE || state === ACTIVATING` 的形状散落在 5 处；引入第三种存活态后逐处修改必漏，现抽为共用的单一判定。
- ★★ **`registerAction` 的 `requiredPermission` 是假值 fail-open**：`if (requiredPermission)` 让 `''` / `0` / `false` 直接跳过声明校验，而落表时 `requiredPermission || null` 又把它变成「无门」—— **一个变量传了空串，权限门就悄悄没了**。
  现在与同函数 `timeoutMs` 的口径对齐（它早已是「不写 = 缺省，写了就全校验」）：只有**不写**才是「无门」，写了就必须是**非空字符串**，否则抛 `invalid_argument`；落表改用 `??`，派发侧改用 `!== null`，本文件里不再有 fail-open 形态。
  ★ **不另加 pattern**：权限名的形状已由 `declarePermissions` 的 `PLUGIN_ID_PATTERN` 保证（一处定义、插件 id / 服务名 / 权限名三处复用），再加一遍是冗余且必漂。
  ★ **零迁移（实测）**：消费方 4 处 `requiredPermission` 全是非空字符串。
- `@cordium/plugins` 六个入口的**导出面此前零门禁**（只钉了子路径键名，没钉每个入口里导出什么）：加一个 `export` ⇒ **全量测试全绿、无人拦**；而改名会红（既有测试在调它）—— 即**改名有人管、加导出无人管**，导出面可以无声膨胀。现补 `packages/plugins/test/public-surface.test.mjs` 逐字钉死（与内核侧 `public-surface.test.mjs` 同一口径）。
- ★★ **错误模型门禁只钉住了它宣示的一半**：`error-model.test.mjs` 写着「src 下一切抛错都带稳定 code；码表清单钉死」，而实测 —— 写一个**裸字符串码**（`new CordiumError('typo_code', …)`）**全绿**（文本门禁只查裸 `new Error(` 与 `ErrorCode.X` 的拼写），新增一个**从不抛出**的码也全绿。现补两道：
  · `new CordiumError` 的**首参必须是 `ErrorCode.X`**（唯一豁免：`host-util.mjs` 的 `readOptions` —— 它的第 4 个形参就是码，3 个抛点原样转发，是全仓唯一透传口）；
  · **码表反向可达性**：每个码至少要有一个直接构造点或透传点（裸引用不算 —— 否则「加一行 + 引用一下」就能骗过）。
  另加一条守卫：**不得给 `CordiumError` / `ErrorCode` 起别名** —— 别名能同时绕过上面两道（正则与真 AST 都绕不过它），今天 src 内 0 处。
  ★ 两道新门禁上线时**全绿**（48/48 个码都已有直接构造点），属防未来回归；三条各自用**忠实变异体**验证变红。
  ★ 顺带统一了该文件里**三套各写各的**源码清洗：旧的一处 `line.replace(/\/\/.*$/, '')` 会把 `'https://…'` 之后的代码**整段截掉**（漏判），且两套都不处理字符串字面量。新的清洗器抹注释、抹字符串为占位符，并**逐字符保留换行**（否则跨行模板字面量会让后面所有行号前移）。
- ★ **`design/removed-apis.md` 与 `CHANGELOG` 之间没有任何机制**：0.3.0 的 2 条 `### Removed` 在留档里**曾一条都没有**（两处各写一份「已删集合」，谁也不知道漂了）。现补交叉核对门禁（`packages/plugins/test/removed-apis.test.mjs`）：CHANGELOG 每个 `### Removed` 条目必须在留档里有对应条目，或在条目末尾写 `（无需留档）` **显式**豁免。
  ★ **只钉单向**（CHANGELOG ⇒ 留档）：留档是有意**超集**（实测前 8 条在整个 CHANGELOG 零出现；第 9 条 `restartRequired` 的删除记在 `### Changed`）—— 硬钉反向会立刻误报 9 条。
  ★ **不合并两处、也不由一方生成另一方**：一处是面向读者的变更叙事，一处是「勿加回」的原文留档，合并必然损坏其中一个。对标 Node（手写的 `doc/api/deprecations.md` 才是源，`deprecations.json` 是产物）与 GitLab（CI 跑 `check_deprecations` 校验源与产物一致）。
  ★ 判据从条目**首行冒号之前**取：冒号之后是理由，实测含 `{}` / `warn` 这类 token —— 不切会让任一条目被**别的条目的理由**蹭中（假绿）。
  ★ 「找不到 `### Removed` 小节」「留档解析不出条目」报**判据失效**并失败，不是通过。
- ★★ **门禁盲区普查**（11 个门禁 × 14 个**忠实变异体**，不用 grep 推断）后收口的 7 处 —— 全部属同一形态：**宣称成立、判据不成立**。
  · **运行时零依赖门只认 `dependencies`** ⇒ `optionalDependencies`（npm **默认安装**）、`peerDependencies`（npm 7 起**默认自动安装**）、`bundledDependencies`（把第三方**物理打进 tarball**）一律全绿。现四类字段一并钉住，各配自检。
  · **两处公开面冻结检查是浅的**：`Object.isFrozen(value)` 放行 `Object.freeze({ inner: { n: 1 } })`，而消费者 `m.inner.n = 999` **真的改穿**。改为**逐层**冻结，并**显式拒绝不透明容器**（`Object.freeze(new Map())` 的 `isFrozen` 是 `true` 但 `map.set()` 照样生效）。★ 内核侧此前**完全没有**冻结检查，现补上（只覆盖 `index.mjs`）。
  · **诊断契约冻结自检只查 2 层**，恰好漏掉全部 4 个键集数组 ⇒ 去掉 `stable['']` 的内层冻结后仍 8/8 全绿，而消费方 `push` 进了内核的承诺。改为**递归**。
  · **文档 `import` 的符号无人核对** ⇒ 写一个不存在的内核 API 全绿。现补一道：符号取自**运行时真值**（`Object.keys(await import(resolve(spec)))`），**不手抄清单**；并禁文档引内部入口。
  · **服务名模式漏数字开头**（`service.9` 是合法服务名却判不出；`service.KV` 不是合法服务名、**故意不拦**，已在注释写明）。**日期判据**补单数字 / 斜杠 / 点号 / 中文形，并加月日**范围约束**防误伤。
  · **失败半径的「判据本身」只比状态、不比错误通道** ⇒ 静态预检改成 `> 999` 后它仍绿。★ 实测纠正：只补 `broken` 状态**依然不红**（变异让静态侧改以 `TypeError` 崩，状态恰好不变）—— 真正缺的是 **`err.code` 不在观察向量里**。补上后两条一起红。
  ★ 两包各存一份的测试夹具新增**漂移门禁**（逐字节相同）—— 因为本仓硬门禁「跨包引用只走包名」堵死了「共用一份」这条路。
- ★ **一处事实错误订正**：`docs/adr/0001`、CI 注释与旧门禁注释都写着「`npm pack` **不带** `devDependencies`」—— **实测是错的**，`npm pack` 的 `package.json` **会保留**它（真实发布物 `chalk@5.6.2` 就带着 10 条）。正确的口径是「**消费方 `npm install` 不会安装依赖的 `devDependencies`**」。**豁免的结论不变，但理由以前说错了** —— 错理由迟早会推出错结论。

- ★ **`isolation.mjs` 两处口径此前没写出来**（**纯注释，零行为变更**）：① `timeoutMs` **只算执行段** —— 计时器从 `spawn()` 起算，排队等待发生在它之前；排队位排满时一个调用可能先等最多 `maxQueued × timeoutMs`（默认口径约 12.8 分钟）才轮到执行，而它拿到的报文写的是 `timed out after 3000ms`。模块**没有导出队列深度查询** ⇒ 调用方无法从外部区分「在排队」与「在执行」。② 「同时存活数 ≤ 上限」对两档的**硬度不同**：`worker` 档 `await w.terminate()`（返回 Promise）真的等到线程停；`process` 档 `await c.kill()`（返回 boolean）是**空操作**，只是「信号已发出」。Windows 上两者等价（`kill` 走 `TerminateProcess`，子进程根本收不到 `SIGTERM`，实测）；POSIX 上目标只要装了 `SIGTERM` 处理函数，Node 的默认终止行为就被移除，此时这道上限**不成立**（槽已归还、进程还活着，攥着最多 `maxMemoryMb` 不放）。
  ★ **本机（win32）复现不出后果** ⇒ **未改行为**：改前改后行为逐位相同、任何门禁都不会变红，修了只会换来一条**零判别力的假绿门禁**（与「不加没有判别性测试的分支」是同一条纪律）。登记在 `docs/开工中/README.md` §二，**触发条件**：出现第一个真实消费方，或有一台 POSIX runner。核验记录（含探针与正向对照）：`docs/审计与核验/隔离档资源上限与超时口径_核验_2026-10-07.md`。

## 契约演进约定（服务契约的 `methods`）

服务契约由**装配方**声明，`methods` 是提供者必须实现的方法名清单。判定的依据是**改动落在哪一侧**，不是「改了什么」：

| 契约改动 | 谁被破坏 | 表现（实测） |
|---|---|---|
| **加** 一个方法 | **提供者** | 已在跑的提供者实现里没有这个方法 ⇒ 注册服务实现时即以 `invalid_implementation` 响亮失败。装配方需同步改实现 |
| **删** 一个方法 | **消费者** | 契约不再要求提供者实现它 ⇒ **提供者可以把它删掉**。此时仍在调用它的消费者拿到的是**引擎级 `TypeError`（`code` 为 `undefined`）**，不是 `CordiumError` —— 装配方须自己确认没有消费者在用，机器替不了 |
| 改 `access` / `requiredPermission` | 两侧都可能 | 门禁在**取服务**那一刻判，改严 ⇒ 既有消费者拿 `access_denied` |

两条推论：

- **提供者的破坏在注册期可见，消费者的破坏要到运行期才可见**（且如上表第二行，连错误码都没有）—— 所以删方法前必须自己确认消费方。
- 契约**不带版本号**：同一服务名同时存在两个不兼容版本，本内核不支持。真出现这种需求时，做法是拆成两个服务名，而不是给契约加 `version`。

## [0.2.2] - 2026-10-05

### Fixed

- 释放回调抛错不再**短路其余释放**：`EffectScope` 拆卸时「注销服务」与「注销 UI 贡献」两段循环此前是裸调，任一条回调抛错都会中断其后**所有**释放，并让 `dispose()` 拒绝。宿主是在 `await dispose()` **之后**才把插件状态置为 `disabled` 的，所以一条释放回调抛错就足以让插件**永久停在 `stopping`**（既不再 `active`，也到不了 `disabled`）。现在两段各自隔离、抛错经既有上报口记录，`dispose()` 必定走完 —— 该状态不再有产生路径。
  （依据是 JS 显式资源管理的既定语义：处置期的异常不得短路其余资源的处置，而应汇总上报。当前代码并无真实抛出路径，属防御纵深；此处按「消除唯一可失败的路径」处理，而非另加一层兜底。）
- README 安装说明里的版本号与 pack 产物名此前停在 `0.2.0`：照抄示例会指向**不存在的 tarball**。现随版本同步，并新增门禁防止再次漂移。
- 测试：`assert.rejects` 补上遗漏的 `await`（全仓同类断言中唯一一处裸调用，裸调用时断言失败会归因到文件、该用例仍显示通过）。

### Changed

- `SECURITY.md` 的支持版本口径写准：只列当前版本线与「更早的版本线」，并明确「不接收修复」的含义是**不做回移植**，不是「那个版本存在已知漏洞」；补「拿不准就直接报」。
- 静态检查工具 `oxlint` 改由 `devDependencies` 提供（版本精确，摘要进 lockfile），CI 与本地跑同一份二进制，不再 `npx` 现拉 —— 版本号钉死挡不住注册表投毒，摘要才能。**运行时零依赖不变**，并新增门禁钉住（两包 `dependencies` 不得含第三方）。
- 内部修正：CI 的 `npm ci` / `npx` 补 `--ignore-scripts`（对当前依赖链拦截不到任何东西，为将来引入依赖预留）；诊断快照的权限列表与权限集合比对写出显式比较器（行为逐位不变）；`#providerInScope` 的作用域分支改为与全局槽同一取法（逐字等价）。
- 版本同步门禁扩展到根 `package.json`（此前只覆盖两个包，根曾静默停在旧版本）。

## [0.2.1] - 2026-10-04

### Changed

- `configureIsolation` 拒绝原型链上的键名：`Object.prototype` 继承来的名字（`toString` 等）不再被当作合法的隔离配置键（此前 `in` 会放行它们）。全仓生产代码与测试对此零命中，无既有路径受影响。
- manifest 校验改为**聚合诊断**：manifest 多处出错时一次报出全部问题，不再逐条抛。单条问题的报文措辞与旧版逐字相同（既有契约不变），严格性门（空串 / 重复元素）不放松；真正不可克隆的 `config` 仍被拦下，TypedArray 不再被误报。
- manifest 校验把「归因」拆开：入口校验失败与 manifest 校验失败是两种报文，不再都算在加载头上。
- 插件 `activate` 中途失败时，回滚按依赖拓扑**逆序**撤销本次已启动的插件，且失败必须可见，不再静默留半装状态。

### Added

- 诊断快照的插件条目补出 `kind` / `displayName` / `description`（装配层此前读不到只能猜）。
- 诊断快照的服务条目新增 `scopedProviders` 明细：`[{ scopeKey, providerId }]` 配对可见「哪个作用域由谁提供」——此前 `scopedProviderCount` 只有聚合数字。`scopeKey` 一律按字符串渲染（私有作用域的 Symbol 键亦是），只供观察、不可回用；计数口径不变，两者分立。
- 诊断快照的插件条目与 manifest 字段投影改为**从契约表派生**：往字段表新增字段，投影自动带出，不再依赖手工子集同步。

### Fixed

- 8 处「判据形状」缺陷修复（判据取自不可靠来源或时效过期）：manifest 深冻结改为按类型泛化的递归冻结（不查字段名）；manifest 校验入口先快照后全程只读快照（TOCTOU）；`loader` 回滚兑现事务语义。

## [0.2.0] - 2026-10-02

### Changed

- manifest 移除 `restartRequired`（内核从未据此做任何事），由语义明确的 `hotReload` 取代；仍写 `restartRequired` 的 manifest 照常登记，该字段被丢弃并记一条诊断。
- **最低 Node 版本升到 22.13**（`engines: >=22.13.0`）：Node 20 已于 2026-04-30 停止维护；22.13 起权限模型 `--permission` 为稳定开关，`/isolation` 的 process 档不再回退 `--experimental-permission`。CI 矩阵改为 Node 22 / 24 / 26。

### Added

- `@cordium/plugins/reload`（开发期热重载）：`reloadPlugin(host, entry)` 重新加载插件模块并经 `replacePlugin` 换上；`watchPlugins(host, entries)` 监视插件文件，保存即重载，失败交给 `onError` 且监视继续。只重载 manifest 声明了 `hotReload: true` 的插件（可用 `force` 跳过）。ESM 无法卸载模块，每次重载都会留下一份旧模块，且只重载入口文件，仅供开发使用。
- manifest 新字段 `hotReload`（布尔，默认 `false`）：插件自报可在进程内热重载（只经 `ctx` 登记，或自己持有的资源都在停用时释放干净）；诊断快照的插件条目带出该值。
- `examples/`：可运行的示例（基础装配、开发期热重载），由测试实际运行。
- `host.replacePlugin(manifest, entry, options)`：原地替换已注册插件的 manifest 与代码（同 id）。依赖方先级联停下，换完按依赖顺序拉回；新版本须仍满足依赖方的版本范围；新代码激活失败则换回旧代码重新激活，再抛出原始错误。插件有必需依赖方时 `unregisterPlugin` 拒绝，升级 / 热重载走这里。
- 发版 workflow：发布 GitHub Release 时自动打包两个包，把 `.tgz` 与 `SHA256SUMS` 附到 Release 上；也可手动运行，给已有的 Release 补附件。

## [0.1.0] - 2026-09-30

首个公开版本。

### Added

- `@cordium/kernel`
  - `CordiumHost`：插件登记与卸载、按依赖拓扑启动（失败回滚）、级联停用与自动恢复、诊断快照。
  - 服务契约：访问级别（`public` / `declared` / `sensitive` / `internal`）、权限、可选提供者、`methods` 接口形状校验；服务句柄在提供者停用或替换后失效，且只读。
  - 动作：权限守门、超时、调用方身份由宿主注入；同时在途派发数上限（`maxInFlightActions`），防递归派发耗尽内存。
  - 消息通道 `MessageChannel`：`emit` / `parallel` / `serial` / `bail` / `waterfall`，支持作用域隔离。
  - 作用域：`ctx.scoped(label)` / `ctx.privateScope()`，服务就近解析、事件只在作用域链内流动。
  - `EffectScope`：插件注册的服务、动作、监听器、UI 贡献、定时器随停用统一回收；宿主自有释放先于插件清理回调执行。
  - 生命周期时限（`lifecycleTimeoutMs`，默认 30 秒），可由装配方按插件放宽。
  - 统一错误模型：`CordiumError` + 冻结码表 `ErrorCode`（48 码）；插件抛出的任意值包成 `action_failed` / `service_failed` / `listener_failed` 送达，原值在 `cause`。
  - 审计日志与错误日志（有界；`ctx.log` 的 `details` 超出节点 / 字节预算时换成截断标记，二进制按底层整块 buffer 计），manifest 丢字段诊断。
  - SemVer 工具：`isValidSemVer` / `compareSemVer` / `satisfiesSemVer`（语义对齐 node-semver 7.7.4）。
- `@cordium/plugins`
  - `/loader`：`loadPlugins` 按清单加载插件模块（`config` / `disabled` / `group` / `lifecycleTimeoutMs`），全有或全无。
  - `/isolation`：`callIsolated` 在 worker 线程或子进程（Node 权限模型）中执行函数，超时即终止；内存上限、并发与排队上限、ArrayBuffer 零拷贝移交；`configureIsolation` 调整上限。
  - `/runtime`：描述符层的 manifest 校验，列表与字段形状比内核更严格（`validatePluginManifest` / `validatePluginManifestDetailed`）；`name` 必须是非空字符串，不做类型转换（`/catalog`、`/ecosystem` 同）。
  - `/catalog`：插件元数据索引，支持导入导出与降级保护。
  - `/ecosystem`：`resolvePluginDependencies`（依赖拓扑排序、版本与环检测）、`callWithTimeout`。
- 错误定位：
  - 后台失败（`emit` 监听器、清理回调、生命周期钩子、启动回滚）的日志报文附 `[错误码] at 文件:行:列`；`details` 带 `pluginId`、`at`（源头位置）、各层栈与有界 cause 链。
  - 监听器错误（含 `serial` / `bail` / `waterfall`）标明所属插件，归属由宿主注入。
  - `loadPlugins` 遇到语法错误时报出文件、行号、源码行（含依赖文件、不存在的导入名）。
  - 隔离调用失败时报出插件内的出错位置，并保留隔离端栈。
- 打包：两个包的 tarball 附带 `LICENSE`；`npm test` 由 `scripts/run-tests.mjs` 列出测试文件，不依赖 shell 展开 glob。
- 文档：README、插件开发指南（PLUGIN_GUIDE.md）、贡献指南（CONTRIBUTING.md）。
- CI：Ubuntu 与 Windows × Node 20 / 22 / 24 测试与打包，oxlint 静态检查（含模块环检测 `import/no-cycle`）；workflow 只读权限、action 锁提交 SHA，dependabot 每月提升级 PR。
- 安全策略（SECURITY.md）：私密漏洞报告渠道与范围说明。

[Unreleased]: https://github.com/cadttun/cordium/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/cadttun/cordium/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/cadttun/cordium/releases/tag/v0.2.2
[0.2.1]: https://github.com/cadttun/cordium/releases/tag/v0.2.1
[0.2.0]: https://github.com/cadttun/cordium/releases/tag/v0.2.0
[0.1.0]: https://github.com/cadttun/cordium/releases/tag/v0.1.0
