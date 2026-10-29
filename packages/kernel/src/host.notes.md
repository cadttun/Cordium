# host.mjs 注释附录

`host.mjs` 里篇幅较长的内部说明（设计理由、踩过的坑、实测记录）都放在这里。
源码原处只留一句概要和一条 `详见 host.notes.md §N` 指针；按编号搜索即可在两边互跳。
条目顺序与源码顺序一致，按源码里的 `// ════ 区块名 ════` 分组。公开 API 的 JSDoc 与 typedef 仍留在源码里（它们会进 `.d.mts`）。

## 模块级（类定义之前）

### §1 `SERVICE_CHANGE`

```text
服务变更通知的事件名。

★ 此前是字符串 `'internal/service'`：插件的 `ctx.emit('internal/service', {...})` 派发键为空，
  而 watchService 的订阅没有作用域标签 ⇒ 伪造的 registered / unregistered 会送到每个 watcher。
  改用模块私有 symbol：插件拿不到它，发不出也订不到；宿主经 broadcast 发、经 watchService 转交。
```

## 内部状态与只读属性

### §2 `#uiTypes`

```text
★★ UI 贡献 `type` 的【合法值集】—— 由装配方登记，缺省空集（= 不校验）。

── 为什么走【注册制】而不是内核固定集 ────────────────────────────
  `type` 是**消费者侧的概念**：内核只存不解释（`getUIContributions(type)` 只按字符串过滤），
  真正按 type 分派的是上层 UI 宿主。实测消费方在按 `theme` / `command` / `panel` / `widget`
  `/ settings` 分派，**这些值集内核无从预知**。
  ⇒ 与「服务契约 / 权限名只能由装配方定义」**同一口径**。
  （对照 `log.level`：内核自己按级别分流 recentErrors 与抓栈 ⇒ 必须固定集。**分层不同，做法不同。**）

── 缺省为什么不校验 ──────────────────────────────────────────────
  不登记 ⇒ 空集 ⇒ 放行（保持现有行为逐字不变，装配方按需收紧）。
  ⚠️ 这是刻意的：内核**不得**替消费方猜它的值集。

── 实测的坑（为什么必须有这个口）─────────────────────────────────
  消费方 `syncFromKernel` 的分派是：
    `if type==='theme' … else if type==='command' … else if (item.slot) …`
  ⇒ **type 拼错但带 `slot` 的贡献会静默落进 panels**。这是「拼错值静默落成最宽松的那个」
  在本项目的**第三个实例**（前两个 ServiceAccess / PluginKind 均已修），且这次在消费方。
  ⚠️ 内核装不了那道闸（它不该知道 `slot` 是什么）⇒ 只能提供**登记口**让消费方自己守。
```

### §3 `#permissions`

```text
★ 权限词表（由宿主装配层登记）。

修的洞：权限名此前零校验。插件 B 用 `requiredPermission: '随便起的名字'` 守自己的 action，
  插件 A 在 manifest 里自报同一个名字 ⇒ 两个插件就「互相授权」了，宿主毫不知情；
  拼错的权限名（`perm.sen`）也静默生效成一道谁都过不去 / 谁都能自报的门。
  同文件里 `access`、`kind` 都有成员校验，唯独权限没有。

口径：**权限名是宿主定义的**。插件只能【申请】宿主登记过的权限（manifest.permissions），
  也只能拿宿主登记过的权限去【守】自己的 action（requiredPermission）。
  词表内容属于上层应用（内核不预设任何权限名）。

⚠️ 边界（如实标注）：这是「名字必须由宿主定义」，**不是**授予审批。
  插件申请一个已登记的权限，注册时即获得 —— 宿主若需逐个审批，应在装配层决定注册哪些插件。
  插件是同进程、无沙箱的代码，权限门守的是【声明一致性】，不是安全边界。
```

## 构造

### §4 `constructor` 内

```text
生命周期钩子上限（毫秒）：activate()、deactivate() 与插件清理回调（后两者共用一份预算）。
★ 此前不限 ⇒ 一个永不结束的 activate 让 boot() 永久挂起、该插件的后续
  启停 / 卸载全部排队卡死；一个永不结束的清理回调让插件停在 stopping，且服务仍可取、动作仍可派发。
★ 超时 ≠ 中断：钩子仍在跑（同进程拦不住），只是宿主不再等它 ——
  激活超时 ⇒ 判 FAILED 并释放作用域（此后它的一切登记被生命周期门拒绝）；
  停用超时 ⇒ 照常收尾到 disabled。
⚠️ 超时后**再调一次 activatePlugin 通常仍会超时** —— 预算没变、钩子也没变。
  真想重来，得先改变其一：宿主侧放宽 `lifecycleTimeoutMs`，或让钩子更快。
  重试口径见 `retry-class.mjs`（`lifecycle_timeout` 属不可直接重试）。
慢插件的放宽由【宿主侧】做：registerPlugin(manifest, entry, { lifecycleTimeoutMs })（loader 清单条目同名字段）。
★ 不进 manifest：manifest 是插件自己写的，让被限制方给自己定上限等于没有上限。
```

### §5 `constructor` 内

```text
同时在途的动作派发数上限。
★ 处理器异步地派发自己（或两插件互相派发）此前无上限，堆线性上涨直至进程崩溃；
  动作超时拦不住它 —— 递归全在微任务里跑，期间计时器一次都没机会触发（实测）。只能按数量判。
★ 为什么是「在途数」而不是 AsyncLocalStorage 记调用深度：ALS 让**整个进程**每次 await 慢约
  3.7 倍，且代价落在**宿主应用自己的代码**上而不只是内核 —— 本机 Node v24.16.0 复测：
  20 万次 await，裸 15.2ms / ALS 包裹 56.4ms ⇒ **3.72×**。
  ⚠️ **别指望「升个 Node 就好了」**：这个倍数最早在 Node 20 / 22 上量得，**24 上复测依旧**。
  在途数只是一个计数器，且同一道闸也挡住「深度不大但每层扇出很多」的情形。插件改不了这个计数（宿主私有）。
```

### §6 `constructor` 内

```text
★ 信息中转层 —— 内核里【只负责搬运消息】的那一层。

它与服务是**两种不同的语义**（见 channel.mjs 文件头）：
  服务 = 点对点、调用方知道对方是谁、必须有回执；
  通道 = 一对多、发布方【不知道谁在听】、回执可有可无、**就是设计来被拦截的**。
因此独立成层，宿主只做编排。
★ 类型 `@type {MessageChannel}` 写在【字段声明处】（见上），不是这里 ——
  构造函数里对 `this.#x = …` 的 `@type` 是**空操作**（tsc 取类字段声明的类型）。
