/**
 * @file packages/plugins/src/module-href.browser.mjs
 * @description 浏览器环境下的插件模块位置 → 可 `import()` 的 href。包内工具，不在 `exports`。
 *
 * 默认只放行可拉取的网页协议（`http:` / `https:` / `data:` / `blob:`）及当前页面的安全来源协议
 * （`globalThis.location.protocol`）；若宿主使用自定义协议，可通过 `allowedProtocols` 显式追加。
 * 本地文件系统路径与危险协议一律拒绝。
 */
import { CordiumError, ErrorCode, describeValue } from '@cordium/kernel/internal';

const BASE_PROTOCOLS = ['http:', 'https:', 'data:', 'blob:'];
const BLOCKED_PROTOCOLS = new Set([
  'file:', 'about:', 'javascript:', 'vbscript:', 'mailto:', 'tel:', 'ftp:', 'ws:', 'wss:'
]);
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
        `${where} protocol '${proto}' is not allowed in the browser`);
    }
    out.push(proto);
  }
  return out;
}

function buildAllowedSet(extraProtocols) {
  const allowed = new Set(BASE_PROTOCOLS);
  const pageProto = typeof globalThis.location?.protocol === 'string'
    ? globalThis.location.protocol.toLowerCase()
    : '';
  if (pageProto && SCHEME_RE.test(pageProto) && !BLOCKED_PROTOCOLS.has(pageProto)) {
    allowed.add(pageProto);
  }
  for (const p of extraProtocols) allowed.add(p);
  return allowed;
}

/**
 * @param {string|URL} module
 * @param {string} where 报错前缀，如 `loadPlugins: entries[0].module`
 * @param {{ allowedProtocols?: readonly string[] | null }} [options]
 * @returns {string}
 */
export function toModuleHref(module, where, options) {
  const extra = normalizeAllowedProtocols(options?.allowedProtocols, `${where} allowedProtocols`);
  const allowed = buildAllowedSet(extra);
  const listed = [...allowed].join(', ');

  if (module instanceof URL) {
    if (allowed.has(module.protocol.toLowerCase())) return module.href;
    throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
      `${where} URL protocol must be one of [${listed}] in the browser, got '${module.protocol}'`);
  }
  if (typeof module === 'string') {
    const match = LEADING_SCHEME_RE.exec(module);
    if (match && allowed.has(`${match[1].toLowerCase()}:`)) return module;
  }
  throw new CordiumError(ErrorCode.INVALID_ARGUMENT,
    `${where} must be a fetchable URL (${listed}) in the browser, got '${describeValue(module)}'`);
}
