// Strict manifest validation (descriptor layer) for plugin catalogs and markets; never executes plugin code.
// ★ 统一走 internal.mjs（不直连内核实现文件，也不走会牵出 host.mjs 的 index.mjs）
import {
  normalizeStringList, normalizeDependencyMap, isValidSemVer, isApiVersionCompatible,
  // ★ 类别常量与成员校验 —— 与内核层【共用同一份定义】（同 normalizeStringList 的口径）
  PluginKind, PLUGIN_KIND_VALUES, isValidPluginKind, PLUGIN_ID_PATTERN,
  // ★ 激活时机常量 + 成员校验（与内核层共用同一份定义）
  ActivationPolicy, ACTIVATION_POLICY_VALUES, isValidActivationPolicy,
  // ★ 两层共用唯一错误类 + 码表（原 PluginError 已并入）
  CordiumError, ErrorCode,
  // ★ 丢字段诊断与内核同一判定（path = 'plugin'）
  diffManifestFields,
  // ★ 插件契约版本 = 内核契约版本（派生，不是第二份字面量）
  KERNEL_API_VERSION,
  // 选项对象：null ⇒ 不传；非普通对象 ⇒ 带码拒绝
  readOptions,
  // ★ 快照失败时的报文要用它（错误路径上的取值工具：对抛错的 getter / Proxy 也不会再抛）
  describeError,
  describeValue
} from '@cordium/kernel/internal';

// ★ manifest 的版本格式门由内核 `isValidSemVer`（严格规范形式）承担，本层**不再自持正则**。
//   此前这里有一份 `VERSION_PATTERN`，是在内核引入 `isValidSemVer` 之前用于收紧前导零的；
//   内核收紧后它已被**完全蕴含** —— 两百万条语料（含结构化边界集）中，
//   「isValidSemVer 通过但该正则不匹配」的反例为 0 个，第二道断言永不可达。
//   ⇒ 删掉正则与那条断言，只保留下面这段**意图说明**（规则本身没有消失，只是换了承担者）：
//
//   规则：manifest 的版本必须是**规范形式**的 SemVer ——
//     · 前导零 ⇒ 拒绝（SemVer §2 / §9：数字标识符 MUST NOT include leading zeroes）
//     · 数字段越界、串长超限 ⇒ 拒绝（否则 catalog 条目永久无法比较）
//     · build metadata、首尾空白、`v` 前缀 ⇒ 拒绝（有意收紧：manifest 只收规范形式）
//   ★ 这些全部由 `isValidSemVer` 判定，与内核层 `validateManifest` **同一实现**，
//     两层不可能漂移。
const ID_PATTERN = PLUGIN_ID_PATTERN;   // ★ 与内核层同一份定义

// ★ 此前是独立字面量 '1.0.0'，与 KERNEL_API_VERSION 各写一份、零门禁 ⇒ 改一个忘另一个不会红，
//   而两者都用于「主版本相等」判定 ⇒ 漂移即跨层兼容性静默失守。现改为派生，结构上不可能漂移。
export const PLUGIN_API_VERSION = KERNEL_API_VERSION;

/**
 * 插件描述符层的**归一化 manifest 形状**（`validatePluginManifest` 的产物）。
 *
 * ⚠️ 字段集 == `MANIFEST_FIELD_TABLE.plugin`（运行时的唯一真相源仍是那张表）。
 *   与内核层 `PluginManifest` 是**两套 schema**：本层多 `name`，
 *   少 `displayName` / `description` / `hotReload` / `optionalDependencies`。
 *
 * @typedef {object} PluginDescriptor
 * @property {string} id
 * @property {string} name
 * @property {string} version
 * @property {string} apiVersion
 * @property {string[]} provides
 * @property {string[]} permissions
 * @property {Record<string,string>} dependencies
 * @property {PluginKindValue} [kind] 输入可缺省（缺省归一为 `'business'`）
 * @property {ActivationPolicyValue} [activation] 同上（缺省归一为 `'eager'`）
 *
 * ★★ `kind` / `activation` **必须可选**：`validatePluginManifest` 接受不带它们的输入
 *   并补默认值 ⇒ 标成必需会让消费方传 `{ id, name, version, … }` 时**跨包报 TS2739**（实测）。
 *   「归一化后一定有值」是**返回值**的性质，不是**入参**的性质 —— 同一个 typedef
 *   同时被用作两者时，只能取更宽的那一侧（否则等于替调用方强加它没有的义务）。
 *   ⚠️ 字段表由 `typedef-drift` 门禁比对：`@property` 必须**独占一行且连续**，
 *      中间插续行说明会把表截断。
 */

