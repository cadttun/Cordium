/**
 * @file packages/kernel/src/audit-log.mjs
 * @description 宿主内部审计日志、错误独立留存、异步 `onLog` 队列与 manifest 字段诊断。
 *
 * 从 `host.mjs` 抽出的独立职责：**内部实现，不经 index 或 internal 导出**。
 * 宿主只持有实例并转发公开入口（`log` / `recordManifestDiagnostic` / 只读上限 getter / `getDiagnostics` 投影）。
 */
import { LOG_LEVEL_VALUES, isValidLogLevel } from './types.mjs';
import { CordiumError, ErrorCode } from './errors.mjs';
import { describeValue, snapshotDetails, copyLogEntry } from './host-util.mjs';
import { formatFailure } from './failure-report.mjs';

/**
 * @typedef {{
 *   path: string,
 *   pluginId: string,
 *   fields: string[],
 *   severity: string,
 *   timestamp: number
 * }} ManifestDiagnosticEntry
 */

export class AuditLog {
  /** @type {Array<import('./host-util.mjs').LogEntry>} */
  #auditLogs = [];
  /** @type {Array<import('./host-util.mjs').LogEntry>} */
  #errorLogs = [];
  /** @type {number} 上一条日志的序号（`LogEntry.seq`） */
  #logSeq = 0;
  /** @type {number} */
  #maxLogSize;
  /** @type {number} */
  #maxErrorLogSize;
  /** @type {number} */
  #maxManifestDiagnostics;
  /** @type {((entry: import('./host-util.mjs').LogEntry) => any) | null} 构造选项 `onLog` */
  #logSink;
  /** @type {Array<import('./host-util.mjs').LogEntry>} 等着交给 `onLog` 的日志（上限同 maxLogSize） */
  #logQueue = [];
  /** @type {number} 送达前就被挤掉的条数（下一轮补记一条 warn） */
  #logQueueDropped = 0;
  #logDrainScheduled = false;
  /** 正在调 `onLog`：期间同步记的日志不再送回给它 */
  #inLogSink = false;
  /** `onLog` 正在连续失败：不重复记 */
  #logSinkFailing = false;
  /** @type {Array<ManifestDiagnosticEntry>} */
  #manifestDiagnostics = [];
  /** @type {number} 因超出留存上限而被丢弃的 manifest 诊断条数 */
  #manifestDiagnosticsDropped = 0;

  /**
   * @param {{
   *   maxLogSize: number,
   *   maxErrorLogSize: number,
   *   maxManifestDiagnostics: number,
   *   onLog?: ((entry: import('./host-util.mjs').LogEntry) => any) | null
   * }} options
   */
  constructor({ maxLogSize, maxErrorLogSize, maxManifestDiagnostics, onLog = null }) {
    this.#maxLogSize = maxLogSize;
    this.#maxErrorLogSize = maxErrorLogSize;
    this.#maxManifestDiagnostics = maxManifestDiagnostics;
    this.#logSink = onLog ?? null;
  }

