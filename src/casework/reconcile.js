import { createHash } from 'node:crypto';
import { isStationReviewer } from '../policy/authority.js';
import { fields, identifier, integer, requireThat } from '../policy/input.js';
import { findCase, readEvents } from '../storage/cases.js';
import { decode } from '../storage/database.js';

function proofOf(event) {
  switch (event.kind) {
    case 'material_recorded':
      return [event.body.item];
    case 'admitted':
    case 'correction_returned':
      return event.body.proof;
    case 'handoff_offered':
      return event.body.materials;
    case 'resolved':
      return event.body.resolution.proof;
    default:
      return [];
  }
}

function verifyProof(db, current, event, addIssue, inspected) {
  for (const proof of proofOf(event)) {
    const key = `${proof.slot}/${proof.revision}`;
    if (!inspected.has(key)) {
      const row = db.one(`SELECT bytes, sha FROM attachments
        WHERE case_id = ? AND slot = ? AND revision = ?`, current.id, proof.slot, proof.revision);
      inspected.set(key, row && {
        recorded: row.sha,
        actual: createHash('sha256').update(row.bytes).digest('hex')
      });
    }
    const hashes = inspected.get(key);
    if (!hashes) {
      addIssue(event.version, 'material_missing', { slot: proof.slot, revision: proof.revision });
    } else if (hashes.actual !== hashes.recorded || hashes.recorded !== proof.sha256) {
      addIssue(event.version, 'material_digest', { slot: proof.slot, revision: proof.revision });
    }
  }
}

function verifyHandoff(db, current, event, addIssue) {
  if (!['handoff_offered', 'handoff_responded'].includes(event.kind)) {
    return;
  }
  const copy = db.one(`SELECT sender, target, offered_at, responded_at, status, packet, response
    FROM handoffs WHERE case_id = ? AND id = ?`, current.id, event.body.id);
  if (!copy) {
    addIssue(event.version, 'handoff_missing', { id: event.body.id });
    return;
  }
  if (event.kind === 'handoff_offered') {
    const packet = decode(copy.packet);
    const { id, target, status, ...original } = event.body;
    if (copy.target !== target || copy.sender !== event.station || copy.offered_at !== event.at
        || packet.caseVersion !== original.caseVersion || packet.due !== original.due
        || packet.reason !== original.reason || JSON.stringify(packet.materials) !== JSON.stringify(original.materials)) {
      addIssue(event.version, 'handoff_offer_changed', { id });
    }
  } else if (copy.status !== event.body.decision || copy.response !== event.body.reason
      || copy.responded_at !== event.at || copy.sender !== event.body.sender || copy.target !== event.body.target) {
    addIssue(event.version, 'handoff_answer_changed', { id: event.body.id });
  }
}

function projectionBefore(db, current, after) {
  if (after === 0) {
    return current.origin;
  }
  const lastTransfer = db.one(`SELECT body FROM events
    WHERE case_id = ? AND version <= ? AND kind = 'handoff_responded'
      AND json_extract(body, '$.decision') = 'accepted' ORDER BY version DESC LIMIT 1`,
  current.id, after);
  return lastTransfer ? decode(lastTransfer.body).target : current.origin;
}

function verifyReceipts(db, current, event, owner, addIssue) {
  const expected = new Set([owner]);
  if (event.kind === 'handoff_offered') {
    expected.add(event.body.target);
  }
  if (event.kind === 'handoff_responded') {
    expected.add(event.body.sender);
    expected.add(event.body.target);
  }
  const rows = db.many(`SELECT destination, kind, body, issued_at
    FROM receipts WHERE case_id = ? AND event_version = ?`, current.id, event.version);
  for (const row of rows) {
    if (!expected.delete(row.destination)) {
      addIssue(event.version, 'unexpected_receipt', { destination: row.destination });
    }
    const body = decode(row.body);
    if (body.caseId !== current.id || body.version !== event.version || body.kind !== event.kind
        || row.kind !== event.kind || row.issued_at !== event.at
        || (event.kind.startsWith('handoff_') && body.handoffId !== event.body.id)) {
      addIssue(event.version, 'receipt_inconsistent', { destination: row.destination });
    }
  }
  for (const station of expected) {
    addIssue(event.version, 'receipt_missing', { destination: station });
  }
}

export function reconcile(db, actor, id, query) {
  identifier(id, '案件编号');
  fields(query, [], ['after', 'limit']);
  const after = query.after === undefined ? 0 : integer(query.after, '起始版本', 0);
  const limit = query.limit === undefined ? 25 : integer(query.limit, '条数', 1, 100);
  return db.read(() => {
    const current = findCase(db, id);
    requireThat(current && isStationReviewer(actor, current.owner),
      'case_missing', '没有可核对的负责案件', 404);
    requireThat(after <= current.version, 'invalid_cursor', '起始版本超过案件版本');
    const end = Math.min(after + limit, current.version);
    const events = new Map(readEvents(db, id, after, limit).map(event => [event.version, event]));
    const issues = [];
    const inspected = new Map();
    const add = (version, code, details) => issues.push({ version, code, ...details });
    let owner = projectionBefore(db, current, after);
    for (let version = after + 1; version <= end; version += 1) {
      const event = events.get(version);
      if (!event) {
        add(version, 'missing_event', {});
        continue;
      }
      if (event.kind === 'handoff_responded' && event.body.decision === 'accepted') {
        owner = event.body.target;
      }
      verifyProof(db, current, event, add, inspected);
      verifyHandoff(db, current, event, add);
      verifyReceipts(db, current, event, owner, add);
    }
    if (end === current.version && owner !== current.owner) {
      add(end, 'owner_changed', {});
    }
    return {
      id,
      currentVersion: current.version,
      checked: { after, through: end, materials: inspected.size },
      issues,
      next: end < current.version ? end : null
    };
  });
}
