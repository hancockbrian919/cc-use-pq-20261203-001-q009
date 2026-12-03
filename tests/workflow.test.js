import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fixture, issue, sample, start } from './setup.js';

test('失败的受理不消耗请求编号、案件版本或站点回执', t => {
  const f = fixture(t);
  f.command('missing', 'vendor', 0, 'submit', { station: 'front', title: '缺件预审', lane: 'fast' });
  assert.throws(() => f.command('missing', 'clerk', 1, 'admit', {}, 'admission'),
    error => issue('missing_materials', 409)(error)
      && error.details.missing.join(',') === 'comparison,design,identity');
  const failed = f.service.detail('missing', f.actor('vendor'));
  assert.equal(failed.version, 1);
  assert.equal(failed.phase, 'submitted');
  assert.equal(failed.clock, null);
  assert.deepEqual(failed.materials, []);
  assert.equal(f.service.events('missing', f.actor('clerk'), {}).items.length, 1);
  assert.equal(f.service.audit(f.actor('courier'), {}).items.length, 1);

  f.command('missing', 'vendor', 1, 'recordMaterial', sample('design', '轮毂平面图'));
  f.command('missing', 'vendor', 2, 'recordMaterial', sample('identity', '营业方身份'));
  f.command('missing', 'vendor', 3, 'recordMaterial', sample('comparison', '外观比较'));
  const admitted = f.command('missing', 'clerk', 4, 'admit', {}, 'admission');
  assert.equal(admitted.replayed, false);
  assert.equal(admitted.version, 5);
  assert.equal(admitted.at, start);
  const snapshot = f.service.detail('missing', f.actor('clerk'));
  assert.deepEqual(snapshot.clock, {
    site: 'front',
    mode: 'running',
    from: '2026-12-04',
    remaining: 4,
    due: '2026-12-11',
    pausedOn: null,
    overdue: false
  });
});

test('补正以请求时版本为准，跨节假日恢复消耗后的工作日', t => {
  const f = fixture(t);
  const initial = f.seed('repair');
  const admitted = f.command('repair', 'clerk', initial, 'admit');
  f.at('2026-12-08T08:00:00.000Z');
  const correction = f.command('repair', 'clerk', admitted.version,
    'requestCorrection', { slots: ['comparison', 'authorization'], reason: '补交侧视图及代理证明' });
  const owner = f.actor('vendor');
  const paused = f.service.detail('repair', owner);
  assert.equal(paused.phase, 'correction');
  assert.equal(paused.clock.remaining, 3);
  assert.equal(paused.clock.pausedOn, '2026-12-08');
  assert.deepEqual(paused.correction.items, [
    { slot: 'authorization', revision: 0 },
    { slot: 'comparison', revision: 1 }
  ]);

  f.at('2026-12-11T08:00:00.000Z');
  const change = f.command('repair', 'vendor', correction.version,
    'recordMaterial', sample('comparison', '带标尺的外观图', 1));
  assert.throws(() => f.command('repair', 'vendor', change.version, 'returnCorrection'),
    error => issue('correction_incomplete', 409)(error) && error.details.unchanged[0] === 'authorization');
  const grant = f.command('repair', 'vendor', change.version,
    'recordMaterial', sample('authorization', '代理核验文件'));
  const returned = f.command('repair', 'vendor', grant.version, 'returnCorrection');
  assert.equal(returned.phase, 'review');
  const resumed = f.service.detail('repair', owner);
  assert.equal(resumed.clock.due, '2026-12-15');
  assert.equal(resumed.correction, null);
  assert.equal(resumed.materials.find(item => item.slot === 'comparison').revision, 2);
  const queue = f.service.audit(f.actor('courier'), {}).items;
  assert.equal(queue.find(item => item.parcel.kind === 'correction_returned').parcel.due, '2026-12-15');
  assert.equal(f.service.reconcile('repair', f.actor('clerk'), {}).issues.length, 0);
});