```

### §7 `constructor` 内

```text
★★ 装配层事件入口（见 get events / HostEvents typedef）。
  三个方法都是【根作用域】语义：发布走 channel 的公开方法（dispatchKey = undefined），
  订阅打 scopeLabel=null（无标签）—— 与插件在根 ctx 上 ctx.on / ctx.emit 完全同形。
  ★ 冻结：与 ctx 同一口径（宿主交出去的一切都不可变）。
  ★ name 走 assertStringArg：与宿主其余公开方法同一道入口门（错类型当场 invalid_argument，
    不让它流进通道再炸成裸 TypeError）。
```

### §8 `constructor` 内

```text
★★ Manifest 字段诊断（结构化，带归属）。

为什么不是「一个全局 droppedFields 数组」：
  本项目有【两套】manifest schema（内核 / 插件），丢字段是【分层】问题；
  无归属的全局数组无法区分「是哪一层丢的」⇒ 排障时会指向错误的代码。
  ⇒ 每条诊断必须带 `path`（哪一层）+ `pluginId`（哪个插件）。

★ 有界：见 `maxManifestDiagnostics`。丢弃**不是静默的** —— 会累计到
  `manifestDiagnosticsDropped` 并在 `getDiagnostics()` 里暴露。
★ 类型写在字段声明处（见上）—— 构造函数里对 `this.#x = …` 的 `@type` 是空操作。
```

### §9 `constructor` 内

```text
Manifest 诊断的留存上限。

★ 为什么必须有界：本数组曾是**唯一无上限**的诊断容器（审计 500 / 错误 100 都有环），
  而 `getDiagnostics()` 每次都 `.slice()` **全量拷贝** —— 无界增长 + 每次全量复制。

★ 为什么不直接照抄 `auditLogs` 的静默 `shift()`：
  本容器的设计意图恰恰是「**不被冲掉的证据**」（见上方注释）；
  静默丢弃会让「没有记录」等价于「没有发生」，与项目「宁可红也不给假绿」口径冲突。
  ⇒ 采用「有界 + **丢弃计数可见**」：截断照做，但**丢了多少必须能被看见**。
  （同款口径见 open-policy-agent/gatekeeper#4503 的 truncation marker、
    go-ethereum#33885 的「drop-oldest + 记一条日志」。）
```

## 审计日志 / manifest 诊断

### §10 `#logFailure`

```text
★ 兜底定位：后台失败（emit 监听器 / 清理回调 / 生命周期钩子 / 启动回滚）【没有调用方能 catch】，
  只能进日志 —— 所以日志必须自己能回答「哪个插件、什么码、哪一行」。
  · message 末尾附 `[码] at 文件:行:列`：扫一眼日志就能定位；
  · details = errorDetails(err)：码、插件、源头位置、各层栈、cause 链（有界）。
  ⚠️ entry.stack（error 级自动抓的）是【记日志的这一行】的栈 —— 在内核里；出错位置看 details.at / details.stack。
```

### §11 `recordManifestDiagnostic` 内

```text
★ severity 入口校验后【降级不抛】：非法值落回 'warn'。
  此前 `String(severity || 'warn')` 不校验 ⇒ 非法值让下面的 `this.log` 抛 invalid_argument，
  而那时条目【已入快照】⇒ 既记了又抛（半成品状态），且诊断路径不该能打断 registerPlugin。
  口径同 onListenerOverflow / onScopeConflict：**诊断只上报，绝不抛**。
```

### §12 `recordManifestDiagnostic` 内

```text
★ 有界：满则丢【最旧】的一条，并**记账**。
  为什么丢最旧而不是最新：与审计/错误缓冲同款（新证据更有诊断价值）。
  为什么必须记账：静默丢弃 = 把「没有记录」变成「没有发生」——
  正是本项目在 log() 里明确反对的那种失效（见 maxManifestDiagnostics 的注释）。
```

### §13 `recordManifestDiagnostic` 内

```text
★ 措辞刻意【不写死 "Manifest"】：本方法现已被三个层次共用
  （`kernel` / `plugin` 两套 manifest schema + `service-contract` 契约字段）。
  `path` 就是「哪一层」，`pluginId` 是【归属槽】（manifest 填插件 ID、契约填服务名）。
  ★ 不改方法名：它是跨包契约（插件加载器的诊断 sink → 上层应用 → host），
    改名的成本远大于「名字略窄」的收益 —— 按最小精准原则只订正措辞。
```

## 宿主声明：服务契约 / 权限词表

### §14 `declareServiceContract` 内

```text
★ null / 非对象 options 此前在下一行读 .access 时抛引擎 TypeError（无码）；
  数组此前被当成对象静默收下
★★ 这里【刻意不传】允许键集 —— 与「选项袋」的硬拒是两种输入、两种口径：
  契约表是**声明式字段表**，未知键走【丢弃 + 诊断】（diffServiceContractFields ⇒
  manifestDiagnostics + 日志点名）。上层若比内核新、多带了字段，不该被内核打死，
  但也绝不能静默 —— 拼错的键会在诊断里被点名。见 service-contract.test.mjs 两处用例。
```

### §15 `declareServiceContract` 内

```text
★★ 门禁必须在【写表之前】（同形已出现三次：registerAction / registerService /
   ctx.ui.registerContribution —— 都是「先写表后 addDisposer」留下的幽灵条目）。

为什么抛错，而不是「降级到 SENSITIVE + 记诊断」：
  写了 `public` 却实得 `sensitive` ⇒ 服务「注册成功但谁都取不到」，
  那是比报错**更隐蔽的静默失效**（与 service-contracts.mjs 既有口径同一理由）。

为什么只在【显式传值】时校验：既有契约是 `access` 缺省 ⇒ SENSITIVE（最严格），
  必须保留 —— 忘记声明不等于放行，但要允许「什么都不写」。
```

### §16 `declareServiceContract` 内

```text
★★ 契约记录同样是【白名单重建】—— `options` 里只列出的键会被保留，
   其余**静默丢弃且零报错**（实测：传 `{ futureField: 'X' }` ⇒ 记录里没有该字段，无任何提示）。
   本项目已因同类形状踩过两次（`optionalDependencies` / `optionalProvider`）。

   ⇒ 复用 manifest 丢字段诊断的同一套判定（`diffWhitelistFields` 是这条知识的唯一落点），
     把「声明了却没生效」从静默变成可见。

   ★ 位置：放在幂等短路【之前】—— 与 `registerPlugin` 的既有次序一致
     （那里也是先 diff、后查重复）。正常路径下 `diffServiceContractFields`
     返回 `null`，**零开销、零噪音**；只有真的传了未知键才会记录。
```

### §17 `declareServiceContract` 内 · `epochSeq`

```text
★ 注册代次：每次注册从【契约级单调计数器】领一个新号，**永不复用** ⇒ 注销后重新注册必然换号，
  旧句柄不可能「复活」。句柄只比对「我那一格当前注册的号」是否仍是我拿到时的号，
  所以别人（别的提供者 / 别的作用域）注册不会误伤我的句柄。
  ★ 此前是两张【只增不删】的 providerId→代次表（为防号码复用），
    作用域键又是 symbol / 临时 label ⇒ 常驻插件反复 privateScope().provideService 内存无上限增长（实测 2 万次 +12MB）。
    改成「号码来自单调计数器」后不需要留历史，本表只存【当前在册】的注册，注销即删。
```

