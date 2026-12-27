import test from 'node:test';
import assert from 'node:assert/strict';
import { CordiumHost, CordiumError, EffectScope, MessageChannel, LifecycleState } from '../src/index.mjs';
import { measureValue, snapshotDetails } from '../src/host-util.mjs';
import { hasCode } from './fixtures/errors.mjs';

test('★ 函数服务句柄在提供者停用后立即失效，异常统一套 service_failed', async () => {
  const host = new CordiumHost();
  host.declareServiceContract('fn.svc', { access: 'public' });
  let handle;
  let shouldThrow = false;
  host.registerPlugin({ id: 'p.prov', version: '1.0.0', apiVersion: '1.0.0', provides: ['fn.svc'] }, {
    activate(ctx) {
      ctx.provideService('fn.svc', () => {
        if (shouldThrow) throw 'fn-raw-boom';
        return 'ok';
      });
    }
  });
  host.registerPlugin({ id: 'p.cons', version: '1.0.0', apiVersion: '1.0.0' }, {
    activate(ctx) { handle = ctx.getService('fn.svc'); }
  });
  await host.boot();
  assert.equal(handle(), 'ok');

  shouldThrow = true;
  assert.throws(() => handle(), err =>
    err instanceof CordiumError && err.code === 'service_failed' && err.pluginId === 'p.prov' && err.cause === 'fn-raw-boom');

  shouldThrow = false;
  await host.deactivatePlugin('p.prov');
  assert.throws(() => handle(), hasCode('service_unavailable'));
});

test('★ 访问器描述符 setter 拒绝写入；getter 抛错统一套 service_failed', async () => {
  const host = new CordiumHost();
  host.declareServiceContract('acc.svc', { access: 'public' });
  let secret = 'initial';
  let handle;
  host.registerPlugin({ id: 'p.prov', version: '1.0.0', apiVersion: '1.0.0', provides: ['acc.svc'] }, {
    activate(ctx) {
      ctx.provideService('acc.svc', {
        get val() { return secret; },
        set val(v) { secret = v; },
        get boom() { throw 'getter-raw-boom'; }
      });
    }
  });
  host.registerPlugin({ id: 'p.cons', version: '1.0.0', apiVersion: '1.0.0' }, {
    activate(ctx) { handle = ctx.getService('acc.svc'); }
  });
  await host.boot();

  assert.equal(handle.val, 'initial');
  const desc = Object.getOwnPropertyDescriptor(handle, 'val');
  assert.throws(() => desc.set('mutated'), hasCode('access_denied'));
  assert.equal(secret, 'initial');
  assert.throws(() => handle.boom, err =>
    err instanceof CordiumError && err.code === 'service_failed' && err.pluginId === 'p.prov' && err.cause === 'getter-raw-boom');
  const boomDesc = Object.getOwnPropertyDescriptor(handle, 'boom');
  assert.throws(() => boomDesc.get.call(handle), err =>
    err instanceof CordiumError && err.code === 'service_failed' && err.pluginId === 'p.prov' && err.cause === 'getter-raw-boom');
  assert.equal(desc.get.call(handle), 'initial');
});

test('★ measureValue 与 snapshotDetails 拦截大 Error、大键名、AggregateError、RegExp 与 Blob', () => {
  const limits = { maxNodes: 10_000, stopAtBytes: 1_048_576, stopAtTruncate: true };
  const bigErr = new Error('A'.repeat(2_000_000));
  const bigKey = { ['K'.repeat(2_000_000)]: 1 };
  const bigCause = new Error('x', { cause: new Uint8Array(2_000_000) });
  const bigAgg = new AggregateError([new Uint8Array(2_000_000)], 'x');
  const bigRegex = new RegExp('r'.repeat(2_000_000));
  const bigBlob = new Blob(['B'.repeat(2_000_000)]);

  for (const [label, value] of [
    ['Error.message', bigErr],
    ['object key', bigKey],
    ['Error.cause', bigCause],
    ['AggregateError.errors', bigAgg],
    ['RegExp', bigRegex],
    ['Blob', bigBlob]
  ]) {
    assert.equal(measureValue(value, limits).truncated, true, `${label} 必须触发字节预算`);
    assert.equal(snapshotDetails(value)?.truncated, true, `${label} 快照必须被截断`);
  }
});

