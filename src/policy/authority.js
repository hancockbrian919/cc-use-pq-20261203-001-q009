import { createHash, timingSafeEqual } from 'node:crypto';
import { choice, fields, identifier, requireThat, string } from './input.js';

const ROLES = ['applicant', 'reviewer', 'agent'];

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function makeAuthority(entries, catalog) {
  requireThat(Array.isArray(entries) && entries.length > 0 && entries.length <= 1000,
    'invalid_users', '操作者配置须为非空数组');
  const principals = new Map();
  const credentialFingerprints = new Set();
  for (const row of entries) {
    fields(row, ['id', 'role', 'secret'], ['station']);
    const id = identifier(row.id, '操作者编号');
    const role = choice(row.role, '操作者角色', ROLES);
    const secret = string(row.secret, '凭据', 512);
    requireThat(secret.length >= 20 && !/[:\s]/.test(secret), 'invalid_secret', '凭据至少 20 位且不能含冒号或空白');
    const station = row.station === undefined ? null : identifier(row.station, '操作者工作站');
    requireThat(role === 'applicant' ? station === null : catalog.has(station),
      'invalid_user_station', '申请人无需站点，工作人员须绑定有效站点');
    const hash = digest(secret);
    const fingerprint = hash.toString('hex');
    requireThat(!principals.has(id) && !credentialFingerprints.has(fingerprint),
      'duplicate_user', '操作者编号或凭据重复');
    principals.set(id, { actor: Object.freeze({ id, role, station }), hash });
    credentialFingerprints.add(fingerprint);
  }
  return {
    authenticate(id, secret) {
      const entry = principals.get(id);
      const candidate = digest(typeof secret === 'string' && secret.length <= 512 ? secret : '');
      if (entry && timingSafeEqual(entry.hash, candidate)) {
        return entry.actor;
      }
      requireThat(false, 'unauthenticated', '操作者凭据无效', 401);
    }
  };
}

export function isApplicant(actor, record) {
  return actor.role === 'applicant' && actor.id === record.applicant;
}

export function isStationReviewer(actor, station) {
  return actor.role === 'reviewer' && actor.station === station;
}

export function requireApplicant(actor, record) {
  requireThat(isApplicant(actor, record), 'forbidden', '仅案件申请人可办理', 403);
}

export function requireReviewer(actor, station) {
  requireThat(isStationReviewer(actor, station), 'forbidden', '仅对应工作站的审查人员可办理', 403);
}

export function requireDeliveryAgent(actor) {
  requireThat(actor.role === 'agent', 'forbidden', '仅站点签收员可处理回执队列', 403);
}

export function audience(actor, record, handoff) {
  if (isApplicant(actor, record)) {
    return 'applicant';
  }
  if (isStationReviewer(actor, record.owner)) {
    return 'owner';
  }
  if (handoff?.status === 'offered' && isStationReviewer(actor, handoff.target)) {
    return 'candidate';
  }
  return null;
}
