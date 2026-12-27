import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CordiumHost } from '@cordium/kernel';
import { toModuleHref, validateAllowedProtocols } from '../src/module-href.browser.mjs';
import { locateSyntaxError } from '../src/syntax-location.browser.mjs';
import { loadPlugins } from '../src/loader.mjs';
import { hasCode } from './fixtures/errors.mjs';

const execFileAsync = promisify(execFile);

test('★ 浏览器版 toModuleHref 仅放行网页协议与安全页面来源，拒绝本地路径与危险协议', () => {
  for (const ok of [
    'http://localhost:3000/p.mjs',
    'https://example.com/p.mjs',
    'data:text/javascript,export const manifest = {}',
    'blob:https://example.com/1234',
    new URL('https://example.com/mod.mjs'),
    new URL('data:text/javascript,export{}')
  ]) {
    assert.equal(toModuleHref(ok, 'probe'), ok instanceof URL ? ok.href : ok);
  }

  for (const bad of [
    'file:///C:/plugins/a.mjs',
    new URL('file:///C:/plugins/a.mjs'),
    'javascript:alert(1)',
    'vbscript:msgbox(1)',
    'about:blank',
    './relative.mjs',
    '/abs/path/plugin.mjs',
    'C:\\plugins\\a.mjs',
    'app-embed://localhost/p.mjs'
  ]) {
    assert.throws(() => toModuleHref(bad, 'probe'), hasCode('invalid_argument'));
  }

  assert.equal(
    toModuleHref('app-embed://localhost/p.mjs', 'probe', { allowedProtocols: ['app-embed:'] }),
    'app-embed://localhost/p.mjs'
  );
  assert.deepEqual(validateAllowedProtocols(undefined, 'probe'), []);
  for (const badList of ['app:', ['file:'], ['javascript:'], ['bad scheme'], [123]]) {
    assert.throws(() => validateAllowedProtocols(badList, 'probe'), hasCode('invalid_argument'));
  }
});

test('★ 浏览器版自动放行安全的 globalThis.location.protocol，且仍拒绝 file:', () => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'location');
  try {
    Object.defineProperty(globalThis, 'location', {
      value: { protocol: 'app:' },
      configurable: true
    });
    assert.equal(toModuleHref('app://localhost/p.mjs', 'probe'), 'app://localhost/p.mjs');
    assert.throws(() => toModuleHref('file:///a.mjs', 'probe'), hasCode('invalid_argument'));

    Object.defineProperty(globalThis, 'location', {
      value: { protocol: 'file:' },
      configurable: true
    });
    assert.throws(() => toModuleHref('file:///a.mjs', 'probe'), hasCode('invalid_argument'));
  } finally {
    if (prev) Object.defineProperty(globalThis, 'location', prev);
    else delete globalThis.location;
  }
});

test('★ 浏览器版 syntax-location 恒返回 null', async () => {
  assert.equal(await locateSyntaxError('https://example.com/p.mjs'), null);
  assert.equal(await locateSyntaxError('file:///a.mjs'), null);
});

test('★ loadPlugins 在空清单时也校验 allowedProtocols', async () => {
  const host = new CordiumHost();
  await assert.rejects(loadPlugins(host, [], { allowedProtocols: ['javascript:'] }), hasCode('invalid_argument'));
  await assert.rejects(loadPlugins(host, [], { allowedProtocols: /** @type {any} */ ('app:') }), hasCode('invalid_argument'));
});

test('★ --conditions=browser 下 @cordium/plugins/loader 走浏览器实现并支持 allowedProtocols', async () => {
  const script = `
    import assert from 'node:assert/strict';
    import { CordiumHost } from '@cordium/kernel';
    import { loadPlugins } from '@cordium/plugins/loader';

    const host = new CordiumHost();
    const loaded = [];
    const importModule = async (href) => {
      loaded.push(href);
      return { manifest: { id: 'p.web-' + loaded.length, version: '1.0.0', apiVersion: '1.0.0' }, activate() {} };
    };

    await loadPlugins(host, [{ module: 'https://example.com/a.mjs' }], { importModule });
    await loadPlugins(host, [{ module: 'custom-app://local/b.mjs' }], { importModule, allowedProtocols: ['custom-app:'] });
    await assert.rejects(loadPlugins(host, [{ module: '/abs/path.mjs' }], { importModule }), err => err.code === 'invalid_argument');
    await assert.rejects(loadPlugins(host, [{ module: 'file:///a.mjs' }], { importModule }), err => err.code === 'invalid_argument');
    await assert.rejects(loadPlugins(host, [], { allowedProtocols: ['file:'] }), err => err.code === 'invalid_argument');
    console.log(JSON.stringify(loaded));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--conditions=browser', '--input-type=module', '-e', script], {
    timeout: 15_000
  });
  assert.deepEqual(JSON.parse(stdout.trim()), ['https://example.com/a.mjs', 'custom-app://local/b.mjs']);
});