### §18 `declareServiceContract` 内 · `scopedProviders`

```text
★ 作用域实现表：scopeKey → Map<providerId, { impl, epoch, scope }>（epoch 即该次注册的号）
  —— 即「全局那三个 Map 的所有内容，按作用域各存一份」。

  语义：全局槽（上面三个 Map）是**所有人可见的兜底**；
  本表里的实现只在【其作用域内】可见 —— 这正是「多 agent 各用各的实现」的落点。

  ★ 为什么用【嵌套 Map】而不是把 scopeKey 拼进字符串键：
    manifest.id 的字符集虽已收紧（只允许小写段 + . _ -），
    但作用域 label 是任意字符串（如 `agent:x`）——
    只要键是靠拼接构造的，就依赖「两边字符集永不相交」这个脆弱前提。
    嵌套 Map 用【两个独立的名字空间】表达两维，从结构上不存在撞键的可能。

  ★ 为什么全局槽不并进本表：全局路径是这个契约当前 100% 的生产用法，
    保持 providers / providerEpochs / providerScopes 原样，等于【零行为变更】；
    作用域是纯新增的一维。

  ⚠️ 契约记录的字段都是【白名单重建】的高发位。
     新增契约字段时，必须同步确认它会经 declareServiceContract 落表，
     否则「声明了却没生效」且【没有任何报错】（本项目已踩过两次）。
     ★ 漏列会被 `diffServiceContractFields` 记成诊断 —— 不再静默。
```

### §19 `declareUIContributionTypes` 内

```text
★ 与 `normalizeContractMethods` 同一口径：类型名是【精确匹配的键】，**不静默 trim** ——
  此前只校验 `type.trim()` 非空却把【原值】入表 ⇒ `'theme '` 通过校验却与 `'theme'` 不相等，
  「校验的是 trim 后的、用的是原值」两套口径（带空白的值能把整个类型门焊死）。
  ⇒ 首尾带空白一律拒：要么写对，要么响亮。
```

## 插件表：注册 / 拓扑

### §20 `#nextRoundStart`

```text
给插件开新一轮计数时的起点（`counters.since`）。
读的人只比 `since` 是否相等来判断计数有没有被重置 ⇒ 同一插件连开两轮必须得到不同的值；
而毫秒时间戳在同一毫秒内连开两轮（热替换连着两次、注销后马上重新注册）会撞上。所以：
  · 这个插件上一轮的起点还没过去（≥ 此刻）⇒ 顺延 1ms；否则就用此刻。
  · 按插件各算各的：启动时一批插件在同一毫秒注册，起点都是此刻，不会被挤到未来。
  · 表里只留还没过去的起点（过去了的不可能再被撞上）⇒ 不随插件增删无限增长。
不防系统时钟往回拨。
```

### §21 `#unresolvedDependencies`

```text
★★ 必需依赖里**不满足**的那些 —— 纯查询：不改状态、不抛错。

── 为什么必须有 ────────────────────────────────────────────────────
  `boot()` 遇到缺失依赖会抛 `missing_dependency`（响亮，这是对的），但**回滚之后**
  诊断快照里只剩 `state: 'discovered'` + `error: null` ——
  运维者**事后完全看不出「这个插件为什么没起来」**（实测）。
  ⇒ 把「等依赖」表达成**诊断字段**，而不是新增一个状态枚举
    （对照 OSGi：它也没有 `waiting_dependencies` 态，「等依赖」= 尚未进入 `RESOLVED`）。

★ 只收**必需**依赖（`manifest.dependencies`）：可选依赖按「缺席」设计，
  缺席是它的正常形态，报出来是噪音。

⚠️ 只报 `{ id, reason }`，**不带版本号**：期望范围在 `dependencies` 里、
    实际版本在对方的 `version` 里，快照里都已有 ⇒ 带上就是造第二真相源。

── 四类 reason：前两类**静态**，后两类是「**此刻**的事实」────────────────

| reason | 含义 | boot 之前就能判？ |
|---|---|---|
| `missing` | 依赖没登记 | ✅ |
| `version_mismatch` | 版本范围不满足 | ✅ |
| `cycle` | 与这个依赖**互相**可达 ⇒ 拓扑排序必然失败 | ✅（只看 manifest） |
| `not_running` | 依赖在、版本也对，但**此刻它跑不起来**（见 `#isUnrunnable`） | ❌（依赖的运行态） |

★★ 前两类与 `boot()` 的拒绝**同源**（`#staticUnresolved` 一份实现，两处共用）——
  漂的表现是「诊断说没问题、boot 却拒绝」，最难查的那种。
★ `cycle` / `not_running` **不参与** `boot()` 的抛错判定：环由拓扑排序自己报
  （`CYCLIC_DEPENDENCY`），而「依赖还没跑起来」根本不是错误（见 boot 里 `deferred` 的注释）。
  ⇒ 「诊断非空 ⇔ boot 拒绝」这条只对**静态两类**成立，门禁也是这么断言的。
```

## 生命周期：boot / 激活 / 停用 / 移除

### §22 `#hasReadyDependency`

```text
★ 同步预检：`pluginId` 是否有**直接**依赖仍停在 `ready`（= 是否需要走异步收拢）。

★★ 为什么必须存在（这条是被测试逼出来的，两个用例同时变红）：
  `#activateReadyDependencies` 是 `async`，**只要 await 它就会让出一跳微任务** ——
  即使它一个依赖都不用收拢。而 `#serializeLifecycle` 有一条硬契约：
  「空闲时必须**同步**进入任务体」（见其注释，`state = ACTIVATING` 必须同步生效）。
  多这一跳的后果实测是：
    · 「排在移除之后的旧 deactivate」用例读到 `discovered` 而不是 `active`；
    · 级联停用用例里依赖的状态被别的迁移推进到 `stopping`，
      于是报 `dependency_inactive (state=stopping)` —— 一个**由调度顺序制造的假错**。
  ⇒ 非懒路径（绝大多数）必须**零额外 await**：先同步判断，没有才不 await。
```

### §23 `#activateReadyDependencies`

```text
★★ 按需激活的**依赖收拢**：把 `pluginId` 的必需依赖里仍在等触发的懒插件
 （含它们自己的依赖，递归）先拉起来。

为什么必须有：懒插件 B 依赖懒插件 A。触发 B 时 A 还没跑过 `activate()`，
`#assertDependenciesActive` 会以 `dependency_inactive` 拒绝 —— 于是「按需激活」
在最常见的「提供者也是懒的」场景下**直接不可用**。
（OSGi 的懒激活由类加载**隐式级联**；这里是同一条语义的显式版。）

★ 只收拢 `ready` 的：`disabled`（用户停过）与 `failed`（激活失败过）**不擅自拉起**——
  前者是用户意图，后者会重演一次已知失败。让依赖检查照常报错，报的才是真原因。
