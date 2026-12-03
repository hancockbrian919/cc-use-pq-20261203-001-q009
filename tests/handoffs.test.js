import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixture, issue } from './setup.js';

const offeredTo = (target, id = 'transfer-1') => ({
  handoffId: id,
  target,
  slots: ['comparison'],
  reason: '协作站核对样品差异'
});

function review(f, id) {
  return f.command(id, 'clerk', f.seed(id), 'admit').version;
}

test('移交只授权冻结清单，接受后办理权、时限及两站回执各按本身规定变化', t => {
  const f = fixture(t);
  const before = review(f, 'transfer');
  const beforeClock = f.service.detail('transfer', f.actor('clerk')).clock;
  assert.throws(() => f.service.detail('transfer', f.actor('partner')), issue('case_missing', 404));
  const transfer = f.command('transfer', 'clerk', before, 'proposeHandoff', offeredTo('remote'));
  const receiving = f.actor('partner');
  const candidate = f.service.detail('transfer', receiving);
  assert.equal(candidate.version, transfer.version);
  assert.equal(candidate.station, 'front');
  assert.equal(candidate.due, beforeClock.due);
  assert.equal(candidate.applicant, undefined);
  assert.equal(candidate.materials, undefined);
  assert.equal(candidate.transfer.caseVersion, before);
  assert.deepEqual(candidate.transfer.materials.map(item => item.slot), ['comparison']);
  assert.equal(f.service.material('transfer', 'comparison', 1, receiving).name, 'comparison.txt');
  assert.throws(() => f.service.material('transfer', 'identity', 1, receiving), issue('material_missing', 404));
  assert.throws(() => f.service.revisions('transfer', 'comparison', receiving, {}), issue('forbidden', 403));
  assert.throws(() => f.service.events('transfer', receiving, {}), issue('forbidden', 403));
  assert.throws(() => f.command('transfer', 'clerk', transfer.version,
    'requestCorrection', { slots: ['comparison'], reason: '待补材料' }), issue('handoff_open', 409));
  assert.throws(() => f.command('transfer', 'partner', transfer.version, 'resolve'), issue('forbidden', 403));
  assert.throws(() => f.command('transfer', 'third', transfer.version,
    'answerHandoff', { handoffId: 'transfer-1', decision: 'accepted', reason: '不在待办范围' }),
  issue('case_missing', 404));

  const accepted = f.command('transfer', 'partner', transfer.version,
    'answerHandoff', { handoffId: 'transfer-1', decision: 'accepted', reason: '接收跨区核对' });
  assert.equal(accepted.version, transfer.version + 1);
  const owner = f.service.detail('transfer', receiving);
  assert.equal(owner.station, 'remote');
  assert.equal(owner.origin, 'front');
  assert.deepEqual(owner.clock, beforeClock);
  assert.equal(owner.transfer, null);
  assert.deepEqual(owner.materials.map(item => item.slot), ['comparison', 'design', 'identity']);
  assert.throws(() => f.service.detail('transfer', f.actor('clerk')), issue('case_missing', 404));
  assert.deepEqual(f.service.cases(f.actor('clerk'), {}).items, []);
  const action = f.service.events('transfer', f.actor('vendor'), { after: transfer.version - 1 }).items;
  assert.equal(action[0].body.reason, undefined);
  assert.equal(action[1].body.reason, undefined);
  assert.equal(action[1].body.decision, 'accepted');
  const front = f.service.audit(f.actor('courier'), {}).items;
  const remote = f.service.audit(f.actor('remote-agent'), {}).items;
  assert.equal(front.filter(notice => notice.parcel.version === accepted.version).length, 1);
  assert.equal(remote.filter(notice => notice.parcel.version === accepted.version).length, 1);
  assert.equal(remote.find(notice => notice.parcel.kind === 'handoff_offered').parcel.handoffId, 'transfer-1');

  f.at('2026-12-08T01:00:00.000Z');
  f.command('transfer', 'partner', accepted.version, 'requestCorrection',
    { slots: ['comparison'], reason: '需补充异地门店图片' });
  const later = f.service.detail('transfer', receiving);
  assert.equal(later.clock.site, 'front');
  assert.equal(later.clock.remaining, 3);
  assert.deepEqual(f.service.reconcile('transfer', receiving, {}).issues, []);
});

