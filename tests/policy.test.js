import assert from 'node:assert/strict';
import test from 'node:test';
import { makeAuthority } from '../src/policy/authority.js';
import { buildCatalog, isWorking, localDay, startClock } from '../src/policy/calendar.js';
import { config, fixture, issue, sample, station } from './setup.js';

test('时钟区分北京时间午夜、补班和法定休息日', () => {
  const raw = station('front', {
    closedDates: ['2026-12-07'],
    openDates: ['2026-12-05']
  });
  const catalog = buildCatalog([raw]);
  assert.equal(localDay('2026-12-04T15:59:59.999Z'), '2026-12-04');
  assert.equal(localDay('2026-12-04T16:00:00.000Z'), '2026-12-05');
  const center = catalog.site('front');
  assert.equal(isWorking('2026-12-05', center), true);
  assert.equal(isWorking('2026-12-07', center), false);
  assert.equal(startClock('2026-12-04T15:59:59.999Z', center, 'fast').due, '2026-12-10');
  assert.equal(startClock('2026-12-04T16:00:00.000Z', center, 'fast').due, '2026-12-11');
  assert.throws(() => buildCatalog([{ ...raw, openDates: ['2026-12-07'] }]), issue('invalid_catalog', 400));
  assert.throws(() => buildCatalog([{ ...raw, openDates: ['2026-02-29'] }]), issue('invalid_day', 400));
});

test('凭据绑定唯一操作者并校验工作站归属', () => {
  const settings = config();
  const catalog = buildCatalog(settings.stations);
  const [vendor, visitor] = settings.users;
  const registry = makeAuthority(settings.users, catalog);
  assert.deepEqual(registry.authenticate(vendor.id, vendor.secret), { id: vendor.id, role: 'applicant', station: null });
  assert.throws(() => registry.authenticate(vendor.id, visitor.secret), issue('unauthenticated', 401));
  assert.throws(() => makeAuthority([vendor, { ...visitor, secret: vendor.secret }], catalog),
    issue('duplicate_user', 400));
  assert.throws(() => makeAuthority([{ ...vendor, station: 'front' }], catalog), issue('invalid_user_station', 400));
  assert.throws(() => makeAuthority([{ ...vendor, secret: vendor.secret + ':' }], catalog), issue('invalid_secret', 400));
});

test('输入验证不会让畸形材料或回拨时钟覆盖真实历史', t => {
  const f = fixture(t);
  f.command('clean', 'vendor', 0, 'submit', { station: 'front', title: '输入检查', lane: 'fast' });
  assert.throws(() => f.command('clean', 'vendor', 1, 'recordMaterial',
    sample('design', '图片', 0, { name: '../图纸.txt' })), issue('invalid_name', 400));
  assert.throws(() => f.command('clean', 'vendor', 1, 'recordMaterial',
    sample('design', '图片', 0, { content: 'Ab==' })), issue('invalid_material', 400));
  assert.throws(() => f.command('clean', 'vendor', 1, 'recordMaterial',
    sample('design', '图片', 0, { mime: 'text/html' })), issue('invalid_choice', 400));
  f.at('2026-12-04T00:59:59.999Z');
  assert.throws(() => f.command('clean', 'vendor', 1, 'recordMaterial', sample('design', '图片')),
    issue('time_conflict', 409));
  const state = f.service.detail('clean', f.actor('vendor'));
  assert.equal(state.version, 1);
  assert.deepEqual(state.materials, []);
});
