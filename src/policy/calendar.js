import { fields, identifier, integer, isoDay, requireThat, string } from './input.js';

const DAY = 86_400_000;
const LOCAL_OFFSET = 8 * 3_600_000;

function milliseconds(day) {
  return Date.parse(`${day}T00:00:00.000Z`);
}

export function localDay(utc) {
  return new Date(Date.parse(utc) + LOCAL_OFFSET).toISOString().slice(0, 10);
}

function nextDay(day) {
  return new Date(milliseconds(day) + DAY).toISOString().slice(0, 10);
}

function weekday(day) {
  const value = new Date(milliseconds(day)).getUTCDay();
  return value >= 1 && value <= 5;
}

function exceptions(raw, label) {
  requireThat(Array.isArray(raw) && raw.length <= 400, 'invalid_calendar', `${label}应为最多 400 日的数组`);
  const days = raw.map(day => isoDay(day, label));
  requireThat(new Set(days).size === days.length, 'invalid_calendar', `${label}含重复日期`);
  return days.sort();
}

export function buildCatalog(raw) {
  requireThat(Array.isArray(raw) && raw.length > 0 && raw.length <= 100,
    'invalid_catalog', '需要 1 到 100 个工作站');
  const sites = new Map();
  for (const row of raw) {
    fields(row, ['id', 'label', 'fastDays', 'standardDays', 'closedDates', 'openDates']);
    const id = identifier(row.id, '站点');
    const fastDays = integer(row.fastDays, '快办工作日', 1, 20);
    const standardDays = integer(row.standardDays, '普通工作日', fastDays, 60);
    const closed = exceptions(row.closedDates, '休息日期');
    const open = exceptions(row.openDates, '调班日期');
    requireThat(!open.some(day => closed.includes(day)) && !sites.has(id),
      'invalid_catalog', '工作站重复或存在同日开闭冲突');
    sites.set(id, {
      id,
      label: string(row.label, '工作站名称', 80),
      fastDays,
      standardDays,
      closed: new Set(closed),
      open: new Set(open)
    });
  }
  return {
    site(id) {
      const site = sites.get(id);
      requireThat(site, 'unknown_site', '无此工作站');
      return site;
    },
    has(id) {
      return sites.has(id);
    },
    snapshot(id) {
      const { closed, open, ...site } = this.site(id);
      return { ...site, closedDates: [...closed], openDates: [...open] };
    },
    list() {
      return [...sites.keys()].sort().map(id => this.snapshot(id));
    }
  };
}

export function isWorking(day, station) {
  return station.open.has(day) || (!station.closed.has(day) && weekday(day));
}

function addDays(day, days, station) {
  let cursor = day;
  let remaining = days;
  while (remaining > 0) {
    cursor = nextDay(cursor);
    if (isWorking(cursor, station)) {
      remaining -= 1;
    }
  }
  return cursor;
}

function elapsed(from, until, station) {
  let days = 0;
  for (let day = nextDay(from); day <= until; day = nextDay(day)) {
    if (isWorking(day, station)) {
      days += 1;
    }
  }
  return days;
}

export function startClock(at, station, lane) {
  const days = lane === 'fast' ? station.fastDays : station.standardDays;
  const day = localDay(at);
  return {
    site: station.id,
    mode: 'running',
    from: day,
    remaining: days,
    due: addDays(day, days, station),
    pausedOn: null
  };
}

export function requireClock(clock, station) {
  requireThat(clock?.site === station.id, 'clock_station', '时限记录与负责工作站不一致', 409);
}

export function pauseClock(clock, at, station) {
  requireClock(clock, station);
  requireThat(clock.mode === 'running', 'clock_state', '只有计时中的案件可暂停', 409);
  const day = localDay(at);
  const used = day >= clock.due ? clock.remaining : elapsed(clock.from, day, station);
  return { ...clock, mode: 'paused', remaining: Math.max(0, clock.remaining - used), pausedOn: day };
}

export function resumeClock(clock, at, station) {
  requireClock(clock, station);
  requireThat(clock.mode === 'paused', 'clock_state', '案件时限未暂停', 409);
  const day = localDay(at);
  return {
    ...clock,
    mode: 'running',
    from: day,
    due: clock.remaining === 0 ? clock.due : addDays(day, clock.remaining, station),
    pausedOn: null
  };
}

export function clockView(clock, at) {
  if (!clock) {
    return null;
  }
  const observed = clock.pausedOn ?? localDay(at);
  return { ...clock, overdue: observed > clock.due };
}
