import { requireThat } from '../policy/input.js';
import { decode, encode } from './database.js';

function record(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    applicant: row.applicant,
    origin: row.origin,
    owner: row.owner,
    title: row.title,
    lane: row.lane,
    phase: row.phase,
    version: row.version,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    clock: decode(row.clock),
    correction: decode(row.correction),
    resolution: decode(row.resolution)
  };
}

export function findCase(db, id) {
  return record(db.one('SELECT * FROM cases WHERE id = ?', id));
}

export function insertCase(db, current) {
  db.run(`INSERT INTO cases (id, applicant, origin, owner, title, lane, phase, version,
    started_at, updated_at, clock, correction, resolution)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  current.id, current.applicant, current.origin, current.owner, current.title, current.lane,
  current.phase, current.version, current.startedAt, current.updatedAt,
  encode(current.clock), encode(current.correction), encode(current.resolution));
}

export function updateCase(db, previous, next) {
  const result = db.run(`UPDATE cases
    SET owner = ?, phase = ?, version = ?, updated_at = ?, clock = ?, correction = ?, resolution = ?
    WHERE id = ? AND version = ?`, next.owner, next.phase, next.version, next.updatedAt,
  encode(next.clock), encode(next.correction), encode(next.resolution), previous.id, previous.version);
  requireThat(result.changes === 1, 'version_conflict', '案件版本已变化，请重新读取', 409);
}

export function appendEvent(db, current, actor, kind, fact) {
  db.run(`INSERT INTO events (case_id, version, kind, actor, station, at, body)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, current.id, current.version, kind, actor.id,
  actor.station, current.updatedAt, JSON.stringify(fact));
}

export function readEvents(db, id, after, limit) {
  return db.many(`SELECT version, kind, actor, station, at, body
    FROM events WHERE case_id = ? AND version > ? ORDER BY version LIMIT ?`,
  id, after, limit).map(event => ({ ...event, body: decode(event.body) }));
}

export function visibleCases(db, actor, after, limit) {
  if (actor.role === 'applicant') {
    return db.many(`SELECT * FROM cases WHERE applicant = ? AND id > ? ORDER BY id LIMIT ?`,
      actor.id, after, limit).map(record);
  }
  if (actor.role === 'reviewer') {
    return db.many(`SELECT cases.* FROM cases
      LEFT JOIN handoffs ON cases.id = handoffs.case_id AND handoffs.status = 'offered'
      WHERE cases.id > ? AND (cases.owner = ? OR handoffs.target = ?) ORDER BY cases.id LIMIT ?`,
    after, actor.station, actor.station, limit).map(record);
  }
  return [];
}