★ 用 `#serializeLifecycle` 走正规激活路径 ⇒ 天然幂等（已是 ACTIVE 会短路）。
```

### §24 `boot` 内

```text
★ 级联停用配套：被【显式停用】的插件不得被 boot 顺手拉起（此前 deactivate a → 注册 b → boot ⇒ a 复活）。
  依赖它的插件同样跳过 —— 否则会因「依赖未激活」让整次 boot 失败回滚。

★★ 两个集合必须分开（`unavailable` / `deferred`）—— 这是被对抗性核验逼出来的修正。
  只用一个集合时「依赖被跳过」把两件不同的事混成一件：
    · 依赖**永远起不来**（被停用 / 失败）⇒ 依赖方也不该起（`unavailable`）
    · 依赖**等触发**（懒、已就绪）⇒ 依赖方只是【还不能跑】，它自己也该进 `ready`（`deferred`）
  混用的实测后果：**lazy 依赖 lazy 时，被依赖方进了 skipped，依赖方就永久停在
  `discovered`**，而 `#activateAllReady` 只扫 `READY` ⇒ 它永远不会被触发，
  连注册的动作都派发不到（`action_not_found`）——「按需激活」在最常见的形态下失效。
```

### §25 `boot` 内

```text
★ 已经是活的（重复 boot 到已激活的懒插件）⇒ **不得**改写成 ready，
  否则会把一个正在运行、已提供服务与动作的插件"假停用"掉
  （scope 没释放、服务还在表里，再触发会重跑 activate ⇒ 动作注册撞名抛 duplicate_action）。
  ⇒ 走下面的正常路径（`activatePlugin` 对 ACTIVE 短路），依赖方也照常可上线。
```

### §26 `boot` 内

```text
★ 只把【本次调用真正启动的】记进回滚清单。
  旧实现无条件 push，于是「重复 boot 且新插件失败」会把本来已经 ACTIVE、
  本次只是在 activatePlugin 里被短路 return 的健康插件也一起拆掉 ——
  调用方以为只是「新插件没起来、重试一下」，结果整个宿主被拆空。
```

### §27 `#serializeLifecycle`

```text
把同一个插件的生命周期迁移【串行化】。

为什么需要：activatePlugin / deactivatePlugin 都是「同步改状态 → await 钩子 → 再改状态」，
中间那段 await 就是竞争窗口。旧实现下两个调用交错会：
  · 第二次 activate 看到 state=ACTIVATING（≠ ACTIVE）⇒ 放行 ⇒ **activate 钩子跑两遍**；
  · `record.scope` 槽被后来者覆盖 ⇒ 前一个 scope 无人 dispose
    ⇒ 它的监听器与定时器【永久泄漏】。
生产可达：上层 UI 对这两个方法不 await 时，快速点两次插件开关即可复现（实测）。

★ 语义选择：串行化而不是抛错 —— 用户连点两次开关是正常操作，
  抛错会把日常操作变成报错弹窗。串行化让两次请求按顺序各自完整执行。

⚠️ 代价：钩子里**等待**一个排在它后面的、针对同一插件的启停请求会互等
  （含跨插件成环：A 的 activate 等 B 激活，B 的 activate 又等 A 停用）。
  只能靠生命周期时限收场；`lifecycleTimeoutMs: 0` 时永不结束。只发起、不等待是安全的。
  ★ 刻意不做重入检测：调用那一刻看不出调用方会不会 await，按异步上下文放行重入
    又会让嵌套请求绕过本方法要守的先后顺序。超时报文会提示「后面还有排队的请求」。
```

### §28 `#queuedLifecycleHint`

```text
生命周期超时报文的补充说明：同一插件后面还有排队的启停请求时，钩子可能正在等它们（见 #serializeLifecycle）。
在超时那一刻读 pending，不在任务开始时读 —— 钩子自己发起的请求是它运行期间才入队的。
调用方都在 #serializeLifecycle 的任务体内，pending 已含当前这一个 ⇒ 减 1 才是排在后面的数量。
⚠️ 只说「有排队」，不断言钩子一定在等：别处发起的正常排队也会出现这句（报文措辞因此是条件句）。
```

### §29 `activatePlugin` 内

```text
★ 按需激活：显式激活一个懒插件时，它自己的懒依赖也要跟着起来
  —— 否则 `#assertDependenciesActive` 会以 dependency_inactive 拒绝，
  而真因是「提供者也是懒的、还没被触发」。
⚠️ 先【同步】判断，没有 ready 依赖就不 await —— 保住「空闲时同步进入任务体」的契约
  （多一跳微任务会让别的迁移插队，实测两个用例变红，见 #hasReadyDependency 的注释）。
```

### §30 `#assertDependenciesActive`

```text
依赖检查：插件的每个【必需】依赖都必须已注册、版本满足、且处于 ACTIVE。

★ 此前只有 boot() 走拓扑与版本校验，直接 activatePlugin 两样都不查 ——
  实测：依赖 `ghost@^9` 根本不存在，插件照样 active；父插件 discovered 而子插件已 active。
★ 不自动拉起依赖：激活顺序是调用方（或 boot）的职责；这里只拒绝「在依赖缺席时上线」。
```

### §31 `#resumeCascaded` 内

```text
★★ `stoppedByCascade` 的语义是「**它只是被连累，该恢复原样**」——
  所以这里对懒插件**不能**一律退回 `ready`。

  缺陷（由独立对抗性核验发现，本机复现）：
    一个**已经被触发过**（跑过 `activate`）的懒插件，在依赖被停用时走的是
    **正常级联停用**（`state → disabled`）；依赖回来时若一律把它重写成 `ready`，
    就抹掉了「它其实已经激活过」这个事实 —— 下次触发会**重跑 `activate`**，
    带 `registerAction` 的插件直接撞名抛 `duplicate_action`（实测）。

  ⇒ 恢复动作取决于它**被连累时在哪个状态**，而两者都会变成 `disabled`，
    所以那件事必须当场记下来（`stoppedWhileReady`），不能事后猜。
```

### §32 `#activatePluginNow` 内

```text
★★ 第二参【一律】传 —— 没有配置时传 `{}`，不传 `undefined`。

  此前 `registerPlugin` 路径完全不传第二参（`loadPlugins` 路径则传一个已冻结的对象）⇒
  同一个接口**两种形状**，其中一种是 `undefined`。实测后果：
  照抄插件指南 §1 的 `activate(ctx, config) { let n = config.start ?? 0 }` 会抛
  **裸 TypeError**（`instanceof CordiumError === false`、`code === undefined`），
  而指南 §9 承诺「宿主抛出的一律是 CordiumError」⇒ 作者按文档写的 catch 分支接不住。

  ★ 为什么统一成 `{}` 是安全的（依据是**语言规范**，不是我的偏好）：
    `function activate(ctx, config = {})` 的默认参数在【调用方传 undefined】时同样生效，
    故 `activate(ctx, undefined)` 与 `activate(ctx, {})` 对任何遵循语言约定的插件**逐字等价**。
    受影响的只有「假定第二参一定存在」的写法 —— 而那正是会崩的写法。
  ⚠️ 不选「只改文档」：文档只能覆盖照着文档写的人，而这是内核的**结构问题**。
```

