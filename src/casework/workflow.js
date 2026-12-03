import { createHash } from 'node:crypto';
import { audience, requireApplicant, requireReviewer } from '../policy/authority.js';
import { localDay, pauseClock, resumeClock, startClock } from '../policy/calendar.js';
import { canonical, choice, fields, identifier, integer, isoTime, requireThat, string } from '../policy/input.js';
import { appendEvent, findCase, insertCase, updateCase } from '../storage/cases.js';
import { decode } from '../storage/database.js';
import { issueReceipts } from '../delivery/receipts.js';
import { openHandoff, offer, requireNoHandoff, respond } from './handoffs.js';
import { correctionRequest, ensureReady, manifest, putMaterial, verifyCorrection } from './materials.js';

function onlyPhase(current, ...phases) {
  requireThat(phases.includes(current.phase), 'wrong_phase', '案件当前阶段不允许此操作', 409);
}

function submit(context, raw) {
  const { db, id, at, actor, catalog } = context;
  requireThat(actor.role === 'applicant', 'forbidden', '仅申请人可提交案件', 403);
  fields(raw, ['station', 'title', 'lane']);
  requireThat(!findCase(db, id), 'case_exists', '案件编号已存在', 409);
  const station = catalog.site(identifier(raw.station, '工作站')).id;
  const title = string(raw.title, '案件名称', 180);
  const lane = choice(raw.lane, '办理通道', ['fast', 'standard']);
  const record = {
    id,
    applicant: actor.id,
    origin: station,
    owner: station,
    title,
    lane,
    phase: 'submitted',
    version: 1,
    startedAt: at,
    updatedAt: at,
    clock: null,
    correction: null,
    resolution: null
  };
  insertCase(db, record);
  return { record, event: 'submitted', fact: { station, lane } };
}

function recordMaterial(context, raw) {
  const { current, actor, db, at } = context;
  requireApplicant(actor, current);
  onlyPhase(current, 'submitted', 'correction');
  const item = putMaterial(db, current, actor, at, raw);
  return { event: 'material_recorded', fact: { item } };
}

function admit(context, raw) {
  const { current, db, actor, at, catalog } = context;
  requireReviewer(actor, current.owner);
  onlyPhase(current, 'submitted');
  fields(raw, []);
  const list = manifest(db, current.id);
  ensureReady(current, list);
  const clock = startClock(at, catalog.site(current.owner), current.lane);
  return {
    patch: { phase: 'review', clock },
    event: 'admitted',
    fact: { proof: list, due: clock.due }
  };
}

function requestCorrection(context, raw) {
  const { current, db, actor, at, catalog } = context;
  requireReviewer(actor, current.owner);
  onlyPhase(current, 'review');
  requireNoHandoff(db, current);
  fields(raw, ['slots', 'reason']);
  const correction = correctionRequest(db, current, raw.slots, raw.reason, at);
  const clock = pauseClock(current.clock, at, catalog.site(current.clock.site));
  return {
    patch: { phase: 'correction', correction, clock },
    event: 'correction_requested',
    fact: { correction, remaining: clock.remaining }
  };
}

function returnCorrection(context, raw) {
  const { current, db, actor, at, catalog } = context;
  requireApplicant(actor, current);
  onlyPhase(current, 'correction');
  fields(raw, []);
  const proof = verifyCorrection(db, current);
  const clock = resumeClock(current.clock, at, catalog.site(current.clock.site));
  return {
    patch: { phase: 'review', correction: null, clock },
    event: 'correction_returned',
    fact: { proof, due: clock.due }
  };
}

function proposeHandoff(context, raw) {
  const { current, db, actor, at, catalog } = context;
  return { event: 'handoff_offered', fact: offer(db, current, actor, at, raw, catalog) };
}

