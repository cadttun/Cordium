/**
 * 校验并归一化 Node 端额外允许的 URL 协议白名单。
 *
 * @param {readonly string[] | null | undefined} allowedProtocols
 * @param {string} where 报错前缀
 * @returns {string[]}
 */
export declare function validateAllowedProtocols(allowedProtocols: readonly string[] | null | undefined, where: string): string[];
/**
 * @param {string|URL} module
 * @param {string} where 报错前缀，如 `loadPlugins: entries[0].module`
 * @param {{ allowedProtocols?: readonly string[] | null }} [options]
 * @returns {string}
 */
export declare function toModuleHref(module: string | URL, where: string, options?: {
    allowedProtocols?: readonly string[] | null;
}): string;
