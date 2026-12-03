import { createServer } from 'node:http';
import { Problem, fields, requireThat } from '../policy/input.js';

const MAX_BODY = 368_640;

function send(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  response.end(body);
}

async function parseBody(request) {
  const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  requireThat(contentType === 'application/json', 'unsupported_media', '请求需要 application/json', 415);
  requireThat(!(Number(request.headers['content-length']) > MAX_BODY),
    'body_too_large', '请求正文超过允许长度', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    requireThat(size <= MAX_BODY, 'body_too_large', '请求正文超过允许长度', 413);
    chunks.push(chunk);
  }
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    return JSON.parse(raw);
  } catch {
    throw new Problem('invalid_json', 400, '请求正文需要 UTF-8 JSON');
  }
}

function queryOf(url) {
  const raw = Object.create(null);
  for (const [name, value] of url.searchParams) {
    requireThat(!Object.hasOwn(raw, name), 'duplicate_query', '查询参数不能重复');
    if (name === 'limit' || (name === 'after' && url.pathname !== '/v1/cases')) {
      raw[name] = /^\d+$/.test(value) ? Number(value) : NaN;
    } else {
      raw[name] = value;
    }
  }
  return raw;
}

function actorFrom(request, api) {
  const header = request.headers.authorization;
  const parts = typeof header === 'string' && header.match(/^Bearer ([a-zA-Z0-9][a-zA-Z0-9_-]{0,63}):([^\s:]+)$/i);
  requireThat(parts, 'unauthenticated', '需要操作者凭据', 401);
  return api.authenticate(parts[1], parts[2]);
}

function pathOf(target) {
  requireThat(typeof target === 'string' && target.startsWith('/') && !target.startsWith('//')
    && !target.includes('#') && !target.includes('\\'),
  'invalid_path', '无效的请求路径');
  const pathname = target.split('?')[0];
  requireThat(pathname.split('/').slice(1).every(segment => /^[a-zA-Z0-9_-]+$/.test(segment)),
    'invalid_path', '路径应由有效编号和路由组成');
  return new URL(target, 'http://localhost');
}

async function route(api, request) {
  const url = pathOf(request.url);
  const query = queryOf(url);
  const [, version, area, id, action, item, revision, end] = url.pathname.split('/');
  const method = request.method;
  requireThat(version === 'v1' && !end, 'unknown_route', '路径不存在', 404);
  const actor = actorFrom(request, api);

  if (area === 'stations' && !id && method === 'GET') {
    fields(query, []);
    return api.stations();
  }
  if (area === 'cases') {
    if (!id && method === 'GET') {
      return api.cases(actor, query);
    }
    if (id && !action && method === 'GET') {
      fields(query, []);
      return api.detail(id, actor);
    }
    if (id && action === 'commands' && !item && method === 'POST') {
      fields(query, []);
      return api.command(id, actor, await parseBody(request));
    }
    if (id && action === 'events' && !item && method === 'GET') {
      return api.events(id, actor, query);
    }
    if (id && action === 'reconciliation' && !item && method === 'GET') {
      return api.reconcile(id, actor, query);
    }
    if (id && action === 'materials' && item && method === 'GET') {
      if (revision === undefined) {
        return api.revisions(id, item, actor, query);
      }
      fields(query, []);
      const number = /^\d+$/.test(revision) ? Number(revision) : NaN;
      return api.material(id, item, number, actor);
    }
  }
  if (area === 'receipts') {
    if (!id && method === 'GET') {
      return api.audit(actor, query);
    }
    if (id === 'claim' && !action && method === 'POST') {
      fields(query, []);
      return api.claim(actor, await parseBody(request));
    }
    if (id && !item && method === 'POST' && ['confirm', 'retry'].includes(action)) {
      fields(query, []);
      const data = await parseBody(request);
      return action === 'confirm' ? api.confirm(actor, id, data) : api.retry(actor, id, data);
    }
  }
  throw new Problem('unknown_route', 404, '路径不存在');
}

export function createHttp(api, log = error => console.error(error)) {
  const server = createServer(async (request, response) => {
    try {
      const data = await route(api, request);
      send(response, 200, { data });
    } catch (error) {
      request.resume();
      const known = error instanceof Problem;
      if (!known) {
        log(error);
      }
      const status = known ? error.status : 500;
      if (status === 401) {
        response.setHeader('www-authenticate', 'Bearer');
      }
      if (status === 503) {
        response.setHeader('retry-after', '2');
      }
      const body = known
        ? { code: error.code, message: error.message, details: error.details }
        : { code: 'internal_problem', message: '服务端未能完成操作' };
      send(response, status, { error: body });
    }
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 8_000;
  return server;
}