test('★ host.log error 级别接受 Symbol 与无原型对象且 seq 连续', () => {
  const host = new CordiumHost();
  host.log('info', 'first');
  assert.doesNotThrow(() => host.log('error', Symbol('boom')));
  assert.doesNotThrow(() => host.log('error', Object.create(null)));
  host.log('info', 'last');
  assert.deepEqual(host.getDiagnostics().recentLogs.map(l => l.seq), [1, 2, 3, 4]);
});

test('★ boot 失败回滚时，本次新置为 ready 的懒插件退回 discovered', async () => {
  const host = new CordiumHost();
  host.registerPlugin({ id: 'p.lazy', version: '1.0.0', apiVersion: '1.0.0', activation: 'lazy' }, {
    activate(ctx) { ctx.registerAction('hi', { handler: () => 'woke' }); }
  });
  host.registerPlugin({ id: 'p.bad', version: '1.0.0', apiVersion: '1.0.0' }, {
    activate() { throw new Error('boot boom'); }
  });
  await assert.rejects(() => host.boot());
  assert.equal(host.booted, false);
  assert.equal(host.getDiagnostics().plugins.find(p => p.id === 'p.lazy').state, LifecycleState.DISCOVERED);
  await assert.rejects(() => host.dispatchActionAsHost('hi'), hasCode('action_not_found'));
});

test('★ boot 失败回滚时，此前为 failed 的懒插件恢复为 failed 而非 discovered', async () => {
  const host = new CordiumHost();
  let failLazy = true;
  host.registerPlugin({ id: 'p.lazy', version: '1.0.0', apiVersion: '1.0.0', activation: 'lazy' }, {
    activate() { if (failLazy) throw new Error('lazy boom'); }
  });
  await assert.rejects(() => host.activatePlugin('p.lazy'));
  assert.equal(host.getDiagnostics().plugins.find(p => p.id === 'p.lazy').state, LifecycleState.FAILED);

  failLazy = false;
  host.registerPlugin({ id: 'p.bad', version: '1.0.0', apiVersion: '1.0.0' }, {
    activate() { throw new Error('boot boom'); }
  });
  await assert.rejects(() => host.boot());
  assert.equal(host.booted, false);
  assert.equal(host.getDiagnostics().plugins.find(p => p.id === 'p.lazy').state, LifecycleState.FAILED);
});

test('★ 懒依赖成功激活且登记动作时，即使依赖方懒插件激活失败，首次 dispatchAction 仍能命中', async () => {
  const host = new CordiumHost();
  host.registerPlugin({ id: 'p.b', version: '1.0.0', apiVersion: '1.0.0', activation: 'lazy', dependencies: { 'p.a': '^1.0.0' } }, {
    activate() { throw new Error('dependent failed'); }
  });
  host.registerPlugin({ id: 'p.a', version: '1.0.0', apiVersion: '1.0.0', activation: 'lazy' }, {
    activate(ctx) { ctx.registerAction('ping', { handler: () => 'pong' }); }
  });
  await host.boot();
  assert.equal(await host.dispatchActionAsHost('ping'), 'pong');
});

test('★ unregisterPlugin 广播的 from 反映删除前的真实状态', async () => {
  const host = new CordiumHost();
  const seen = [];
  host.registerPlugin({ id: 'p.watch', version: '1.0.0', apiVersion: '1.0.0' }, {
    activate(ctx) { ctx.watchPluginState(e => seen.push(e)); }
  });
  await host.boot();
  host.registerPlugin({ id: 'p.disc', version: '1.0.0', apiVersion: '1.0.0' }, {});
  await host.unregisterPlugin('p.disc');
  assert.deepEqual(
    seen.filter(e => e.id === 'p.disc').map(e => ({ from: e.from, to: e.to })),
    [{ from: null, to: LifecycleState.DISCOVERED }, { from: LifecycleState.DISCOVERED, to: null }]
  );
});

