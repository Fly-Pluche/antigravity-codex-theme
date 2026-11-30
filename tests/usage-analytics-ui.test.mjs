import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const runtime = name => fs.readFileSync(new URL('../core/runtime/' + name, import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const chatId = '035704af-8d85-426c-a929-e5d85fe893e3';
const day = '2026-11-29';

class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.attrs = new Map();
    this.listeners = [];
    this.className = this.id = this.innerHTML = this.textContent = '';
    this.style = { removeProperty() {}, setProperty() {} };
    this.dataset = {};
    this.classList = { contains: k => this.className.split(' ').includes(k), toggle() {}, add() {}, remove() {} };
  }
  getBoundingClientRect() { return { left: 20, top: 20, right: 100, bottom: 100, width: 80, height: 80 }; }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1); }
  get nextElementSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1]; }
  get isConnected() { return this.tagName === 'DOCUMENT' || Boolean(this.parentNode?.isConnected); }
  contains(el) { return el === this || this.children.some(c => c.contains(el)); }
  appendChild(el) { return this.insertBefore(el, null); }
  append(...els) { for (const el of els) this.appendChild(el); }
  insertBefore(el, ref) {
    el.remove();
    this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, el);
    el.parentNode = el.parentElement = this;
    return el;
  }
  remove() {
    if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = this.parentElement = null;
  }
  setAttribute(k,v) {
    this.attrs.set(k,String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'id') this.id = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_,c) => c.toUpperCase())] = String(v);
  }
  getAttribute(k) { return k === 'id' ? this.id : this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  hasAttribute(k) { return this.attrs.has(k); }
  matches(sel) {
    return sel.split(',').some(s => {
      s = s.trim();
      if (s === '*' || s === 'body *') return true;
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('.')) return s.slice(1).split('.').every(k => this.classList.contains(k));
      const m = s.match(/^([a-z]+)?\[([\w-]+)(?:(\^?=)["']?([^"'\]]+)["']?)?\]$/i);
      if (m) {
        if (m[1] && !this.matches(m[1])) return false;
        const v = this.getAttribute(m[2]);
        return v != null && (!m[3] || (m[3] === '^=' ? v.startsWith(m[4]) : v === m[4]));
      }
      return this.tagName.toLowerCase() === s;
    });
  }
  closest(sel) { return this.matches(sel) ? this : this.parentNode?.closest(sel); }
  querySelectorAll(sel) {
    return this.children.flatMap(c => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]);
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn, opts) { this.listeners.push({ type, fn, capture: opts === true || !!opts?.capture }); }
  removeEventListener(type, fn) { this.listeners = this.listeners.filter(l => l.type !== type || l.fn !== fn); }
  click() { this.dispatch('click'); }
  dispatchEvent(event) { this.dispatch(event.type); }
  dispatch(type) {
    let stopped = false;
    const ev = { target: this, type, preventDefault(){}, stopPropagation() { stopped = true; } };
    const ancestors = [];
    for (let el = this; el; el = el.parentNode) ancestors.push(el);
    for (const capture of [true, false]) {
      for (const el of capture ? [...ancestors].reverse() : ancestors) {
        for (const l of [...el.listeners]) if (l.type === type && l.capture === capture) l.fn(ev);
        if (stopped) return;
      }
    }
  }
}