### §33 `#activatePluginNow` 内

```text
★ 防御纵深 —— **本检查在当前代码路径上不可达**，保留是刻意的。按本仓既有口径，
  纵深防御要标清【防什么 / 代价 / 不可达的证据】三者（见 design/ 与测试目录里另外四处同形记录）：

  ① 防什么：将来出现**宿主侧**的新路径，在 activate() 在途时把 scope 关掉
     （例如某种「取消启动」或并发 teardown）。**不是**防插件 ——
     插件根本关不掉：`EffectScope.dispose()` 要求出示 `#scopeReleaseKey`，
     那是宿主私有 symbol（见本文件 #scopeReleaseKey 与 scope.mjs 的令牌门）。
  ② 代价：每次成功激活多一次布尔读，**代价为零**。
  ③ 不可达的证据（实测，非推断）：
     · 五条伪造令牌路径（无参 / 伪 symbol / undefined / null / 字符串）全部被
       `scope_owned_by_host` 挡在 dispose 之前，scope 仍 active；
     · 宿主侧唯一的 scope.dispose 调用点 `#deactivatePluginNow` 先要求
       `state === ACTIVE`，而此刻是 ACTIVATING ⇒ 被 `#serializeLifecycle` 串行化挡住；
     · 删除本段的变异体：全量测试仍然全绿 —— 即**没有任何测试能判别它**。
  ⇒ 前身是「事后检测 scope.active」，令牌机制落地后它被**取代**；此处保留为新防线，
    而非旧防线残留。若将来 ① 那类路径确实出现，本检查会自动生效。
```

### §34 `deactivatePlugin` 内

```text
★★ 从未启动过的插件（`discovered`）也要落 `disabled`。
  否则装配方用加载清单的 `disabled: true` 登记、或在 boot 之前显式停用一个插件时，
  快照里它显示 `discovered` —— 与「等着启动」**长得一模一样**，
  运维者看不出「它是被有意停用的」；而 `LifecycleState.DISABLED` 本就是为这个存在的。
  ⚠️ 只挂在**用户显式停用**这条路径上：`#deactivatePluginNow` 还被 boot 回滚与级联停用复用，
    在那里落 `disabled` 会把「本次没启动它」说成「用户停用了它」。
```

### §35 `#deactivatePluginNow` 内

```text
★★ `ready` 的插件也要能停 —— 它什么都没跑过（没有 scope、没有挂钩子），
  直接落 `disabled` 即可，**不能**走下面的 STOPPING 流程去 dispose 一个 null scope。

  ★ 这是一处真实缺口（被判别性测试逼出来的）：`ready` 算「活着」（见 isLiveState），
    但此前这里只认 ACTIVE ⇒ `deactivatePlugin` 对一个等触发的懒插件**完全无效**
    —— 显式停用后状态仍是 `ready`，用户根本停不掉一个懒插件。
```

## 插件 ctx（插件能拿到的全部能力都从这里出）

### §36 `#buildPluginCtx`

```text
构造插件 ctx。

★ 为什么抽成方法：`ctx.scoped(label)` 要产出【同一种 ctx】，只是换了作用域键。
  若 scoped 返回一个手写的近似副本，两份定义迟早会漂移 ——
  新增的 ctx 能力只加在一边，另一边静默缺失（本项目已多次踩到「白名单重建」类缺陷）。
  ⇒ 唯一的 ctx 定义就在这里，scoped 只是换个 scopeKey 再调一次。

★ 作用域键走【闭包】而不是 ctx 上的字段：
  字段是插件可写的。若解析依据读的是 `ctx.scopeKey`，插件改一个字符串就能
  把自己的服务请求指向别人的作用域（与 ownerId 那次是同一类缺陷）。
```

### §37 `#buildPluginCtx` 内 · `watchService`

```text
订阅一个服务名的生命周期变化。

这是 `internal/service` 的窄接口：插件只声明自己关心的服务名，
宿主负责注入作用域并托管退订。回调收到的是冻结的轻量元数据，
不会拿到提供者实现；需要重新使用服务时，必须重新调用 getService。

★★ 观察面与能力面是【两档】—— **刻意设计，不是遗漏**（与 OSGi 同一模型：
  `ServiceListener` 任何 bundle 可挂，而取服务对象才需 `ServicePermission[name, GET]`）：
  · 本入口 = 观察【注册表元数据】（服务名 / providerId / 变更动作）⇒ **不设访问门**，任何插件可 watch；
  · `getService` = 取【能力】（提供者实现）⇒ **有访问门**（`#assertServiceAccess`）。
  载荷不含能力 ⇒ 想拿别人的能力仍必须走 `getService`（那条路才有鉴权）。
⚠️ 变更经 `channel.broadcast` 派发（与 `watchPluginState` 同族，供装配层看注册表）
  ⇒ 收到的通知【不按作用域过滤】。需要保密的数据不要走事件广播。
```

### §38 `#buildPluginCtx` 内 · `watchPluginState`

```text
订阅**任意插件**的状态变更（启用 / 停用 / 激活失败 / 进入等触发…）。

适合的场景：某个装配层按内核注册表渲染界面，需要在「注册表刚变了」时重投影。
此前没有这个时机，装配层只能**包装宿主的注册方法**来制造它 —— 而包装是在改别人的对象，
内核把方法改成不可写或私有后它会**静默失效**（表现是「停用的插件面板还留在屏幕上」）。
```

### §39 `#buildPluginCtx` 内 · `scoped`

```text
派生一个绑定了作用域的 ctx。

得到的新 ctx 有三件事变了：
  ① `getService` 按该作用域解析（就近优先，找不到回退全局）；
  ② `provideService` 注册进该作用域（同名服务可与全局实现共存）；
  ③ `on/once` 打上该作用域的标签，`emit/parallel/serial/waterfall`
     以该作用域为派发键 —— 于是事件只在【本作用域及其祖先】之间流动。

★ 可以继续 `.scoped()` 派生子作用域，形成祖先链；
  事件放行是【向上延伸】的：父作用域的监听器收得到子作用域的事件，反之不行。

⚠️ label 是【隔离键】，不是权限凭证：两个插件用同一个 label 就共享同一个作用域。
  这是刻意的 —— 多 agent 协作正需要「agent 循环 / 记忆 / 工具」几个插件
  落在同一个 agent 作用域里。作用域划定的是【默认可见范围】，
  插件依然是同进程内不受沙箱约束的代码（与 OpenClaw 的自我定位一致）。
```

### §40 `#buildPluginCtx` 内