test('★ replacePlugin 拦截可选依赖成环与并发替换成环；dependencyGraph 豁免 disabledByUser', async () => {
  const h1 = new CordiumHost();
  h1.registerPlugin({ id: 'p.a', version: '1.0.0', apiVersion: '1.0.0', optionalDependencies: { 'p.b': '^1.0.0' } }, { activate() {} });
  h1.registerPlugin({ id: 'p.b', version: '1.0.0', apiVersion: '1.0.0' }, { activate() {} });
  await h1.boot();
  assert.throws(
    () => h1.replacePlugin({ id: 'p.b', version: '1.0.1', apiVersion: '1.0.0', dependencies: { 'p.a': '^1.0.0' } }, { activate() {} }),
    hasCode('cyclic_dependency')
  );

  const h2 = new CordiumHost();
  let unblockA;
  h2.registerPlugin({ id: 'p.a', version: '1.0.0', apiVersion: '1.0.0' }, {
    activate() {},
    deactivate() { return new Promise(r => { unblockA = r; }); }
  });
  h2.registerPlugin({ id: 'p.b', version: '1.0.0', apiVersion: '1.0.0' }, { activate() {} });
  await h2.activatePlugin('p.a');
  const deactA = h2.deactivatePlugin('p.a');
  const rA = h2.replacePlugin({ id: 'p.a', version: '1.0.1', apiVersion: '1.0.0', dependencies: { 'p.b': '^1.0.0' } }, { activate() {} });
  const rB = h2.replacePlugin({ id: 'p.b', version: '1.0.1', apiVersion: '1.0.0', dependencies: { 'p.a': '^1.0.0' } }, { activate() {} });
  await rB;
  unblockA();
  await deactA;
  await assert.rejects(() => rA, hasCode('cyclic_dependency'));

  const h3 = new CordiumHost();
  h3.registerPlugin({ id: 'p.a', version: '1.0.0', apiVersion: '1.0.0', optionalDependencies: { 'p.b': '^1.0.0' } }, { activate() {} });
  h3.registerPlugin({ id: 'p.b', version: '1.0.0', apiVersion: '1.0.0', dependencies: { 'p.a': '^1.0.0' } }, { activate() {} });
  h3.registerPlugin({ id: 'p.c', version: '1.0.0', apiVersion: '1.0.0', dependencies: { 'p.a': '^1.0.0' } }, { activate() {} });
  await h3.deactivatePlugin('p.b');
  await h3.boot();
  assert.deepEqual(h3.getDiagnostics().plugins.find(p => p.id === 'p.c').unresolvedDependencies, []);
});

test('★ declareServiceContract 重复声明不泄漏权限；非法 requiredPermission 直接拒绝', () => {
  const host = new CordiumHost();
  host.declareServiceContract('svc.one', { access: 'sensitive', requiredPermission: 'perm.a' });
  host.declareServiceContract('svc.one', { access: 'sensitive', requiredPermission: 'perm.b' });
  assert.deepEqual(host.getDiagnostics().permissions, ['perm.a']);
  for (const bad of ['', 0, false, 'BAD PERM']) {
    assert.throws(
      () => host.declareServiceContract('svc.bad', { access: 'sensitive', requiredPermission: bad }),
      hasCode('invalid_permission')
    );
  }
  assert.throws(
    () => host.declareServiceContract('svc.nullproto', { access: Object.create(null) }),
    hasCode('invalid_contract')
  );
});