function answerHandoff(context, raw) {
  const { current, db, actor, at } = context;
  onlyPhase(current, 'review');
  const fact = respond(db, current, actor, at, raw);
  return {
    patch: fact.decision === 'accepted' ? { owner: fact.target } : {},
    event: 'handoff_responded',
    fact
  };
}

function resolveCase(context, raw) {
  const { current, db, actor, at } = context;
  requireReviewer(actor, current.owner);
  onlyPhase(current, 'review');
  requireNoHandoff(db, current);
  fields(raw, ['outcome', 'summary', 'reference']);
  const list = manifest(db, current.id);
  ensureReady(current, list);
  const resolution = {
    outcome: choice(raw.outcome, '办理结果', ['completed', 'referred', 'withdrawn']),
    summary: string(raw.summary, '结案摘要', 1000),
    reference: identifier(raw.reference, '归档编号'),
    station: current.owner,
    resolvedAt: at,
    proof: list.map(({ slot, revision, sha256 }) => ({ slot, revision, sha256 }))
  };
  return {
    patch: { phase: 'closed', resolution },
    event: 'resolved',
    fact: { resolution, overdue: localDay(at) > current.clock.due }
  };
}

const transitions = new Map([
  ['recordMaterial', recordMaterial],
  ['admit', admit],
  ['requestCorrection', requestCorrection],
  ['returnCorrection', returnCorrection],
  ['proposeHandoff', proposeHandoff],
  ['answerHandoff', answerHandoff],
  ['resolve', resolveCase]
]);

function apply(db, catalog, actor, at, id, action, previousVersion, data) {
  const context = { db, catalog, actor, at, id };
  if (action === 'submit') {
    requireThat(previousVersion === 0, 'version_conflict', '新案件起始版本为 0', 409);
    return submit(context, data);
  }
  const transition = transitions.get(action);
  requireThat(transition, 'unknown_action', '不支持此办理动作');
  const current = findCase(db, id);
  const allowed = current && audience(actor, current, openHandoff(db, current.id));
  requireThat(allowed, 'case_missing', '未找到可办理的案件', 404);
  requireThat(allowed !== 'candidate' || action === 'answerHandoff',
    'forbidden', '待接收方仅可答复移交', 403);
  requireThat(current.version === previousVersion, 'version_conflict',
    '案件版本已变化，请重新读取', 409, { currentVersion: current.version });
  requireThat(at >= current.updatedAt, 'time_conflict', '办理时间早于案件最新变更', 409);
  const { patch, event, fact } = transition({ ...context, current }, data);
  const record = {
    ...current,
    ...patch,
    version: current.version + 1,
    updatedAt: at
  };
  updateCase(db, current, record);
  return { record, event, fact };
}

export function executeCommand(db, catalog, actor, id, raw, at) {
  identifier(id, '案件编号');
  isoTime(at);
  fields(raw, ['requestId', 'version', 'action', 'data']);
  const requestId = identifier(raw.requestId, '请求编号');
  const version = integer(raw.version, '案件旧版本', 0);
  const action = identifier(raw.action, '办理动作');
  const digest = createHash('sha256').update(canonical({ id, action, version, data: raw.data })).digest('hex');
  return db.write(() => {
    const prior = db.one('SELECT digest, response FROM commands WHERE actor = ? AND request_id = ?', actor.id, requestId);
    if (prior) {
      requireThat(prior.digest === digest, 'request_conflict', '请求编号已用于不同办理内容', 409);
      return { ...decode(prior.response), replayed: true };
    }
    const { record, event, fact } = apply(db, catalog, actor, at, id, action, version, raw.data);
    appendEvent(db, record, actor, event, fact);
    issueReceipts(db, record, event, fact);
    const response = { id, version: record.version, phase: record.phase, event, at };
    db.run('INSERT INTO commands (actor, request_id, digest, response) VALUES (?, ?, ?, ?)',
      actor.id, requestId, digest, JSON.stringify(response));
    return { ...response, replayed: false };
  });
}