function harness({ enabled = true, zh = false } = {}) {
  const document = new Element('document');
  function add(parent, tag, attrs = {}) {
    const el = new Element(tag);
    Object.entries(attrs).forEach(([k,v]) => el.setAttribute(k,v));
    return parent.appendChild(el);
  }
  document.documentElement = add(document,'html');
  document.body = add(document.documentElement, 'body');
  document.createElement = tag => new Element(tag);
  document.getElementById = id => document.querySelector('#' + id);
  const toolbar = add(document.body,'div');
  const settingsButton = add(toolbar,'button',{'data-testid':'settings-button'});
  const dialog = add(document.body,'div',{ class:'settings-modal-container', role:'dialog' });
  const split = add(dialog,'div',{class:'relative flex w-full h-full'});
  const sidebar = add(split,'div',{'data-testid':'settings-sidebar'});
  const list = add(add(sidebar,'div'),'div');
  const native = add(list,'button',{'data-testid':'settings-nav-item-General'});
  add(split,'div');
  const timers = new Map(), observers = new Set(), requests = [], routes = [];
  let timerSeq = 0;
  const storage = new Map();
  const state = {trajectorySummaries:{summaries:{[chatId]:{ summary:'Plan the migration', title:'Plan the migration', projectId:'proj' }}},
    sidebarProjects:{projects:[{id:'proj', name:'Moonshot'}]}};
  const store = {getState:() => state, subscribe() {}, dispatch() {}};
  const router = {routesByPath:{}, navigate: options => routes.push(options)};
  const quota = { retrieveUserQuotaSummary: async () => ({response:{groups:[{
    displayName:'Gemini Models', description:'Models within this group: Gemini Neon',
    buckets:[{bucketId:'pool-5h',window:'5h', remaining:{case:'remainingFraction',value:0.42},resetTime:{seconds:2000000000}}]
  }]}}) };
  const fiber = {memoizedProps:{value:{store,core:{cloudCodeService:quota}}}, return:{memoizedProps:{value:router}}};
  for (const el of [document.body, toolbar, settingsButton, sidebar, native]) el.__reactFiber$fixture = fiber;
  const modules = { usageAnalytics:enabled, i18n:zh, quota:true, quotaSidebar:true };
  const allocateTimer = (fn,ms) => { timers.set(++timerSeq,{fn,ms}); return timerSeq; };
  const windowEvents = new Element('window');
  const sandbox = {
    console, document, ENABLED:true, IS_SWARM_PLUGIN_FRAME:false, MODULES:modules, boot:{modules,userConfig:{modules}},
    SELECTORS:{}, CORE_HASH:'fixture', DAEMON_BOOT_ID:'test', BUNDLE_BOOT_SEQ:1, PATCH_VERSION:'1.4.4', DEFAULT_PRESET:'codex-pure-white', __ag_cleanup_fns:[],
    KeyboardEvent:class { constructor(type) { this.type=type; } }, location:{pathname:'/',search:'?settingsOpen=true'}, navigator:{platform:'MacIntel'}, URL, URLSearchParams,
    setTimeout:allocateTimer, setInterval:allocateTimer, clearTimeout:id => timers.delete(id), clearInterval:id => timers.delete(id),
    requestAnimationFrame: fn => allocateTimer(fn,16), cancelAnimationFrame:id => timers.delete(id),
    sessionStorage:{getItem:k => storage.get(k),setItem:(k,v) => storage.set(k,v)},
    MutationObserver:class { constructor(fn) { this.fn = fn; } observe() { observers.add(this); } disconnect() { observers.delete(this); } },
    __agRequestUsageAnalytics(raw) { requests.push(JSON.parse(raw)); },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents)
  };
  sandbox.window = sandbox.top = sandbox;
  vm.createContext(sandbox);
  function run(code) { return vm.runInContext(code, sandbox); }
  function load(name) { run(runtime(name)); }
  function cleanup() { sandbox.__ag_cleanup_fns.splice(0).forEach(fn => fn()); }
  return {windowEvents, document, dialog, native, sidebar, list, toolbar, settingsButton, store, router, routes, requests, timers, observers, sandbox, state, run, load, cleanup};
}

const totals = {calls:3, totalTok:120, effectiveTok:60, inTok:20, cacheWrite:10, cacheRead:60, outTok:30,
  thinkTok:8, respTok:22, durSec:4, cacheHitRate:66.67, avgTps:10, avgTtftSec:1, peakCtxPct:20,
  peakCtxTokens:200, peakCtxLimit:1000, userTurns:2, toolCalls:1, compactions:0};
function result() {
  return {ok:true, sqliteAvailable:true, generatedAtMs:new Date(2026,10,30,12).getTime(),
    window:{days:7,offsetDays:0, startDay:'2026-11-24', endDay:'2026-11-30',dayKeys:[day]},
    kpis:{...totals,activeChats:1,prevPeriodTotalTok:100},
    history:{days:[{date:day,total:120,breakdown:{Neon:100,Flash:20}, detail:{...totals,chats:1}}],
      series:[{key:'Neon',label:'Neon',total:100,share:83.33},{key:'Flash',label:'Flash',total:20,share:16.67}],grandTotal:120},
    topChats:[{...totals,id:chatId,projectId:'proj',sharePct:100,byModel:{Neon:totals},byEffort:{high:totals}}]};
}

test('disabled analytics allocates no UI, observers, listeners or timers', () => {
  const h = harness({enabled:false});
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  assert.equal(h.document.getElementById('ag-analytics-nav-btn'),null);
  assert.equal(h.document.getElementById('ag-analytics-pane'),null);
  assert.equal(h.observers.size + h.timers.size + h.document.listeners.length + h.windowEvents.listeners.length,0);
  assert.equal(h.sandbox.__ag_open_usage_analytics,undefined);
  assert.equal(h.sandbox.__ag_cleanup_fns.length,0);
});