```text
★★ 用 ensureScope 而不是 declareScope：**加入不改写**。
  旧实现只在【有父作用域】时才登记，顶层键是"无记录"状态，
  于是第三方可以 `scoped(x).scoped(别人的顶层键)` 把它【追溯】挂到自己底下 ——
  实测后果：一个零声明插件就能让别人的 writer 作用域解析到 team 的私有实现。
  现在的位置在**首次创建时**定死，后来者只能加入、不能改写。
```

### §41 `#buildPluginCtx` 内 · `privateScope`

```text
★ 派生一个【私有】作用域 —— 每次调用都是全新的一格，别的【作用域】蹭不到。

⚠️ 边界：放行规则里【无标签监听器全局可见】——
  在根 ctx 上 `ctx.on(...)`（不经 scoped）的监听器能收到私有作用域 emit 的事件。
  这是放行表的既定语义，不是漏洞；需要保密的数据不要走事件广播。

与 `ctx.scoped(label)` 的区别，一句话：
  `scoped('x')` 是【按名字共享】（同名即同域，刻意的 —— 多 agent 协作靠它），
  `privateScope()` 是【按身份独占】（连自己下一次调用都拿不到同一格）。

实现上就是给一个**新 symbol** 当作用域键：symbol 天然唯一，
既不可能与字符串标签撞键，也不可能被别的插件"按名字"猜到。

★ 什么时候该用它：一个插件需要一块**只属于自己的**注册/事件空间，
  且明确不想和任何"碰巧同名"的插件混在一起。
⚠️ 反过来说：**私有作用域无法被共享** —— 要跨插件共享，请用 `scoped(label)`。
```

### §42 `#buildPluginCtx` 内

```text
★ 生命周期门禁：与 `scoped()` 对齐。
  `scoped()` 不需要显式检查 —— 它要走 addDisposer，已释放的 scope 会当场拒绝。
  但 `privateScope()` 既不登记声明、也不挂 disposer，若不加这道门就会**静默放行**，
  插件能拿到一个"看起来能用"的 ctx（实测：`scoped()` 抛错而 `privateScope()` 返回对象）。
  已停用的插件不得再改世界、也不得再观察世界 —— 这条铁律对两个入口必须一致。
```

### §43 `#buildPluginCtx` 内 · `on`

```text
───────── 信息中转层入口 ─────────
★ 订阅即【效果】：监听器的生命周期跟随注册它的插件 ——
  插件卸载时 scope.dispose() 逆序执行 disposer，监听器自动摘除，
  插件作者不需要写任何清理代码。
  （依据 Cordis 官方文档："Event listener: removed automatically on unload"；
    其源码 events.ts 的 ctx.on → register → ctx.effect 即此模式（cordis f8ea3cd 下为 :134-141 / :154）。）
```

### §44 `#buildPluginCtx` 内 · `emit`

```text
发布侧不需要 disposer（它不持有任何东西），但【派发键】必须带上 ——
否则作用域监听器收不到自己作用域的事件，而无关监听器反而全都能收到。
⚠️ 用 dispatch 而不是 channel.emit(...)：公开方法的签名已被可变参数占满，
   塞不下作用域键（见 channel.dispatch 的说明）。
★ 发布侧同样过生命周期门 —— 已停用插件手里的旧 ctx 不得再「改世界」
  （此前 on/provide/register 都拒绝了，唯独 emit 系列照发）。
  getService / dispatch 也过同一道门（见上方 assertLive）。
```

## 服务：提供 / 撤销

### §45 `#registerService` 内

```text
★ 只指向【公开 API 角色名】，不写产品装配层的物理路径。
  为什么：内核不该知道产品层把契约表放在哪个文件 ——
  那既是分层泄漏，也会在上层重构时变成一句
  「指向不存在文件」的过时提示，而它【没有任何测试守护】。
  API 名永不失效；物理路径会随每次重构漂移。
```

### §46 `#registerService` 内 · `assertScopeLive`

```text
★ 生命周期门禁（放在最前）：已停用的 scope 不得再登记任何实现。

  为什么必须有：registerService 全程不看 provider 状态、也不看 scope 是否已释放。
  插件只要保留着 ctx（很常见），停用后再调一次 provideService 就会【静默成功】——
  于是这个服务名被一条幽灵永久占死：
    · 消费者拿到的句柄每次调用都抛 service_unavailable；
    · 宿主装配路径（getInternalService 返回裸实现）会直接执行已停用插件的代码；
    · 正当的提供者想注册同名服务会被"已被 X 提供"拒绝 → 它 activate 抛错
      → boot() 整体回滚 → 整个应用起不来。
  ⇒ 一条注册噪音能把整机拖死，所以这里是硬门。
```

### §47 `#registerService` 内

```text
★ 一个名字一个提供者：撞名即拒绝（同一个 providerId 重新注册放行）。
  为什么不静默覆盖、也不"选主"：静默行为会把「两个插件都想提供同一服务」
  这种逻辑错误掩盖成"看起来正常"，等某个 agent 的句柄莫名失效时才暴露。
  对照 Cordis `reflect.ts:189`（同名 provide 直接抛错）。

  ★ 冲突判定的范围是【同一个作用域】：
    同名服务在【不同】作用域各有实现是合法且必要的（多 agent 各用各的），
    但同一个作用域内仍只允许一个 owner ——「一个名字一个提供者」没有被放松。
    ⚠️ 注意不能拿 providers.keys() 来判：那只是全局槽，
       作用域实现根本不在里面，用它判定等于对作用域【完全不做冲突检查】。
```

### §48 `#registerService` 内

```text
★ String(scopeKey) 不可省：私有作用域的 scopeKey 是 **Symbol**，
  而 Symbol 进模板字面量会抛 `TypeError: Cannot convert a Symbol value to a string`
  （语言刻意设计，防「symbol 被悄悄变成字符串属性名」）。
  ⇒ 不包 String() 的话，撞名时抛的是**引擎级 TypeError**，
    而不是这条精心写的「one owner per service」提示 —— 排障拿到的是噪音。
  （同款正解已在本文件 onScopeConflict 处与 scope-tree.mjs 的 declareScope / #assertNoCycle 使用。）
  注意 `=== null` 判断要保留：全局槽的语义就是 null，不能显示成 'null'。
```

### §49 `#registerService` 内

```text
★ 服务变更本身也是一条【信息】—— 通过通道广播出去。

  为什么需要：消费者若在 activate() 里按当时的情况做了决定（缓存、连接、
  订阅），提供者变了它无从知晓。广播让它有机会重新适配。
  注意本层【不自动重启消费者】—— 只通知。是否重新适配由订阅者自己决定，
  因为"自动重载"意味着随时可能打断正在跑的工作（那正是选主被删掉的原因）。

  载荷刻意保持【轻】：只带"够判断要不要关心"的信息，要完整实现自己去取服务
  （依据 Jenkins pubsub-light 的轻事件口径 —— 也让事件天然不撑上下文、零 token）。
★ 提供者变了 ⇒ services[].activeProvider / providerCount 可能变 ⇒ 记账（先于服务通知）
```

