import { randomUUID } from 'node:crypto';
import { requireDeliveryAgent } from '../policy/authority.js';
import { fields, identifier, integer, isoTime, requireThat } from '../policy/input.js';
import { decode } from '../storage/database.js';

const MAX_LEASE_SECONDS = 300;

function plusSeconds(at, seconds) {
  return new Date(Date.parse(at) + seconds * 1000).toISOString();
}

function districts(kind, current, fact) {
  const stations = new Set([current.owner]);
  if (kind === 'handoff_offered') {
    stations.add(fact.target);
  }
  if (kind === 'handoff_responded') {
    stations.add(fact.sender);
    stations.add(fact.target);
  }
  return stations;
}

export function issueReceipts(db, current, kind, fact) {
  const body = {
    caseId: current.id,
    version: current.version,
    kind,
    phase: current.phase,
    due: current.clock?.due ?? null
  };
  if (kind === 'handoff_offered' || kind === 'handoff_responded') {
    body.handoffId = fact.id;
  }
  for (const station of districts(kind, current, fact)) {
    const id = randomUUID();
    db.run(`INSERT INTO receipts
      (id, case_id, event_version, destination, kind, body, issued_at, available_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id, current.id, current.version, station, kind, JSON.stringify(body), current.updatedAt, current.updatedAt);
  }
}

function envelope(row) {
  return {
    id: row.id,
    issuedAt: row.issued_at,
    parcel: decode(row.body),
    attempts: row.attempts,
    lease: { id: row.lease_id, until: row.deliver_by }
  };
}

function findReceipt(db, id, station) {
  const row = db.one('SELECT * FROM receipts WHERE id = ? AND destination = ?', id, station);
  requireThat(row, 'receipt_missing', '没有该站点的回执', 404);
  return row;
}

function asConfirmation(row) {
  return { id: row.id, confirmedAt: row.confirmed_at, reference: decode(row.confirmation).reference };
}

function requireLease(row, actor, lease, at) {
  requireThat(row.lease_actor === actor.id && row.lease_id === lease && row.deliver_by > at,
    'lease_stale', '签收租约无效或已到期', 409);
}

export function claimReceipts(db, actor, at, raw) {
  requireDeliveryAgent(actor);
  fields(raw, ['limit', 'seconds']);
  const limit = integer(raw.limit, '领取条数', 1, 50);
  const seconds = integer(raw.seconds, '签收窗口秒数', 1, MAX_LEASE_SECONDS);
  return db.write(() => {
    const rows = db.many(`SELECT * FROM receipts
      WHERE destination = ? AND confirmed_at IS NULL AND available_at <= ?
        AND (deliver_by IS NULL OR deliver_by <= ?) ORDER BY available_at, issued_at, id LIMIT ?`,
    actor.station, at, at, limit);
    const until = plusSeconds(at, seconds);
    return rows.map(row => {
      const lease = randomUUID();
      db.run(`UPDATE receipts SET deliver_by = ?, lease_actor = ?, lease_id = ?, attempts = attempts + 1
        WHERE id = ?`, until, actor.id, lease, row.id);
      return envelope({ ...row, attempts: row.attempts + 1, lease_id: lease, deliver_by: until });
    });
  });
}

export function confirmReceipt(db, actor, at, receipt, raw) {
  requireDeliveryAgent(actor);
  fields(raw, ['leaseId', 'reference']);
  const lease = identifier(raw.leaseId, '租约编号');
  const reference = identifier(raw.reference, '签收凭据编号');
  return db.write(() => {
    const row = findReceipt(db, receipt, actor.station);
    if (row.confirmed_at) {
      const previous = decode(row.confirmation);
      requireThat(previous.actor === actor.id && previous.lease === lease && previous.reference === reference,
        'receipt_confirmed', '回执已签收且凭据不符', 409);
      return asConfirmation(row);
    }
    requireLease(row, actor, lease, at);
    const confirmation = JSON.stringify({ actor: actor.id, lease, reference });
    db.run(`UPDATE receipts SET confirmed_at = ?, confirmation = ?,
      lease_id = NULL, lease_actor = NULL, deliver_by = NULL WHERE id = ?`, at, confirmation, receipt);
    return asConfirmation({ ...row, confirmed_at: at, confirmation });
  });
}

export function retryReceipt(db, actor, at, receipt, raw) {
  requireDeliveryAgent(actor);
  fields(raw, ['leaseId', 'delay']);
  const lease = identifier(raw.leaseId, '租约编号');
  const delay = integer(raw.delay, '回退秒数', 1, 3600);
  return db.write(() => {
    const row = findReceipt(db, receipt, actor.station);
    requireLease(row, actor, lease, at);
    const availableAt = plusSeconds(at, delay);
    db.run(`UPDATE receipts SET available_at = ?, lease_id = NULL, lease_actor = NULL, deliver_by = NULL
      WHERE id = ?`, availableAt, receipt);
    return { id: receipt, availableAt };
  });
}

export function auditStation(db, actor, at, query) {
  requireDeliveryAgent(actor);
  fields(query, [], ['from', 'id', 'limit']);
  const from = query.from === undefined ? '2000-01-01T00:00:00.000Z' : isoTime(query.from, '回执起始时间');
  const afterId = query.id === undefined ? '' : identifier(query.id, '回执起始编号');
  requireThat(!afterId || query.from !== undefined, 'invalid_cursor', '回执编号需要同时指定起始时间');
  const limit = query.limit === undefined ? 25 : integer(query.limit, '回执条数', 1, 100);
  const rows = db.many(`SELECT * FROM receipts WHERE destination = ?
    AND (issued_at > ? OR (issued_at = ? AND id > ?))
    ORDER BY issued_at, id LIMIT ?`, actor.station, from, from, afterId, limit + 1);
  const extra = rows.length > limit;
  const items = rows.slice(0, limit).map(row => {
    let status = 'ready';
    if (row.confirmed_at) {
      status = 'confirmed';
    } else if (row.deliver_by && row.deliver_by > at) {
      status = 'leased';
    } else if (row.available_at > at) {
      status = 'waiting';
    }
    return {
      id: row.id,
      issuedAt: row.issued_at,
      availableAt: row.available_at,
      attempts: row.attempts,
      status,
      parcel: decode(row.body),
      confirmation: row.confirmed_at ? asConfirmation(row) : null
    };
  });
  const last = items.at(-1);
  return { items, next: extra ? { from: last.issuedAt, id: last.id } : null };
}
