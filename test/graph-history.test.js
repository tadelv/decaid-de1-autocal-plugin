const test = require('node:test');
const assert = require('node:assert/strict');

test('cross-origin history trusts pages on the serving Streamline origin', async () => {
  const { isLiveSkin } = await import('../src/graph/api.mjs');
  const current = 'http://tablet:8080/api/v1/plugins/auto-flow-cal.reaplugin/ui';
  const skin = 'http://tablet:3000/dashboard';
  const status = { serving: true, port: 3000 };
  assert.equal(isLiveSkin(current, skin, status), true);
  assert.equal(isLiveSkin(current, 'http://tablet:3000/another-page', status), true);
  assert.equal(isLiveSkin(current, 'https://tablet:3000/dashboard', status), false);
  assert.equal(isLiveSkin(current, 'http://other:3000/', status), false);
  assert.equal(isLiveSkin(current, skin, { serving: false, port: 3000 }), false);
  assert.equal(isLiveSkin(current, skin, { serving: true, port: 5000 }), false);
  assert.equal(isLiveSkin(current, '', status), false);
});

test('closing the editor prevents new history requests', async t => {
  const { historyClient } = await import('../src/graph/api.mjs');
  const controller = new AbortController();
  const api = historyClient(controller.signal);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected history read'));
  controller.abort();
  await assert.rejects(api.list(0), { name: 'AbortError' });
  await assert.rejects(api.shot('a'), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('history reads only the requested page and shot, including non-ASCII profile names', async t => {
  const { historyClient } = await import('../src/graph/api.mjs');
  const api = historyClient(new AbortController().signal);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    assert.equal(init.method || 'GET', 'GET');
    calls.push(path);
    return { ok: true, json: async () => ({ items: [], total: 0, id: 'other' }) };
  });
  await api.list(30, 'Café & tea');
  await assert.rejects(api.shot('a/b'), /requested shot/);
  await assert.rejects(api.shot('..'), /Invalid shot/);
  assert.deepEqual(calls, [
    '/api/v1/shots?limit=30&offset=30&order=desc&profileTitle=Caf%C3%A9+%26+tea',
    '/api/v1/shots/a%2Fb'
  ]);
});

test('a different historical profile version is silent while missing data and machine mismatches still warn', async () => {
  const { identityWarning } = await import('../src/graph/calibration.mjs');
  const view = { target: { model: 'DE1Plus', serial: '123' }, profileHash: 'profile:0123456789abcdef0123' };
  const machine = { provenanceStatus: 'captured', model: 'DE1Plus', serialNumber: '123' };
  assert.equal(identityWarning({ machine, hash: view.profileHash }, view), '');
  assert.match(identityWarning({}, view), /unverified/);
  assert.match(identityWarning({ machine, hash: view.profileHash }, { target: null }), /current machine is unverified/);
  assert.equal(identityWarning({ machine }, view), 'The original profile version is unverified.');
  const hash = 'profile:00000000000000000000';
  assert.equal(identityWarning({ machine, hash }, view), '');
  const otherMachine = { ...machine, serialNumber: '456' };
  assert.equal(identityWarning({ machine: otherMachine, hash }, view), 'This shot is from a different machine.');
});