test('已超期的案件暂停和恢复后保留原到期日，结案时间以本地日计算', t => {
  const f = fixture(t);
  const submitted = f.seed('late');
  const accepted = f.command('late', 'clerk', submitted, 'admit');
  f.at('2026-12-11T16:00:00.000Z');
  const decision = f.command('late', 'clerk', accepted.version,
    'requestCorrection', { slots: ['design'], reason: '重新提供清楚的车架轮廓' });
  const paused = f.service.detail('late', f.actor('clerk'));
  assert.equal(paused.clock.pausedOn, '2026-12-12');
  assert.equal(paused.clock.remaining, 0);
  assert.equal(paused.clock.overdue, true);
  const material = f.command('late', 'vendor', decision.version,
    'recordMaterial', sample('design', '更新车架轮廓', 1));
  const returned = f.command('late', 'vendor', material.version, 'returnCorrection');
  assert.equal(f.service.detail('late', f.actor('vendor')).clock.due, '2026-12-11');
  const closing = f.command('late', 'clerk', returned.version, 'resolve',
    { outcome: 'referred', summary: '窗口已转交后续审务', reference: 'case-joint' });
  f.at('2027-01-01T08:00:00.000Z');
  const snapshot = f.service.detail('late', f.actor('clerk'));
  assert.equal(snapshot.resolution.resolvedAt, '2026-12-11T16:00:00.000Z');
  assert.equal(snapshot.clock.overdue, true);
  const resolved = f.service.events('late', f.actor('clerk'), { after: closing.version - 1 }).items[0];
  assert.equal(resolved.body.overdue, true);
  assert.equal(resolved.body.resolution.proof.find(item => item.slot === 'design').revision, 2);
  assert.throws(() => f.command('late', 'clerk', closing.version, 'admit'), issue('wrong_phase', 409));
});

test('材料版本与案件版本分别拒绝并发覆盖，旧版下载可复核', t => {
  const f = fixture(t);
  f.command('versions', 'vendor', 0, 'submit', { station: 'front', title: '材料审查', lane: 'standard' });
  const original = sample('design', '初版');
  f.command('versions', 'vendor', 1, 'recordMaterial', original);
  assert.throws(() => f.command('versions', 'vendor', 1, 'recordMaterial', sample('design', '他人副本')),
    error => issue('version_conflict', 409)(error) && error.details.currentVersion === 2);
  assert.throws(() => f.command('versions', 'vendor', 2, 'recordMaterial', sample('design', '他人副本')),
    issue('material_conflict', 409));
  assert.throws(() => f.command('versions', 'vendor', 2, 'recordMaterial', { ...original, expectedRevision: 1 }),
    issue('material_unchanged', 409));
  const changed = f.command('versions', 'vendor', 2, 'recordMaterial', sample('design', '第二版', 1));
  assert.equal(changed.version, 3);
  const auditor = f.actor('clerk');
  const first = f.service.revisions('versions', 'design', auditor, { limit: 1 });
  assert.equal(first.next, 1);
  assert.equal(first.items[0].revision, 1);
  assert.equal(first.items[0].sha256, createHash('sha256').update('初版').digest('hex'));
  const second = f.service.revisions('versions', 'design', auditor, { after: first.next });
  assert.equal(second.next, null);
  assert.deepEqual(second.items.map(item => item.revision), [2]);
  const blob = f.service.material('versions', 'design', 1, auditor);
  assert.equal(blob.name, 'design.txt');
  assert.equal(blob.mime, 'text/plain');
  assert.equal(blob.content, Buffer.from('初版').toString('base64'));
  assert.throws(() => f.service.material('versions', 'design', 3, auditor), issue('material_missing', 404));
  assert.throws(() => f.service.material('versions', 'design', 1, f.actor('visitor')), issue('case_missing', 404));
});

test('重复办理对原请求返回固定确认，重启后仍只有一次状态推进', t => {
  const f = fixture(t);
  const submit = { station: 'front', title: '重复请求窗口', lane: 'standard' };
  const first = f.command('same', 'vendor', 0, 'submit', submit, 'fixed');
  const received = f.command('same', 'vendor', 0, 'submit',
    { lane: submit.lane, title: submit.title, station: submit.station }, 'fixed');
  assert.deepEqual(received, { ...first, replayed: true });
  assert.throws(() => f.command('same', 'vendor', 0, 'submit', { ...submit, lane: 'fast' }, 'fixed'),
    issue('request_conflict', 409));
  f.command('other', 'visitor', 0, 'submit', submit, 'fixed');
  f.at('2026-12-09T01:00:00.000Z');
  f.reopen();
  const after = f.command('same', 'vendor', 0, 'submit', submit, 'fixed');
  assert.deepEqual(after, { ...first, replayed: true });
  assert.equal(f.service.events('same', f.actor('vendor'), {}).items.length, 1);
  assert.deepEqual(f.service.cases(f.actor('vendor'), {}).items.map(item => item.id), ['same']);
  assert.equal(f.service.audit(f.actor('courier'), {}).items.length, 2);
});
