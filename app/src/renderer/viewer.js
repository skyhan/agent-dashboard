'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const api = window.viewer;
  const tray = location.hash === '#tray';
  document.body.classList.toggle('tray', tray);
  if (!api) { $('connection').textContent = '桌面接口未连接'; return; }
  let state;
  let signature = '';
  let checking = false;
  let received = false;
  const labels = { BUSY: '运行中', WAITING: '等待处理', ERROR: '异常', IDLE: '空闲' };
  const errorText = error => error?.message || String(error);
  function tab(name) {
    if (tray && name === 'settings') { void api.open('settings'); return; }
    const settings = name === 'settings';
    $('settings').hidden = !settings; $('sessions').hidden = settings;
    $('tab-settings').setAttribute('aria-pressed', String(settings));
    $('tab-sessions').setAttribute('aria-pressed', String(!settings));
  }
  function render(next) {
    state = next;
    const s = next.snapshot;
    $('connection').classList.toggle('online', s.connection === 'online');
    $('connection').textContent = !next.configured ? '尚未配置中心' : s.connection === 'online' ? '已连接 · 实时同步'
      : s.connection === 'connecting' ? '正在连接中心…' : '连接断开 · 自动重连';
    $('pet-toggle').textContent = next.petEnabled ? '隐藏桌宠' : '显示桌宠';
    $('total').textContent = `${s.total} 个会话`;
    $('counts').textContent = `工作 ${s.counts.busy} · 等待 ${s.counts.waiting} · 异常 ${s.counts.error} · 空闲 ${s.counts.idle}`;
    const key = JSON.stringify([next.configured, s.connection, s.sessions]);
    if (key !== signature) {
      signature = key;
      const fragment = document.createDocumentFragment();
      if (!s.sessions.length) {
        const empty = document.createElement('div'); empty.className = 'empty';
        empty.textContent = !next.configured ? '请先在“中心与更新”中填写已有中心地址。'
          : s.connection !== 'online' ? '暂时收不到状态，请检查中心地址、Token 和网络。恢复后将自动同步。'
          : '中心暂无会话。请确认其他电脑上的 Collector 正在上报。';
        fragment.append(empty);
      }
      for (const session of s.sessions) {
        const row = document.createElement('article'); row.className = `session ${session.state}`;
        const top = document.createElement('div'); top.className = 'session-top';
        const title = document.createElement('span'); title.className = 'session-title'; title.textContent = session.title || '未命名会话';
        const status = document.createElement('span'); status.className = 'session-state'; status.textContent = labels[session.state] || session.state;
        top.append(title, status);
        const meta = document.createElement('div'); meta.className = 'session-meta';
        meta.textContent = [session.label, session.device || '未知设备', session.detail].filter(Boolean).join(' · ');
        row.append(top, meta); fragment.append(row);
      }
      $('session-list').replaceChildren(fragment);
    }
    $('version').textContent = `v${next.version}`;
    const phase = next.updateStatus.phase;
    const busy = phase === 'downloading' || phase === 'installing';
    $('check-update').disabled = checking || busy;
    $('install-update').hidden = !next.update || !!next.updateError;
    $('install-update').disabled = busy || phase === 'error';
    $('progress').hidden = phase !== 'downloading';
    $('progress').value = next.updateStatus.percent || 0;
    const message = next.updateError || next.updateStatus.error;
    $('update-result').classList.toggle('error', !!message);
    $('update-result').textContent = message || (phase === 'downloading' ? `正在下载并校验… ${Math.round(next.updateStatus.percent || 0)}%`
      : phase === 'installing' ? '安装程序已启动，即将关闭并更新…'
      : next.update ? `新版本 v${next.update.version} 可用${next.update.notes ? `\n${next.update.notes}` : ''}`
      : phase === 'current' ? '当前已是最新 Windows 查看端版本' : '尚未检查更新');
  }
  $('tab-sessions').addEventListener('click', () => tab('sessions'));
  $('tab-settings').addEventListener('click', () => tab('settings'));
  $('pet-toggle').addEventListener('click', () => { void api.setPet(!state?.petEnabled); });
  $('config-form').addEventListener('submit', async event => {
    event.preventDefault(); $('save').disabled = true; $('save-result').classList.remove('error');
    try {
      const cfg = await api.saveConfig({ centerUrl: $('center-url').value, token: $('center-token').value });
      $('center-url').value = cfg.centerUrl; $('save-result').textContent = '已保存，正在连接中心';
    } catch (error) { $('save-result').textContent = errorText(error); $('save-result').classList.add('error'); }
    finally { $('save').disabled = false; }
  });
  $('save-token').addEventListener('click', async () => {
    $('save-token').disabled = true;
    try { await api.saveUpdateToken($('update-token').value); $('update-result').textContent = '更新令牌已保存'; $('update-result').classList.remove('error'); }
    catch (error) { $('update-result').textContent = errorText(error); $('update-result').classList.add('error'); }
    finally { $('save-token').disabled = false; }
  });
  $('check-update').addEventListener('click', async () => {
    checking = true; $('check-update').disabled = true;
    try { await api.checkUpdate(); }
    catch (error) { $('update-result').textContent = errorText(error); }
    finally { checking = false; if (state) render(state); }
  });
  $('install-update').addEventListener('click', async () => {
    $('install-update').disabled = true;
    try { await api.installUpdate(); }
    catch (error) { $('update-result').textContent = errorText(error); }
  });
  const offState = api.onState(next => { received = true; render(next); });
  const offTab = api.onTab(tab);
  api.getState().then(next => { if (!received) render(next); }).catch(error => { $('connection').textContent = errorText(error); });
  if (!tray) {
    Promise.all([api.readConfig(), api.getUpdateToken()]).then(([cfg, token]) => {
      $('center-url').value = cfg.centerUrl; $('center-token').value = cfg.token; $('update-token').value = token;
      if (!cfg.centerUrl) tab('settings');
    }).catch(error => { $('save-result').textContent = errorText(error); });
  }
  window.addEventListener('pagehide', () => { offState(); offTab(); });
})();
