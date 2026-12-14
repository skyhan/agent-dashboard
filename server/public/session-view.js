/* Shared canvas-only view; transport, timers and input events belong to the caller. */
(function () {
  'use strict';
  const COLOR = Object.freeze({ BUSY: '#00c853', WAITING: '#ffd600', ERROR: '#ff1744', IDLE: '#666666', OFFLINE: '#333333' });
  const BG = '#000000', FG = '#ffffff', FG_DIM = '#8a8a8a', FG_PROJ = '#5b9dd9';
  const RULE = '#1e1e1e', RULE_DIM = '#3a3a3a', STALE_FG = '#ff9100';
  const CELLS = 6;
  const AGENT_ICON_COLOR = '#7a7a7a';

  function iconClaude(ctx, cx, cy, r, color) {
    ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, r * 0.26); ctx.lineCap = 'round';
    const n = 8, r0 = r * 0.30, r1 = r * 0.98;
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n - Math.PI / 2;
      ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1); ctx.stroke();
    }
    ctx.restore();
  }
  function iconCodex(ctx, cx, cy, r, color) {
    ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, r * 0.28);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const gx = cx - r * 0.75, gy = cy - r * 0.05, gs = r * 0.52;
    ctx.beginPath(); ctx.moveTo(gx, gy - gs); ctx.lineTo(gx + gs * 0.95, gy); ctx.lineTo(gx, gy + gs); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + r * 0.12, cy + r * 0.62); ctx.lineTo(cx + r * 0.70, cy + r * 0.62); ctx.stroke();
    ctx.restore();
  }
  function iconPi(ctx, cx, cy, r, color) {
    ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, r * 0.28); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath(); ctx.moveTo(cx - r * 0.85, cy - r * 0.72); ctx.lineTo(cx + r * 0.85, cy - r * 0.72); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx - r * 0.62, cy - r * 0.72); ctx.lineTo(cx - r * 0.62, cy + r * 0.80); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + r * 0.62, cy - r * 0.72); ctx.lineTo(cx + r * 0.62, cy + r * 0.80); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + r * 0.62, cy + r * 0.80); ctx.lineTo(cx + r * 0.28, cy + r * 0.80); ctx.stroke();
    ctx.restore();
  }
  function iconWorkbuddy(ctx, cx, cy, r, color) {
    const S = r / 11;
    const lines = [[-9, -6, -7, 6], [-7, 6, -5, 0], [-5, 0, -3, 6], [-3, 6, -1, -6], [2, -6, 2, 6],
      [2, -6, 7, -6], [7, -6, 9, -3], [9, -3, 7, 0], [7, 0, 2, 0], [7, 0, 9, 3], [9, 3, 7, 6], [7, 6, 2, 6]];
    ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, S); ctx.lineCap = 'round';
    for (const [x1, y1, x2, y2] of lines) {
      ctx.beginPath(); ctx.moveTo(cx + x1 * S, cy + y1 * S); ctx.lineTo(cx + x2 * S, cy + y2 * S); ctx.stroke();
    }
    ctx.restore();
  }
  const AGENT_ICON = Object.freeze({ claude: iconClaude, codex: iconCodex,
    pi: iconPi, workbuddy: iconWorkbuddy });
  function drawAgentIcon(ctx, agent, cx, cy, r) {
    if (typeof agent === 'string' && Object.hasOwn(AGENT_ICON, agent)) {
      AGENT_ICON[agent](ctx, cx, cy, r, AGENT_ICON_COLOR); return;
    }
    ctx.save(); ctx.fillStyle = AGENT_ICON_COLOR; ctx.beginPath();
    ctx.arc(cx, cy, r * 0.55, 0, Math.PI * 2); ctx.fill(); ctx.restore();
  }

  function layout(W, H, options = {}) {
    if (!Number.isFinite(W) || W <= 0 || !Number.isFinite(H) || H <= 0) throw new RangeError('Invalid canvas dimensions');
    const s = options.scale ?? H / 320, cols = options.cols ?? 2, rows = options.rows ?? 3;
    if (!Number.isFinite(s) || s <= 0 || !Number.isInteger(cols) || cols < 1 || cols > 100
      || !Number.isInteger(rows) || rows < 1 || rows > 100) throw new RangeError('Invalid canvas layout');
    const px = n => Math.round(n * s);
    const padX = px(2), footerH = options.scale === undefined ? px(22) : 22 * s;
    const bodyH = H - footerH, gap = px(6), colW = (W - padX * 2 - gap * (cols - 1)) / cols, rowH = bodyH / rows;
    if (bodyH <= 0 || colW <= 0) throw new RangeError('Canvas too small for layout');
    const fontSize = options.scale === undefined ? px(16) : 16 * s;
    return { W, H, s, px, padX, footerH, bodyH, gap, cols, rows, colW, rowH, footerY: H - footerH,
      footPadX: px(6), iconR: Math.max(4, px(11)), cellPad: px(2), iconGap: px(3),
      fName: `bold ${fontSize}px ui-monospace, Menlo, monospace`,
      fState: `bold ${fontSize}px ui-monospace, Menlo, monospace`, fProj: `bold ${fontSize}px ui-monospace, Menlo, monospace`,
      fSub: `${fontSize}px ui-monospace, Menlo, monospace`, fFoot: `${fontSize}px ui-monospace, Menlo, monospace`,
      fClock: `${fontSize}px ui-monospace, Menlo, monospace` };
  }
  function text(value) {
    return typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  }
  function clip(ctx, value, maxW) {
    const input = text(value);
    if (!input || !Number.isFinite(maxW) || maxW <= 0) return '';
    if (ctx.measureText(input).width <= maxW) return input;
    // Binary search avoids quadratic measurement on long titles; code points prevent broken surrogate pairs.
    const chars = Array.from(input);
    let low = 0, high = chars.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (ctx.measureText(chars.slice(0, mid).join('')).width <= maxW) low = mid;
      else high = mid - 1;
    }
    return chars.slice(0, low).join('');
  }
  function dur(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '';
    if (sec < 60) return sec + 's';
    const m = Math.floor(sec / 60), s = sec % 60;
    if (m < 60) return s ? `${m}m ${String(s).padStart(2, '0')}s` : `${m}m`;
    const h = Math.floor(m / 60);
    return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  }
  function hhmm(d) {
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function hitTest(box, x, y) {
    return !!box && Number.isFinite(x) && Number.isFinite(y)
      && x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;
  }
  function drawCell(ctx, L, s, x, y, w, h) {
    const pad = L.cellPad, y1 = y + h * 0.20, y2 = y + h * 0.50, y3 = y + h * 0.80;
    const head = text(s.title) || 'Untitled', tx = x + pad, nameMax = w - pad * 2;
    ctx.textAlign = 'left'; ctx.font = L.fProj; ctx.fillStyle = FG_PROJ;
    ctx.fillText(clip(ctx, head, nameMax), tx, y1);
    const iconR = L.iconR, iconCX = x + pad + iconR;
    drawAgentIcon(ctx, s.agent || s.short, iconCX, y2, iconR);
    const d = dur(s.sinceSec), kTxt = Number.isFinite(s.tokens) && s.tokens >= 0 ? Math.round(s.tokens / 1000) + 'k' : '';
    const meta = d && kTxt ? `${d}|${kTxt}` : (d || kTxt);
    ctx.font = L.fSub;
    let metaW = 0;
    if (meta) {
      ctx.textAlign = 'right'; ctx.fillStyle = FG_DIM; ctx.fillText(meta, x + w - pad, y2);
      metaW = ctx.measureText(meta).width;
    }
    ctx.textAlign = 'left'; ctx.font = L.fState;
    const state = text(s.state);
    ctx.fillStyle = Object.hasOwn(COLOR, state) ? COLOR[state] : FG_DIM;
    const stX = iconCX + iconR + L.iconGap, stMax = Math.max(0, (x + w - pad) - stX - metaW - L.px(6));
    ctx.fillText(clip(ctx, state, stMax), stX, y2);
    ctx.font = L.fSub; ctx.fillStyle = FG_DIM;
    // Errors replace the project, but the device still stays visible on the right.
    const sub = text(s.state === 'ERROR' && s.detail ? s.detail : s.project), devTxt = text(s.device);
    let devW = 0;
    if (devTxt) {
      ctx.textAlign = 'right';
      devW = Math.min(ctx.measureText(devTxt).width, Math.max(0, w * 0.42 - pad));
      ctx.fillText(clip(ctx, devTxt, devW), x + w - pad, y3);
    }
    if (sub) {
      ctx.textAlign = 'left';
      ctx.fillText(clip(ctx, sub, w - pad * 2 - devW - (devW ? L.px(6) : 0)), x + pad, y3);
    }
  }
  function tri(ctx, cx, cy, dx, dy, color) {
    ctx.save(); ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(cx + dx, cy);
    ctx.lineTo(cx - dx, cy - dy); ctx.lineTo(cx - dx, cy + dy); ctx.closePath(); ctx.fill(); ctx.restore();
  }
  function createRenderer(canvas, options = {}) {
    const settings = { cols: options.cols, rows: options.rows, scale: options.scale, showClock: options.showClock !== false };
    const hits = { pagePrev: null, pageNext: null };
    function draw(model) {
      // Clear first, including when input/layout validation fails, so stale hit regions cannot survive.
      hits.pagePrev = null; hits.pageNext = null;
      const ctx = canvas.getContext('2d'), L = layout(canvas.width, canvas.height, settings);
      const { W, H, padX } = L;
      const sessions = Array.isArray(model.sessions) ? model.sessions : [];
      const cells = L.cols * L.rows;
      const pages = Number.isInteger(model.pages) && model.pages > 0 ? model.pages : Math.max(1, Math.ceil(sessions.length / cells));
      const page = Math.min(pages - 1, Math.max(0, Number.isInteger(model.page) ? model.page : 0));
      ctx.fillStyle = BG; ctx.fillRect(0, 0, W, H); ctx.textBaseline = 'middle';
      const list = sessions.slice(page * cells, page * cells + cells);
      if (list.length === 0) {
        ctx.textAlign = 'center'; ctx.font = L.fName; ctx.fillStyle = '#4a4a4a';
        ctx.fillText('no active sessions', W / 2, L.bodyH / 2);
      } else {
        for (let i = 0; i < list.length; i++) {
          const c = i % L.cols, r = Math.floor(i / L.cols);
          drawCell(ctx, L, list[i] || {}, padX + c * (L.colW + L.gap), r * L.rowH, L.colW, L.rowH);
        }
        ctx.fillStyle = RULE;
        const usedRows = Math.ceil(list.length / L.cols), vTop = L.px(4);
        const vBottom = Math.min(L.bodyH - L.px(4), usedRows * L.rowH - L.px(4));
        for (let c = 1; c < L.cols; c++) {
          const sepX = Math.round(padX + c * L.colW + (c - 0.5) * L.gap);
          if (vBottom > vTop) ctx.fillRect(sepX, vTop, 1, vBottom - vTop);
        }
        const hInset = L.px(7);
        for (let r = 1; r < usedRows; r++) ctx.fillRect(hInset, Math.round(r * L.rowH), W - hInset * 2, 1);
      }
      ctx.fillStyle = RULE; ctx.fillRect(0, L.footerY, W, 1);
      const fy = L.footerY + L.footerH / 2, f = model.fresh || { ok: false, label: 'no data', text: '' };
      ctx.font = L.fFoot; ctx.textAlign = 'left'; ctx.fillStyle = f.ok ? '#4f7a4f' : STALE_FG;
      ctx.fillText((f.ok ? '● ' : '▲ ') + text(f.label), L.footPadX, fy);
      let clockW = 0;
      if (settings.showClock) {
        const now = model.now ?? new Date();
        ctx.textAlign = 'right'; ctx.fillStyle = FG_DIM; ctx.font = L.fClock;
        ctx.fillText(hhmm(now), W - L.footPadX, fy); clockW = ctx.measureText(hhmm(now)).width;
      }
      ctx.font = L.fFoot; ctx.textAlign = 'center';
      if (pages > 1) {
        const label = `${page + 1}/${pages}`, lw = ctx.measureText(label).width, armGap = L.px(9);
        ctx.fillStyle = FG_DIM; ctx.fillText(label, W / 2, fy);
        const canPrev = page > 0, canNext = page < pages - 1, ax = L.px(4), ay = L.px(4);
        const lx = W / 2 - lw / 2 - armGap, rx = W / 2 + lw / 2 + armGap;
        tri(ctx, lx, fy, -ax, ay, canPrev ? FG_PROJ : RULE_DIM);
        tri(ctx, rx, fy, ax, ay, canNext ? FG_PROJ : RULE_DIM);
        const hr = L.px(14);
        if (canPrev) hits.pagePrev = { x: lx - hr, y: fy - hr, w: hr * 2, h: hr * 2 };
        if (canNext) hits.pageNext = { x: rx - hr, y: fy - hr, w: hr * 2, h: hr * 2 };
      } else if (!f.ok) {
        ctx.fillStyle = STALE_FG;
        ctx.fillText(clip(ctx, f.text, Math.max(0, W - L.footPadX * 2 - clockW * 2 - L.px(20))), W / 2, fy);
      }
    }
    return Object.freeze({ draw, hits });
  }
  globalThis.AgentSessionView = Object.freeze({ COLOR, BG, FG, FG_DIM, FG_PROJ, RULE, RULE_DIM, STALE_FG,
    CELLS, drawAgentIcon, clip, dur, hhmm, drawCell, layout, hitTest, createRenderer });
})();