### §50 `#releaseRegistration`

```text
按 scope【对象身份】反查并注销该 scope 注册过的服务。

为什么不能像旧实现那样传一个 ownerId 字符串：
  Scope 会作为 ctx.scope 交给插件，若注销依据是一个插件可写的字符串，
  插件就能把自己伪装成别的插件去注销【别人的】实现，同时把自己的实现留成幽灵。
★ 同族借鉴：**Kubernetes CVE-2025-5187**（节点给自己打 OwnerReference 删掉自己）。
  ⚠️ 只是**同族、不是同一机制**：K8s 的修法是「加检查阻止节点修改自己的 OwnerReference」，
  这里是「注销根本不看那个字段」—— 后者**拿掉了能力本身**，而不是去拦截它。

本方法只读宿主自己持有的 providerScopes，插件无法改写；
且因为是"按 scope 摘除"，自己的实现也必然被摘干净。
```

## 服务：取用 / 解析 / 鉴权

### §51 `#getService` 内

```text
★ 可选依赖的提供者【不可用】⇒ 统一返回 optional_unavailable。

  「不可用」有两种，必须都覆盖：
    ① 提供者插件根本没安装；
    ② 装了，但版本不满足调用方声明的可选范围 —— 约定是
       「版本不符时跳过拓扑依赖，**运行期视为不可用**」（见 resolveTopologicalOrder），不能让它伪装成可用服务；
    ③ 装了但未激活（见下方 resolved 为空的分支）。

  且必须放在门禁【之前】：此时契约可能没有 activeProvider，
  declared/sensitive 校验无从谈起，先走门禁会把它误报成「未声明依赖」，
  调用方就拿不到那个稳定错误码了。
```

### §52 `#getService` 内

```text
走到这里说明它不是「可选依赖不可用」，那就是真异常：根本没有提供者。
必须放在门禁【之前】—— 否则「没有提供者」会被误报成「未声明依赖」，掩盖真问题。

★ 判据是【解析结果】，不是 providers.size：
  providers 只是全局槽，作用域实现的消费者在这里会拿到 size=0 而被误判成"没有提供者"。
```

### §53 `#getService` 内

```text
★ 顺序要紧：先判"还在不在"，再判"是不是同一代"。
  反过来的话，「已注销」会被误报成「重新注册」，诊断信息与真因不符。
★ 按【我实际所在的那个槽】查，不是按调用方的作用域查：
  调用方在 agent:other 里拿到的可能是【全局兜底】的实现，
  拿 agent:other 去 scopedProviders 里找当然找不到 —— 那会把"兜底到全局"误报成"已注销"。
```

### §54 `#getService` 内

```text
只拒绝【终态】（disabled / failed）：ACTIVATING / ACTIVE / STOPPING 都允许。
⚠️ 这里判的是「**已发出的句柄还能不能继续用**」—— 插件在 activate() 里取用自己的服务、
  或在停用清理回调里用旧句柄收尾，都是合法用法，不该被拦。
  ★ 别与「**取【新】服务**」的门混为一谈：`#assertServiceAccess` 用的是 `hasRunActivate`
    （= ACTIVE || ACTIVATING），STOPPING 态取新服务会被拒 —— 那是**刻意的**
    （正在停的插件不该再取得新能力）。两者判的是**不同操作**（用旧句柄 vs 取新服务），
    不是「同一状态给了相反答案」。
```

### §55 `#resolveProvider`

```text
解析服务的活动实现（两个入口共用）

★ 一个服务名只可能有一个提供者（registerService 撞名即拒），
  所以【同一个作用域内】至多一个；需要多实现请改用【注册表服务】。

★ 作用域解析规则（注册视图向下继承）：
  从调用方的作用域出发沿【祖先链】向上找，**最近的先赢**；
  链上都找不到才回退【全局】实现。⇒ 全局实现永远是兜底，不会被作用域实现挤掉，
  而作用域实现也绝不会泄漏给链外的调用方。
```

### §56 `#assertServiceAccess`

```text
按契约声明的 access 级别校验调用方是否有权取用该服务。

全部读【宿主持有的记录】（pluginDependencies / pluginPermissions），
不读插件能改的对象 —— 这是鉴权依据隔离的落点。
```

## 通知：订阅 / 服务变更

### §57 `#subscribeForPlugin`

```text
插件侧订阅事件 —— 把 disposer 登记进【调用方自己的 scope】（注册即效果）。

为什么不直接调 channel.subscribe：
  ① 必须把监听器的生命周期绑定到【注册它的那个插件】，否则插件卸载后监听器残留；
  ② scope 已 dispose 时必须【拒绝】—— 否则「已卸载的插件还能挂监听器」，
     这正是 ownerId 那类缺陷的同类（生命周期边界被击穿）。
```

### §58 `#subscribeForPlugin` 内

```text
★ scopeLabel 由【闭包】决定，并放在展开之后覆盖插件传的值 ——
  否则插件只要写 { scopeLabel: 'agent:别人' } 就能把自己打成别人的标签，
  从而【旁听】那份本不该看见的事件流。这与 getService 的身份注入是同一模式：
  身份/归属这类判据只能由宿主注入，绝不可作为参数接受。

★★ `global` 必须与 `scopeLabel` 一样【由宿主覆盖】。

  缺陷：`global` 此前【原样透传】插件传的值，而 `#admit` 的第一行就是
    `if (record.global) return true;`  —— **一律放行**。
  ⇒ 插件只要写一句 `ctx.on('任意事件', fn, { global: true })`，
    就能收到**任意作用域**（含 `ctx.privateScope()`）的事件 —— **作用域隔离被整条绕过**。
  ★ 实测复现：带 `global:true` 收到 `["VICTIM-DATA"]`；不传则为 `[]`。

  为什么这是【接收侧】的洞：`lifecycle-gates.test.mjs` 早已断言
    `ctx.broadcast` / `ctx.channel` / `ctx.emitGlobal` 均 `undefined`
    —— **发送侧堵了，接收侧没堵**。同一个「发给所有人」的能力换了个方向又开了一次。

  ★ 项目自己的三条内证都指向该修：
    ① 本文件下方已把同类攻击写在纸面（「身份/归属判据只能由宿主注入」）；
    ② `lifecycle-gates.test.mjs` 堵了发送侧却没堵接收侧；
    ③ 本文件另一处自陈「**门开着，只是当前那位走对了**」。

  ★ 口径同项目一贯做法：**不是靠拦截，而是让这个操作没有那个能力** ——
    插件 ctx 上**不存在**「全局订阅」这个选项。
  ⚠️ 宿主内部若确需全局订阅，走 `channel.broadcast`（独立出口，**不挂 ctx**，与既有口径一致）。

  ★ 零误伤（实测）：全仓生产代码与测试对 `global: true` **均零命中**；
    且 `broadcast` 的实现**不看 `global` 标志**（它遍历全部监听器）——
    ⇒ 覆盖它不会影响任何既有路径。
