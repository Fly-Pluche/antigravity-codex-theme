/** Read-only, local calendar day rollups of conversation usage. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToDaemon } from 'node:timers/promises';
import { extractStepStartMs, parseGenMetadataRow, parseProto } from './protobuf.mjs';

export const CACHE_SCHEMA_VERSION = 2;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_FIELDS = ['inTok', 'cacheRead', 'cacheWrite', 'outTok'];
const MODEL_FIELDS = [...TOKEN_FIELDS, 'thinkTok', 'respTok', 'totalTok', 'effectiveTok', 'calls', 'durSec', 'errCount'];
const EFFORT_FIELDS = ['calls', 'totalTok', 'effectiveTok', 'inTok', 'cacheRead', 'outTok', 'durSec'];
const SUM_FIELDS = [...MODEL_FIELDS, 'ttftSum', 'ttftCount', 'streamSum', 'streamOutTok'];
const STEP_FIELDS = ['userTurns', 'toolCalls', 'compactions', 'errorSteps', 'modelSteps'];
const DETAIL_FIELDS = [...TOKEN_FIELDS, 'thinkTok', 'calls', 'durSec'];
const STEP_NAMES = { 14: 'userTurns', 15: 'modelSteps', 17: 'errorSteps', 23: 'compactions', 101: 'toolCalls', 132: 'toolCalls' };

const dict = () => Object.create(null);
const zeros = fields => Object.fromEntries(fields.map(field => [field, 0]));
const percent = (part, whole) => whole > 0 ? 100 * part / whole : 0;
const blankTotals = () => ({ ...zeros(SUM_FIELDS), maxCtxSeen: 0, maxCtxLimit: 0 });
const blankDay = () => ({ ...blankTotals(), ...zeros(STEP_FIELDS), byModel: dict(), byEffort: dict() });

export function formatLocalDayKey(ms) {
  const d = new Date(ms);
  return [String(d.getFullYear()).padStart(4, '0'), String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0')].join('-');
}

function addFields(target, source, fields) {
  for (const field of fields) target[field] += source[field] || 0;
}

function addTotals(target, source) {
  addFields(target, source, SUM_FIELDS);
  // Preserve the matching context limit from the call with the highest occupancy.
  const peak = percent(source.maxCtxSeen, source.maxCtxLimit);
  const current = percent(target.maxCtxSeen, target.maxCtxLimit);
  if (peak > current || (peak === current && source.maxCtxSeen > target.maxCtxSeen)) {
    target.maxCtxSeen = source.maxCtxSeen;
    target.maxCtxLimit = source.maxCtxLimit;
  }
}

function addSeries(target, key, source, fields) {
  if (!Object.hasOwn(target, key)) target[key] = zeros(fields);
  addFields(target[key], source, fields);
}

function addDay(target, day) {
  addTotals(target, day);
  addFields(target, day, STEP_FIELDS);
  for (const [key, data] of Object.entries(day.byModel)) addSeries(target.byModel, key, data, MODEL_FIELDS);
  for (const [key, data] of Object.entries(day.byEffort)) addSeries(target.byEffort, key, data, EFFORT_FIELDS);
}

function timestampAt(steps, idx, fallback) {
  if (!steps.length) return fallback;
  let low = 0;
  let high = steps.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (steps[mid][0] <= idx) low = mid + 1;
    else high = mid;
  }
  return steps[Math.max(0, low - 1)][1];
}

function stringField(proto, key) {
  const value = proto.get(key);
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8').trim() : '';
}

function foreignParentCutoff(refs, selfId, presentIds) {
  return refs.reduce((cutoff, ref) => ref.refCascadeId !== selfId && presentIds.has(ref.refCascadeId)
    ? Math.max(cutoff, ref.forkStepIdx) : cutoff, -1);
}

function firstUserTitle(db, cutoff) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'step_payload'").get()) return '';
  const rows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 AND idx > ? ORDER BY idx').iterate(cutoff);
  for (const { step_payload } of rows) {
    // User input lives in field 19. Other payload fields contain IDs, attachments and system context.
    const user = parseProto(parseProto(step_payload || []).get(19) || []);
    const text = stringField(user, 2) || stringField(parseProto(user.get(3) || []), 1);
    const line = text.split(/\r?\n/, 1)[0].trim();
    if (!line || UUID.test(line) || /^\$(?:uuid\b|[0-9a-f]{8}-)/i.test(line) ||
        /^(?:<identity\b|<context_summary\b|<system[_-]|[~/]|[a-z]:[\\/]|file:\/\/|\.{1,2}\/)/i.test(line) ||
        /[\x00-\x1f\ufffd]/.test(line)) continue;
    return [...line].slice(0, 80).join('');
  }
  return '';
}

function readRollup(db, sig, mtimeMs, selfId, presentIds) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const trajectoryType = tables.has('trajectory_meta')
    ? db.prepare('SELECT trajectory_type FROM trajectory_meta LIMIT 1').get()?.trajectory_type ?? 4 : 4;
  const metadata = tables.has('trajectory_metadata_blob')
    ? db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get()?.data : null;
  const proto = parseProto(metadata || []);
  const ts = parseProto(proto.get(2) || []);
  const createdMs = ts.get(1) > 0 ? ts.get(1) * 1000 + Math.floor((ts.get(2) || 0) / 1e6) : mtimeMs;
  const parentRefs = [];
  if (tables.has('parent_references')) {
    for (const { data } of db.prepare('SELECT data FROM parent_references ORDER BY rowid').iterate()) {
      const ref = parseProto(data || []);
      const refCascadeId = stringField(ref, 6).toLowerCase();
      // Protobuf omits scalar zero, which is a valid fork at the first step.
      const forkStepIdx = ref.get(2) ?? 0;
      if (UUID.test(refCascadeId) && Number.isSafeInteger(forkStepIdx) && forkStepIdx >= 0)
        parentRefs.push({ refCascadeId, forkStepIdx });
    }
  }
  const dedupCutoffStepIdx = foreignParentCutoff(parentRefs, selfId, presentIds);
  const rootCascadeId = stringField(proto, 6).toLowerCase();
  const fallbackTitle = trajectoryType === 4 && (!rootCascadeId || rootCascadeId === selfId)
    ? firstUserTitle(db, dedupCutoffStepIdx) : '';
  const identity = { sig, trajectoryType, createdMs, projectId: stringField(proto, 18),
    parentCascadeId: stringField(proto, 5).toLowerCase(), rootCascadeId, subagentKind: proto.get(17) || 0,
    parentRefs, dedupCutoffStepIdx, fallbackTitle };
  const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').iterate();
  const first = rows.next();
  if (first.done) return { ...identity, empty: true, lastActiveMs: createdMs };
  const totals = blankTotals();
  const daily = dict();
  const byModel = dict();
  const byEffort = dict();
  const counts = zeros(STEP_FIELDS);
  let lastActiveMs = 0;
  const stepTimes = [];
  for (const row of db.prepare('SELECT idx, metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL AND idx > ? ORDER BY idx ASC').iterate(dedupCutoffStepIdx)) {
    const ms = extractStepStartMs(row.metadata);
    if (ms > 0) stepTimes.push([row.idx, ms]);
  }
  for (const row of db.prepare('SELECT step_type, COUNT(*) AS cnt FROM steps WHERE step_type IN (14, 15, 17, 23, 101, 132) AND idx > ? GROUP BY step_type').all(dedupCutoffStepIdx)) {
    counts[STEP_NAMES[row.step_type]] += row.cnt;
  }
  function dayAt(ms) {
    lastActiveMs = Math.max(lastActiveMs, ms);
    const day = daily[formatLocalDayKey(ms)] ??= blankDay();
    day.lastActiveMs = Math.max(day.lastActiveMs || 0, ms);
    return day;
  }
  for (let item = first; !item.done; item = rows.next()) {
    const p = parseGenMetadataRow(item.value);
    if (p.maxStepIdx >= 0 && p.maxStepIdx <= dedupCutoffStepIdx) continue;
    if (!p.ctx && !p.outTok && !p.totDur) continue;
    const day = dayAt(timestampAt(stepTimes, p.maxStepIdx, createdMs));
    const model = p.modelName || 'Unknown';
    const tag = model.match(/\((Extra High|XHigh|High|Medium|Low|Minimal)\)\s*$/i)?.[1]?.toLowerCase();
    const effort = tag === 'extra high' ? 'xhigh' : tag || 'standard';
    const data = { ...p, calls: 1, totalTok: p.ctx + p.outTok, effectiveTok: p.inTok + p.cacheWrite + p.outTok,
      durSec: p.totDur, errCount: Number(Boolean(p.errMsg || p.errCode)), ttftSum: p.ttft, ttftCount: Number(p.ttft > 0),
      streamSum: p.stream, streamOutTok: p.stream > 0 ? p.outTok : 0, maxCtxSeen: p.ctx, maxCtxLimit: p.maxCtx };
    addTotals(totals, data);
    addTotals(day, data);
    for (const group of [byModel, day.byModel]) addSeries(group, model, data, MODEL_FIELDS);
    for (const group of [byEffort, day.byEffort]) addSeries(group, effort, data, EFFORT_FIELDS);
  }
  // Attribute activity to the step's own date even in chats spanning several windows.
  for (const [, ms] of stepTimes) dayAt(ms).modelSteps++;
  for (const row of db.prepare('SELECT idx, step_type, metadata FROM steps WHERE step_type IN (14, 17, 23, 101, 132) AND idx > ?').iterate(dedupCutoffStepIdx)) {
    const ms = extractStepStartMs(row.metadata) || timestampAt(stepTimes, row.idx, createdMs);
    dayAt(ms)[STEP_NAMES[row.step_type]]++;
  }
  return { ...identity, lastActiveMs: lastActiveMs || createdMs, ...counts, totals, byModel, byEffort, daily };
}

function calendarWindow(nowMs, days, offsetDays) {
  const end = new Date(nowMs);
  end.setHours(12, 0, 0, 0);
  end.setDate(end.getDate() - offsetDays - days + 1);
  const dayKeys = [];
  for (let i = 0; i < days; i++) {
    dayKeys.push(formatLocalDayKey(end));
    end.setDate(end.getDate() + 1);
  }
  return { days, offsetDays, startDay: dayKeys[0], endDay: dayKeys.at(-1), dayKeys };
}

function derived(t) {
  return { cacheHitRate: percent(t.cacheRead, t.inTok + t.cacheWrite + t.cacheRead),
    avgTps: t.streamSum ? t.streamOutTok / t.streamSum : 0,
    avgTtftSec: t.ttftCount ? t.ttftSum / t.ttftCount : 0,
    peakCtxPct: percent(t.maxCtxSeen, t.maxCtxLimit), peakCtxTokens: t.maxCtxSeen, peakCtxLimit: t.maxCtxLimit };
}

function historyBreakdown(day, projectId, breakdown, metric) {
  if (breakdown === 'project') return [[projectId || 'Unknown', day[metric]]];
  if (breakdown === 'tokenType') {
    // Calls and time belong to the whole request. They cannot be split by token type.
    if (metric === 'calls' || metric === 'durSec') return [[metric, day[metric]]];
    return TOKEN_FIELDS.filter(k => metric !== 'effectiveTok' || k !== 'cacheRead').map(k => [k, day[k]]);
  }
  return Object.entries(breakdown === 'effort' ? day.byEffort : day.byModel).map(([key, data]) => [key, data[metric]]);
}

// Type-4 forks own their post-fork activity. Only internal snapshots follow a fork reference.
function topLevelOwner(id, entries) {
  const visited = new Set();
  while (!visited.has(id)) {
    visited.add(id);
    const entry = entries.get(id);
    if (!entry) return null;
    const root = entry.rootCascadeId;
    if (root && root !== id && entries.has(root)) {
      id = root;
    } else if (entry.trajectoryType === 22) {
      const parent = entry.parentRefs?.findLast(ref => ref.refCascadeId !== id && entries.has(ref.refCascadeId));
      if (!parent) return null;
      id = parent.refCascadeId;
    } else {
      return (!entry.trajectoryType || entry.trajectoryType === 4) && (!root || root === id) ? id : null;
    }
  }
  return null;
}

function hasActivity(day) {
  return day.calls > 0 || STEP_FIELDS.some(field => day[field] > 0);
}

function summarize(entries, opts, sqliteAvailable, scanStats) {
  const nowMs = Number.isFinite(opts.nowMs) && !Number.isNaN(new Date(opts.nowMs).getTime()) ? opts.nowMs : Date.now();
  const days = [7, 30, 90].includes(opts.days) ? opts.days : 7;
  const offsetDays = Number.isSafeInteger(opts.offsetDays) && opts.offsetDays >= 0 ? Math.min(opts.offsetDays, 700000) : 0;
  const window = calendarWindow(nowMs, days, offsetDays);
  const previous = calendarWindow(nowMs, days, offsetDays + days);
  const metric = ['effectiveTok', 'calls', 'durSec'].includes(opts.metric) ? opts.metric : 'totalTok';
  const selected = window.dayKeys.includes(opts.selectedDay) ? opts.selectedDay : null;
  const totals = blankDay();
  const prev = blankTotals();
  const buckets = new Map(window.dayKeys.map(date => [date, { date, total: 0, breakdown: dict(),
    detail: { ...zeros(DETAIL_FIELDS), chats: 0 } }]));
  const seriesTotals = dict();
  const byId = new Map(entries);
  const chats = new Map();
  const activeOwners = new Set();
  const dailyOwners = new Map(window.dayKeys.map(date => [date, new Set()]));
  let activeSubagents = 0;
  let chatDenominator = 0;
  for (const [id, entry] of entries) {
    if (entry.empty) continue;
    const ownerId = topLevelOwner(id, byId);
    const owner = byId.get(ownerId);
    const isSubagent = entry.trajectoryType !== 22 && ownerId && ownerId !== id;
    const scoped = blankDay();
    let lastActiveMs = 0;
    let active = false;
    for (const [date, day] of Object.entries(entry.daily)) {
      const bucket = buckets.get(date);
      if (bucket) {
        addTotals(totals, day);
        addFields(totals, day, STEP_FIELDS);
        if (hasActivity(day) && (entry.trajectoryType !== 22 || entry.totals.calls)) {
          active = true;
          if (ownerId) dailyOwners.get(date).add(ownerId);
        }
        bucket.total += day[metric];
        addFields(bucket.detail, day, DETAIL_FIELDS);
        for (const [key, value] of historyBreakdown(day, entry.projectId || owner?.projectId, opts.breakdown, metric)) {
          if (!value) continue;
          bucket.breakdown[key] = (bucket.breakdown[key] || 0) + value;
          seriesTotals[key] = (seriesTotals[key] || 0) + value;
        }
      } else if (date >= previous.startDay && date <= previous.endDay) addTotals(prev, day);
      if (selected ? selected === date : (opts.chatScope === 'all' || bucket)) {
        addDay(scoped, day);
        lastActiveMs = Math.max(lastActiveMs, day.lastActiveMs || entry.lastActiveMs);
      }
    }
    if (active && ownerId) {
      activeOwners.add(ownerId);
      if (isSubagent) activeSubagents++;
    }
    chatDenominator += scoped[metric];
    if (!owner || !hasActivity(scoped) || (entry.trajectoryType === 22 && !entry.totals.calls)) continue;
    let chat = chats.get(ownerId);
    if (!chat) {
      chat = { id: ownerId, projectId: owner.projectId, fallbackTitle: owner.fallbackTitle || '',
        createdMs: owner.createdMs, lastActiveMs: 0, subagentCount: 0, subagentTok: 0, ...blankDay() };
      chats.set(ownerId, chat);
    }
    addDay(chat, scoped);
    chat.lastActiveMs = Math.max(chat.lastActiveMs, lastActiveMs);
    if (isSubagent) {
      chat.subagentCount++;
      chat.subagentTok += scoped.totalTok;
    }
  }
  for (const [date, owners] of dailyOwners) buckets.get(date).detail.chats = owners.size;
  const grandTotal = totals[metric];
  const ranked = Object.entries(seriesTotals).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (ranked.length > 8) {
    // A project or model can literally be called Other. Merge it into the tail bucket too.
    const i = ranked.findIndex(([key]) => key === 'Other');
    const existingOther = i >= 0 ? ranked.splice(i, 1) : [];
    const tail = ranked.splice(7).concat(existingOther);
    ranked.push(['Other', tail.reduce((sum, [, value]) => sum + value, 0)]);
    for (const day of buckets.values()) {
      let other = 0;
      for (const [key] of tail) {
        other += day.breakdown[key] || 0;
        delete day.breakdown[key];
      }
      if (other) day.breakdown.Other = other;
    }
  }
  const series = ranked.map(([key, total]) => ({ key, label: key, total, share: percent(total, grandTotal) }));
  const topChats = [...chats.values()].sort((a, b) => b[metric] - a[metric] || b.lastActiveMs - a.lastActiveMs || a.id.localeCompare(b.id))
    .slice(0, 50).map(chat => ({ ...chat, ...derived(chat), sharePct: percent(chat[metric], chatDenominator) }));
  const kpis = { ...Object.fromEntries([...MODEL_FIELDS, ...STEP_FIELDS].map(k => [k, totals[k]])), ...derived(totals),
    activeChats: activeOwners.size, activeSubagents, prevPeriodTotalTok: prev.totalTok, prevPeriodEffectiveTok: prev.effectiveTok, prevPeriodCalls: prev.calls,
    prevPeriodDurSec: prev.durSec };
  return { ok: true, sqliteAvailable, generatedAtMs: nowMs, scanStats, window, kpis,
    history: { days: [...buckets.values()], series, grandTotal }, topChats };
}

export function createUsageAnalyticsReader({ getDatabaseSync, cacheFile = null }) {
  let entries;
  let cacheTimezone;
  let dirty = false;
  let queue = Promise.resolve();
  function load() {
    const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (entries && cacheTimezone === localTimezone) return;
    cacheTimezone = localTimezone;
    entries = new Map();
    if (!cacheFile) return;
    try {
      const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (data.version === CACHE_SCHEMA_VERSION && data.timezone === cacheTimezone) {
        for (const [file, item] of Object.entries(data.entries)) {
          if (item?.sig && (item.empty || item.daily && item.totals)) entries.set(file, item);
        }
      }
    } catch { /* A missing or incomplete cache is rebuilt from the databases. */ }
  }
  function save() {
    if (!dirty || !cacheFile) return;
    const temp = cacheFile + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: CACHE_SCHEMA_VERSION, timezone: cacheTimezone,
        entries: Object.fromEntries(entries) }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, cacheFile);
      dirty = false;
    } catch {
      try { fs.unlinkSync(temp); } catch {}
    }
  }
  async function query(dir, opts) {
    const start = Date.now();
    const stats = { totalDbs: 0, parsedDbs: 0, cachedDbs: 0, scanMs: 0 };
    const DatabaseSync = getDatabaseSync?.();
    const result = [];
    if (DatabaseSync && dir) {
      load();
      const directory = path.resolve(dir);
      let files;
      try { files = fs.readdirSync(directory, { withFileTypes: true }); }
      catch (err) {
        if (err.code !== 'ENOENT') throw err;
        files = [];
      }
      const present = new Set();
      const databases = files.filter(file => file.isFile() && file.name.endsWith('.db') && UUID.test(file.name.slice(0, -3)));
      const presentIds = new Set(databases.map(file => file.name.slice(0, -3).toLowerCase()));
      for (const file of databases) {
        const id = file.name.slice(0, -3).toLowerCase();
        const filename = path.join(directory, file.name);
        present.add(filename);
        stats.totalDbs++;
        try {
          const st = fs.statSync(filename);
          const wal = fs.statSync(filename + '-wal', { throwIfNoEntry: false });
          const sig = st.mtimeMs + ':' + st.size + '|' + (wal?.mtimeMs || 0) + ':' + (wal?.size || 0);
          let entry = entries.get(filename);
          if (entry?.sig === sig && entry.dedupCutoffStepIdx === foreignParentCutoff(entry.parentRefs, id, presentIds)) stats.cachedDbs++;
          else {
            const db = new DatabaseSync(filename, { readOnly: true, timeout: 150 });
            try {
              db.exec('BEGIN');
              entry = readRollup(db, sig, st.mtimeMs, id, presentIds);
            } finally { db.close(); }
            entries.set(filename, entry);
            dirty = true;
            stats.parsedDbs++;
            await yieldToDaemon();
          }
          result.push([id, entry]);
        } catch { /* A locked or incomplete database can be retried on the next request. */ }
      }
      for (const filename of entries.keys()) {
        if (path.dirname(filename) === directory && !present.has(filename)) {
          entries.delete(filename);
          dirty = true;
        }
      }
      save();
    }
    stats.scanMs = Date.now() - start;
    return summarize(result, opts, Boolean(DatabaseSync), stats);
  }
  return {
    getUsageAnalytics(dir, opts = {}) {
      const pending = queue.then(() => query(dir, opts || {}));
      queue = pending.catch(() => {});
      return pending;
    }
  };
}
