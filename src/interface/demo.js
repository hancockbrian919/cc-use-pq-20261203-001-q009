import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttp } from './http.js';
import { createService } from './service.js';

export async function runDemo() {
  const directory = await mkdtemp(join(tmpdir(), 'casework-'));
  let instant = '2026-12-04T01:00:00.000Z';
  const stations = [
    { id: 'pingxiang', label: '窗口工作站', fastDays: 7, standardDays: 20, closedDates: ['2026-12-07'], openDates: [] },
    { id: 'joint', label: '跨区工作站', fastDays: 5, standardDays: 15, closedDates: [], openDates: [] }
  ];
  const users = [
    { id: 'factory', role: 'applicant' },
    { id: 'local-clerk', role: 'reviewer', station: 'pingxiang' },
    { id: 'joint-clerk', role: 'reviewer', station: 'joint' },
    { id: 'joint-agent', role: 'agent', station: 'joint' }
  ].map(user => ({ ...user, secret: randomBytes(24).toString('hex') }));
  const api = createService({ stations, users }, join(directory, 'casework.sqlite'), () => instant);
  const server = createHttp(api);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = `http://127.0.0.1:${server.address().port}`;
    const endpoint = '/v1/cases/bike-design';
    let version = 0;

    async function call(user, path, body, expected = 200) {
      const headers = { authorization: `Bearer ${user.id}:${user.secret}` };
      const options = { headers };
      if (body) {
        headers['content-type'] = 'application/json';
        options.method = 'POST';
        options.body = JSON.stringify(body);
      }
      const response = await fetch(address + path, options);
      const value = await response.json();
      assert.equal(response.status, expected, JSON.stringify(value));
      return value.data ?? value.error;
    }

    async function change(user, action, data) {
      const result = await call(user, endpoint + '/commands', {
        requestId: `operation-${version}`, version, action, data
      });
      version = result.version;
      return result;
    }

    function sample(slot, value, expectedRevision = 0) {
      return {
        slot, expectedRevision, name: `${slot}.txt`, mime: 'text/plain',
        content: Buffer.from(value).toString('base64')
      };
    }

    const [factory, local, joint, messenger] = users;
    await change(factory, 'submit', { station: 'pingxiang', title: '合成车架外观比对申请', lane: 'fast' });
    await change(factory, 'recordMaterial', sample('design', '车架外观示意'));
    await change(factory, 'recordMaterial', sample('identity', '申请人证明'));
    await change(factory, 'recordMaterial', sample('comparison', '第一版比对材料'));
    await change(local, 'admit', {});
    const admitted = await call(factory, endpoint);
    assert.equal(admitted.clock.due, '2026-12-16');

    instant = '2026-12-08T01:00:00.000Z';
    await change(local, 'requestCorrection', { slots: ['comparison'], reason: '缺少侧面可辨识标记' });
    assert.equal((await call(factory, endpoint)).clock.remaining, 6);
    instant = '2026-12-11T01:00:00.000Z';
    await change(factory, 'recordMaterial', sample('comparison', '带侧视标记的比对材料', 1));
    await change(factory, 'returnCorrection', {});
    const corrected = await call(factory, endpoint);
    assert.equal(corrected.clock.due, '2026-12-21');

    await change(local, 'proposeHandoff', {
      handoffId: 'joint-visit', target: 'joint', slots: ['comparison'], reason: '材料涉及跨区样品核对'
    });
    const offered = await call(joint, endpoint);
    assert.deepEqual(offered.transfer.materials.map(item => [item.slot, item.revision]), [['comparison', 2]]);
    await call(joint, endpoint + '/materials/identity/1', undefined, 404);
    await change(joint, 'answerHandoff', { handoffId: 'joint-visit', decision: 'accepted', reason: '接收核对任务' });
    await call(local, endpoint, undefined, 404);
    const result = await change(joint, 'resolve', { outcome: 'completed', summary: '完成双方样品信息核对', reference: 'archive-2026-01' });
    assert.equal(result.phase, 'closed');

    const claimed = await call(messenger, '/v1/receipts/claim', { limit: 20, seconds: 30 });
    assert.deepEqual(claimed.map(row => row.parcel.kind).sort(),
      ['handoff_offered', 'handoff_responded', 'resolved']);
    const closing = claimed.find(row => row.parcel.kind === 'resolved');
    const confirmation = await call(messenger, `/v1/receipts/${closing.id}/confirm`,
      { leaseId: closing.lease.id, reference: 'district-confirmation' });
    const audited = await call(joint, endpoint + '/reconciliation');
    assert.deepEqual(audited.issues, []);
    const archived = await call(factory, endpoint);
    assert.equal(archived.resolution.reference, 'archive-2026-01');
    return {
      firstDue: admitted.clock.due,
      correctedDue: corrected.clock.due,
      station: archived.station,
      outcome: archived.resolution.outcome,
      receipt: confirmation.reference,
      versionsChecked: audited.checked.through
    };
  } finally {
    if (server.listening) {
      await new Promise(resolve => server.close(resolve));
    }
    api.close();
    await rm(directory, { force: true, recursive: true });
  }
}

console.log(JSON.stringify(await runDemo(), null, 2));
