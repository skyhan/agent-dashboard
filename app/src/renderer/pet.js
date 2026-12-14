'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const native = typeof window.pet?.getState === 'function';
  if (!native && !new URLSearchParams(location.search).has('demo')) {
    $('status-text').textContent = '桌面连接失败 · 请重新开启';
    return;
  }
  const labels = { WAITING: '等你处理', BUSY: '正在工作', ERROR: '需要关注', IDLE: '暂时空闲', OFFLINE: '连接断开' };
  const stateClasses = { WAITING: 'waiting', BUSY: 'busy', ERROR: 'error', IDLE: 'idle' };
  const view = window.AgentSessionView;
  if (!view) { $('status-text').textContent = '看板组件加载失败 · 请重新开启'; return; }
  for (const [state, color] of Object.entries(view.COLOR)) {
    document.documentElement.style.setProperty(`--session-${state.toLowerCase()}`, color);
  }
  for (const [name, color] of Object.entries({ bg: view.BG, title: view.FG_PROJ, dim: view.FG_DIM, rule: view.RULE })) {
    document.documentElement.style.setProperty(`--session-${name}`, color);
  }
  const canvas = $('session-canvas');
  const pixelRatio = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  canvas.width = Math.round(480 * pixelRatio);
  canvas.height = Math.round(320 * pixelRatio);
  // Use the dashboard's default 2×3 geometry and page capacity, not a pet-specific grid.
  const sessionView = view.createRenderer(canvas, { showClock: false });
  const pageSize = view.CELLS;
  let page = 0;
  let sessionTimer;
  let sessionTimerEpoch = 0;
  let screenSignature = '';
  let current = null;
  let animationTimer;
  let completionTimer;
  let celebrationTimer;
  let completionBatch = null;
  let completionInset = 0;
  const COMPLETION_MERGE_MS = 2000;
  const COMPLETION_VISIBLE_MS = 4000;
  let dragging = false;
  let resizing = null;
  let interactive = true;
  let unsub;
  let unsubLayout;
  let layoutSize = 124;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let demoState = new URLSearchParams(location.search).get('demo') || 'WAITING';
  if (!Object.hasOwn(labels, demoState)) demoState = 'WAITING';

  function demoSnapshot() {
    const online = demoState !== 'OFFLINE';
    const sinceAt = Date.now() - 62000;
    const sessions = !online ? [] : demoState === 'IDLE' ? [
      { key: 'idle', agent: 'pi', label: 'Pi', title: '整理项目说明', project: 'agent-dashboard', detail: '', device: '我的 Mac', state: 'IDLE', sinceAt },
    ] : [
      { key: 'one', agent: 'claude', label: 'Claude Code', title: '为 Dashboard 加一只桌宠', project: 'agent-dashboard', tokens: 48000, sinceAt, detail: demoState === 'WAITING' ? '等待确认实现方案' : '更新交互组件', device: '我的 Mac', state: demoState },
      { key: 'two', agent: 'codex', label: 'Codex', title: '检查会话状态接入', project: 'collector', tokens: 12000, sinceAt, detail: '运行测试', device: '我的 Mac', state: 'BUSY' },
      { key: 'three', agent: 'pi', label: 'Pi', title: '整理项目说明', project: 'agent-dashboard', sinceAt, detail: '', device: '我的 Mac', state: 'IDLE' },
      { key: 'six', agent: 'workbuddy', label: 'WorkBuddy', title: '整理任务记录', project: 'workspace', sinceAt, detail: '', device: '另一台电脑', state: 'IDLE' },
      { key: 'seven', agent: 'claude', label: 'Claude Code', title: '下一页的会话', project: 'tests', sinceAt, detail: '', device: '我的 Mac', state: 'IDLE' },
    ];
    const counts = { busy: 0, waiting: 0, error: 0, idle: 0 };
    sessions.forEach(s => counts[stateClasses[s.state]]++);
    return { connection: online ? 'online' : 'offline', state: demoState, scope: current?.snapshot.scope || 'local', deviceId: '我的 Mac', total: sessions.length, activeCount: counts.busy + counts.waiting + counts.error, counts, sessions };
  }

  const api = native ? window.pet : {
    getState: async () => ({ snapshot: demoSnapshot(), expanded: true, reducedMotion: false, sound: true, size: 124 }),
    onState: () => () => {},
    onLayout: () => () => {},
    startResize: () => {}, endResize: async () => {},
    setSize: size => applyLayout({ size, expanded: current?.expanded ?? true }),
    setCompletionVisible: visible => applyLayout({ size: layoutSize, expanded: current?.expanded ?? false, completionInset: visible ? 88 : 0 }),
    setExpanded: expanded => render({ ...current, expanded }),
    setScope: scope => render({ ...current, snapshot: { ...current.snapshot, scope } }),
    setReducedMotion: reducedMotion => render({ ...current, reducedMotion }),
    setSound: sound => render({ ...current, sound }),
    hide: () => { api.setExpanded(false); $('status-text').textContent = '演示模式 · 不会隐藏桌面窗口'; },
    openDashboard: () => { $('connection').textContent = '演示模式 · 未连接实际看板'; },
    setInteractive: () => {}, startDrag: () => {}, endDrag: async () => false,
  };
  if (!native) {
    document.body.classList.add('demo');
    $('demo-label').hidden = false;
    $('preview-toolbar').hidden = false;
    $('demo-state').value = demoState;
    $('demo-state').addEventListener('change', event => {
      demoState = event.target.value;
      render({ ...current, snapshot: demoSnapshot() });
    });
    let demoSequence = 0;
    let demoRun = 0;
    function previewCompletion(count, outcome = 'completed') {
      const run = ++demoRun;
      dismissCompletion();
      demoState = 'BUSY';
      $('demo-state').value = demoState;
      const snapshot = demoSnapshot();
      render({ ...current, expanded: false, snapshot });
      const candidates = snapshot.sessions.filter(s => s.state === 'BUSY').slice(0, count);
      const complete = row => {
        const s = current.snapshot;
        if (run !== demoRun || s.connection !== 'online' || !s.sessions.some(r => r.key === row.key && r.state === 'BUSY')) return;
        const sessions = s.sessions.map(r => r.key === row.key ? { ...r, state: 'IDLE' } : r);
        const counts = { ...s.counts, busy: s.counts.busy - 1, idle: s.counts.idle + 1 };
        render({ ...current, snapshot: { ...s, sessions, counts, activeCount: s.activeCount - 1,
          state: counts.busy ? 'BUSY' : 'IDLE', completions: [{ id: `demo-${++demoSequence}`, key: row.key, title: row.title, outcome }] } });
      };
      candidates.forEach((row, index) => {
        if (index === 0) complete(row);
        else setTimeout(() => complete(row), index * 600);
      });
    }
    $('demo-complete').addEventListener('click', () => previewCompletion(1));
    $('demo-complete-many').addEventListener('click', () => previewCompletion(3));
    $('demo-ended').addEventListener('click', () => previewCompletion(1, 'ended'));
  }

  // Synthesised with Web Audio: no media asset to ship, and no CSP media-src needed.
  let audio = null;
  function playChime(outcome) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    try {
      audio ||= new AudioCtx();
      if (audio.state === 'suspended') void audio.resume().catch(() => {});
      const start = audio.currentTime + 0.02;
      // Original 8-bit "level up" cue (square wave, not a copy of any game jingle).
      // Completed: quick rising C-major arpeggio ending on a held high E. Ended: short two-note blip.
      const STEP = 0.08;
      // One octave lower than a typical chiptune cue (C5…E6) so it stays out of the piercing 2–3 kHz range.
      const notes = outcome === 'completed'
        ? [[523.3, 0, STEP], [659.3, 1, STEP], [784, 2, STEP], [1046.5, 3, STEP], [1318.5, 4, 0.32]]
        : [[784, 0, STEP], [659.3, 1, 0.18]];
      // Low-pass rounds off the square wave's harsh upper harmonics while keeping the 8-bit character.
      const tone = audio.createBiquadFilter();
      tone.type = 'lowpass';
      tone.frequency.setValueAtTime(1800, start);
      tone.Q.setValueAtTime(0.5, start);
      tone.connect(audio.destination);
      for (const [frequency, index, length] of notes) {
        const at = start + index * STEP;
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(frequency, at);
        // Soft attack and a gentle tail instead of a hard gate.
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.045, at + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.03, at + length * 0.6);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + length + 0.06);
        osc.connect(gain).connect(tone);
        osc.start(at);
        osc.stop(at + length + 0.08);
      }
    } catch { /* Audio is best-effort; visual feedback still shows. */ }
  }

  function stopCelebration() {
    clearTimeout(celebrationTimer);
    document.body.classList.remove('celebrate');
  }

  function updateMotion(animate) {
    stopCelebration();
    clearTimeout(animationTimer);
    document.body.classList.remove('animate');
    const isStatic = current?.reducedMotion || reduced.matches;
    document.body.classList.toggle('static', Boolean(isStatic));
    document.body.classList.toggle('page-hidden', document.hidden);
    if (!animate || isStatic || document.hidden) return;
    // One short reaction per state change, never a persistent animation loop.
    void $('pet').offsetWidth;
    document.body.classList.add('animate');
    animationTimer = setTimeout(() => document.body.classList.remove('animate'), 2100);
  }

  function applyLayout(layout) {
    if (!Number.isFinite(layout?.size)) return;
    if (Number.isFinite(layout.completionInset)) completionInset = layout.completionInset;
    if (layout.resizing === false) clearResizeUi();
    layoutSize = Math.round(Math.min(280, Math.max(80, layout.size)));
    if (current) current = { ...current, size: layoutSize };
    const root = document.documentElement.style;
    for (const [name, value] of Object.entries({
      '--pet-size': layoutSize,
      '--companion-width': layoutSize + 60,
      '--companion-height': layoutSize + 44,
      '--pet-button-width': layoutSize + 26,
      '--pet-button-height': layoutSize - 1,
      '--panel-bottom': layoutSize + 40,
    })) root.setProperty(name, `${value}px`);
    $('resize-size').textContent = `${layoutSize} px`;
    $('resize-handle').setAttribute('aria-label', `拖动调整桌宠大小，当前 ${layoutSize} 像素；方向键微调，双击恢复默认`);
    interactive = null;
    if (!native) {
      $('pet-root').style.width = `${layout.expanded ? Math.max(520, layoutSize + 60) : layoutSize + 60}px`;
      $('pet-root').style.height = `${layoutSize + 44 + (layout.expanded ? 484 : completionInset)}px`;
    }
  }

  function dismissCompletion() {
    clearTimeout(completionTimer);
    completionTimer = undefined;
    completionBatch = null;
    stopCelebration();
    $('completion-live').textContent = '';
    if (!$('completion-notice').hidden) {
      $('completion-notice').hidden = true;
      api.setCompletionVisible(false);
      interactive = null;
    }
  }

  function completionContext(snapshot) {
    const { busy, waiting, error } = snapshot.counts;
    return [waiting ? `${waiting} 个等你处理` : '', error ? `${error} 个异常` : '', busy ? `${busy} 个进行中` : '']
      .filter(Boolean).join(' · ') || '当前没有活跃会话';
  }

  function processCompletions(previous, next) {
    const s = next.snapshot;
    const before = previous?.snapshot;
    // Events in initial/reconnected snapshots are history, not new notifications.
    const continuous = before?.connection === 'online' && s.connection === 'online'
      && before.scope === s.scope && before.deviceId === s.deviceId;
    if (!continuous || next.expanded || document.hidden || dragging || resizing) { dismissCompletion(); return; }
    const seen = new Set((before.completions || []).map(e => e.id));
    const fresh = (s.completions || []).filter(e => !seen.has(e.id));
    if (!fresh.length) {
      if (completionBatch) $('completion-context').textContent = completionContext(s);
      return;
    }
    const now = Date.now();
    const merge = completionBatch && now - completionBatch.startedAt <= COMPLETION_MERGE_MS;
    if (!merge) completionBatch = { startedAt: now, events: [] };
    for (const event of fresh) {
      if (!completionBatch.events.some(e => e.id === event.id)) completionBatch.events.push(event);
    }
    const events = completionBatch.events;
    const completed = events.every(e => e.outcome === 'completed');
    const heading = events.length === 1 ? (completed ? '已完成' : '本轮已结束')
      : completed ? `${events.length} 个任务已完成` : `${events.length} 个会话本轮已结束`;
    const titles = events.map(e => e.title || '未命名会话');
    const title = events.length === 1 ? titles[0] : `${titles[0]} 等 ${events.length} 个会话`;
    $('completion-heading').textContent = heading;
    $('completion-title').textContent = title;
    $('completion-context').textContent = completionContext(s);
    $('completion-notice').title = `${heading}\n${titles.join('\n')}\n点击查看会话`;
    $('completion-notice').setAttribute('aria-label', `${heading}，${title}，点击查看会话`);
    $('completion-live').textContent = `${heading}，${title}。${completionContext(s)}`;
    if ($('completion-notice').hidden) {
      $('completion-notice').hidden = false;
      api.setCompletionVisible(true);
      interactive = null;
    }
    clearTimeout(completionTimer);
    completionTimer = setTimeout(dismissCompletion, COMPLETION_VISIBLE_MS);
    if (!merge) {
      // One sound per burst, like the jump; later merged events stay quiet.
      if (current.sound !== false) playChime(completed ? 'completed' : 'ended');
      updateMotion(false);
      if (!current.reducedMotion && !reduced.matches) {
        void $('pet').offsetWidth;
        document.body.classList.add('celebrate');
        celebrationTimer = setTimeout(stopCelebration, 800);
      }
    }
  }

  function render(next) {
    if (!next?.snapshot) return;
    const previous = current;
    current = next;
    if (previous?.size !== next.size || previous?.expanded !== next.expanded) {
      applyLayout({ size: next.size ?? 124, expanded: next.expanded });
    }
    const s = next.snapshot;
    const stateChanged = previous?.snapshot.state !== s.state || previous?.snapshot.connection !== s.connection;
    if (previous?.expanded !== next.expanded) interactive = null;
    document.body.dataset.state = s.state;
    $('panel').hidden = !next.expanded;
    if (previous?.snapshot.scope !== s.scope || previous?.snapshot.connection !== s.connection) page = 0;
    $('pet').setAttribute('aria-expanded', String(next.expanded));
    $('pet').setAttribute('aria-label', `${next.expanded ? '收起' : '展开'}会话列表，${labels[s.state] || '连接中'}，可拖动`);
    $('scope-local').hidden = next.scopeLocked === true;
    $('scope-local').setAttribute('aria-pressed', String(s.scope === 'local'));
    $('scope-all').setAttribute('aria-pressed', String(s.scope === 'all'));
    $('motion').setAttribute('aria-pressed', String(next.reducedMotion));
    $('sound').setAttribute('aria-pressed', String(next.sound !== false));
    $('badge').hidden = s.connection !== 'online' || s.activeCount === 0;
    $('badge').textContent = s.activeCount > 99 ? '99+' : String(s.activeCount);
    $('badge').title = `${s.activeCount} 个活跃会话`;
    $('status-text').textContent = s.connection === 'connecting' ? '正在连接…'
      : s.connection === 'offline' ? '断线了 · 正在重连'
      : s.state === 'WAITING' ? `${s.counts.waiting} 个会话等你`
      : s.state === 'BUSY' ? `${s.counts.busy} 个会话工作中`
      : s.state === 'ERROR' ? `${s.counts.error} 个会话异常`
      : s.total === 0 ? '暂无会话 · 陪你待机' : '暂时空闲 · 我在这里';
    $('mark-text').textContent = { WAITING: '?', ERROR: '!', BUSY: '·', IDLE: '·', OFFLINE: '…' }[s.state] || '…';
    if (next.expanded) {
      $('connection').textContent = s.connection === 'online' ? '已连接 · 实时同步' : s.connection === 'connecting' ? '连接中心…' : '断线 · 自动重连';
      $('connection').title = s.scope === 'local' ? s.deviceId : '所有设备';
      for (const name of ['waiting', 'busy', 'error', 'idle']) $(name + '-count').textContent = String(s.counts[name]);
      $('session-total').textContent = `${s.scope === 'local' ? '本机' : '全部设备'} · ${s.total} 个会话`;
    }
    refreshSessionScreen();
    if (stateChanged || previous?.reducedMotion !== next.reducedMotion) {
      updateMotion(stateChanged && s.connection === 'online' && s.state !== 'IDLE');
    }
    processCompletions(previous, next);
  }

  function stopSessionTimer() {
    sessionTimerEpoch++;
    clearTimeout(sessionTimer);
    sessionTimer = undefined;
  }

  function refreshSessionScreen() {
    stopSessionTimer();
    if (!current?.expanded || document.hidden) return;
    drawSessionScreen();
    const snapshot = current.snapshot;
    // Only visible elapsed-time text needs a clock; collapsed pets have no rendering timer.
    if (snapshot.connection !== 'online' || !snapshot.sessions.some(s => Number.isFinite(s.sinceAt))) return;
    const epoch = sessionTimerEpoch;
    sessionTimer = setTimeout(() => {
      if (epoch === sessionTimerEpoch) refreshSessionScreen();
    }, 1000);
  }

  function drawSessionScreen() {
    const snapshot = current.snapshot;
    const online = snapshot.connection === 'online';
    const sessions = online ? snapshot.sessions : [];
    const pages = Math.max(1, Math.ceil(sessions.length / pageSize));
    page = Math.max(0, Math.min(page, pages - 1));
    const now = Date.now();
    const visible = sessions.slice(page * pageSize, (page + 1) * pageSize);
    const elapsed = s => Number.isFinite(s.sinceAt) ? Math.max(0, Math.floor((now - s.sinceAt) / 1000)) : undefined;
    const signature = JSON.stringify([snapshot.connection, snapshot.scope, page, pages, visible.map(s => [s, elapsed(s)])]);
    if (signature === screenSignature) return;
    screenSignature = signature;
    const label = online ? 'ok' : snapshot.connection === 'connecting' ? 'connecting' : 'offline';
    sessionView.draw({
      sessions: sessions.map(s => ({ ...s, sinceSec: elapsed(s) })), page, pages,
      fresh: { ok: online, label, text: '' }, now: new Date(now),
    });
    const title = visible.length ? visible.map(s => [s.label || s.agent, s.title || 'Untitled', s.state,
      s.state === 'ERROR' && s.detail ? s.detail : s.project, s.device].filter(Boolean).join(' · ')).join('\n')
      : online ? '当前范围内暂无会话' : snapshot.connection === 'connecting' ? '正在连接中心' : '连接断开，等待重连';
    canvas.setAttribute('aria-label', `${title}；第 ${page + 1}/${pages} 页`);
    canvas.title = title;
    $('page-prev').disabled = page === 0;
    $('page-next').disabled = page === pages - 1;
    $('page-label').textContent = `${page + 1}/${pages}`;
    $('session-a11y').textContent = title;
  }

  function flipSessionPage(delta) {
    const total = current?.snapshot.connection === 'online' ? current.snapshot.sessions.length : 0;
    const next = Math.max(0, Math.min(Math.ceil(total / pageSize) - 1, page + delta));
    if (next === page) return;
    page = next;
    refreshSessionScreen();
  }
  $('page-prev').addEventListener('click', () => flipSessionPage(-1));
  $('page-next').addEventListener('click', () => flipSessionPage(1));
  canvas.addEventListener('click', event => {
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * canvas.width / bounds.width;
    const y = (event.clientY - bounds.top) * canvas.height / bounds.height;
    if (view.hitTest(sessionView.hits.pagePrev, x, y)) flipSessionPage(-1);
    else if (view.hitTest(sessionView.hits.pageNext, x, y)) flipSessionPage(1);
    else if (y < canvas.height - 22 * pixelRatio
      && current?.snapshot.connection === 'online' && current.snapshot.sessions.length) api.openDashboard();
  });

  $('completion-notice').addEventListener('click', () => {
    const key = completionBatch?.events[0]?.key;
    const index = current?.snapshot.sessions.findIndex(s => s.key === key) ?? -1;
    if (index >= 0) page = Math.floor(index / pageSize);
    dismissCompletion();
    api.setExpanded(true);
  });
  $('collapse').addEventListener('click', () => api.setExpanded(false));
  $('status-chip').addEventListener('click', () => api.setExpanded(!current?.expanded));
  $('scope-local').addEventListener('click', () => api.setScope('local'));
  $('scope-all').addEventListener('click', () => api.setScope('all'));
  $('motion').addEventListener('click', () => api.setReducedMotion(!current?.reducedMotion));
  $('sound').addEventListener('click', () => {
    const enabled = current?.sound === false;
    // Preview on enable so the user hears the volume; the click also unlocks audio.
    if (enabled) playChime('completed');
    api.setSound(enabled);
  });
  $('hide').addEventListener('click', () => api.hide());
  $('dashboard').addEventListener('click', () => api.openDashboard());
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { void finishResize(); api.setExpanded(false); }
  });
  reduced.addEventListener('change', () => updateMotion(false));
  document.addEventListener('visibilitychange', () => {
    updateMotion(false);
    if (document.hidden) { dismissCompletion(); void finishResize(); }
    refreshSessionScreen();
  });

  function setInteractive(value) {
    if (value === interactive || dragging || resizing) return;
    interactive = value;
    api.setInteractive(value);
  }
  document.addEventListener('mousemove', event => setInteractive(Boolean(event.target.closest('[data-interactive]'))));
  document.documentElement.addEventListener('mouseleave', () => setInteractive(false));
  const pet = $('pet');
  pet.addEventListener('pointerdown', event => {
    if (event.button !== 0 || dragging || resizing) return;
    event.preventDefault();
    dismissCompletion();
    setInteractive(true);
    dragging = true;
    pet.classList.add('dragging');
    pet.setPointerCapture(event.pointerId);
    api.startDrag();
  });
  async function endPointer(event) {
    if (!dragging) return;
    dragging = false;
    pet.classList.remove('dragging');
    if (pet.hasPointerCapture(event.pointerId)) pet.releasePointerCapture(event.pointerId);
    const moved = await api.endDrag();
    if (!moved && event.type === 'pointerup') api.setExpanded(!current?.expanded);
  }
  pet.addEventListener('pointerup', endPointer);
  pet.addEventListener('pointercancel', endPointer);
  pet.addEventListener('lostpointercapture', endPointer);
  pet.addEventListener('click', event => { if (event.detail === 0) api.setExpanded(!current?.expanded); });

  const resizeHandle = $('resize-handle');
  resizeHandle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || dragging || resizing) return;
    event.preventDefault();
    event.stopPropagation();
    dismissCompletion();
    setInteractive(true);
    resizing = { id: event.pointerId, x: event.screenX, y: event.screenY, size: layoutSize };
    resizeHandle.setPointerCapture(event.pointerId);
    document.body.classList.add('resizing');
    $('resize-size').hidden = false;
    updateMotion(false);
    api.startResize();
  });
  resizeHandle.addEventListener('pointermove', event => {
    if (!resizing || resizing.id !== event.pointerId || native) return;
    // The native path uses screen DIP coordinates in main; only demo previews simulate locally.
    const delta = ((event.screenX - resizing.x) + (event.screenY - resizing.y)) / 2;
    api.setSize(resizing.size + delta);
  });
  function clearResizeUi() {
    const id = resizing?.id;
    resizing = null;
    document.body.classList.remove('resizing');
    $('resize-size').hidden = true;
    if (id !== undefined && resizeHandle.hasPointerCapture(id)) resizeHandle.releasePointerCapture(id);
    interactive = null;
  }
  async function finishResize(event) {
    if (!resizing || (event?.pointerId !== undefined && event.pointerId !== resizing.id)) return;
    clearResizeUi();
    await api.endResize();
  }
  resizeHandle.addEventListener('pointerup', finishResize);
  resizeHandle.addEventListener('pointercancel', finishResize);
  resizeHandle.addEventListener('lostpointercapture', finishResize);
  resizeHandle.addEventListener('dblclick', event => {
    event.preventDefault(); event.stopPropagation(); api.setSize(124);
  });
  resizeHandle.addEventListener('keydown', event => {
    const delta = { ArrowRight: 8, ArrowUp: 8, ArrowLeft: -8, ArrowDown: -8, '+': 8, '-': -8 }[event.key];
    if (delta === undefined && event.key !== 'Home') return;
    event.preventDefault(); event.stopPropagation();
    api.setSize(event.key === 'Home' ? 124 : layoutSize + delta);
  });
  window.addEventListener('blur', () => {
    if (dragging) { dragging = false; pet.classList.remove('dragging'); void api.endDrag(); }
    void finishResize();
  });
  window.addEventListener('pagehide', () => {
    dismissCompletion(); void finishResize(); stopSessionTimer(); unsub?.(); unsubLayout?.(); clearTimeout(animationTimer);
    void audio?.close().catch(() => {}); audio = null;
  });
  let received = false;
  unsubLayout = api.onLayout(applyLayout);
  unsub = api.onState(state => { received = true; render(state); });
  api.getState().then(state => { if (!received) render(state); }).catch(() => {
    $('status-text').textContent = '加载失败 · 请重新开启桌宠';
  });
})();
