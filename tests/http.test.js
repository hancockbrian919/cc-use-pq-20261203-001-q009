import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createHttp } from '../src/interface/http.js';
import { fixture, sample } from './setup.js';

async function endpoint(t, f) {
  const server = createHttp(f.service, error => assert.fail(error));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  return async (path, who, options = {}) => {
    const { body, headers, ...rest } = options;
    const user = who && f.credentials(who);
    const response = await fetch(url + path, {
      ...rest,
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
      headers: {
        ...(user && { authorization: `Bearer ${user.id}:${user.secret}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...headers
      }
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
}

test('HTTP 入口分清匿名、损坏请求、错误路由以及其他申请人的案件', async t => {
  const f = fixture(t);
  const get = await endpoint(t, f);
  const unauthenticated = await get('/v1/stations');
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get('www-authenticate'), 'Bearer');
  assert.equal(unauthenticated.headers.get('cache-control'), 'no-store');
  const invalid = await get('/v1/cases', 'vendor', { headers: { authorization: 'Bearer vendor:unknown' } });
  assert.equal(invalid.body.error.code, 'unauthenticated');

  const request = { requestId: 'interface', version: 0, action: 'submit',
    data: { station: 'front', title: '窗口测试', lane: 'standard' } };
  const path = '/v1/cases/wire/commands';
  const notJson = await get(path, 'vendor', { body: request, headers: { 'content-type': 'text/plain' } });
  assert.equal(notJson.status, 415);
  const broken = await get(path, 'vendor', { body: '{' });
  assert.equal(broken.status, 400);
  assert.equal(broken.body.error.code, 'invalid_json');
  const oversize = await get(path, 'vendor', { body: JSON.stringify('a'.repeat(368_650)) });
  assert.equal(oversize.status, 413);
  const wrong = await get(path + '/extra', 'vendor', { body: request });
  assert.equal(wrong.status, 404);
  const valid = await get(path, 'vendor', { body: request });
  assert.equal(valid.status, 200);
  assert.equal(valid.body.data.version, 1);
  const visitor = await get('/v1/cases/wire', 'visitor');
  assert.equal(visitor.status, 404);
  assert.equal(visitor.body.error.code, 'case_missing');
  const assets = await get('/v1/cases/wire/materials/design/1', 'vendor');
  assert.equal(assets.status, 404);
  const dup = await get('/v1/cases?limit=1&limit=2', 'vendor');
  assert.equal(dup.body.error.code, 'duplicate_query');
  const invalidSize = await get('/v1/cases?limit=2.5', 'vendor');
  assert.equal(invalidSize.body.error.code, 'invalid_integer');
  const stations = await get('/v1/stations', 'vendor');
  assert.deepEqual(stations.body.data.map(site => site.id), ['front', 'remote', 'third']);
});

test('并发 HTTP 换版只有一个生效，快照与签收队列读到同一件事实', async t => {
  const f = fixture(t);
  const fetchCase = await endpoint(t, f);
  f.command('concurrent', 'vendor', 0, 'submit', { station: 'front', title: '同版竞争', lane: 'fast' });
  const path = '/v1/cases/concurrent/commands';
  const clients = ['one', 'two'].map(id => ({
    requestId: id, version: 1, action: 'recordMaterial', data: sample('design', id)
  }));
  const results = await Promise.all(clients.map(body => fetchCase(path, 'vendor', { body })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const lost = results.find(result => result.status === 409);
  assert.equal(lost.body.error.code, 'version_conflict');
  assert.equal(lost.body.error.details.currentVersion, 2);
  const winner = clients[results.findIndex(result => result.status === 200)];
  const repeated = await fetchCase(path, 'vendor', { body: winner });
  assert.equal(repeated.body.data.replayed, true);
  const history = await fetchCase('/v1/cases/concurrent/events?after=1&limit=5', 'clerk');
  assert.deepEqual(history.body.data.items.map(item => item.version), [2]);
  const media = await fetchCase('/v1/cases/concurrent/materials/design/1', 'clerk');
  assert.equal(media.body.data.content, winner.data.content);
  const queue = await fetchCase('/v1/receipts', 'courier');
  assert.equal(queue.body.data.items.length, 2);
  assert.equal(queue.body.data.items.filter(item => item.parcel.version === 2).length, 1);
});
