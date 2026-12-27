/**
 * @file packages/plugins/src/module-href.mjs
 * @description 插件模块位置 → 可 `import()` 的 href（loader / isolation 共用）。包内工具，不在 `exports`。
 *
 * 只收绝对路径 / `file:` / `data:` URL / URL 对象。相对路径不收：相对谁会随调用方工作目录漂移。
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { CordiumError, ErrorCode, describeValue } from '@cordium/kernel/internal';

const BLOCKED_PROTOCOLS = new Set(['about:', 'javascript:', 'vbscript:', 'mailto:', 'tel:']);
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:$/i;
const LEADING_SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;

/**
 * 校验并归一化调用方显式追加的 URL 协议白名单。
 *
 * @param {readonly string[] | null | undefined} allowedProtocols
 * @param {string} where 报错前缀
 * @returns {string[]}
 */
export function normalizeAllowedProtocols(allowedProtocols, where) {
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
    if (BLOCKED_PROTOCOLS.has(proto)) {
      throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
        `${where} protocol '${proto}' is not allowed`);
    }
    out.push(proto);
  }
  return out;
}

/**
 * @param {string|URL} module
 * @param {string} where 报错前缀，如 `loadPlugins: entries[0].module`
 * @param {{ allowedProtocols?: readonly string[] | null }} [options]
 * @returns {string}
 */
export function toModuleHref(module, where, options) {
  const extra = normalizeAllowedProtocols(options?.allowedProtocols, `${where} allowedProtocols`);
  const allowed = new Set(['file:', 'data:', ...extra]);
  if (module instanceof URL) {
    if (allowed.has(module.protocol.toLowerCase())) return module.href;
    throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
      `${where} URL protocol must be ${[...allowed].join(' or ')}, got '${module.protocol}'`);
  }
  if (typeof module === 'string') {
    const match = LEADING_SCHEME_RE.exec(module);
    if (match && allowed.has(`${match[1].toLowerCase()}:`)) return module;
    if (path.isAbsolute(module)) return pathToFileURL(module).href;
  }
  throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
    `${where} must be an absolute path, a file: URL or a URL object, got '${describeValue(module)}'`);
}