```

### §59 `#watchPluginStateForPlugin`

```text
★★ 插件状态变更的窄接口 —— 插件用它订阅任意插件的启停。

── 为什么必须有（这是下游实测出来的需求，不是我推测的）──────
  一个按内核注册表渲染界面的装配层，需要「内核注册表刚变了」这个时机来重投影。
  它此前**明确记录过这条缺口**，并因此放弃了自动同步：
    「内核**没有**「插件启停」事件 …… 本类若靠包装 `kernel.registerPlugin` 来实现自动同步，
     就是在**改别人的对象**：一旦内核把这些方法改成不可写（或换成 class 私有），
     包装会静默失效，而失效的表现是「停用的插件面板还留在屏幕上」」
  ⇒ 那条注释描述的做法（包装宿主方法）**正是本事件要取代的东西**。

── 形状与 `watchService` 完全一致 ──────────────────────────────
  · 事件名是**模块私有 symbol**：插件发不出也订不到（防伪造 registered / unregistered）；
  · 宿主经 `channel.broadcast` 发（绕开作用域放行规则，见其注释）；
  · 调用方只声明「我关心」，作用域注入与退订托管由宿主负责。

⚠️ 收到的是**冻结的轻量元数据**，不含插件记录本身：
  要拿别人的能力，仍必须走 `getService`（那条路才有鉴权）。
```

### §60 `#setState`

```text
★★ 状态迁移的**唯一写入口**：改状态 + 广播。

为什么必须是一处：状态赋值此前散落在 **10 处**。要广播「插件状态变了」时，
  逐处插桩必然漏 —— 而漏的表现是「界面偶尔不刷新」这种最难查的 bug
  （与 `isLiveState` 抽出来的理由同源：一处判定，多处共用）。

★ 广播时机必须是【事实落定之后】：先写 `record.state`，再广播 ——
  否则监听器回调里读到的还是旧状态，它据此做的判断全是错的。

⚠️ 中间态（`activating` / `stopping`）也照实广播，不合并、不节流：
  「正在起」与「起来了」对界面是两件事（前者该显示加载态）。
```

### §61 `#touchRegistry`

```text
★★ 注册表变更的**唯一记账点**：`#revision` +1，并发 `REGISTRY_CHANGE` 轻信号。

规则（`revision` 本身在不稳定面；规则由 `registry-watch.test.mjs` 守）：**稳定面任一点名字段可能变化 ⇒ 必经此处**。
  反过来不承诺：+1 了不保证快照真有可见差异（可以多加，不会漏加）。
  不稳定面（日志、权限清单、通道摘要……）的变化**不**记账 —— 否则每条 info 日志都会触发重拉。

★ 调用时机同 `#setState`：**事实落定之后**。监听器里同步调 `getDiagnostics()`，
  拿到的 `revision` ≥ 收到的那个，且已包含这次变化。
⚠️ 广播同步执行：监听器若在回调里再改注册表，内层信号会**先于**外层其余监听器送达
  ⇒ 送达顺序不保证与 revision 同序。消费方按 revision 比大小丢弃过期信号，不按到达顺序。
```

### §62 `#watchServiceForPlugin`

```text
插件侧的窄服务变更订阅。

服务变更通知走模块私有的 `SERVICE_CHANGE` symbol —— 插件拿不到它，
既发不出伪造通知，也不能绕过本入口直接订阅。这个入口把服务名过滤、身份/作用域注入和生命周期
托管合并成一个不可绕过的操作。
```

### §63 `#watchServiceForPlugin` 内

```text
★ 传 null 而非调用方作用域：本入口是【观察面】，事件经 `channel.broadcast` 发（不看 scopeLabel）
  ⇒ 订阅【不按作用域过滤】。传 null 如实表达「无作用域」；传调用方 scopeKey 会写下一个
  **永不生效的标签**（装饰性的），读代码的人会误以为它在过滤。
  ★ 作用域仍经上面的 `scope` 形参决定【退订托管】（插件停用即摘除），只是不参与过滤。
```

## 动作 / UI 贡献（委托 ActionRegistry / UIRegistry）

### §64 `dispatchAction` 内

```text
★★ 按需激活的触发点：**首次派发一个还没有处理器的动作**时，
  先把所有仍在等触发的懒插件拉起来，再重试一次。

  ── 为什么这是本内核唯一可行的触发点（不是设计取舍，是契约约束）──
  `getService` 与 `emit` / `waterfall` 都**同步返回**，而激活是异步的
  （`activate` 可以是 async、有超时）。把激活挂到服务取用或事件派发上，
  就得把这些 API 改成 async —— 那等于换一个框架。
  `dispatchAction` 本来就是 `async`，所以只有它能承载激活。

  ── 为什么【只在未命中时】尝试 ──
  正常的 action 派发（热路径）不为此付出任何代价：查表命中就直接走。
  未命中才值得付一次「拉起懒插件」的代价 —— 而且只付一次（下面的 while 不循环）。
```

### §65 `#activateAllReady`

```text
★ 把所有仍在等触发的懒插件拉起来（依赖按递归收拢），返回真正启动了几个。

⚠️ 一次派发里**只调用一次**（调用方保证）：懒插件激活后自己注册动作是常见形态，
  所以「拉起 → 重试」是一对；若重试仍未命中，说明确实没有这个动作，
  再拉一轮不会有新东西，只会变成递归触发。

★ 单个懒插件激活失败【不阻断其它】—— 一个坏插件不该让所有按需插件都起不来；
  失败者已成 `failed` 并进了日志与诊断（`getDiagnostics().plugins[].state`）。
```

## 诊断快照

### §66 `getDiagnostics` 内 · `plugins`

```text
⚠️ 不再解构 `id`：它已在 MANIFEST_FIELD_TABLE.kernel 里，由下面的投影带出。
   留着会成为一个「与 id 同值但来源不同」的第二真相源。
★ 走 `entries()` 而不是 `values()`：**记录的 id 是 Map 的键，不在记录里**。
  判环要按 id 查图，`p.id` 会是 `undefined`（实测：环被误报成 not_running）。
```

### §67 `getDiagnostics` 内 · `recentLogs`

```text
★ 条目逐个浅拷贝：此前交出的是审计日志条目本身，外部改 message 即篡改审计记录。
  details 是嵌套对象，浅拷贝仍共享它 ⇒ 再克隆一层。
★ 投影条数 20 是**有意的固定值**，不是漏写：快照是给人和运维看「刚才发生了什么」的窗口，
  完整历史在宿主自己的环形缓冲里（`maxLogSize` 默认 500 / `maxErrorLogSize` 默认 100）。
  给投影单独开一个可配旋钮**没有消费者**，只会多一个要维护、要校验、要进文档的选项
  —— 与本仓「没有消费者的能力不预先建设」一致。
  ⚠️ 20 与 500 / 100 之间**没有比例关系**，别按缓冲区大小去推它。
```