test('deep streaming mutations perform no DOM queries or timer allocations', t => {
  const h = harness();
  h.dialog.remove();
  h.sandbox.location.search = '';
  const stream = h.toolbar.appendChild(new Element());
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  const query = t.mock.method(Element.prototype, 'querySelector');
  const timer = t.mock.method(h.sandbox, 'setTimeout');
  const [observer] = h.observers;
  for (let i = 0; i < 10; i++) {
    observer.fn([{ target: stream, addedNodes: [stream.appendChild(new Element('span'))] }]);
  }
  assert.equal(query.mock.callCount(), 0);
  assert.equal(timer.mock.callCount(), 0);
  h.cleanup();
});

for (const source of ['settings-button', 'open()', 'body portal', 'settingsOpen=true']) {
  test('analytics mounts from a closed dialog via ' + source, () => {
    const h = harness();
    h.dialog.remove();
    h.sandbox.location.search = source === 'settingsOpen=true' ? '?settingsOpen=true' : '';
    h.load('68-usage-analytics.js');
    h.run('mountUsageAnalytics()');
    const [observer] = h.observers;
    if (source === 'settings-button') {
      h.settingsButton.appendChild(new Element('span')).click();
      assert.deepEqual([...h.timers.values()].map(timer => timer.ms), [40, 160]);
      // Both initial probes may run before the host finishes opening Settings.
      for (const [id, timer] of h.timers) {
        h.timers.delete(id);
        timer.fn();
      }
    }
    if (source === 'open()') h.sandbox.__ag_open_usage_analytics('overview');
    const parent = source === 'body portal' ? h.document.body : h.toolbar;
    parent.appendChild(h.dialog);
    observer.fn([{ target: h.toolbar, addedNodes: [] }, { target: parent, addedNodes: [h.dialog] }]);
    if (source === 'open()') {
      assert.equal(h.dialog.getAttribute('data-ag-analytics-open'), '1');
    } else {
      assert.equal(h.timers.size, 1);
      const [[id, timer]] = h.timers;
      h.timers.delete(id);
      timer.fn();
    }
    assert.ok(h.document.getElementById('ag-analytics-nav-btn'));
    assert.ok(h.document.getElementById('ag-analytics-pane'));
    h.cleanup();
    assert.equal(h.document.listeners.length + h.observers.size + h.timers.size, 0);
  });
}

// Hand a delegated handler the same attributes as the control emitted in the markup.
function control(root, attribute, key, value, event = 'click') {
  const tags = [...root.innerHTML.matchAll(/<[a-zA-Z][^>]*>/g)].map(m => m[0]);
  const tag = tags.find(tag => tag.includes(attribute + '="' + key + '"') &&
    (value == null || tag.includes('data-ua-value="' + value + '"')));
  assert.ok(tag, 'Rendered control ' + key + ' / ' + value);
  const el = new Element(tag.match(/^<(\w+)/)[1]);
  for (const m of tag.matchAll(/([\w-]+)="([^"]*)"/g)) el.setAttribute(m[1], m[2]);
  root.appendChild(el);
  el.dispatch(event);
  el.remove();
  return el;
}

test('analytics and Codex Theme share a native Settings dialog and release pending requests on cleanup', async () => {
  const h = harness();
  h.load('75-settings-ui.js');
  h.load('68-usage-analytics.js');
  h.run('mountCodexSettingsUi(); mountUsageAnalytics()');
  const theme = h.document.getElementById('ag-settings-nav-btn');
  const nav = h.document.getElementById('ag-analytics-nav-btn');
  assert.equal(nav.parentNode,theme.parentNode.parentNode);
  assert.match(h.document.getElementById('ag-settings-pane').innerHTML,/data-bind-mod="usageAnalytics"/);
  theme.click();
  assert.equal(h.dialog.getAttribute('data-ag-codex-settings-open'),'1');
  nav.click();
  assert.equal(h.dialog.getAttribute('data-ag-analytics-open'),'1');
  assert.equal(h.dialog.getAttribute('data-ag-codex-settings-open'),null);
  theme.click();
  assert.equal(h.dialog.getAttribute('data-ag-analytics-open'),null);
  h.sandbox.__ag_open_usage_analytics();
  h.native.click();
  assert.equal(h.dialog.getAttribute('data-ag-analytics-open'),null);
  assert.equal(h.dialog.getAttribute('data-ag-codex-settings-open'),null);
  assert.ok(h.requests.length);
  const lateReply = h.sandbox.__ag_on_usage_analytics;
  h.cleanup();
  lateReply(h.requests[0].reqId, result());
  await flush();
  assert.equal(h.document.getElementById('ag-analytics-nav-btn'),null);
  assert.equal(h.document.getElementById('ag-analytics-pane'),null);
  assert.equal(h.sandbox.__ag_on_usage_analytics,undefined);
  assert.equal(h.sandbox.__ag_open_usage_analytics,undefined);
  assert.equal(h.observers.size + h.timers.size,0);
  assert.equal(h.sidebar.listeners.length + h.document.listeners.length + h.windowEvents.listeners.length,0);
});

