import { DatabaseSync } from 'node:sqlite';
import { Problem, requireThat } from '../policy/input.js';
import { schema } from './schema.js';

const SCHEMA_VERSION = 1;

export function openDatabase(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 3500; PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    db.exec('BEGIN IMMEDIATE');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    requireThat(version === 0 || version === SCHEMA_VERSION,
      'unsupported_schema', `数据库版本 ${version} 无法打开`, 500);
    if (version === 0) {
      db.exec(schema);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }

  const statements = new Map();
  const statement = sql => {
    if (!statements.has(sql)) {
      statements.set(sql, db.prepare(sql));
    }
    return statements.get(sql);
  };

  function transact(mode, work) {
    let active = false;
    try {
      db.exec(mode);
      active = true;
      const answer = work();
      db.exec('COMMIT');
      return answer;
    } catch (error) {
      if (active) {
        db.exec('ROLLBACK');
      }
      if (error.errcode === 5 || error.errcode === 517) {
        throw new Problem('database_busy', 503, '工单库繁忙，请使用原请求编号重试');
      }
      throw error;
    }
  }

  return {
    one(sql, ...params) {
      return statement(sql).get(...params);
    },
    many(sql, ...params) {
      return statement(sql).all(...params);
    },
    run(sql, ...params) {
      return statement(sql).run(...params);
    },
    write(work) {
      return transact('BEGIN IMMEDIATE', work);
    },
    read(work) {
      return transact('BEGIN', work);
    },
    close() {
      db.close();
    }
  };
}

export function encode(value) {
  return value === null ? null : JSON.stringify(value);
}

export function decode(value) {
  return value === null ? null : JSON.parse(value);
}
