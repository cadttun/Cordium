export declare const SCHEME_RE: RegExp;
export declare const LEADING_SCHEME_RE: RegExp;
export declare const NODE_BLOCKED_PROTOCOLS: Set<string>;
export declare const BROWSER_BLOCKED_PROTOCOLS: Set<string>;
/**
 * 校验并归一化调用方显式追加的 URL 协议白名单。
 *
 * @param {readonly string[] | null | undefined} allowedProtocols
 * @param {string} where 报错前缀
 * @param {ReadonlySet<string>} [blocked] 被禁止的协议集合
 * @returns {string[]}
 */
export declare function normalizeAllowedProtocols(allowedProtocols: readonly string[] | null | undefined, where: string, blocked?: ReadonlySet<string>): string[];