test('quota snapshot and one-click shortcut open Analytics from a closed Settings dialog', async () => {
  const h = harness({zh:true});
  h.dialog.remove();
  h.settingsButton.addEventListener('click',() => {
    h.document.body.appendChild(h.dialog);
    for (const o of h.observers) o.fn([]);
  });
  h.load('55-quota-ui.js');
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics(); mountQuotaUi();');
  await flush();
  const snapshot = h.sandbox.__ag_get_quota_snapshot();
  assert.equal(snapshot.groups[0].fiveHour.pct,42);
  assert.ok(snapshot.fetchedAtMs > 0);
  const quota = h.document.getElementById('ag-quota');
  assert.match(quota.innerHTML, /id="ag-quota-analytics-wrap"[\s\S]*id="ag-quota-analytics"[^>]*>用量分析/);
  const shortcut = new Element('button');
  shortcut.id = 'ag-quota-analytics';
  quota.appendChild(shortcut);
  shortcut.click();
  assert.equal(h.dialog.getAttribute('data-ag-analytics-open'),'1');
  assert.ok(h.requests.length);
  h.cleanup();
  assert.equal(h.sandbox.__ag_get_quota_snapshot,undefined);
});

test('analytics-only quota stays idle until Overview is shown and never installs background monitoring', async t => {
  const h = harness();
  Object.assign(h.sandbox.MODULES, { quota: false, quotaSidebar: false });
  const svc = h.toolbar.__reactFiber$fixture.memoizedProps.value.core.cloudCodeService;
  const read = t.mock.method(svc, 'retrieveUserQuotaSummary');
  h.load('55-quota-ui.js');
  h.load('68-usage-analytics.js');
  h.run('mountQuotaUi()');
  assert.equal(h.observers.size + h.timers.size + h.windowEvents.listeners.length, 0);
  assert.deepEqual(h.document.listeners.map(l => l.type), ['ag-quota-refresh']);
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics('analytics');
  assert.equal(read.mock.callCount(), 0);
  h.sandbox.__ag_open_usage_analytics('overview');
  await flush();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(h.sandbox.__ag_get_quota_snapshot().groups[0].fiveHour.pct, 42);
  assert.equal(svc.retrieveUserQuotaSummary, read);
  h.cleanup();
  assert.equal(h.sandbox.__ag_load_overview_quota, undefined);
  assert.equal(h.sandbox.__ag_get_quota_snapshot, undefined);
  assert.equal(h.observers.size + h.timers.size + h.document.listeners.length, 0);
});

test('percentage helper, Redux titles, workspace enrichment and fallback', () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  assert.equal(h.run('usageAnalyticsShare(0.04)'),'<0.1%');
  assert.equal(h.run('usageAnalyticsShare(68.37)'),'68.4%');
  const ctx = h.run('findUsageAnalyticsContext()');
  assert.equal(ctx.store,h.store);
  assert.equal(ctx.router,h.router);
  const info = h.sandbox.usageAnalyticsChatInfo({id:chatId},h.state,'Untitled chat');
  assert.equal(info.title,'Plan the migration');
  assert.equal(info.workspace,'Moonshot');
  assert.equal(h.sandbox.usageAnalyticsChatInfo({id:'missing'},h.state,'Untitled chat').title,'Untitled chat');
});

