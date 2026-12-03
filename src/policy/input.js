export class Problem extends Error {
  constructor(code, status, message, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function requireThat(condition, code, message, status = 400, details) {
  if (!condition) {
    throw new Problem(code, status, message, details);
  }
}

export function fields(raw, required, optional = []) {
  requireThat(raw !== null && typeof raw === 'object' && !Array.isArray(raw),
    'invalid_object', '输入应为对象');
  for (const key of required) {
    requireThat(Object.hasOwn(raw, key), 'missing_field', `缺少字段 ${key}`);
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(raw)) {
    requireThat(allowed.has(key), 'unknown_field', `未知字段 ${key}`);
  }
  return raw;
}

export function identifier(raw, name = 'id') {
  requireThat(typeof raw === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(raw),
    'invalid_id', `${name} 应为 1 到 64 个字母、数字、下划线或连字符`);
  return raw;
}

export function string(raw, name, limit = 200) {
  requireThat(typeof raw === 'string' && raw.trim().length > 0 && raw.trim().length <= limit,
    'invalid_text', `${name} 不能为空，且最多 ${limit} 字`);
  return raw.trim();
}

export function integer(raw, name, min, max = Number.MAX_SAFE_INTEGER) {
  requireThat(Number.isSafeInteger(raw) && raw >= min && raw <= max,
    'invalid_integer', `${name} 超出整数范围`);
  return raw;
}

export function choice(raw, name, allowed) {
  requireThat(allowed.includes(raw), 'invalid_choice', `${name} 必须为 ${allowed.join('、')} 之一`);
  return raw;
}

export function isoDay(raw, name = '日期') {
  requireThat(typeof raw === 'string' && /^[2-9]\d{3}-\d{2}-\d{2}$/.test(raw),
    'invalid_day', `${name} 应为 YYYY-MM-DD`);
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  requireThat(Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw,
    'invalid_day', `${name} 不是有效日期`);
  return raw;
}

export function isoTime(raw, name = '办理时间') {
  requireThat(typeof raw === 'string' && /^[2-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw),
    'invalid_time', `${name} 应为带三位毫秒的 UTC 时间`);
  const parsed = new Date(raw);
  requireThat(Number.isFinite(parsed.getTime()) && parsed.toISOString() === raw,
    'invalid_time', `${name} 不是有效时间`);
  return raw;
}

export function canonical(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function idList(raw, name, max, allowEmpty = false) {
  requireThat(Array.isArray(raw) && raw.length <= max && (allowEmpty || raw.length > 0),
    'invalid_list', `${name} 数量超出范围`);
  const ids = raw.map(value => identifier(value, name));
  requireThat(new Set(ids).size === ids.length, 'duplicate_id', `${name} 含重复编号`);
  return ids.sort();
}