test('拒收和撤回均清除候选权限，后续站点收到独立凭据', t => {
  const f = fixture(t);
  const start = review(f, 'decline');
  const pending = f.command('decline', 'clerk', start, 'proposeHandoff', offeredTo('remote'));
  assert.throws(() => f.command('decline', 'partner', pending.version, 'answerHandoff',
    { handoffId: 'transfer-1', decision: 'withdrawn', reason: '无撤回权' }), issue('forbidden', 403));
  const declined = f.command('decline', 'partner', pending.version, 'answerHandoff',
    { handoffId: 'transfer-1', decision: 'declined', reason: '样品超出本地处理范围' });
  const oldOwner = f.actor('clerk');
  assert.equal(f.service.detail('decline', oldOwner).station, 'front');
  assert.throws(() => f.service.material('decline', 'comparison', 1, f.actor('partner')),
    issue('case_missing', 404));
  assert.throws(() => f.command('decline', 'clerk', declined.version, 'proposeHandoff', offeredTo('third')),
    issue('handoff_exists', 409));
  const renewed = f.command('decline', 'clerk', declined.version, 'proposeHandoff', offeredTo('third', 'transfer-2'));
  assert.equal(f.service.cases(f.actor('third'), {}).items.length, 1);
  const withdrawn = f.command('decline', 'clerk', renewed.version, 'answerHandoff',
    { handoffId: 'transfer-2', decision: 'withdrawn', reason: '已安排原站人员核对' });
  assert.equal(f.service.detail('decline', oldOwner).transfer, null);
  assert.deepEqual(f.service.cases(f.actor('third'), {}).items, []);
  const events = f.service.events('decline', oldOwner, { after: start, limit: 2 });
  assert.equal(events.next, declined.version);
  const rest = f.service.events('decline', oldOwner, { after: events.next });
  assert.equal(rest.items.at(-1).version, withdrawn.version);
  assert.equal(rest.items.at(-1).body.decision, 'withdrawn');
});

test('负责站分段对账能发现底稿与签收队列脱节，且守住移交前权限', t => {
  const f = fixture(t);
  const start = review(f, 'check');
  const offered = f.command('check', 'clerk', start, 'proposeHandoff', offeredTo('remote'));
  assert.throws(() => f.service.reconcile('check', f.actor('partner'), {}), issue('case_missing', 404));
  const accepted = f.command('check', 'partner', offered.version, 'answerHandoff',
    { handoffId: 'transfer-1', decision: 'accepted', reason: '确认接收' });
  const reviewer = f.actor('partner');
  const first = f.service.reconcile('check', reviewer, { after: 0, limit: 3 });
  assert.deepEqual(first.issues, []);
  assert.equal(first.next, 3);
  assert.equal(first.checked.materials, 2);
  assert.equal(first.currentVersion, accepted.version);
  assert.throws(() => f.service.reconcile('check', reviewer, { after: 99 }), issue('invalid_cursor', 400));

  const inspection = new DatabaseSync(f.file);
  try {
    inspection.exec('BEGIN IMMEDIATE');
    inspection.prepare('UPDATE attachments SET bytes = ? WHERE case_id = ? AND slot = ?')
      .run(Buffer.from('已损坏'), 'check', 'comparison');
    inspection.prepare('DELETE FROM receipts WHERE case_id = ? AND event_version = ? AND destination = ?')
      .run('check', offered.version, 'remote');
    inspection.exec('COMMIT');
  } finally {
    inspection.close();
  }
  const tail = f.service.reconcile('check', reviewer, { after: first.next });
  assert.equal(tail.next, null);
  assert.deepEqual(tail.issues.find(item => item.code === 'receipt_missing'),
    { version: offered.version, code: 'receipt_missing', destination: 'remote' });
  assert.ok(tail.issues.some(item => item.code === 'material_digest' && item.slot === 'comparison'));
});
