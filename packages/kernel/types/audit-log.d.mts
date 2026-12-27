export type ManifestDiagnosticEntry = {
    path: string;
    pluginId: string;
    fields: string[];
    severity: string;
    timestamp: number;
};
/**
 * @typedef {{
 *   path: string,
 *   pluginId: string,
 *   fields: string[],
 *   severity: string,
 *   timestamp: number
 * }} ManifestDiagnosticEntry
 */
export declare class AuditLog {
    #private;
    /**
     * @param {{
     *   maxLogSize: number,
     *   maxErrorLogSize: number,
     *   maxManifestDiagnostics: number,
     *   onLog?: ((entry: import('./host-util.mjs').LogEntry) => any) | null
     * }} options
     */
    constructor({ maxLogSize, maxErrorLogSize, maxManifestDiagnostics, onLog }: {
        maxLogSize: number;
        maxErrorLogSize: number;
        maxManifestDiagnostics: number;
        onLog?: ((entry: import('./host-util.mjs').LogEntry) => any) | null;
    });
    /** @returns {number} */
    get maxLogSize(): number;
    /** @returns {number} */
    get maxErrorLogSize(): number;
    /** @returns {number} */
    get maxManifestDiagnostics(): number;
    /** @returns {number} */
    get errorLogCount(): number;
    /** @returns {number} */
    get manifestDiagnosticsDropped(): number;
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
    log(level: string, message: unknown, details?: unknown, stackCaller?: Function): void;
    /**
     * 兜底定位：后台失败（监听器 / 清理回调 / 生命周期钩子 / 启动回滚）没有调用方能 catch，
     * 只能进日志 —— 由 `formatFailure` 统一拼出归属插件、错误码与栈位置。
     *
     * @param {'warn' | 'error'} level
     * @param {string} what
     * @param {unknown} err
     * @param {string | null} [pluginId]
     */
    logFailure(level: 'warn' | 'error', what: string, err: unknown, pluginId?: string | null): void;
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
    recordManifestDiagnostic(diagnostic: {
        path: string;
        pluginId: string;
        fields: readonly string[];
        severity?: string;
    }): void;
    /**
     * @param {number} [limit=20]
     * @returns {Array<import('./host-util.mjs').LogEntry>}
     */
    recentLogs(limit?: number): Array<import('./host-util.mjs').LogEntry>;
    /**
     * @param {number} [limit=20]
     * @returns {Array<import('./host-util.mjs').LogEntry>}
     */
    recentErrors(limit?: number): Array<import('./host-util.mjs').LogEntry>;
    /**
     * @returns {Array<ManifestDiagnosticEntry>}
     */
    manifestDiagnostics(): Array<ManifestDiagnosticEntry>;
}
