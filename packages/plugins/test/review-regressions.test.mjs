import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CordiumHost, CordiumError } from '@cordium/kernel';
import { startIsolated } from '../src/isolation.mjs';
import { loadPlugins } from '../src/loader.mjs';
import { reloadPlugin, watchPlugins } from '../src/reload.mjs';
import { callWithTimeout } from '../src/ecosystem.mjs';
import { validatePluginManifest, validatePluginManifestDetailed } from '../src/runtime.mjs';
import { toModuleHref } from '../src/module-href.mjs';
import { hasCode } from './fixtures/errors.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.resolve(HERE, 'fixtures/isolated/targets.mjs');

test('★ startIsolated 空闲池同步取消生效；运行期取消保留自定义 reason', async () => {
  const op = startIsolated(TARGET, 'add', [2, 3], { mode: 'worker', timeoutMs: 3000 });
  assert.equal(op.cancel('abort-now'), true);
  assert.equal(op.cancel('again'), false);
  await assert.rejects(op.promise, hasCode('call_cancelled', /abort-now/));

  const running = startIsolated(TARGET, 'spin', [5000], { mode: 'worker', timeoutMs: 5000 });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(running.cancel('CUSTOM_CANCEL_REASON'), true);
  await assert.rejects(running.promise, hasCode('call_cancelled', /CUSTOM_CANCEL_REASON/));
});

test('★ startIsolated 在回包后 await kill() 窗口内 cancel() 不得谎报 true', async () => {
  for (let i = 0; i < 15; i++) {
    const op = startIsolated(TARGET, 'add', [1, 2], { mode: 'worker', timeoutMs: 3000 });
    await new Promise(r => setTimeout(r, 15 + i * 3));
    const cancelled = op.cancel('race');
    const res = await op.promise.then(
      v => ({ ok: true, v }),
      e => ({ ok: false, code: e.code })
    );
    if (cancelled) {
      assert.equal(res.ok, false, 'cancel() 返回 true 时 promise 不得兑现成功值');
      assert.equal(res.code, 'call_cancelled');
    } else {
      assert.equal(res.ok, true);
      assert.equal(res.v, 3);
    }
  }
});

test('★ startIsolated 的 cause 仅保留清洗后 DTO，不暴露 nonce 或伪造字段', async () => {
  const modUrl = 'data:text/javascript,' + encodeURIComponent(`
    import { parentPort, workerData } from 'node:worker_threads';
    export function forge() {
      parentPort.postMessage({ nonce: workerData.nonce, ok: false, name: 'Forged', message: 'boom', code: 'E_FORGE', extraObj: { secret: 123 } });
      return 'ignored';
    }
  `);
  const err = await startIsolated(modUrl, 'forge', [], { mode: 'worker' }).promise.then(() => null, e => e);
  assert.ok(err instanceof CordiumError && err.code === 'isolated_call_failed');
  assert.equal(Object.hasOwn(err.cause, 'nonce'), false);
  assert.equal(Object.hasOwn(err.cause, 'extraObj'), false);
  assert.deepEqual(Object.keys(err.cause).sort(), ['code', 'message', 'name', 'ok', 'stack']);
});

