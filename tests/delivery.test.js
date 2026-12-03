import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixture, issue, start } from './setup.js';

function submit(f, id, station = 'front') {
  f.command(id, 'vendor', 0, 'submit', { station, title: '投递恢复', lane: 'standard' });
}

test('持久化租约在重启时保留，到期后可换签收人，旧确认被拒绝', t => {
  const f = fixture(t);
  submit(f, 'lease');
  const original = f.service.claim(f.actor('courier'), { limit: 3, seconds: 30 });
  assert.equal(original.length, 1);
  const [item] = original;
  assert.equal(item.parcel.caseId, 'lease');
  assert.equal(item.issuedAt, start);
  assert.equal(item.lease.until, '2026-12-04T01:00:30.000Z');
  assert.equal(item.attempts, 1);
  assert.equal(f.service.audit(f.actor('courier'), {}).items[0].status, 'leased');
  assert.equal(f.service.audit(f.actor('remote-agent'), {}).items.length, 0);
  assert.throws(() => f.service.confirm(f.actor('remote-agent'), item.id,
    { leaseId: item.lease.id, reference: 'leased' }), issue('receipt_missing', 404));

  f.reopen();
  f.at('2026-12-04T01:00:29.999Z');
  assert.deepEqual(f.service.claim(f.actor('backup'), { limit: 10, seconds: 30 }), []);
  assert.throws(() => f.service.confirm(f.actor('backup'), item.id,
    { leaseId: item.lease.id, reference: 'leased' }), issue('lease_stale', 409));
  f.at('2026-12-04T01:00:30.000Z');
  assert.equal(f.service.audit(f.actor('courier'), {}).items[0].status, 'ready');
  const [replacement] = f.service.claim(f.actor('backup'), { limit: 1, seconds: 40 });
  assert.equal(replacement.id, item.id);
  assert.notEqual(replacement.lease.id, item.lease.id);
  assert.equal(replacement.attempts, 2);
  assert.throws(() => f.service.confirm(f.actor('courier'), item.id,
    { leaseId: item.lease.id, reference: 'late' }), issue('lease_stale', 409));

  const acknowledgement = { leaseId: replacement.lease.id, reference: 'archive-7' };
  const backup = f.actor('backup');
  const confirmed = f.service.confirm(backup, replacement.id, acknowledgement);
  f.at('2026-12-05T01:00:00.000Z');
  assert.deepEqual(f.service.confirm(backup, replacement.id, acknowledgement), confirmed);
  assert.throws(() => f.service.confirm(backup, replacement.id, { ...acknowledgement, reference: 'different' }),
    issue('receipt_confirmed', 409));
  const audited = f.service.audit(backup, {}).items[0];
  assert.equal(audited.status, 'confirmed');
  assert.deepEqual(audited.confirmation, confirmed);
  assert.equal(audited.confirmation.confirmedAt, '2026-12-04T01:00:30.000Z');
  assert.deepEqual(f.service.claim(backup, { limit: 3, seconds: 10 }), []);
});

test('回退时间对领取有约束，站点流水使用时间和编号复合游标', t => {
  const f = fixture(t);
  for (const id of ['page-a', 'page-b', 'page-c']) {
    submit(f, id);
  }
  submit(f, 'elsewhere', 'remote');
  const owner = f.actor('courier');
  const [item] = f.service.claim(owner, { limit: 1, seconds: 120 });
  const retry = f.service.retry(owner, item.id, { leaseId: item.lease.id, delay: 45 });
  assert.equal(retry.availableAt, '2026-12-04T01:00:45.000Z');
  assert.throws(() => f.service.retry(owner, item.id, { leaseId: item.lease.id, delay: 1 }),
    issue('lease_stale', 409));
  const firstPage = f.service.audit(owner, { limit: 1 });
  assert.equal(firstPage.items[0].id, item.id);
  assert.equal(firstPage.items[0].status, 'waiting');
  assert.deepEqual(firstPage.next, { from: start, id: item.id });
  const rest = f.service.audit(owner, firstPage.next);
  assert.equal(rest.next, null);
  assert.equal(rest.items.length, 2);
  assert.ok(rest.items.every(row => row.id > item.id && row.issuedAt === start));
  assert.throws(() => f.service.audit(owner, { id: item.id }), issue('invalid_cursor', 400));

  const claimed = f.service.claim(owner, { limit: 5, seconds: 60 });
  assert.equal(claimed.length, 2);
  assert.ok(claimed.every(row => row.id !== item.id));
  f.at(retry.availableAt);
  const [retried] = f.service.claim(owner, { limit: 5, seconds: 10 });
  assert.equal(retried.id, item.id);
  assert.equal(retried.attempts, 2);
  assert.equal(f.service.audit(f.actor('remote-agent'), {}).items[0].parcel.caseId, 'elsewhere');
  assert.throws(() => f.service.audit(f.actor('clerk'), {}), issue('forbidden', 403));
});

test('回执写入失败会回滚材料、事件、版本和命令确认', t => {
  const f = fixture(t);
  submit(f, 'atomic');
  const guard = new DatabaseSync(f.file);
  t.after(() => guard.close());
  guard.exec(`CREATE TRIGGER stop_receipt BEFORE INSERT ON receipts
    WHEN NEW.kind = 'material_recorded' BEGIN SELECT RAISE(ABORT, 'delivery unavailable'); END;`);
  const document = {
    slot: 'design', expectedRevision: 0, name: 'frame.txt', mime: 'text/plain',
    content: Buffer.from('合成车架图').toString('base64')
  };
  assert.throws(() => f.command('atomic', 'vendor', 1, 'recordMaterial', document, 'receive-file'),
    /delivery unavailable/);
  assert.equal(f.service.detail('atomic', f.actor('vendor')).version, 1);
  assert.deepEqual(f.service.revisions('atomic', 'design', f.actor('vendor'), {}).items, []);
  assert.equal(f.service.events('atomic', f.actor('clerk'), {}).items.length, 1);
  assert.equal(f.service.audit(f.actor('courier'), {}).items.length, 1);
  guard.exec('DROP TRIGGER stop_receipt');
  const ok = f.command('atomic', 'vendor', 1, 'recordMaterial', document, 'receive-file');
  assert.equal(ok.replayed, false);
  assert.equal(ok.version, 2);
  assert.equal(f.service.audit(f.actor('courier'), {}).items.length, 2);
});
