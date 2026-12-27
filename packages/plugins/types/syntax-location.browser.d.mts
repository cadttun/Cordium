/**
 * @file packages/plugins/src/syntax-location.browser.mjs
 * @description 浏览器环境下的语法错误定位兜底（无子进程与文件系统）。包内工具，不在 `exports`。
 *
 * @param {string} _href 插件模块 URL
 * @returns {Promise<string | null>} 恒返回 `null`
 */
export declare function locateSyntaxError(_href: string): Promise<string | null>;
