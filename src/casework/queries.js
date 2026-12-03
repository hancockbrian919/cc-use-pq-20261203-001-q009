import { audience } from '../policy/authority.js';
import { clockView } from '../policy/calendar.js';
import { fields, identifier, integer, requireThat } from '../policy/input.js';
import { findCase, readEvents, visibleCases } from '../storage/cases.js';
import { openHandoff } from './handoffs.js';
import { manifest, materialBytes, materialHistory } from './materials.js';

function access(db, id, actor) {
  const current = findCase(db, identifier(id, '案件编号'));
  const active = current && openHandoff(db, id);
  const granted = current && audience(actor, current, active);
  requireThat(granted, 'case_missing', '未找到可查阅的案件', 404);
  return { current, active, granted };
}

function summary(record, active, granted, at) {
  const snapshot = {
    id: record.id,
    title: record.title,
    station: record.owner,
    lane: record.lane,
    phase: record.phase,
    version: record.version
  };
  if (granted === 'candidate') {
    return {
      ...snapshot,
      due: active.packet.due,
      transfer: { id: active.id, ...active.packet }
    };
  }
  const asOf = record.resolution?.resolvedAt ?? at;
  return {
    ...snapshot,
    applicant: record.applicant,
    origin: record.origin,
    clock: clockView(record.clock, asOf),
    openedAt: record.startedAt,
    lastChange: record.updatedAt,
    transfer: active && { id: active.id, target: active.target, offeredAt: active.offeredAt },
    resolution: record.resolution && {
      outcome: record.resolution.outcome,
      reference: record.resolution.reference,
      resolvedAt: record.resolution.resolvedAt
    }
  };
}

export function readCase(db, id, actor, at) {
  return db.read(() => {
    const { current, active, granted } = access(db, id, actor);
    const result = summary(current, active, granted, at);
    if (granted === 'candidate') {
      return result;
    }
    return {
      ...result,
      resolution: current.resolution,
      correction: current.correction,
      materials: manifest(db, id)
    };
  });
}

export function listCases(db, actor, at, query) {
  fields(query, [], ['after', 'limit']);
  const cursor = query.after === undefined ? '' : identifier(query.after, '起始案件编号');
  const limit = query.limit === undefined ? 25 : integer(query.limit, '案件条数', 1, 100);
  return db.read(() => {
    const visible = visibleCases(db, actor, cursor, limit + 1);
    const page = visible.slice(0, limit);
    const items = page.map(record => {
      const current = openHandoff(db, record.id);
      return summary(record, current, audience(actor, record, current), at);
    });
    return { items, next: visible.length > limit ? page.at(-1).id : null };
  });
}

function pageOptions(query) {
  fields(query, [], ['after', 'limit']);
  return {
    after: query.after === undefined ? 0 : integer(query.after, '起始版本', 0),
    limit: query.limit === undefined ? 25 : integer(query.limit, '条数', 1, 100)
  };
}

function page(items, limit) {
  const visible = items.slice(0, limit);
  return { items: visible, next: items.length > limit ? visible.at(-1).version : null };
}

function presentEvent(event, granted) {
  if (granted === 'owner') {
    return event;
  }
  const { version, kind, at, body } = event;
  if (kind === 'handoff_offered') {
    return { version, kind, at, body: { target: body.target, due: body.due } };
  }
  if (kind === 'handoff_responded') {
    return { version, kind, at, body: { decision: body.decision, target: body.target } };
  }
  return { version, kind, at, body };
}

export function history(db, id, actor, query) {
  const { after, limit } = pageOptions(query);
  return db.read(() => {
    const { granted } = access(db, id, actor);
    requireThat(granted !== 'candidate', 'forbidden', '待接收方不可读取完整案件流水', 403);
    return page(readEvents(db, id, after, limit + 1).map(event => presentEvent(event, granted)), limit);
  });
}

export function revisions(db, id, slot, actor, query) {
  const { after, limit } = pageOptions(query);
  return db.read(() => {
    const { granted } = access(db, id, actor);
    requireThat(granted !== 'candidate', 'forbidden', '待接收方不可读取材料版本历史', 403);
    const versions = materialHistory(db, id, slot, after, limit + 1);
    const items = versions.slice(0, limit);
    return { items, next: versions.length > limit ? items.at(-1).revision : null };
  });
}

export function fetchMaterial(db, id, slot, version, actor) {
  const revision = integer(version, '材料版本', 1);
  return db.read(() => {
    const { active, granted } = access(db, id, actor);
    if (granted === 'candidate') {
      const disclosed = active.packet.materials.some(item => item.slot === slot && item.revision === revision);
      requireThat(disclosed, 'material_missing', '没有可查阅的材料版本', 404);
    }
    return materialBytes(db, id, slot, revision);
  });
}