test('★ worker 不继承宿主的 --input-type=module 启动参数', async () => {
  const script = `
    import { startIsolated } from ${JSON.stringify(new URL('../src/isolation.mjs', import.meta.url).href)};
    const out = await startIsolated(${JSON.stringify(TARGET)}, 'add', [4, 5], { mode: 'worker' }).promise;
    console.log(String(out));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { timeout: 15_000 });
  assert.equal(stdout.trim(), '9');
});

test('★ loadPlugins 回滚使用宿主归一化依赖键，且不被失败条目的抛错 getter 中断', async () => {
  const h1 = new CordiumHost();
  const mods1 = {
    'file:///b.mjs': { manifest: { id: 'p.b', version: '1.0.0', apiVersion: '1.0.0', dependencies: { ' p.a ': '^1.0.0' } } },
    'file:///a.mjs': { manifest: { id: 'p.a', version: '1.0.0', apiVersion: '1.0.0' } },
    'file:///c.mjs': { manifest: { id: 'BAD ID', version: '1.0.0', apiVersion: '1.0.0' } }
  };
  await assert.rejects(
    loadPlugins(h1, [{ module: 'file:///b.mjs' }, { module: 'file:///a.mjs' }, { module: 'file:///c.mjs' }], { importModule: async u => mods1[u] }),
    hasCode('invalid_manifest')
  );
  assert.deepEqual(h1.getDiagnostics().plugins, []);

  const h2 = new CordiumHost();
  const mods2 = {
    'file:///a.mjs': { manifest: { id: 'p.a', version: '1.0.0', apiVersion: '1.0.0' } },
    'file:///c.mjs': { manifest: { id: 'p.c', version: '1.0.0', apiVersion: '1.0.0', get dependencies() { throw new Error('deps getter boom'); } } }
  };
  await assert.rejects(
    loadPlugins(h2, [{ module: 'file:///a.mjs' }, { module: 'file:///c.mjs' }], { importModule: async u => mods2[u] }),
    hasCode('invalid_manifest')
  );
  assert.deepEqual(h2.getDiagnostics().plugins, []);

  const h3 = new CordiumHost();
  await assert.rejects(
    loadPlugins(h3, [{ module: 'file:///1.mjs' }, { module: 'file:///2.mjs' }], {
      importModule: async () => ({ manifest: { id: Symbol.for('dup'), version: '1.0.0', apiVersion: '1.0.0' } })
    }),
    hasCode('duplicate_plugin')
  );
});

test('★ reloadPlugin / watchPlugins 校验 force 与 debounceMs，保留 URL fragment，兼容并发注销', async () => {
  const host = new CordiumHost();
  host.registerPlugin({ id: 'p.nohot', version: '1.0.0', apiVersion: '1.0.0' }, { activate() {} });
  await host.boot();
  await assert.rejects(
    reloadPlugin(host, { module: 'file:///x.mjs' }, {
      force: 'false',
      importModule: async () => ({ manifest: { id: 'p.nohot', version: '1.0.1', apiVersion: '1.0.0' } })
    }),
    hasCode('invalid_argument')
  );
  assert.throws(() => watchPlugins(host, [], { force: 'false' }), hasCode('invalid_argument'));
  assert.throws(() => watchPlugins(host, [], { debounceMs: 2 ** 31 }), hasCode('invalid_argument'));

  let seenHref = '';
  await reloadPlugin(host, { module: 'file:///x.mjs#frag' }, {
    force: true,
    importModule: async href => {
      seenHref = href;
      return { manifest: { id: 'p.nohot', version: '1.0.1', apiVersion: '1.0.0' } };
    }
  });
  const parsed = new URL(seenHref);
  assert.equal(parsed.hash, '#frag');
  assert.ok(parsed.searchParams.has('cordium-reload'));

  const h2 = new CordiumHost();
  h2.registerPlugin({ id: 'p.r', version: '1.0.0', apiVersion: '1.0.0', hotReload: true }, { activate() {} });
  await h2.boot();
  h2.watchRegistry(() => {
    const p = h2.getDiagnostics().plugins.find(x => x.id === 'p.r');
    if (p && p.version === '1.0.1' && p.state === 'active') void h2.unregisterPlugin('p.r');
  });
  const res = await reloadPlugin(h2, { module: 'file:///r.mjs' }, {
    importModule: async () => ({ manifest: { id: 'p.r', version: '1.0.1', apiVersion: '1.0.0', hotReload: true } })
  });
  assert.equal(res.version, '1.0.1');
});

test('★ callWithTimeout、validatePluginManifest 与 toModuleHref 的非法输入均带码', async () => {
  await assert.rejects(callWithTimeout(() => 1, null), hasCode('invalid_argument'));
  assert.throws(
    () => validatePluginManifest({ id: 'p.a', name: 'A', version: '1.0.0', kind: Object.create(null) }),
    hasCode('invalid_manifest')
  );
  let ownCount = 0;
  const tricky = new Proxy({ id: 'p.proxy', name: 'P', version: '1.0.0', apiVersion: '1.0.0' }, {
    ownKeys(t) { if (++ownCount > 1) throw new Error('second ownKeys boom'); return Reflect.ownKeys(t); }
  });
  assert.doesNotThrow(() => validatePluginManifestDetailed(tricky));
  assert.throws(() => toModuleHref(new URL('https://example.com/p.mjs'), 'test'), hasCode('invalid_argument'));
});

test('★ isolation process 档超时与取消均能收尾且释放并发槽', async () => {
  const timed = startIsolated(TARGET, 'spin', [5000], { mode: 'process', timeoutMs: 250 });
  await assert.rejects(timed.promise, hasCode('call_timeout'));

  const cancelled = startIsolated(TARGET, 'spin', [5000], { mode: 'process', timeoutMs: 5000 });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(cancelled.cancel('PROCESS_CANCEL'), true);
  await assert.rejects(cancelled.promise, hasCode('call_cancelled', /PROCESS_CANCEL/));

  // 槽位未泄漏：立即再次执行 process 调用应正常返回
  const ok = await startIsolated(TARGET, 'add', [10, 20], { mode: 'process', timeoutMs: 5000 }).promise;
  assert.equal(ok, 30);

  // POSIX 上验证 SIGTERM 被捕获时升级为 SIGKILL 并等待进程真正退出
  if (process.platform !== 'win32') {
    const trapUrl = 'data:text/javascript,' + encodeURIComponent(`
      import { writeFileSync } from 'node:fs';
      export function trap(pidFile) {
        process.on('SIGTERM', () => {});
        if (pidFile) writeFileSync(pidFile, String(process.pid));
        const end = Date.now() + 10_000;
        return new Promise((resolve) => setTimeout(() => resolve(end), 10_000));
      }
    `);
    const os = await import('node:os');
    const fs = await import('node:fs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cordium-proc-kill-'));
    const pidFile = path.join(dir, 'pid.txt');
    try {
      const op = startIsolated(trapUrl, 'trap', [pidFile], { mode: 'process', timeoutMs: 5000, allowFsWrite: [dir] });
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.ok(fs.existsSync(pidFile), '子进程未写入 PID 文件');
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(Number.isInteger(pid) && pid > 0);
      assert.equal(op.cancel('trap-sigterm'), true);
      await assert.rejects(op.promise, hasCode('call_cancelled'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
