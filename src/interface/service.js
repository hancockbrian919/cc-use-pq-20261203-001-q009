import { auditStation, claimReceipts, confirmReceipt, retryReceipt } from '../delivery/receipts.js';
import { fetchMaterial, history, listCases, readCase, revisions } from '../casework/queries.js';
import { reconcile } from '../casework/reconcile.js';
import { executeCommand } from '../casework/workflow.js';
import { makeAuthority } from '../policy/authority.js';
import { buildCatalog } from '../policy/calendar.js';
import { fields, identifier, isoTime } from '../policy/input.js';
import { openDatabase } from '../storage/database.js';

export function createService(config, file, now = () => new Date().toISOString()) {
  fields(config, ['stations', 'users']);
  const catalog = buildCatalog(config.stations);
  const authority = makeAuthority(config.users, catalog);
  const db = openDatabase(file);
  const at = () => isoTime(now());
  return {
    authenticate(id, secret) {
      return authority.authenticate(id, secret);
    },
    stations() {
      return catalog.list();
    },
    cases(actor, query) {
      return listCases(db, actor, at(), query);
    },
    detail(id, actor) {
      return readCase(db, id, actor, at());
    },
    command(id, actor, data) {
      return executeCommand(db, catalog, actor, id, data, at());
    },
    events(id, actor, query) {
      return history(db, id, actor, query);
    },
    reconcile(id, actor, query) {
      return reconcile(db, actor, id, query);
    },
    revisions(id, slot, actor, query) {
      return revisions(db, id, slot, actor, query);
    },
    material(id, slot, revision, actor) {
      return fetchMaterial(db, id, slot, revision, actor);
    },
    claim(actor, data) {
      return claimReceipts(db, actor, at(), data);
    },
    confirm(actor, receipt, data) {
      return confirmReceipt(db, actor, at(), identifier(receipt, '回执编号'), data);
    },
    retry(actor, receipt, data) {
      return retryReceipt(db, actor, at(), identifier(receipt, '回执编号'), data);
    },
    audit(actor, query) {
      return auditStation(db, actor, at(), query);
    },
    close() {
      db.close();
    }
  };
}