test('usage chart, series isolation, day pin, expanded chat and navigation use the mounted pane', async () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics('analytics');
  const pane = h.document.getElementById('ag-analytics-pane');
  const reply = async () => {
    h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId,result());
    await flush();
  };
  await reply();
  for (const token of ['<svg','Usage history','data-ua-action="series"','83.3%','66.7%','Plan the migration','Moonshot']) {
    assert.ok(pane.innerHTML.includes(token),'Pane includes ' + token);
  }
  control(pane,'data-ua-action','series','Neon');
  assert.match(pane.innerHTML,/data-ua-value="Neon" aria-pressed="true"/);
  control(pane,'data-ua-action','day',day);
  assert.equal(h.requests.at(-1).selectedDay,day);
  await reply();
  assert.match(pane.innerHTML,/Clear ×/);
  control(pane,'data-ua-action','day',day);
  assert.ok(!h.requests.at(-1).selectedDay);
  await reply();
  control(pane,'data-ua-action','expand',chatId);
  for (const token of ['Usage in this chat','Models','Effort','Tokens','Thinking','Open chat']) {
    assert.ok(pane.innerHTML.includes(token),'Detail includes ' + token);
  }
  let closed = false;
  h.dialog.addEventListener('keydown',() => { closed = true; });
  control(pane,'data-ua-action','open',chatId);
  await flush();
  assert.equal(closed,true);
  assert.equal(h.routes[0].params.cascadeId,chatId);
  h.cleanup();
});

test('Overview keeps live quota available without SQLite and remembers the tab', async () => {
  const h = harness();
  h.sandbox.__ag_get_quota_snapshot = () => ({fetchedAtMs:Date.now(),groups:[{displayName:'Neon plan',models:['Neon Pro'],
    fiveHour:{remainingFraction:0.72,pct:72,resetMs:Date.now()+3600000}, weekly:{remainingFraction:0.93,pct:93,resetMs:Date.now()+86400000}}]});
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics('analytics');
  const pane = h.document.getElementById('ag-analytics-pane');
  const reply = async () => {
    h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId,{...result(),sqliteAvailable:false});
    await flush();
  };
  await reply();
  assert.match(pane.innerHTML,/SQLite|22\.13/i);
  control(pane,'data-ua-action','tab','overview');
  await reply();
  for (const token of ['72%', '93%', 'Neon Pro']) assert.ok(pane.innerHTML.includes(token),token);
  h.native.click();
  h.document.getElementById('ag-analytics-nav-btn').click();
  assert.match(pane.innerHTML,/data-ua-value="overview"[^>]*aria-pressed="true"/);
  h.cleanup();
});

test('changing periods ignores a stale reply and keeps the quick recovery controls for an empty period', async () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics('analytics');
  const pane = h.document.getElementById('ag-analytics-pane');
  const respond = async (req, payload) => {
    h.sandbox.__ag_on_usage_analytics(req.reqId, payload);
    await flush();
  };
  assert.match(pane.innerHTML, /Building local usage index… First scan may take a few seconds on large histories\./);
  const first = h.requests.at(-1);
  h.sandbox.__ag_open_usage_analytics('analytics');
  const newer = h.requests.at(-1);
  assert.notEqual(newer.reqId, first.reqId);
  await respond(newer, result());
  await respond(first, { ok: false });
  assert.match(pane.innerHTML, /Plan the migration/);
  control(pane, 'data-ua-action', 'days', '90');
  assert.match(pane.innerHTML, /Refreshing local usage…/);
  assert.equal(h.requests.at(-1).days, 90);
  const empty = { ...result(), history: { days: [], series: [], grandTotal: 0 }, topChats: [] };
  await respond(h.requests.at(-1), empty);
  assert.match(pane.innerHTML, /No usage in this period/);
  control(pane, 'data-ua-action', 'prev');
  assert.equal(h.requests.at(-1).offsetDays, 90);
  await respond(h.requests.at(-1), empty);
  control(pane, 'data-ua-action', 'latest');
  assert.equal(h.requests.at(-1).offsetDays, 0);
  h.cleanup();
});