/**
 * `kind` / `activation` 的**取值域**（从内核 `PluginKind` / `ActivationPolicy` **派生**，
 * 不是手抄的第二份）。
 *
 * ★ 此前这里是 `@property {string} kind` + 注释写「`'core'` | `'business'`」——
 *   **注释里写着取值域，类型却是 `string`** ⇒ 消费方写 `kind: 'coree'` 过类型检查、
 *   运行期才抛 `invalid_manifest`。注释不是判据，类型才是。
 * ★ 用 `valueof` 而不是重列字面量：内核那边加一个 kind 时，这里**自动**跟着变 ——
 *   重列一份就是第二真相源（本仓栽过）。
 *
 * @typedef {typeof import('@cordium/kernel').PluginKind[keyof typeof import('@cordium/kernel').PluginKind]} PluginKindValue
 * @typedef {typeof import('@cordium/kernel').ActivationPolicy[keyof typeof import('@cordium/kernel').ActivationPolicy]} ActivationPolicyValue
 */

// 本文件的 assert 只守 manifest ⇒ 一律 invalid_manifest（与内核 validateManifest 同码）
function assert(condition, message) {
  if (!condition) throw new CordiumError(ErrorCode.INVALID_MANIFEST, message);
}

/**
 * ★★ **聚合诊断**：收集【全部】问题再一次性报出，而不是「发现一个就抛」。
 *
 * ── 为什么 ────────────────────────────────────────────────────────
 * 逐条抛（fail-fast）的代价是**修复成本随错误数线性增长**：
 * 实测一个 6 处字段都写错的 manifest，本层要**改 6 轮**才通过 ——
 * 每轮只被告知一个问题，改完重跑才知道下一个。字段越多越痛，而 manifest
 * 恰恰是「照模板手写、容易同时错几处」的东西。
 *
 * ⇒ 一次跑完所有判定，把问题**全部**列出来（带字段名），一次性交给调用方。
 *   一次修正一轮即可完成。
 *
 * ★ 与「门禁必须早于副作用」的关系：这里不是放松校验 —— 收集期间**不产生任何副作用**，
 *   收集完仍以同一个错误码抛出。变的只是「报几条」。
 *
 * @param {string} field 出问题的字段名（或位置标记）
 * @param {string} message 该字段的问题描述
 */
