/**
 * @file packages/plugins/src/protocol-allowlist.mjs
 * @description 插件模块 URL 协议白名单校验工具（Node 与浏览器共用，零 `node:*` 依赖）。包内工具，不在 `exports`。
 */
import { CordiumError, ErrorCode, describeValue } from '@cordium/kernel/internal';

export const SCHEME_RE = /^[a-z][a-z0-9+.-]*:$/i;
export const LEADING_SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;

export const NODE_BLOCKED_PROTOCOLS = new Set(['about:', 'javascript:', 'vbscript:', 'mailto:', 'tel:']);
export const BROWSER_BLOCKED_PROTOCOLS = new Set([
  'file:', 'about:', 'javascript:', 'vbscript:', 'mailto:', 'tel:', 'ftp:', 'ws:', 'wss:'
]);

/**
 * 校验并归一化调用方显式追加的 URL 协议白名单。
 *
 * @param {readonly string[] | null | undefined} allowedProtocols
 * @param {string} where 报错前缀
 * @param {ReadonlySet<string>} [blocked] 被禁止的协议集合
 * @returns {string[]}
 */
export function normalizeAllowedProtocols(allowedProtocols, where, blocked = NODE_BLOCKED_PROTOCOLS) {
  if (allowedProtocols === undefined || allowedProtocols === null) return [];
  if (!Array.isArray(allowedProtocols)) {
    throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
      `${where} must be an array of URL protocol strings (e.g. ['app:']), got '${describeValue(allowedProtocols)}'`);
  }
  const out = [];
  for (const raw of allowedProtocols) {
    if (typeof raw !== 'string' || !SCHEME_RE.test(raw)) {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
        `${where} entry must be a URL protocol ending with ':', got '${describeValue(raw)}'`);
    }
    const proto = raw.toLowerCase();
    if (blocked.has(proto)) {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
        `${where} protocol '${proto}' is not allowed`);
    }
    out.push(proto);
  }
  return out;
}