test('top chats can be paged, sorted and filtered by workspace or title', async () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics();
  const page = result();
  for (let n = 1; n <= 9; n++) {
    const id = chatId.slice(0, -1) + n;
    if (id === chatId) continue;
    page.topChats.push({ ...page.topChats[0], id, totalTok: 99 - n, userTurns: 3 + n });
    h.state.trajectorySummaries.summaries[id] = { summary: 'Thread ' + n, projectId: 'proj' };
  }
  const pane = h.document.getElementById('ag-analytics-pane');
  h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId, page);
  await flush();
  assert.equal((pane.innerHTML.match(/data-ua-action="expand"/g) || []).length, 8);
  control(pane, 'data-ua-action', 'more');
  assert.equal((pane.innerHTML.match(/data-ua-action="expand"/g) || []).length, page.topChats.length);
  assert.match(pane.innerHTML, /See less/);
  function setControl(name, tag, value, event) {
    assert.ok(pane.innerHTML.includes('data-ua-control="' + name + '"'));
    const el = new Element(tag);
    el.setAttribute('data-ua-control', name);
    el.value = value;
    pane.appendChild(el);
    el.dispatch(event);
    el.remove();
  }
  setControl('sort', 'select', 'turns', 'change');
  assert.ok(pane.innerHTML.indexOf('Thread 9') < pane.innerHTML.indexOf('Plan the migration'));
  const rows = new Element('div');
  rows.className = 'ag-ua-rows';
  pane.appendChild(rows);
  setControl('search', 'input', 'thread 9', 'input');
  assert.match(rows.innerHTML, /Thread 9/);
  assert.doesNotMatch(rows.innerHTML, /Plan the migration/);
  setControl('search', 'input', 'moonshot', 'input');
  assert.equal((rows.innerHTML.match(/data-ua-action="expand"/g) || []).length, 8);
  setControl('search', 'input', 'no-such-workspace', 'input');
  assert.match(rows.innerHTML, /No matching chats/);
  setControl('breakdown', 'select', 'project', 'change');
  assert.equal(h.requests.at(-1).breakdown, 'project');
  h.cleanup();
});

test('Top chats preserves escaped fallback titles, workspace labels and descendant details', async () => {
  const h = harness();
  const page = result();
  delete h.state.trajectorySummaries.summaries[chatId].title;
  delete h.state.trajectorySummaries.summaries[chatId].summary;
  Object.assign(page.topChats[0], { fallbackTitle: 'Review <patch>', subagentCount: 2, subagentTok: 85,
    peakCtxPct: 100.1, peakCtxTokens: 512500, peakCtxLimit: 512000 });
  Object.assign(page.kpis, { activeSubagents: 2, peakCtxPct: 100.1 });
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics('analytics');
  h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId, page);
  await flush();
  const pane = h.document.getElementById('ag-analytics-pane');
  assert.match(pane.innerHTML, /class="ag-ua-chat-title"[^>]*title="Review &lt;patch&gt;"[^>]*>Review &lt;patch&gt;<\/span><small class="ag-ua-workspace"[^>]*>Moonshot/);
  assert.match(pane.innerHTML, /2 subagents/);
  assert.match(pane.innerHTML, /Peak 100%/);
  control(pane, 'data-ua-action', 'expand', chatId);
  assert.match(pane.innerHTML, /2 subagents[^<]*85/i);
  assert.match(pane.innerHTML, /Peak context 100% \(512.5K\/512K\)/i);
  assert.doesNotMatch(pane.innerHTML, /100\.1%/);
  h.cleanup();
});

test('chart ceiling uses three clean tick intervals and covers all bars', () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  for (const [value, expected] of [[1146300000, 1200000000], [59000000, 60000000], [60000000, 60000000]]) {
    assert.equal(h.sandbox.niceChartCeiling(value), expected);
  }
  for (const value of [0, 1, 2, 31, 9999, 7000000001]) {
    assert.ok(h.sandbox.niceChartCeiling(value) >= value);
  }
});

test('day tooltip appears immediately for pointer and keyboard and releases its DOM on cleanup', async () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics('analytics');
  h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId, result());
  await flush();
  const pane = h.document.getElementById('ag-analytics-pane');
  const bar = new Element('g');
  bar.setAttribute('data-ua-action', 'day');
  bar.setAttribute('data-ua-value', day);
  const path = bar.appendChild(new Element('path'));
  pane.appendChild(bar);
  path.dispatch('pointerover');
  const tooltip = () => h.document.getElementById('ag-ua-tooltip');
  assert.equal(tooltip()?.getAttribute('role'), 'tooltip');
  for (const expected of ['29', '120', 'Neon', '100', 'Flash', '20', '66.7%']) {
    assert.ok(tooltip().innerHTML.includes(expected), expected);
  }
  path.dispatch('pointerout');
  assert.equal(tooltip(), null);
  bar.dispatch('focusin');
  assert.ok(tooltip());
  bar.dispatch('focusout');
  assert.equal(tooltip(), null);
  bar.dispatch('focusin');
  h.cleanup();
  assert.equal(tooltip(), null);
});