test('★ ctx.once 订阅期拒非函数；ctx.on 选项拒未知键与抛错 getter', async () => {
  const host = new CordiumHost();
  let ctx;
  host.registerPlugin({ id: 'p.ev', version: '1.0.0', apiVersion: '1.0.0' }, { activate(c) { ctx = c; } });
  await host.boot();
  assert.throws(() => ctx.once('ev', 'not-a-fn'), hasCode('invalid_argument'));
  assert.throws(() => ctx.on('ev', () => {}, { preppend: true }), hasCode('invalid_option'));
  assert.throws(() => ctx.on('ev', () => {}, { get prepend() { throw new Error('boom'); } }), hasCode('invalid_option'));
});

test('★ copyDeepFrozen 保留 optionalDependencies 中的 __proto__ 自有键', async () => {
  const host = new CordiumHost();
  const raw = JSON.parse('{"id":"p.a","version":"1.0.0","apiVersion":"1.0.0","optionalDependencies":{"__proto__":"^1.0.0"}}');
  let ctxManifest;
  host.registerPlugin(raw, { activate(ctx) { ctxManifest = ctx.manifest; } });
  await host.boot();
  assert.equal(Object.hasOwn(ctxManifest.optionalDependencies, '__proto__'), true);
  assert.equal(ctxManifest.optionalDependencies.__proto__, '^1.0.0');
});

test('★ getService 先拒未注册调用方与 internal 契约，不先暴露 no_provider', async () => {
  const host = new CordiumHost();
  host.declareServiceContract('int.svc', { access: 'internal' });
  let ctx;
  host.registerPlugin({ id: 'p.a', version: '1.0.0', apiVersion: '1.0.0' }, { activate(c) { ctx = c; } });
  await host.boot();
  assert.throws(() => ctx.getService('int.svc'), hasCode('access_denied'));
  assert.throws(() => host.getService('int.svc', 'not.registered'), hasCode('access_denied'));
});

test('★ UI 贡献、EffectScope.dispose、MessageChannel.declareScope 与 registerPlugin Proxy 的非法输入均带码', async () => {
  const host = new CordiumHost();
  host.declareUIContributionTypes(['panel']);
  let ctx;
  host.registerPlugin({ id: 'p.t', version: '1.0.0', apiVersion: '1.0.0' }, { activate(c) { ctx = c; } });
  await host.boot();
  assert.throws(() => ctx.registerUIContribution({ id: Symbol('x'), type: 'panel' }), hasCode('invalid_argument'));
  assert.throws(() => ctx.registerUIContribution({ id: 'ok', type: 1n }), hasCode('invalid_argument'));
  await assert.doesNotReject(() => new EffectScope('a').dispose(null, null));
  assert.throws(() => new EffectScope('a').dispose(null, { typo: 1 }), hasCode('invalid_argument'));
  assert.throws(() => new MessageChannel().declareScope('sub', Symbol.for('cordium.reg')), hasCode('invalid_argument'));

  let ownCount = 0;
  const proxy = new Proxy({ id: 'p.proxy', version: '1.0.0', apiVersion: '1.0.0' }, {
    ownKeys(t) { if (++ownCount > 1) throw new Error('second ownKeys boom'); return Reflect.ownKeys(t); }
  });
  assert.doesNotThrow(() => host.registerPlugin(proxy, {}));
});

test('★ CordiumError instanceof 兼容跨路径重复模块实例，且拒绝普通对象伪造与误伤子类', () => {
  const brand = Symbol.for('cordium.error');
  const dup = new Error('dup instance');
  Object.defineProperty(dup, brand, { value: true });
  assert.equal(dup instanceof CordiumError, true);

  const forgedPlain = { [brand]: true, name: 'CordiumError', code: 'invalid_argument' };
  assert.equal(forgedPlain instanceof CordiumError, false);

  class SubCordiumError extends CordiumError {}
  const sub = new SubCordiumError('invalid_argument', 'sub');
  const base = new CordiumError('invalid_argument', 'base');
  assert.equal(sub instanceof SubCordiumError, true);
  assert.equal(sub instanceof CordiumError, true);
  assert.equal(base instanceof SubCordiumError, false);
});