  /** @returns {number} */
  get maxLogSize() { return this.#maxLogSize; }
  /** @returns {number} */
  get maxErrorLogSize() { return this.#maxErrorLogSize; }
  /** @returns {number} */
  get maxManifestDiagnostics() { return this.#maxManifestDiagnostics; }
  /** @returns {number} */
  get errorLogCount() { return this.#errorLogs.length; }
  /** @returns {number} */
  get manifestDiagnosticsDropped() { return this.#manifestDiagnosticsDropped; }

  /**
   * 记录运行时审计日志（有上限，防止内存无限膨胀）。
   *
   * ★ `stackCaller` 让外层转发（如 `CordiumHost.log`）能裁掉自己那一帧，使栈顶落在真正的调用方。
   *
   * @param {string} level 日志级别（成员校验：须是 `LogLevel` 取值之一）
   * @param {unknown} message 日志正文（任意值，内部 `describeValue` 转字符串）
   * @param {unknown} [details] 附加诊断细节（可选；存快照不存引用）
   * @param {Function} [stackCaller] `Error.captureStackTrace` 裁剪的帧边界
   */
  log(level, message, details, stackCaller = this.log) {
    if (!isValidLogLevel(level)) {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
        `Log level must be one of ${LOG_LEVEL_VALUES.join(', ')}, got ${describeValue(level)}`);
    }
    // ★ seq 在级别校验之后才取：被拒的调用不占号 ⇒ 导出的 seq 连续，就说明一条没漏
    const entry = {
      seq: ++this.#logSeq,
      timestamp: Date.now(),
      level,
      message: describeValue(message),
      details: snapshotDetails(details)
    };
    // ★ 错误自带栈：排查时「哪一行抛的」比「抛了什么」值钱得多，而栈抓取只在错误路径上付一次代价。
    if (level === 'error') {
      const holder = { name: 'Log', message: entry.message };
      Error.captureStackTrace(holder, stackCaller);
      entry.stack = holder.stack;
    }

    if (this.#auditLogs.length >= this.#maxLogSize) {
      this.#auditLogs.shift();
    }
    this.#auditLogs.push(entry);

    // ★ 错误单独留存：共享环形缓冲可能被高频 info 冲掉，而错误日志只被错误挤掉。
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
   * ★ 放到微任务里送，不在 log() 里同步回调：log() 常在内核操作做到一半时被调，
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
   * 交一份副本给 `onLog`。同步抛错与返回的 promise 被拒都接住：
   * 异步拒绝没人接会成为 unhandledRejection，Node 默认直接退出进程。
   * @param {import('./host-util.mjs').LogEntry} entry
   */
  #deliverLog(entry) {
    const sink = this.#logSink;
    if (!sink) return;
    this.#inLogSink = true;
    try {
      const result = sink(copyLogEntry(entry));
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
      this.logFailure('warn', 'onLog callback failed (the entry is still in the host log)', error);
    } finally {
      this.#inLogSink = outer;
    }
  }

  /**
   * 兜底定位：后台失败（监听器 / 清理回调 / 生命周期钩子 / 启动回滚）没有调用方能 catch，
   * 只能进日志 —— 由 `formatFailure` 统一拼出归属插件、错误码与栈位置。
   *
   * @param {'warn' | 'error'} level
   * @param {string} what
   * @param {unknown} err
   * @param {string | null} [pluginId]
   */
  logFailure(level, what, err, pluginId = null) {
    const { level: lv, message, details } = formatFailure(level, what, err, pluginId);
    this.log(lv, message, details);
  }

  /**
   * 记录一条 Manifest / 契约字段丢弃诊断（结构化留存 + 即时日志）。
   *
   * ★ `severity` 入口校验后降级不抛：非法值落回 `'warn'`，避免诊断路径既入快照又抛错，
   *   或打断 `registerPlugin`。诊断只上报，绝不抛。
   * ★ 有界：满则丢最旧的一条，并记账到 `manifestDiagnosticsDropped` —— 静默丢弃会让
   *   「没有记录」等价于「没有发生」。
   * ★ 措辞刻意不写死 "Manifest"：本方法被 `kernel` / `plugin` manifest schema 与
   *   `service-contract` 契约字段共用；`path` 是层，`pluginId` 是归属槽。
   *
   * @param {{ path: string, pluginId: string, fields: readonly string[], severity?: string }} diagnostic
   */
  recordManifestDiagnostic(diagnostic) {
    if (!diagnostic || !Array.isArray(diagnostic.fields) || diagnostic.fields.length === 0) return;
    const severity = typeof diagnostic.severity === 'string' && isValidLogLevel(diagnostic.severity)
      ? diagnostic.severity
      : 'warn';
    const entry = {
      path: String(diagnostic.path || ''),
      pluginId: String(diagnostic.pluginId || ''),
      fields: [...diagnostic.fields],
      severity,
      timestamp: Date.now()
    };
    this.#manifestDiagnostics.push(entry);
    if (this.#manifestDiagnostics.length > this.#maxManifestDiagnostics) {
      this.#manifestDiagnostics.shift();
      this.#manifestDiagnosticsDropped += 1;
    }
    this.log(entry.severity, `字段被丢弃 [${entry.path}] ${entry.pluginId}: ${entry.fields.join(', ')}`, {
      path: entry.path,
      pluginId: entry.pluginId,
      fields: entry.fields
    });
  }

  /**
   * @param {number} [limit=20]
   * @returns {Array<import('./host-util.mjs').LogEntry>}
   */
  recentLogs(limit = 20) {
    return this.#auditLogs.slice(-limit).map(copyLogEntry);
  }

  /**
   * @param {number} [limit=20]
   * @returns {Array<import('./host-util.mjs').LogEntry>}
   */
  recentErrors(limit = 20) {
    return this.#errorLogs.slice(-limit).map(copyLogEntry);
  }

  /**
   * @returns {Array<ManifestDiagnosticEntry>}
   */
  manifestDiagnostics() {
    return this.#manifestDiagnostics.map(d => ({ ...d, fields: [...d.fields] }));
  }
}
