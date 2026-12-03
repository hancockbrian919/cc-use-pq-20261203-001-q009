import { createHash } from 'node:crypto';
import { choice, fields, identifier, idList, integer, requireThat, string } from '../policy/input.js';

export const SLOTS = ['design', 'identity', 'comparison', 'authorization', 'supplement'];
const CONTENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'text/plain'];
const MAX_BYTES = 262_144;

const requiredByLane = {
  fast: ['comparison', 'design', 'identity'],
  standard: ['design', 'identity']
};

function material(row) {
  return {
    slot: row.slot,
    revision: row.revision,
    name: row.name,
    mime: row.mime,
    by: row.by_actor,
    at: row.at,
    size: row.size,
    sha256: row.sha
  };
}

export function putMaterial(db, current, actor, at, raw) {
  fields(raw, ['slot', 'expectedRevision', 'name', 'mime', 'content']);
  const slot = choice(raw.slot, '材料用途', SLOTS);
  const expected = integer(raw.expectedRevision, '材料旧版本', 0);
  const name = string(raw.name, '材料名称', 120);
  requireThat(!/[\x00-\x1f/\\]/.test(name) && name !== '.' && name !== '..',
    'invalid_name', '材料名称不能包含路径');
  const mime = choice(raw.mime, '材料类型', CONTENT_TYPES);
  requireThat(typeof raw.content === 'string' && raw.content.length > 0
    && raw.content.length <= Math.ceil(MAX_BYTES / 3) * 4,
  'invalid_material', '材料为非空 Base64，文件上限为 256 KiB');
  const bytes = Buffer.from(raw.content, 'base64');
  requireThat(bytes.length > 0 && bytes.length <= MAX_BYTES && bytes.toString('base64') === raw.content,
    'invalid_material', '材料 Base64 表示或长度不合法');
  const prior = db.one(`SELECT revision, sha, mime, name FROM attachments
    WHERE case_id = ? AND slot = ? ORDER BY revision DESC LIMIT 1`, current.id, slot);
  requireThat((prior?.revision ?? 0) === expected, 'material_conflict', '当前材料已换版', 409);
  const sha = createHash('sha256').update(bytes).digest('hex');
  requireThat(prior?.sha !== sha || prior.mime !== mime || prior.name !== name,
    'material_unchanged', '材料内容与现行版本一致', 409);
  const next = expected + 1;
  db.run(`INSERT INTO attachments (case_id, slot, revision, by_actor, at, name, mime, bytes, sha)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, current.id, slot, next, actor.id, at, name, mime, bytes, sha);
  return material({ slot, revision: next, name, mime, by_actor: actor.id, at, size: bytes.length, sha });
}

export function manifest(db, id) {
  return db.many(`SELECT slot, revision, by_actor, at, name, mime, length(bytes) AS size, sha
    FROM attachments AS a WHERE case_id = ? AND revision = (
      SELECT max(revision) FROM attachments AS b WHERE b.case_id = a.case_id AND b.slot = a.slot
    ) ORDER BY slot`, id).map(material);
}

export function materialHistory(db, id, slot, after, limit) {
  choice(slot, '材料用途', SLOTS);
  return db.many(`SELECT slot, revision, by_actor, at, name, mime, length(bytes) AS size, sha
    FROM attachments WHERE case_id = ? AND slot = ? AND revision > ? ORDER BY revision LIMIT ?`,
  id, slot, after, limit).map(material);
}

export function materialBytes(db, id, slot, revision) {
  choice(slot, '材料用途', SLOTS);
  const row = db.one(`SELECT bytes, name, mime, sha FROM attachments
    WHERE case_id = ? AND slot = ? AND revision = ?`, id, slot, revision);
  requireThat(row, 'material_missing', '没有这个材料版本', 404);
  return { name: row.name, mime: row.mime, sha256: row.sha, content: Buffer.from(row.bytes).toString('base64') };
}

export function ensureReady(current, list) {
  const missing = requiredByLane[current.lane].filter(slot => !list.some(item => item.slot === slot));
  requireThat(missing.length === 0, 'missing_materials', '案件缺少必要材料', 409, { missing });
}

export function correctionRequest(db, current, slots, reason, at) {
  const selected = idList(slots, '待补材料', SLOTS.length);
  const currentManifest = manifest(db, current.id);
  return {
    reason: string(reason, '补正说明', 600),
    requestedAt: at,
    items: selected.map(slot => {
      choice(slot, '材料用途', SLOTS);
      return { slot, revision: currentManifest.find(item => item.slot === slot)?.revision ?? 0 };
    })
  };
}

export function verifyCorrection(db, current) {
  const list = manifest(db, current.id);
  const unchanged = current.correction.items.filter(
    target => !list.some(item => item.slot === target.slot && item.revision > target.revision)
  ).map(item => item.slot);
  requireThat(unchanged.length === 0, 'correction_incomplete', '仍有材料待补正', 409, { unchanged });
  ensureReady(current, list);
  return list;
}

export function selectForHandoff(db, current, raw) {
  const wanted = idList(raw, '移交材料', SLOTS.length);
  const list = manifest(db, current.id);
  return wanted.map(slot => {
    identifier(slot, '材料用途');
    const revision = list.find(item => item.slot === slot);
    requireThat(revision, 'material_missing', '移交清单指定的材料尚未提交', 409, { slot });
    return revision;
  });
}