class ManifestIssues {
  #list = [];
  /**
   * @param {string} field 字段名（聚合清单里用于定位）
   * @param {string} message **与此前逐字相同**的报文（既有调用方按它断言）
   */
  add(field, message) { this.#list.push({ field, message }); return this; }
  /**
   * 某字段是否【没有】问题 —— 用于决定是否继续做依赖它的后续判定。
   * ★ 按 field 判定，而不是按报文：报文措辞会随下游断言调整，field 是稳定的定位键。
   *   （此前误按报文匹配，`apiVersion` 与 `plugin apiVersion` 对不上，门形同虚设。）
   */
  ok(field) { return !this.#list.some((i) => i.field === field); }
  throwIfAny() {
    if (this.#list.length === 0) return;
    // ★ 只有一条问题时，报文与此前**逐字相同**（下游按报文断言，不能变）；
    //   多条时才展开成带字段名的清单 —— 这样「一次报全部」是纯增量。
    const detail = this.#list.length === 1
      ? this.#list[0].message
      : `plugin manifest has ${this.#list.length} problems:\n`
        + this.#list.map((i) => `  · ${i.field}: ${i.message}`).join('\n');
    throw new CordiumError(ErrorCode.INVALID_MANIFEST, detail);
  }
}

// `clone` helper 已随 `config` 字段一并删除 —— 它此前只为克隆 manifest.config 而存在
//（删除死字段后它成了无人调用的死函数，由 lint 的 no-unused-vars 抓出）。

/**
 * 版本格式判定。★ 内核 `isValidSemVer` 是**唯一**判定（与内核层 validateManifest 同一实现）——
 * 它比本层原先的正则更严：前导零 / 数字段越界 / 串长 > 256 一并挡住，
 * 这类版本进了 catalog 后 compareSemVer 每次都抛 TypeError，条目无法再升级（实测）。
 * 非法返回 null（由调用方决定是抛还是记入诊断），合法返回 true —— 调用方只判 `!== null`，
 * 不消费具体值（此前合法时返回拆解出的数字数组，但所有调用点都不读它，是死值）。
 */
function isValidVersionField(value, field, label, issues) {
  if (!isValidSemVer(value)) {
    issues?.add(field, `${label} must use semver x.y.z`);
    return null;
  }
  return true;
}

// 版本比较：全仓唯一实现是 `kernel/src/semver.mjs` 的 `compareSemVer()`（catalog 已改用它），
// 本层不再保留自己的比较函数。
//   并使用它，而不是在插件层重写。

/** @returns {Record<string, any>} */
function snapshotManifestInput(input) {
  assert(input && typeof input === 'object', 'plugin manifest is required');
  try { return { .../** @type {Record<string, unknown>} */ (input) }; } catch (err) {
    throw new CordiumError(ErrorCode.INVALID_MANIFEST,
      `plugin manifest could not be read: ${describeError(err)}`, { cause: err });
  }
}

/** @returns {PluginDescriptor} */
function validateManifestSnapshot(m, apiVersion) {
  // ★★ 从这里开始**收集问题**而不是逐条抛 —— 见 ManifestIssues 的注释。
  //    收集期间不产生任何副作用；下方 throwIfAny() 仍以同一个码一次性报出。
  const issues = new ManifestIssues();

  // ★ 必须先判类型：RegExp.test 会把参数转成字符串 ⇒ `1` / `['abc']` 都能通过，
  //   而返回值保留原类型 ⇒ catalog 排序崩溃、`['abc']` 与 `'abc'` 成为两条互不相认的记录（绕过降级检查）。
  // ⚠️ 字段名与报文措辞都必须与改动前【逐字一致】——
  //   下游（含本仓既有测试）按这些报文断言，改措辞等于破坏契约。
  //   这里只加「字段名」这一层定位，报文本体一律保持原样。
  if (!(typeof m.id === 'string' && ID_PATTERN.test(m.id))) issues.add('id', 'plugin id is invalid');
  if (typeof m.version !== 'string') issues.add('version', 'plugin version must be a string');
  if (m.apiVersion !== undefined && typeof m.apiVersion !== 'string') issues.add('apiVersion', 'plugin apiVersion must be a string');
  if (!(typeof m.name === 'string' && m.name.trim())) issues.add('name', 'plugin name is required and must be a non-empty string');

  // 版本判定：**各自独立**收集 —— 这样 version 与 apiVersion 的问题能同时报出，
  // 而不是「先修一个再跑一遍才知道下一个」。
  if (typeof m.version === 'string') isValidVersionField(m.version, 'version', 'plugin version', issues);
  // ★★ 语义与内核层【同一份实现】：`apiVersion` = 「**至少需要**哪个 API 版本」。
  //   ⚠️ 此前本层只比 major，与内核同款漏检（`'1.99.0'` 在内核 1.0.0 上静默放行）。
  //   两层必须同一判定，否则「内核拒、描述符层放行」（或反过来）会按读哪一层给出不同结论。
  //   ★ 现在判据本体在 `isApiVersionCompatible`（内核 `types.mjs`），**两层共用一份** ——
  //     原先两层各写一遍，靠测试比对兜住；共用之后这条不变量是**结构上**成立的。
  //   ★ 向后兼容：现有 manifest 写 `'1.0.0'` 照旧放行，零迁移。
  const requiredApi = (typeof m.apiVersion === 'string' ? m.apiVersion : apiVersion);
  if (isValidVersionField(requiredApi, 'apiVersion', 'plugin apiVersion', issues) !== null && issues.ok('apiVersion')) {
    // 先单独验 host 侧格式（它不该出错，但出错要能看见）
    if (isValidVersionField(apiVersion, 'host apiVersion', 'host apiVersion', issues) !== null
        && !isApiVersionCompatible(apiVersion, requiredApi)) {
      issues.add('apiVersion', 'plugin api version is incompatible');
    }
  }
  // ★ 类别成员校验 —— 拼错值（`'Core'`）若静默落成 business，
  //   表现是「最严格的意图落成最宽松的行为且无报错」（与内核层 access 级别同一个坑）。
  //   ⚠️ 只在【显式传值】时校验：缺省 ⇒ 走下面的默认值，不报错。
  if (!(m.kind === undefined || m.kind === null || isValidPluginKind(m.kind))) {
    issues.add('kind', `plugin kind is invalid: ${describeValue(m.kind)} (expected one of: ${PLUGIN_KIND_VALUES.join(', ')})`);
  }
  // ★ 激活时机成员校验 —— 与内核层同一口径（拼错值若静默落成 eager，
  //   表现是「作者以为按需、实际启动即跑」，且零报错）。
  if (!(m.activation === undefined || m.activation === null || isValidActivationPolicy(m.activation))) {
    issues.add('activation',
      `plugin activation is invalid: ${describeValue(m.activation)} (expected one of: ${ACTIVATION_POLICY_VALUES.join(', ')})`);
  }
  // ★★ 严格性门（**本层特有，刻意保留**）：列表类字段必须是数组、且不得含空串/重复项。
  //    真正的**规范化**（裁剪空白 / 去重 / 依赖映射归一）已抽到内核层共享实现 ——
  //    本层只负责「先严格校验、再调用共享规范化」。
  //
  //    ⚠️ **判据必须与改动前【逐字一致】**：`normalizeStringList` 与旧实现的内联表达式
  //       完全相同（`[...new Set(value.map(item => String(item).trim()).filter(Boolean))]`），
  //       故只比长度即可。**不得额外加 `every(item => item.trim() === item)` 之类的检查** ——
  //       那会把 `[' a ']`（旧：通过并 trim 成 `['a']`）变成抛错，
  //       属于**计划外的行为变更**（曾误加，已回退）。
  const strictList = (value, label) => {
    if (!(value === undefined || Array.isArray(value))) { issues.add(label, `${label} must be an array`); return null; }
    const raw = value || [];
    const normalized = normalizeStringList(raw);
    if (normalized.length !== raw.length) { issues.add(label, `${label} contains empty or duplicate entries`); return null; }
    return normalized;
  };
  // 依赖映射：**归一与严格性都与内核层同一实现**。
  // ★ 类型错误报 invalid_manifest —— 此前宽容退化为 `{}` / `'*'`，
  //   版本门禁的输入错了却 fail-open。（旧的宽容是实现遗留，不是设计决定；
  //   这里是有意的行为变更。）
  //
  // ★★ 已删除 `config` 字段（连同它的校验与克隆产出）。
  //   它此前被校验、被深克隆，却**零读取路径**（内核字段表也不认它）——
  //   插件作者把默认配置写进 manifest.config，运行时永远拿到 `{}`。
  //   联网对标：VS Code / OSGi / cordis / OpenClaw 无一家在清单里放「裸默认配置对象」，
  //   主流是「schema + 用户覆盖 + 合并」。留一个永不生效的字段会误导未来的实现。
  //   ⚠️ **加载清单的 `entry.config`（loadPlugins 的 `config:`）不受影响** —— 那才是生效的那个。
  //   现在 manifest 里仍写 `config` 会被 diffManifestFields 报成 unknownFields ⇒ warn（响亮可见）。

  // ★ 严格性门的【归一化结果】在这里就取出来用，不再在下面重算一遍 ——
  //   重算会绕开这道门（曾误改成 `normalizeStringList(m.provides || [])`，
  //   空串元素因此不再被拒，被既有测试当场抓住）。
  const provides = strictList(m.provides, 'provides');
  const permissions = strictList(m.permissions, 'permissions');

  // ★ 一次报出【全部】问题（单条时措辞与此前逐字相同，多条时展开成清单）
  issues.throwIfAny();

  // ★ 走到这里 ⇒ 上面每一项都已通过（provides / permissions 必非 null）
  return {
    id: m.id,
    name: String(m.name).trim(),
    version: m.version,
    apiVersion: m.apiVersion || apiVersion,
    provides: /** @type {string[]} */ (provides),
    permissions: /** @type {string[]} */ (permissions),
    dependencies: normalizeDependencyMap(m.dependencies, { pluginId: m.id }),
    // ★ 缺省 ⇒ business（与内核层逐字一致；两层语义必须对齐，否则
    //   「内核认为是 core、插件层认为是 business」会造成按哪一层读结果就不同）
    kind: m.kind || PluginKind.BUSINESS,
    // ★ 激活时机（与内核层同一缺省；两层语义必须对齐）
    activation: m.activation || ActivationPolicy.EAGER
  };
}

/**
 * 校验并归一化**插件描述符层**的 manifest。
 *
 * 入参是调用方自报的原始输入（形状未校验），故不写成具体类型；本函数负责判成 `PluginDescriptor`。
 *
 * @param {unknown} input 原始 manifest（形状未校验）
 * @param {object} [options]
 * @param {string} [options.apiVersion]
 * @returns {PluginDescriptor} 白名单重建后的归一化 manifest
 * @throws {CordiumError} 非法时抛 `invalid_manifest`
 */
export function validatePluginManifest(input, options) {
  const { apiVersion = PLUGIN_API_VERSION } = readOptions(options, 'validatePluginManifest', ['apiVersion']);
  const snapshot = snapshotManifestInput(input);
  try {
    return validateManifestSnapshot(snapshot, apiVersion);
  } catch (err) {
    if (err instanceof CordiumError) throw err;
    throw new CordiumError(ErrorCode.INVALID_MANIFEST, `plugin manifest is malformed: ${describeError(err)}`, { cause: err });
  }
}

/**
 * ★ 同 `validatePluginManifest`，另返回白名单重建丢掉的字段。
 *
 * 为什么是新入口而不是改返回形状：`validatePluginManifest` 的返回值已定稿，改它是破坏性变更；
 * 这里是纯增量。`diagnostic` 与内核 `diffManifestFields` 同一形状（`path: 'plugin'`），
 * 可直接交给 `host.recordManifestDiagnostic`。不丢字段时为 `null`。
 *
 * @param {unknown} input 原始 manifest（形状未校验，同 `validatePluginManifest`）
 * @param {object} [options]
 * @param {string} [options.apiVersion]
 * @returns {{ manifest: PluginDescriptor, diagnostic: object|null }}
 */
export function validatePluginManifestDetailed(input, options) {
  const { apiVersion = PLUGIN_API_VERSION } = readOptions(options, 'validatePluginManifestDetailed', ['apiVersion']);
  const snapshot = snapshotManifestInput(input);
  let manifest;
  try {
    manifest = validateManifestSnapshot(snapshot, apiVersion);
  } catch (err) {
    if (err instanceof CordiumError) throw err;
    throw new CordiumError(ErrorCode.INVALID_MANIFEST, `plugin manifest is malformed: ${describeError(err)}`, { cause: err });
  }
  return { manifest, diagnostic: diffManifestFields('plugin', snapshot, manifest, manifest.id) };
}
