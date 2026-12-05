(() => {
  'use strict';

  let lastUrl = '';
  let fabEl = null;
  let drawerEl = null;
  let enabled = true;
  let currentCtx = null;
  let lastFabKey = '';
  let pointerDownOnFab = false;
  let pointerResetTimer = null;

  let pointerReleaseTimer = null;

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

  function isInsideExtensionOverlay(target) {
    if (!target || typeof target !== 'object') return false;
    return Boolean((fabEl && fabEl.contains(target)) || (drawerEl && drawerEl.contains(target)));
  }

  function markFabPointerDown() {
    pointerDownOnFab = true;
    clearTimeout(pointerResetTimer);
    clearTimeout(pointerReleaseTimer);
    pointerResetTimer = setTimeout(() => {
      pointerDownOnFab = false;
      tick();
    }, 1500);
  }

  function clearFabPointerDown() {
    pointerDownOnFab = false;
    clearTimeout(pointerResetTimer);
    clearTimeout(pointerReleaseTimer);
  }

  function scheduleClearFabPointerDown() {
    if (!pointerDownOnFab) return;
    clearTimeout(pointerReleaseTimer);
    pointerReleaseTimer = setTimeout(() => {
      clearFabPointerDown();
      tick();
    }, 50);
  }

  // Isolate extension overlay from host page's Radix UI DismissableLayer:
  // Langfuse v4 Peek <Sheet modal={false}> suppresses onPointerDownOutside,
  // but still closes on document-level `focusin` (onFocusOutside) and `Escape`.
  // Intercepting at window capture phase guarantees document listeners never see
  // focus entering our FAB/drawer/iframe or Escape while our drawer is open.
  window.addEventListener(
    'focusin',
    (e) => {
      if (isInsideExtensionOverlay(e.target)) {
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    },
    true,
  );

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && drawerEl) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeDrawer();
      }
    },
    true,
  );

  window.addEventListener('pointerup', scheduleClearFabPointerDown, true);
  window.addEventListener('pointercancel', scheduleClearFabPointerDown, true);

  function isolateOverlayEvents(el, { preventFocus = true } = {}) {
    if (!el) return;
    const stopOnly = (e) => {
      e.stopPropagation();
    };
    const stopAndPreventFocus = (e) => {
      e.stopPropagation();
      // Prevent mouse-click focus from moving out of Langfuse's Peek Sheet
      // (called on mousedown rather than pointerdown so click synthesis is untouched)
      if (preventFocus && !(e.target instanceof HTMLIFrameElement)) {
        e.preventDefault();
      }
    };
    el.addEventListener('pointerdown', stopOnly);
    el.addEventListener('mousedown', stopAndPreventFocus);
    el.addEventListener('touchstart', stopOnly, { passive: true });
    el.addEventListener('pointerup', stopOnly);
    el.addEventListener('mouseup', stopOnly);
    el.addEventListener('click', stopOnly);
    el.addEventListener('focusin', stopOnly);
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

      const peek = u.searchParams.get('peek') || null;
      const obsParam = u.searchParams.get('observation') || null;
      const traceIdParam = u.searchParams.get('traceId') || null;

      let traceId = null;
      let sessionId = null;
      let observationId = obsParam || null;

      if (section === 'sessions') {
        if (pathId) sessionId = pathId;
        traceId = traceIdParam || peek || null;
      } else if (section === 'traces') {
        if (pathId) {
          traceId = pathId;
        } else if (traceIdParam) {
          traceId = traceIdParam;
          observationId = obsParam || peek || null;
        } else if (peek && obsParam !== peek) {
          traceId = peek;
        }
      } else if (section === 'observations') {
        traceId = traceIdParam || null;
        observationId = obsParam || peek || null;
      }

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
      lastFabKey = '';
      updateFab();
    }
  }

  function openDrawer(ctx) {
    if (!ctx) return;
    closeDrawer();
    const backdrop = document.createElement('div');
    backdrop.className = 'zlf-drawer-backdrop';
    backdrop.tabIndex = -1;
    isolateOverlayEvents(backdrop, { preventFocus: true });
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeDrawer();
    });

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
    btnTab.tabIndex = -1;
    btnTab.textContent = '↗ 新标签页全屏';
    btnTab.onclick = (e) => {
      e.stopPropagation();
      sendMsg({ type: 'OPEN_URL', url: buildViewerUrl(ctx, 'tab') }).catch(() => {});
      closeDrawer();
    };

    const btnClose = document.createElement('button');
    btnClose.type = 'button';
    btnClose.tabIndex = -1;
    btnClose.textContent = '↩ 返回 Langfuse 原生 (Esc)';
    btnClose.onclick = (e) => {
      e.stopPropagation();
      closeDrawer();
    };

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
    lastFabKey = '';
    updateFab();
  }

  window.addEventListener('message', (e) => {
    if (e?.data?.type === 'ZLF_CLOSE_DRAWER') closeDrawer();
  });

  function updateFab() {
    if (pointerDownOnFab) return;

    if (!enabled) {
      if (fabEl) { fabEl.remove(); fabEl = null; lastFabKey = ''; }
      return;
    }
    const ctx = parseLangfuseLocation();
    if (!ctx) {
      // Keep FAB intact while our drawer is open so user can always click "返回"
      if (drawerEl) return;
      currentCtx = null;
      if (fabEl) { fabEl.remove(); fabEl = null; lastFabKey = ''; }
      return;
    }
    currentCtx = ctx;

    const isOpen = Boolean(drawerEl);
    const nextKey = `${ctx.projectId}|${ctx.traceId || ''}|${ctx.sessionId || ''}|${isOpen ? '1' : '0'}`;
    if (fabEl && nextKey === lastFabKey) {
      return;
    }
    lastFabKey = nextKey;

    if (!fabEl) {
      fabEl = document.createElement('div');
      fabEl.className = 'zlf-lf-fab';
      fabEl.tabIndex = -1;
      isolateOverlayEvents(fabEl, { preventFocus: true });
      fabEl.addEventListener('pointerdown', markFabPointerDown, true);
      document.body.appendChild(fabEl);
    }

    fabEl.innerHTML = '';

    const btnDrawer = document.createElement('button');
    btnDrawer.type = 'button';
    btnDrawer.tabIndex = -1;
    btnDrawer.className = `zlf-lf-btn${isOpen ? ' zlf-lf-btn-back' : ''}`;
    btnDrawer.textContent = isOpen ? '↩ 返回 Langfuse 原生' : '✨ Agent 对话模式';
    btnDrawer.title = isOpen
      ? '关闭对话模式，立刻切回 Langfuse 原生视图（或按 Esc）'
      : '在当前页展开可视化 Agent 对话回放抽屉';
    btnDrawer.onclick = (e) => {
      e.stopPropagation();
      clearFabPointerDown();
      if (drawerEl) closeDrawer();
      else openDrawer(currentCtx || ctx);
    };

    const btnTab = document.createElement('button');
    btnTab.type = 'button';
    btnTab.tabIndex = -1;
    btnTab.className = 'zlf-lf-btn-ghost';
    btnTab.textContent = '↗ 新标签页';
    btnTab.title = '在新标签页全屏打开 Agent 对话回放';
    btnTab.onclick = (e) => {
      e.stopPropagation();
      clearFabPointerDown();
      sendMsg({ type: 'OPEN_URL', url: buildViewerUrl(currentCtx || ctx, 'tab') }).catch(() => {});
      if (drawerEl) closeDrawer();
    };

    fabEl.appendChild(btnDrawer);
    fabEl.appendChild(btnTab);
  }

  function tick() {
    if (pointerDownOnFab) return;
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
