import test from 'node:test';
import assert from 'node:assert/strict';
import { CordiumHost, LifecycleState } from '../src/index.mjs';
import { hasCode } from './fixtures/errors.mjs';

test('★ getPluginState 对未注册 id 返回 null，对非字符串参数带码拒绝', () => {
  const host = new CordiumHost();
  assert.equal(host.getPluginState('p.missing'), null);
  for (const bad of [null, undefined, 123, Symbol('x'), {}]) {
    assert.throws(() => host.getPluginState(bad), hasCode('invalid_argument'));
  }
});

test('★ getPluginState 与 getDiagnostics 单插件视图保持一致，且返回值与 counters 冻结', async () => {
  const host = new CordiumHost();
  host.registerPlugin({ id: 'p.eager', version: '1.0.0', apiVersion: '1.0.0' }, {
    activate(ctx) { ctx.registerAction('ping', { handler: () => 'pong' }); }
  });
  host.registerPlugin({ id: 'p.lazy', version: '1.0.0', apiVersion: '1.0.0', activation: 'lazy' }, {
    activate() {}
  });
  host.registerPlugin({ id: 'p.bad', version: '1.0.0', apiVersion: '1.0.0' }, {
    activate() { throw new Error('boom'); }
  });

  const assertParity = (id) => {
    const single = host.getPluginState(id);
    const full = host.getDiagnostics().plugins.find(p => p.id === id);
    assert.ok(single && full);
    assert.equal(single.id, full.id);
    assert.equal(single.state, full.state);
    assert.equal(single.error, full.error);
    assert.equal(single.activationMs, full.activationMs);
    assert.deepEqual(single.counters, full.counters);
    assert.equal(Object.isFrozen(single), true);
    assert.equal(Object.isFrozen(single.counters), true);
    assert.throws(() => { /** @type {any} */ (single).state = 'tampered'; }, TypeError);
    assert.throws(() => { /** @type {any} */ (single.counters).handled = 999; }, TypeError);
    return single;
  };

  assert.equal(assertParity('p.eager').state, LifecycleState.DISCOVERED);
  assert.equal(assertParity('p.lazy').state, LifecycleState.DISCOVERED);

  await assert.rejects(() => host.activatePlugin('p.bad'));
  const failed = assertParity('p.bad');
  assert.equal(failed.state, LifecycleState.FAILED);
  assert.match(failed.error ?? '', /boom/);

  await host.activatePlugin('p.eager');
  await host.dispatchActionAsHost('ping');
  const active = assertParity('p.eager');
  assert.equal(active.state, LifecycleState.ACTIVE);
  assert.equal(active.counters.handled, 1);

  await host.deactivatePlugin('p.eager');
  assert.equal(assertParity('p.eager').state, LifecycleState.DISABLED);

  const h2 = new CordiumHost();
  h2.registerPlugin({ id: 'p.lazy', version: '1.0.0', apiVersion: '1.0.0', activation: 'lazy' }, { activate() {} });
  await h2.boot();
  assert.equal(h2.getPluginState('p.lazy')?.state, LifecycleState.READY);
});
