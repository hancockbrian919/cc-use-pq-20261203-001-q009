import { decode } from '../storage/database.js';
import { requireReviewer } from '../policy/authority.js';
import { choice, fields, identifier, requireThat, string } from '../policy/input.js';
import { selectForHandoff } from './materials.js';

function view(row) {
  return row && {
    id: row.id,
    caseId: row.case_id,
    sender: row.sender,
    target: row.target,
    status: row.status,
    offeredAt: row.offered_at,
    respondedAt: row.responded_at,
    packet: decode(row.packet),
    response: row.response
  };
}

export function openHandoff(db, caseId) {
  return view(db.one('SELECT * FROM handoffs WHERE case_id = ? AND status = ?', caseId, 'offered')) ?? null;
}

export function requireNoHandoff(db, current) {
  requireThat(!openHandoff(db, current.id), 'handoff_open', '有待答复的移交，案件已冻结', 409);
}

export function offer(db, current, actor, at, raw, catalog) {
  requireReviewer(actor, current.owner);
  fields(raw, ['handoffId', 'target', 'slots', 'reason']);
  requireThat(current.phase === 'review', 'wrong_phase', '只有在审案件可发起移交', 409);
  requireNoHandoff(db, current);
  const id = identifier(raw.handoffId, '移交编号');
  const target = catalog.site(identifier(raw.target, '接收工作站')).id;
  requireThat(target !== current.owner, 'same_station', '接收方需为其他工作站');
  requireThat(!db.one('SELECT id FROM handoffs WHERE case_id = ? AND id = ?', current.id, id),
    'handoff_exists', '移交编号已使用', 409);
  const packet = {
    reason: string(raw.reason, '移交原因', 600),
    materials: selectForHandoff(db, current, raw.slots),
    caseVersion: current.version,
    due: current.clock.due
  };
  db.run(`INSERT INTO handoffs (case_id, id, sender, target, offered_at, status, packet)
    VALUES (?, ?, ?, ?, ?, 'offered', ?)`,
  current.id, id, current.owner, target, at, JSON.stringify(packet));
  return { id, target, status: 'offered', ...packet };
}

export function respond(db, current, actor, at, raw) {
  fields(raw, ['handoffId', 'decision', 'reason']);
  const id = identifier(raw.handoffId, '移交编号');
  const active = openHandoff(db, current.id);
  requireThat(active?.id === id, 'handoff_stale', '当前没有这个待答复移交', 409);
  const decision = choice(raw.decision, '答复', ['accepted', 'declined', 'withdrawn']);
  requireReviewer(actor, decision === 'withdrawn' ? active.sender : active.target);
  const reason = string(raw.reason, '答复说明', 600);
  db.run(`UPDATE handoffs SET status = ?, response = ?, responded_at = ?
    WHERE case_id = ? AND id = ? AND status = 'offered'`, decision, reason, at, current.id, id);
  return { id, sender: active.sender, target: active.target, decision, reason };
}
