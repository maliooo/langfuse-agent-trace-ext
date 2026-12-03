(() => {
  'use strict';

  let lastUrl = '';
  let fabEl = null;
  let drawerEl = null;
  let enabled = true;

  function sendMsg(msg) {
    return new Promise((resolve, reject) => {
      if (!chrome?.runtime?.id) return reject(new Error('扩展已重新加载'));
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!resp?.ok) return reject(new Error(resp?.error || '请求失败'));
        resolve(resp.data);
      });
    });
  }

  function parseLangfuseLocation() {
    try {
      const u = new URL(location.href);
      const m = u.pathname.match(/^\/project\/([^/]+)\/(traces|sessions|observations)(?:\/([^/]+))?\/?$/);
      if (!m) return null;
      const projectId = decodeURIComponent(m[1]);
      const section = m[2];
      const pathId = m[3] ? decodeURIComponent(m[3]) : null;
      const baseUrl = `${u.protocol}//${u.host}`;

      const traceId = section === 'traces'
        ? (pathId || u.searchParams.get('traceId') || null)
        : u.searchParams.get('traceId') || null;
      const sessionId = section === 'sessions' ? pathId : null;
      const observationId = u.searchParams.get('observation') || u.searchParams.get('peek') || null;

      if (!traceId && !sessionId) return null;
      return { baseUrl, projectId, section, traceId, sessionId, observationId };
    } catch {
      return null;
    }
  }

  function buildViewerUrl(ctx, mode) {
    const p = new URLSearchParams();
    p.set('mode', mode);
    if (ctx.baseUrl) p.set('baseUrl', ctx.baseUrl);
    if (ctx.projectId) p.set('projectId', ctx.projectId);
    if (ctx.sessionId) p.set('sessionId', ctx.sessionId);
    if (ctx.traceId) p.set('traceId', ctx.traceId);
    if (ctx.observationId) p.set('observationId', ctx.observationId);
    return chrome.runtime.getURL(`src/viewer/viewer.html?${p.toString()}`);
  }

  function closeDrawer() {
    if (drawerEl) {
      drawerEl.remove();
      drawerEl = null;
      updateFab();
    }
  }

  function openDrawer(ctx) {
    closeDrawer();
    const backdrop = document.createElement('div');
    backdrop.className = 'zlf-drawer-backdrop';
    backdrop.onclick = (e) => {
      if (e.target === backdrop) closeDrawer();
    };

    const panel = document.createElement('div');
    panel.className = 'zlf-drawer-panel';

    const bar = document.createElement('div');
    bar.className = 'zlf-drawer-bar';
    const left = document.createElement('div');
    left.className = 'zlf-drawer-bar-left';
    left.textContent = ctx.sessionId
      ? `✨ Agent 对话模式 · Session ${ctx.sessionId}`
      : `✨ Agent 对话模式 · Trace ${ctx.traceId}`;

    const actions = document.createElement('div');
    actions.className = 'zlf-drawer-bar-actions';

    const btnTab = document.createElement('button');
    btnTab.type = 'button';
    btnTab.textContent = '↗ 新标签页全屏';
    btnTab.onclick = () => {
      sendMsg({ type: 'OPEN_URL', url: buildViewerUrl(ctx, 'tab') }).catch(() => {});
      closeDrawer();
    };

    const btnClose = document.createElement('button');
    btnClose.type = 'button';
    btnClose.textContent = '↩ 返回 Langfuse 原生 (Esc)';
    btnClose.onclick = closeDrawer;

    actions.appendChild(btnTab);
    actions.appendChild(btnClose);
    bar.appendChild(left);
    bar.appendChild(actions);

    const iframe = document.createElement('iframe');
    iframe.className = 'zlf-drawer-iframe';
    iframe.src = buildViewerUrl(ctx, 'drawer');

    panel.appendChild(bar);
    panel.appendChild(iframe);
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    drawerEl = backdrop;
    updateFab();
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDrawer();
  });
  window.addEventListener('message', (e) => {
    if (e?.data?.type === 'ZLF_CLOSE_DRAWER') closeDrawer();
  });

  function updateFab() {
    if (!enabled) {
      if (fabEl) { fabEl.remove(); fabEl = null; }
      return;
    }
    const ctx = parseLangfuseLocation();
    if (!ctx) {
      if (fabEl) { fabEl.remove(); fabEl = null; }
      return;
    }

    if (!fabEl) {
      fabEl = document.createElement('div');
      fabEl.className = 'zlf-lf-fab';
      document.body.appendChild(fabEl);
    }

    fabEl.innerHTML = '';

    const isOpen = Boolean(drawerEl);
    const btnDrawer = document.createElement('button');
    btnDrawer.type = 'button';
    btnDrawer.className = `zlf-lf-btn${isOpen ? ' zlf-lf-btn-back' : ''}`;
    btnDrawer.textContent = isOpen ? '↩ 返回 Langfuse 原生' : '✨ Agent 对话模式';
    btnDrawer.title = isOpen
      ? '关闭对话模式，立刻切回 Langfuse 原生视图（或按 Esc）'
      : '在当前页展开可视化 Agent 对话回放抽屉';
    btnDrawer.onclick = () => (isOpen ? closeDrawer() : openDrawer(ctx));

    const btnTab = document.createElement('button');
    btnTab.type = 'button';
    btnTab.className = 'zlf-lf-btn-ghost';
    btnTab.textContent = '↗ 新标签页';
    btnTab.title = '在新标签页全屏打开 Agent 对话回放';
    btnTab.onclick = () => {
      sendMsg({ type: 'OPEN_URL', url: buildViewerUrl(ctx, 'tab') }).catch(() => {});
      if (isOpen) closeDrawer();
    };

    fabEl.appendChild(btnDrawer);
    fabEl.appendChild(btnTab);
  }

  function tick() {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      updateFab();
    }
  }

  async function init() {
    try {
      const cfg = await sendMsg({ type: 'GET_CONFIG' });
      enabled = cfg?.preferences?.showLangfuseOverlayButton !== false;
    } catch {
      enabled = true;
    }
    tick();
    setInterval(tick, 450);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
