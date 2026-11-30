/** Part 68: Local usage analytics inside Settings. */
  function usageAnalyticsShare(pct) {
    const value = Number(pct) || 0;
    return value > 0 && value < 0.1 ? '<0.1%' : value.toFixed(1).replace(/\.0$/, '') + '%';
  }

  function niceChartCeiling(rawMax, metric) {
    if (!Number.isFinite(rawMax) || rawMax <= 0) return 3;
    const targetStep = rawMax / 3;
    if (metric === 'durSec') {
      const seconds = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];
      const timeStep = seconds.find(step => step >= targetStep);
      return timeStep ? timeStep * 3 : niceChartCeiling(rawMax / 86400) * 86400;
    }
    const scale = 10 ** Math.floor(Math.log10(targetStep));
    const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(n => n * scale)
      .find(n => n >= targetStep && (!['calls', 'totalTok', 'effectiveTok'].includes(metric) || Number.isInteger(n)));
    return 3 * (step ?? Math.ceil(targetStep));
  }

  function findUsageAnalyticsContext() {
    const result = { store: null, router: null };
    for (const selector of ['[data-testid="conversation-list-sidebar"]', '[data-testid="conversation-row-sidebar"]', '[data-testid="settings-sidebar"]', 'body']) {
      const el = document.querySelector(selector);
      if (!el) continue;
      const key = Object.keys(el).find((name) => name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$'));
      let fiber = el[key];
      for (let depth = 0; fiber && depth < 240; depth++, fiber = fiber.return) {
        const value = fiber.memoizedProps?.value;
        if (typeof value?.store?.getState === 'function') result.store ??= value.store;
        if (value?.routesByPath && typeof value.navigate === 'function') result.router ??= value;
        if (result.store && result.router) return result;
      }
    }
    return result;
  }

  function formatUsageProjectLabel(projectId, isZh) {
    const raw = String(projectId || '').trim();
    if (!raw || raw === 'Unassigned' || raw === 'outside-of-project') {
      return isZh ? '项目外' : 'Outside of Project';
    }
    if (raw === 'default-cli-project') {
      return isZh ? 'CLI 项目' : 'CLI Project';
    }
    return raw;
  }

  function usageAnalyticsChatInfo(chat, state, untitled, isZh = false) {
    const summary = state?.trajectorySummaries?.summaries?.[chat.id];
    const projectId = summary?.trajectoryMetadata?.projectId || summary?.projectId || chat.projectId;
    const project = state?.sidebarProjects?.projects?.find((p) => p?.id === projectId);
    let workspace = '';
    if (projectId === 'outside-of-project' || projectId === 'default-cli-project') {
      workspace = formatUsageProjectLabel(projectId, isZh);
    } else if (project?.name) {
      workspace = String(project.name).trim();
    } else if (projectId) {
      workspace = formatUsageProjectLabel(projectId, isZh);
    }
    return {
      title: [summary?.annotations?.title, summary?.summary, summary?.title, chat.fallbackTitle]
        .find((value) => typeof value === 'string' && value.trim())?.trim() || untitled,
      workspace
    };
  }

  function createUsageAnalyticsPane({ root, request, isZhUi, openChat }) {
    const t = (en, zh) => isZhUi() ? zh : en;
    const locale = () => isZhUi() ? 'zh-CN' : 'en-US';
    const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
    const num = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
    const compact = (n) => num(n).toLocaleString(locale(), { notation: 'compact', maximumFractionDigits: 1 });
    const exact = (n) => num(n).toLocaleString(locale(), { maximumFractionDigits: 1 });
    const color = (index) => 'var(--ag-ua-series-' + (index % 8) + ')';
    const state = { days: 7, offsetDays: 0, metric: 'totalTok', breakdown: 'model', chatScope: 'period', selectedDay: '' };
    let tab = 'analytics', result = null, ticket = 0, destroyed = false, loading = false;
    let search = '', sort = 'metric', expanded = '', isolated = '', more = false;
    function button(action, value, label, { cls = '', pressed, tip = '', disabled = false } = {}) {
      return '<button type="button" class="' + cls + '" data-ua-action="' + action + '" data-ua-value="' + esc(value) + '"' +
        (pressed === undefined ? '' : ' aria-pressed="' + Boolean(pressed) + '"') +
        (tip ? ' title="' + esc(tip) + '" aria-label="' + esc(tip) + '"' : '') +
        (disabled ? ' disabled' : '') + '>' + esc(label) + '</button>';
    }
    function select(control, label, options, value) {
      return '<select data-ua-control="' + control + '" aria-label="' + esc(label) + '">' +
        options.map(([key, name]) => '<option value="' + key + '"' + (key === value ? ' selected' : '') + '>' + esc(name) + '</option>').join('') + '</select>';
    }
    function metricText(value, metric = state.metric) {
      if (metric !== 'durSec') return compact(value);
      const sec = num(value);
      if (sec < 60) return exact(sec) + t(' s', ' 秒');
      if (sec < 3600) return exact(sec / 60) + t(' min', ' 分钟');
      return exact(sec / 3600) + t(' h', ' 小时');
    }
    function metricNames() {
      return {
        totalTok: [t('Total', '总量'), t('All input and output tokens, including cache reads', '输入与输出的全部 Token，包含缓存读取')],
        effectiveTok: [t('Effective', '有效'), t('Fresh input, cache writes and output tokens', '新输入、缓存写入和输出 Token')],
        calls: [t('Calls', '调用'), t('Number of model requests', '模型请求次数')],
        durSec: [t('Time', '耗时'), t('Cumulative model request time', '模型请求累计耗时')]
      };
    }
    function seriesLabel(key, fallback = key) {
      const labels = {
        inTok: t('Uncached input', '未缓存输入'), cacheRead: t('Cache read', '缓存读取'),
        cacheWrite: t('Cache write', '缓存写入'), outTok: t('Output', '输出'), thinkTok: t('Thinking', '思考'),
        calls: t('Model calls', '模型调用'), durSec: t('Request time', '请求耗时'),
        minimal: t('Minimal', '最低'), low: t('Low', '低'), medium: t('Medium', '中'), high: t('High', '高'),
        xhigh: t('Extra high', '极高'), standard: t('Standard', '标准'), Other: t('Other', '其他'),
        Unknown: t('Unknown', '未知'), Unassigned: t('Outside of Project', '项目外'),
        'outside-of-project': t('Outside of Project', '项目外'),
        'default-cli-project': t('CLI Project', 'CLI 项目')
      };
      return Object.hasOwn(labels, key) ? labels[key] : fallback;
    }
    function dateOf(key) { return new Date(key + 'T12:00:00'); }
    function dateLabel(key) {
      return key ? dateOf(key).toLocaleDateString(locale(), { month: 'short', day: 'numeric' }) : '';
    }
    function rangeLabel() {
      const win = result?.window;
      if (!win?.startDay || !win.endDay) return '';
      return new Intl.DateTimeFormat(locale(), { year: 'numeric', month: 'short', day: 'numeric' })
        .formatRange(dateOf(win.startDay), dateOf(win.endDay));
    }
    function card(title, value, detail, extra = '') {
      return '<div class="ag-ua-kpi"><span>' + esc(title) + '</span><strong class="ag-ua-value">' + esc(value) +
        '</strong><small>' + esc(detail) + '</small>' + extra + '</div>';
    }
    function kpis(k) {
      const prev = num(k.prevPeriodTotalTok);
      const delta = prev ? (k.totalTok - prev) / prev * 100 : 0;
      const change = (delta > 0 ? '+' : '') + exact(delta) + '%';
      const trend = prev ? '<span class="ag-ua-trend">' + t(change + ' vs previous period', '较上一周期 ' + change) + '</span>' : '';
      return '<section class="ag-ua-kpis">' +
        card(t('Total tokens', 'Token 总量'), compact(k.totalTok), t('Effective ', '有效 ') + compact(k.effectiveTok), trend) +
        card(t('Cache efficiency', '缓存效率'), usageAnalyticsShare(k.cacheHitRate), exact(k.cacheRead) + t(' tokens reused', ' 个 Token 已复用')) +
        card(t('Activity', '活动'), compact(k.activeChats) + t(' chats', ' 个对话'),
          exact(k.userTurns) + t(' turns · ', ' 轮 · ') + exact(k.calls) + t(' calls · ', ' 次调用 · ') + exact(k.toolCalls) + t(' tools', ' 次工具调用') +
          (k.activeSubagents > 0 ? ' · ' + exact(k.activeSubagents) + t(k.activeSubagents === 1 ? ' subagent' : ' subagents', ' 个子代理') : '')) +
        card(t('Speed & peak context', '速度与上下文峰值'), exact(k.avgTps) + ' tok/s',
          t('First token ', '首个 Token 耗时 ') + exact(k.avgTtftSec) + t(' s · Peak ', ' 秒 · 峰值 ') + usageAnalyticsShare(Math.min(100, num(k.peakCtxPct)))) + '</section>';
    }
    function currentStore() {
      try { return findUsageAnalyticsContext().store?.getState(); } catch { return null; }
    }
    function labelForSeries(series, store) {
      if (state.breakdown === 'project') {
        if (series.key === 'outside-of-project' || series.key === 'default-cli-project' || series.key === 'Unassigned') {
          return seriesLabel(series.key, series.label);
        }
        const proj = store?.sidebarProjects?.projects?.find((p) => p.id === series.key);
        if (proj) return proj.name;
      }
      return seriesLabel(series.key, series.label);
    }
    function chart(history, store) {
      const { days, series } = history;
      if (!days.length || !series.length || !history.grandTotal) {
        return '<div class="ag-ua-empty">' + t('No usage in this period.', '此周期内暂无用量。') + ' ' +
          button('days', 30, t('Last 30 days', '最近 30 天')) + button('prev', '', t('Previous period', '上一周期')) + '</div>';
      }
      const visible = series.map((item, index) => ({ ...item, index })).filter((s) => !isolated || s.key === isolated);
      const ceiling = niceChartCeiling(Math.max(...days.map((day) => visible.reduce((sum, s) => sum + num(day.breakdown[s.key]), 0))), state.metric);
      const left = 56, top = 12, height = 132, width = 624, step = width / days.length, bar = Math.min(36, step * 0.71);
      let marks = '';
      for (let tick = 0; tick <= 3; tick++) {
        const y = top + height - tick * height / 3;
        marks += '<path class="ag-ua-gridline" d="M' + left + ' ' + y + 'h' + width + '"/>' +
          '<text class="ag-ua-tick" text-anchor="end" x="' + (left - 7) + '" y="' + (y + 3) + '">' + esc(metricText(ceiling * tick / 3)) + '</text>';
      }
      days.forEach((day, index) => {
        const x = left + step * (index + 0.5);
        let y = top + height;
        const parts = visible.filter((s) => num(day.breakdown[s.key]) > 0);
        const input = num(day.detail.inTok) + num(day.detail.cacheRead) + num(day.detail.cacheWrite);
        const tip = [dateLabel(day.date), t('Day total ', '当日总量 ') + metricText(day.total), ...parts.map((s) => labelForSeries(s, store) + ' · ' + metricText(day.breakdown[s.key])),
          t('Cache hit ', '缓存命中 ') + usageAnalyticsShare(input ? 100 * day.detail.cacheRead / input : 0)].join('\n');
        marks += '<g role="button" tabindex="0" data-ua-action="day" data-ua-value="' + esc(day.date) +
          '" aria-pressed="' + (state.selectedDay === day.date) + '" aria-label="' + esc(tip) + '"><title>' + esc(tip) +
          '</title><rect class="ag-ua-hit" fill="transparent" x="' + (x - step / 2) + '" y="' + top + '" width="' + step + '" height="' + height + '"/>';
        parts.forEach((s, i) => {
          const h = height * day.breakdown[s.key] / ceiling;
          y -= h;
          const r = i === parts.length - 1 ? Math.min(3, bar / 2, h) : 0;
          const path = 'M' + (x - bar / 2) + ' ' + (y + h) + 'v-' + (h - r) + 'q0 -' + r + ' ' + r + ' -' + r +
            'h' + (bar - 2 * r) + 'q' + r + ' 0 ' + r + ' ' + r + 'v' + (h - r) + 'z';
          marks += '<path fill="' + color(s.index) + '" d="' + path + '"/>';
        });
        marks += '</g>';
        if (index === 0 || index === Math.floor(days.length / 2) || index === days.length - 1) {
          const anchor = index === 0 ? 'start' : index === days.length - 1 ? 'end' : 'middle';
          marks += '<text class="ag-ua-tick" text-anchor="' + anchor + '" x="' + x + '" y="166">' + esc(dateLabel(day.date)) + '</text>';
        }
      });
      return '<svg class="ag-ua-chart" viewBox="0 0 692 178" role="group" aria-label="' + t('Daily usage', '每日用量') + '">' +
        marks + '</svg><div class="ag-ua-legend">' + series.map((s, i) =>
          '<button type="button" data-ua-action="series" data-ua-value="' + esc(s.key) + '" aria-pressed="' + (isolated === s.key) +
          '"><i class="ag-ua-swatch" style="background:' + color(i) + '"></i><span>' + esc(labelForSeries(s, store)) +
          '<small>' + esc(metricText(s.total)) + ' · ' + esc(usageAnalyticsShare(s.share)) + '</small></span></button>').join('') + '</div>';
    }
    function pinBadge() {
      return state.selectedDay ? button('day', state.selectedDay, dateLabel(state.selectedDay) + t(' · Clear ×', ' · 清除 ×')) : '';
    }
    function historyCard(store) {
      const breakdown = [['model', t('By model', '按模型')], ['effort', t('By effort', '按推理强度')],
        ['tokenType', t('By token type', '按 Token 类型')], ['project', t('By project', '按项目')]];
      return '<section class="ag-ua-card"><h2>' + t('Usage history', '用量历史') + '</h2><div class="ag-ua-toolbar"><div class="ag-ua-pills">' +
        [7, 30, 90].map((n) => button('days', n, n + t('d', '天'), { pressed: n === state.days })).join('') + '</div><div class="ag-ua-pills">' +
        Object.entries(metricNames()).map(([key, [name, tip]]) => button('metric', key, name, { pressed: key === state.metric, tip })).join('') + '</div>' +
        select('breakdown', t('Breakdown', '分组'), breakdown, state.breakdown) + '</div><div class="ag-ua-toolbar"><strong>' +
        (pinBadge() || esc(rangeLabel())) + '</strong><div>' + button('prev', '', '‹', { tip: t('Previous period', '上一周期') }) +
        button('next', '', '›', { tip: t('Next period', '下一周期'), disabled: !state.offsetDays }) +
        (state.offsetDays ? button('latest', '', t('Latest', '最近')) : '') + '</div></div>' + chart(result.history, store) + '</section>';
    }
    function segmentGroup(label, items) {
      const parts = items.filter(([, value]) => num(value) > 0).sort((a, b) => b[1] - a[1]);
      const total = parts.reduce((sum, part) => sum + part[1], 0);
      return '<div><h4>' + esc(label) + '</h4><div class="ag-ua-segments" aria-hidden="true">' +
        parts.map(([, value], i) => '<i style="width:' + (100 * value / total) + '%;background:' + color(i) + '"></i>').join('') +
        '</div><div class="ag-ua-segment-labels">' + (parts.map(([name, value], i) => '<span><i class="ag-ua-swatch" style="background:' +
          color(i) + '"></i>' + esc(name) + ' ' + esc(usageAnalyticsShare(100 * value / total)) + '</span>').join('') || '—') + '</div></div>';
    }
    function chatDetails(chat) {
      const entries = (group) => Object.entries(group || {}).map(([key, values]) => [seriesLabel(key), num(values[state.metric])]);
      // Thinking is a subset of output. Draw the remaining output separately.
      const thinking = Math.min(num(chat.thinkTok), num(chat.outTok));
      const tokens = [['inTok', chat.inTok], ['cacheRead', chat.cacheRead], ['cacheWrite', chat.cacheWrite],
        ['outTok', num(chat.outTok) - thinking], ['thinkTok', thinking]].map(([key, value]) => [seriesLabel(key), num(value)]);
      const metadata = [
        t('Peak context ', '上下文峰值 ') + usageAnalyticsShare(Math.min(100, num(chat.peakCtxPct))) + t(' (', '（') + compact(chat.peakCtxTokens) + '/' + compact(chat.peakCtxLimit) + t(')', '）'),
        t('Avg first token ', '平均首个 Token 耗时 ') + exact(chat.avgTtftSec) + t(' s', ' 秒'), exact(chat.avgTps) + ' tok/s',
        exact(chat.userTurns) + t(' turns', ' 轮'), exact(chat.toolCalls) + t(' tools', ' 次工具调用'),
        exact(chat.compactions) + t(' compactions', ' 次压缩')
      ];
      if (chat.subagentCount > 0) {
        metadata.push(t('Includes ', '含 ') + exact(chat.subagentCount) + t(chat.subagentCount === 1 ? ' subagent' : ' subagents', ' 个子代理') +
          t(' (', '（') + compact(chat.subagentTok) + t(' tokens)', ' Token）'));
      }
      return '<div class="ag-ua-details"><h3>' + t('Usage in this chat', '此对话的用量') + '</h3>' +
        segmentGroup(t('Models', '模型'), entries(chat.byModel)) + segmentGroup(t('Effort', '推理强度'), entries(chat.byEffort)) +
        segmentGroup(t('Tokens', 'Token 构成'), tokens) + '<small>' + esc(metadata.join(' · ')) + '</small>' +
        button('open', chat.id, t('Open chat ↗', '打开对话 ↗')) + '</div>';
    }
    function rowsMarkup(store) {
      const chats = (result?.topChats || []).map((chat) => ({ chat, ...usageAnalyticsChatInfo(chat, store, t('Untitled chat', '未命名对话'), isZhUi()) }));
      const term = search.toLocaleLowerCase().trim();
      const matched = chats.filter((row) => (row.title + ' ' + row.workspace).toLocaleLowerCase().includes(term));
      const field = { metric: state.metric, cache: 'cacheHitRate', turns: 'userTurns', recent: 'lastActiveMs' }[sort];
      matched.sort((a, b) => num(b.chat[field]) - num(a.chat[field]));
      const visible = more ? matched : matched.slice(0, 8);
      return visible.map(({ chat, title, workspace }) => {
        const open = expanded === chat.id;
        const pct = num(chat.cacheHitRate);
        return '<div class="ag-ua-row"><button type="button" class="ag-ua-row-main" aria-expanded="' + open +
          '" data-ua-action="expand" data-ua-value="' + esc(chat.id) + '"><span aria-hidden="true">' + (open ? '⌄' : '›') +
          '</span><span class="ag-ua-chat-name"><span class="ag-ua-chat-title" title="' + esc(title) + '">' + esc(title) + '</span>' +
          (workspace ? '<small class="ag-ua-workspace">' + esc(workspace) + '</small>' : '') +
          '</span><span>' + esc(usageAnalyticsShare(chat.sharePct)) + '</span><strong>' + esc(metricText(chat[state.metric])) +
          '</strong><span class="ag-ua-cache" data-level="' + (pct >= 75 ? 'high' : pct >= 40 ? 'mid' : 'low') + '">' +
          esc(usageAnalyticsShare(pct)) + '</span></button>' + button('open', chat.id, t('Open ↗', '打开 ↗'), { cls: 'ag-ua-open' }) + '</div>' +
          (open ? chatDetails(chat) : '');
      }).join('') + (matched.length > 8 ? button('more', '', more ? t('See less', '收起') : t('See more', '查看更多')) : '') +
        (!visible.length ? '<p class="ag-ua-empty">' + (term ? t('No matching chats.', '没有匹配的对话。') : t('No chats in this selection.', '所选范围内暂无对话。')) + '</p>' : '');
    }
    function chatsCard(store) {
      const scopeName = state.selectedDay ? t('% of day', '当日占比') : state.chatScope === 'all' ? t('% of all time', '全部占比') : t('% of period', '周期占比');
      const placeholder = t('Filter chats by title or workspace…', '按标题或工作区筛选对话…');
      return '<section class="ag-ua-card"><h2>' + t('Top chats', '用量最高的对话') + '</h2><div class="ag-ua-toolbar">' +
        '<input type="search" data-ua-control="search" value="' + esc(search) + '" placeholder="' + placeholder + '" aria-label="' + placeholder + '">' +
        select('sort', t('Sort chats', '对话排序'), [['metric', t('By metric', '按指标')], ['cache', t('Cache hit %', '缓存命中率')],
          ['turns', t('Turns', '轮数')], ['recent', t('Recent', '最近活动')]], sort) + '<div class="ag-ua-pills">' +
        button('scope', 'period', t('This period', '此周期'), { pressed: state.chatScope === 'period' }) +
        button('scope', 'all', t('All time', '全部时间'), { pressed: state.chatScope === 'all' }) + '</div>' + pinBadge() +
        '</div><div class="ag-ua-row-labels"><span>' + t('Chat', '对话') + '</span><span>' + scopeName + '</span><span>' +
        metricNames()[state.metric][0] + '</span><span>' + t('Cache hit', '缓存命中') + '</span></div><div class="ag-ua-rows">' + rowsMarkup(store) + '</div></section>';
    }
    function notice() {
      if (loading) {
        const message = result ? t('Refreshing local usage…', '正在刷新本地用量…') :
          t('Building local usage index… First scan may take a few seconds on large histories.', '正在构建本地用量索引… 历史对话较多时首次扫描可能需要几秒钟。');
        return '<div class="ag-ua-skeleton" role="status">' + message + '</div>';
      }
      if (!result?.ok) return '<p class="ag-ua-empty" role="status">' + t('Local usage could not be read. Try refreshing.', '暂时无法读取本地用量，请刷新重试。') + '</p>';
      if (result.sqliteAvailable === false) return '<p class="ag-ua-empty" role="status">' +
        t('Local analytics needs Node.js 22.13 or later. You can still check model quotas in Overview.',
          '本地分析需要 Node.js 22.13 或更高版本。你仍可在「概览」中查看模型配额。') + '</p>';
      return '';
    }
    function quotaCards() {
      const snap = window.__ag_get_quota_snapshot?.();
      const groups = snap?.groups || [];
      const stamp = snap?.fetchedAtMs ? '<small class="ag-ua-muted">' + t('Quota updated ', '配额更新于 ') +
        esc(new Date(snap.fetchedAtMs).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })) + '</small>' : '';
      return '<section class="ag-ua-card"><h2>' + t('Model quotas', '模型配额') + '</h2>' + stamp +
        (!groups.length ? '<p class="ag-ua-empty">' + t('Waiting for model quota data.', '正在等候模型配额数据。') + '</p>' :
        '<div class="ag-ua-quotas">' + groups.map((g) => {
          const windows = [['fiveHour', t('5-hour window', '5 小时窗口')], ['weekly', t('7-day window', '7 天窗口')]];
          return '<article class="ag-ua-kpi"><h3>' + esc(g.displayName || g.shortLabel) + '</h3>' +
            windows.filter(([key]) => g[key]).map(([key, name]) => {
              const b = g[key], pct = Math.max(0, Math.min(100, num(b.remainingFraction) * 100));
              const countdown = typeof formatQuotaCountdown === 'function' ? formatQuotaCountdown(b.resetMs, b.remainingFraction) : '—';
              return '<div><span>' + name + ' · ' + esc(usageAnalyticsShare(pct)) + t(' remaining', ' 剩余') +
                '</span><div class="ag-ua-track"><i style="width:' + pct + '%"></i></div><small>' +
                (pct >= 100 ? t('Full', '已满') : t('Resets in ', '距重置 ') + esc(countdown)) + '</small></div>';
            }).join('') + '<small>' + esc((g.models || []).join(' · ')) + '</small></article>';
        }).join('') + '</div>') + '</section>';
    }
    let tooltip = null, tooltipBar = null;
    function hideTooltip() {
      tooltipBar?.removeAttribute('aria-describedby');
      tooltip?.remove();
      tooltip = tooltipBar = null;
    }
    function showTooltip(event) {
      const bar = event.target.closest?.('[data-ua-action="day"]');
      if (!bar || bar === tooltipBar) return;
      const day = result?.history?.days.find(item => item.date === bar.getAttribute('data-ua-value'));
      if (!day) return;
      hideTooltip();
      const store = currentStore();
      const rows = result.history.series.map((series, index) => {
        const value = day.breakdown[series.key];
        if (!value || (isolated && series.key !== isolated)) return '';
        return '<div><i style="background:' + color(index) + '"></i><span>' + esc(labelForSeries(series, store)) +
          '</span><b>' + esc(metricText(value)) + '</b></div>';
      }).join('');
      const input = num(day.detail.inTok) + num(day.detail.cacheRead) + num(day.detail.cacheWrite);
      tooltipBar = bar;
      tooltip = document.createElement('div');
      tooltip.id = 'ag-ua-tooltip';
      tooltip.setAttribute('role', 'tooltip');
      tooltip.innerHTML = '<strong>' + esc(dateOf(day.date).toLocaleDateString(locale(), {dateStyle: 'full'})) +
        '</strong><div>' + t('Day total', '当日总量') + '<b>' + esc(metricText(day.total)) + '</b></div>' + rows +
        '<div>' + t('Cache hit', '缓存命中') + '<b>' + esc(usageAnalyticsShare(input ? 100 * day.detail.cacheRead / input : 0)) + '</b></div>';
      root.appendChild(tooltip);
      bar.setAttribute('aria-describedby', tooltip.id);
      const bounds = root.getBoundingClientRect(), anchor = bar.getBoundingClientRect(), box = tooltip.getBoundingClientRect();
      const x = (event.clientX ?? (anchor.left + anchor.right) / 2) - bounds.left;
      const y = (event.clientY ?? (anchor.top + anchor.bottom) / 2) - bounds.top;
      const left = x + 12 + box.width <= root.clientWidth ? x + 12 : x - box.width - 12;
      const top = y + 12 + box.height <= root.clientHeight ? y + 12 : y - box.height - 12;
      tooltip.style.left = root.scrollLeft + Math.max(0, left) + 'px';
      tooltip.style.top = root.scrollTop + Math.max(0, top) + 'px';
    }
    function leaveTooltip(event) {
      if (tooltipBar?.contains(event.target) && !(event.relatedTarget && tooltipBar.contains(event.relatedTarget))) hideTooltip();
    }
    function render() {
      if (destroyed) return;
      hideTooltip();
      const updated = result?.generatedAtMs ? new Date(result.generatedAtMs).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) : '';
      const header = '<div class="ag-ua-head"><div><h1>' + t('Usage & analytics', '用量与分析') + '</h1><p class="ag-ua-muted">' +
        t('Track model quotas and explore usage from chats on this device.', '查看模型配额，了解此设备上各对话的用量。') +
        '</p></div><div>' + button('refresh', '', t('Refresh', '刷新')) + (updated ? '<small class="ag-ua-muted">' +
          t('Updated ', '更新于 ') + esc(updated) + '</small>' : '') + '</div></div><div class="ag-ua-tabs">' +
        button('tab', 'overview', t('Overview', '概览'), { pressed: tab === 'overview' }) +
        button('tab', 'analytics', t('Analytics', '分析'), { pressed: tab === 'analytics' }) + '</div>';
      let body = notice();
      if (tab === 'overview') {
        const k = result?.kpis;
        body = quotaCards() + '<section class="ag-ua-card"><h2>' + t('Last 7 days on this device', '此设备最近 7 天的用量') +
          '</h2>' + (body || '<div class="ag-ua-kpis">' + card(t('Total tokens', 'Token 总量'), compact(k.totalTok), '') +
            card(t('Active chats', '活跃对话'), exact(k.activeChats), '') + card(t('Model calls', '模型调用'), exact(k.calls), '') + '</div>') +
          button('tab', 'analytics', t('Explore detailed Analytics →', '查看详细分析 →')) + '</section>';
      } else if (!body) {
        const store = currentStore();
        body = kpis(result.kpis) + historyCard(store) + chatsCard(store);
      }
      root.innerHTML = '<div class="ag-ua-layout">' + header + body + '</div>';
    }
    async function refresh() {
      if (destroyed) return;
      const current = ++ticket;
      loading = true;
      render();
      try {
        const next = await request(tab === 'overview' ? { days: 7, offsetDays: 0, metric: 'totalTok', breakdown: 'model', chatScope: 'period' } : { ...state });
        if (current === ticket) result = next;
      } catch {
        if (current === ticket) result = null;
      } finally {
        if (current === ticket && !destroyed) { loading = false; render(); }
      }
    }
    function show(subTab) {
      if (destroyed) return;
      if (!subTab) {
        try { subTab = window.sessionStorage.getItem('ag-usage-analytics-tab'); } catch {}
      }
      tab = subTab === 'overview' ? subTab : 'analytics';
      if (tab === 'overview') window.__ag_load_overview_quota?.();
      try { window.sessionStorage.setItem('ag-usage-analytics-tab', tab); } catch {}
      return refresh();
    }
    function onClick(event) {
      const el = event.target.closest?.('[data-ua-action]');
      if (!el || el.disabled) return;
      const action = el.getAttribute('data-ua-action'), value = el.getAttribute('data-ua-value');
      if (action === 'tab') { show(value); return; }
      if (action === 'open') { openChat(value); return; }
      if (action === 'series') { isolated = isolated === value ? '' : value; render(); return; }
      if (action === 'expand') { expanded = expanded === value ? '' : value; render(); return; }
      if (action === 'more') { more = !more; render(); return; }
      if (action === 'refresh') {
        if (tab === 'overview') document.dispatchEvent(new CustomEvent('ag-quota-refresh'));
        refresh();
        return;
      }
      switch (action) {
        case 'days': state.days = Number(value); state.offsetDays = 0; break;
        case 'prev': state.offsetDays += state.days; break;
        case 'next': state.offsetDays = Math.max(0, state.offsetDays - state.days); break;
        case 'latest': state.offsetDays = 0; break;
        case 'day': state.selectedDay = state.selectedDay === value ? '' : value; break;
        case 'metric': state.metric = value; break;
        case 'scope': state.chatScope = value; break;
        default: return;
      }
      if (['days', 'prev', 'next', 'latest'].includes(action)) state.selectedDay = '';
      isolated = ''; expanded = ''; more = false;
      refresh();
    }
    function onChange(event) {
      const control = event.target.getAttribute?.('data-ua-control');
      if (control === 'sort') { sort = event.target.value; render(); }
      if (control === 'breakdown') { state.breakdown = event.target.value; isolated = ''; refresh(); }
    }
    function onInput(event) {
      if (event.target.getAttribute?.('data-ua-control') !== 'search') return;
      search = event.target.value; more = false;
      const rows = root.querySelector('.ag-ua-rows');
      if (rows) rows.innerHTML = rowsMarkup(currentStore());
    }
    function onKey(event) {
      if (event.key === 'Escape' && tooltip) { hideTooltip(); event.stopPropagation(); return; }
      if ((event.key === 'Enter' || event.key === ' ') && event.target.getAttribute?.('data-ua-action') === 'day' && event.target.tagName.toLowerCase() === 'g') {
        event.preventDefault();
        onClick(event);
      }
    }
    function onQuota() { if (tab === 'overview') render(); }
    const handlers = { click: onClick, change: onChange, input: onInput, keydown: onKey,
      pointerover: showTooltip, focusin: showTooltip, pointerout: leaveTooltip, focusout: leaveTooltip, scroll: hideTooltip };
    for (const [name, fn] of Object.entries(handlers)) root.addEventListener(name, fn);
    document.addEventListener('ag-quota-updated', onQuota);
    return { show, refresh, destroy() {
      destroyed = true; ticket++;
      hideTooltip();
      document.removeEventListener('ag-quota-updated', onQuota);
      for (const [name, fn] of Object.entries(handlers)) root.removeEventListener(name, fn);
      root.innerHTML = '';
    } };
  }

  function mountUsageAnalytics() {
    if (!ENABLED || IS_SWARM_PLUGIN_FRAME || !MODULES.usageAnalytics || !document.body) return;
    const pending = new Map();
    let sequence = 0;
    let modal, sidebar, nav, root, pane;
    let requestedTab = null, watchUntil = 0;
    let disposed = false;

    function reply(reqId, payload) {
      const entry = pending.get(reqId);
      if (!entry) return;
      pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.resolve(payload);
    }

    function request(options) {
      if (disposed || typeof window.__agRequestUsageAnalytics !== 'function') {
        return Promise.resolve({ ok: false, error: 'unavailable' });
      }
      const reqId = 'usage-' + Date.now() + '-' + (++sequence);
      return new Promise((resolve) => {
        const timer = setTimeout(() => reply(reqId, { ok: false, error: 'timeout' }), 30000);
        pending.set(reqId, { resolve, timer });
        try {
          window.__agRequestUsageAnalytics(JSON.stringify({ ...options, reqId }));
        } catch {
          reply(reqId, { ok: false, error: 'unavailable' });
        }
      });
    }

    function closeSettings() {
      const close = modal?.querySelector('button[data-testid*="close" i], button[aria-label^="Close" i], button[aria-label^="关闭"]');
      if (close) close.click();
      else if (modal) modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    }

    async function openChat(id) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return false;
      const link = document.querySelector('a[href="/c/' + id + '"]');
      const router = findUsageAnalyticsContext().router;
      if (!router && !link) return false;
      closeSettings();
      if (router) {
        try {
          await router.navigate({ to: '/c/$cascadeId', params: { cascadeId: id } });
          return true;
        } catch {}
      }
      if (link) link.click();
      return Boolean(link);
    }

    function deactivate(event) {
      const button = event.target.closest?.('button');
      if (button && button !== nav) {
        modal.removeAttribute('data-ag-analytics-open');
        nav.setAttribute('aria-current', 'false');
      }
    }

    function activate() {
      modal.setAttribute('data-ag-analytics-open', '1');
      nav.setAttribute('aria-current', 'page');
      const tab = requestedTab;
      requestedTab = null;
      pane.show(tab || undefined);
    }

    function detach() {
      sidebar?.removeEventListener('click', deactivate, true);
      nav?.removeEventListener('click', activate);
      modal?.removeAttribute('data-ag-analytics-open');
      root?.parentElement?.removeAttribute('data-ag-analytics-right-pane');
      pane?.destroy();
      for (const id of pending.keys()) reply(id, { ok: false, error: 'closed' });
      root?.remove();
      nav?.remove();
      sidebar = modal = root = nav = pane = null;
    }

    function sync() {
      if (disposed) return;
      const next = document.querySelector('[data-testid="settings-sidebar"]');
      if (next && next === sidebar && root?.isConnected && nav?.isConnected) return;
      if (sidebar) detach();
      if (!next) return;
      const dialog = next.closest('.settings-modal-container') || next.closest('[role="dialog"]');
      const split = next.closest('.relative.flex.w-full.h-full') || dialog?.querySelector('.relative.flex.w-full.h-full');
      const right = split?.children[1];
      const wrap = document.getElementById('ag-settings-nav-wrap');
      const group = wrap?.parentElement || Array.from(next.firstElementChild?.children || []).find(el => el.querySelector('[data-testid^="settings-nav-item-"]'));
      if (!dialog || !group || !right) return;
      sidebar = next;
      modal = dialog;
      nav = document.createElement('button');
      nav.type = 'button';
      nav.id = 'ag-analytics-nav-btn';
      nav.setAttribute('data-testid', 'settings-nav-item-UsageAnalytics');
      nav.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 13h12M4 10V7m4 3V3m4 7V5"/></svg><span>' +
        (MODULES.i18n ? '用量与分析' : 'Usage &amp; Analytics') + '</span>';
      group.insertBefore(nav, wrap?.nextSibling || null);
      root = document.createElement('div');
      root.id = 'ag-analytics-pane';
      right.setAttribute('data-ag-analytics-right-pane', '1');
      right.appendChild(root);
      pane = createUsageAnalyticsPane({ root, request, closeSettings, isZhUi: () => Boolean(MODULES.i18n), openChat });
      sidebar.addEventListener('click', deactivate, true);
      nav.addEventListener('click', activate);
      if (requestedTab) nav.click();
    }

    function open(subTab = 'analytics') {
      watchUntil = Date.now() + 2000;
      requestedTab = subTab === 'overview' ? 'overview' : 'analytics';
      sync();
      if (!requestedTab) return;
      if (nav) nav.click();
      else {
        const trigger = document.querySelector('[data-testid="settings-button"]');
        if (trigger) trigger.click();
        else requestedTab = null;
      }
    }

    window.__ag_on_usage_analytics = reply;
    window.__ag_open_usage_analytics = open;
    let syncTimer = null, delayedSyncTimer = null;
    function scheduleSync(delay) {
      if (syncTimer === null) syncTimer = setTimeout(() => { syncTimer = null; sync(); }, delay);
    }
    function onDocClick(event) {
      if (disposed || !event.target?.closest?.('[data-testid="settings-button"]')) return;
      watchUntil = Date.now() + 2000;
      clearTimeout(syncTimer);
      syncTimer = null;
      scheduleSync(40);
      clearTimeout(delayedSyncTimer);
      delayedSyncTimer = setTimeout(() => { delayedSyncTimer = null; sync(); }, 160);
    }
    function onMutation(records) {
      if (disposed) return;
      if (sidebar) {
        if (!sidebar.isConnected || !root?.isConnected || !nav?.isConnected) sync();
        return;
      }
      if (requestedTab) {
        sync();
        return;
      }
      if (syncTimer !== null) return;
      if (Date.now() < watchUntil || window.location?.search?.includes('settingsOpen=true') ||
          records.some(record => record.target === document.body && record.addedNodes?.length > 0)) {
        scheduleSync(40);
      }
    }
    document.addEventListener('click', onDocClick, true);
    const observer = new MutationObserver(onMutation);
    observer.observe(document.body, { childList: true, subtree: true });
    sync();
    window.__ag_cleanup_fns.push(() => {
      disposed = true;
      document.removeEventListener('click', onDocClick, true);
      clearTimeout(syncTimer);
      clearTimeout(delayedSyncTimer);
      observer.disconnect();
      detach();
      delete window.__ag_open_usage_analytics;
      delete window.__ag_on_usage_analytics;
    });
  }
