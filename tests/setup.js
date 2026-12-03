import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../src/interface/service.js';

export const start = '2026-12-04T01:00:00.000Z';

export function station(id, overrides = {}) {
  return {
    id,
    label: id === 'front' ? '窗口站' : '协作站',
    fastDays: 4,
    standardDays: 8,
    openDates: [],
    closedDates: [],
    ...overrides
  };
}

export function config() {
  const subjects = [
    ['vendor', 'applicant'],
    ['visitor', 'applicant'],
    ['clerk', 'reviewer', 'front'],
    ['partner', 'reviewer', 'remote'],
    ['third', 'reviewer', 'third'],
    ['courier', 'agent', 'front'],
    ['backup', 'agent', 'front'],
    ['remote-agent', 'agent', 'remote']
  ];
  return {
    stations: [station('front', { closedDates: ['2026-12-07'], openDates: ['2026-12-12'] }),
      station('remote', { fastDays: 2, standardDays: 5 }), station('third')],
    users: subjects.map(([id, role, stationName]) => {
      const row = { id, role, secret: randomBytes(24).toString('hex') };
      if (stationName) {
        row.station = stationName;
      }
      return row;
    })
  };
}

export function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'test-casework-'));
  const file = join(temp, 'records.sqlite');
  const settings = config();
  let currentTime = start;
  let service = createService(settings, file, () => currentTime);
  let request = 0;
  t.after(() => {
    service.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const credentials = id => settings.users.find(row => row.id === id);
  const actor = id => service.authenticate(id, credentials(id).secret);
  function command(id, who, version, action, data = {}, requestId = `req-${++request}`) {
    return service.command(id, actor(who), { requestId, version, action, data });
  }

  function seed(id, lane = 'fast', who = 'vendor') {
    let step = command(id, who, 0, 'submit', { station: 'front', title: `登记 ${id}`, lane });
    const slots = lane === 'fast' ? ['design', 'identity', 'comparison'] : ['design', 'identity'];
    for (const slot of slots) {
      step = command(id, who, step.version, 'recordMaterial', sample(slot, `内容 ${slot}`));
    }
    return step.version;
  }

  return {
    file,
    settings,
    get service() {
      return service;
    },
    credentials,
    actor,
    command,
    seed,
    at(timestamp) {
      currentTime = timestamp;
    },
    reopen() {
      service.close();
      service = createService(settings, file, () => currentTime);
    }
  };
}

export function sample(slot, material, expectedRevision = 0, overrides = {}) {
  return {
    slot,
    expectedRevision,
    name: `${slot}.txt`,
    mime: 'text/plain',
    content: Buffer.from(material).toString('base64'),
    ...overrides
  };
}

export const issue = (code, status) => error => error.code === code && error.status === status;
