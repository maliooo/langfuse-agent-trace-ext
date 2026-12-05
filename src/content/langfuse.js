(() => {
  'use strict';

  let lastUrl = '';
  let fabEl = null;
  let drawerEl = null;
  let drawerIframeEl = null;
  let drawerRouteIdentity = '';
  let drawerConfigVersion = null;
  let drawerLoadedMeta = null;
  let enabled = false;
  let configReady = false;
  let allowedLangfuseBaseUrls = []; // fail-closed: only configured env baseUrls allow overlay UI
  let lastSwConfigVersion = 0;
  let configEventCount = 0;
  let initRetryTimer = null;
  let initRetryCount = 0;
  let currentCtx = null;
  let lastFabKey = '';
  let pointerDownOnFab = false;
  let pendingFabUpdate = false;
  let pointerResetTimer = null;
  let pointerReleaseTimer = null;
  let reconcileInFlight = false;
  let drawerOpenInFlight = false;

  function safeDecode(seg) {
    try {
      return decodeURIComponent(seg);
    } catch {
      return null;
    }
  }

  function canonicalBaseUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      const p = u.pathname.replace(/\/+$/, '');
      return `${u.origin}${p === '/' ? '' : p}`;
    } catch {
      return '';
    }
  }

  function isAllowedLangfuseBase(baseUrl) {
    if (!configReady || !Array.isArray(allowedLangfuseBaseUrls) || allowedLangfuseBaseUrls.length === 0) {
      return false;
    }
    const norm = canonicalBaseUrl(baseUrl);
    if (!norm) return false;
    return allowedLangfuseBaseUrls.includes(norm);
  }

  function ctxRouteIdentity(ctx) {
    if (!ctx) return '';
    return `${ctx.baseUrl || ''}|${ctx.projectId || ''}|${ctx.traceId || ''}|${ctx.sessionId || ''}|${ctx.observationId || ''}`;
  }

  function sendMsg(msg) {
    return new Promise((resolve, reject) => {
      if (!chrome?.runtime?.id) return reject(new Error('扩展已重新加载'));
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!resp?.ok) {
          const err = new Error(resp?.error || '请求失败');
          if (resp?.code) err.code = resp.code;
          return reject(err);
        }
        resolve(resp.data);
      });
    });
  }

  function isConfigChangedErr(err) {
    return err?.code === 'CONFIG_CHANGED' || /配置已变更/.test(String(err?.message || ''));
  }

  async function reconcileConfigFromSw() {
    if (reconcileInFlight) return false;
    reconcileInFlight = true;
    const startEvtCount = configEventCount;
    try {
      const cfg = await sendMsg({ type: 'GET_PREFERENCES' });
      if (shouldAcceptConfigPayload(cfg, { isInitial: true, initEvtCount: startEvtCount })) {
        applyPublicPrefsPayload(cfg, { isInitial: false });
      }
      lastUrl = '';
      lastFabKey = '';
      updateFab({ forceCleanup: true });
      return true;
    } catch {
      return false;
    } finally {
      reconcileInFlight = false;
    }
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
      if (pendingFabUpdate) {
        pendingFabUpdate = false;
        updateFab();
      } else {
        tick();
      }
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
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      const m = u.pathname.match(/^(.*?)\/project\/([^/]+)\/(traces|sessions|observations)(?:\/([^/]+))?\/?$/);
      if (!m) return null;
      const prefix = m[1].replace(/\/+$/, '');
      const projectId = safeDecode(m[2]);
      if (!projectId) return null;
      const section = m[3];
      const pathId = m[4] ? safeDecode(m[4]) : null;
      if (m[4] && !pathId) return null;
      const baseUrl = `${u.protocol}//${u.host}${prefix}`;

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
        observationId = obsParam || pathId || peek || null;
      }

      if (!traceId && !sessionId) return null;
      return { baseUrl, projectId, section, traceId, sessionId, observationId };
    } catch {
      return null;
    }
  }

  function buildViewerUrl(ctx, mode, cfgVerOverride = null) {
    const p = new URLSearchParams();
    p.set('mode', mode);
    if (ctx.baseUrl) p.set('baseUrl', ctx.baseUrl);
    if (ctx.projectId) p.set('projectId', ctx.projectId);
    if (ctx.sessionId) p.set('sessionId', ctx.sessionId);
    if (ctx.traceId) p.set('traceId', ctx.traceId);
    if (ctx.observationId) p.set('observationId', ctx.observationId);
    const verToUse = cfgVerOverride != null ? cfgVerOverride : (lastSwConfigVersion > 0 ? lastSwConfigVersion : null);
    if (verToUse != null) p.set('configVersion', String(verToUse));
    return chrome.runtime.getURL(`src/viewer/viewer.html?${p.toString()}`);
  }

  function closeDrawer() {
    if (drawerEl) {
      drawerEl.remove();
      drawerEl = null;
      drawerIframeEl = null;
      drawerRouteIdentity = '';
      drawerConfigVersion = null;
      drawerLoadedMeta = null;
      lastFabKey = '';
      updateFab();
    }
  }

  function openDrawer(ctx) {
    if (!ctx) return;
    closeDrawer();
    const openedCfgVer = lastSwConfigVersion > 0 ? lastSwConfigVersion : null;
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
      const liveCtx = verifyLiveLangfuseCtx(ctx);
      if (!liveCtx) return;
      // Pin fullscreen handoff strictly to the drawer's opened config revision!
      // If config changed while the drawer was open, close the stale drawer instead of reading under R+1.
      if (openedCfgVer != null && lastSwConfigVersion > 0 && lastSwConfigVersion !== openedCfgVer) {
        closeDrawer();
        return;
      }
      const meta =
        drawerLoadedMeta &&
        (!liveCtx.projectId || !drawerLoadedMeta.projectId || drawerLoadedMeta.projectId === liveCtx.projectId)
          ? drawerLoadedMeta
          : null;
      const expectedCfgVer = openedCfgVer != null ? openedCfgVer : (lastSwConfigVersion > 0 ? lastSwConfigVersion : undefined);
      sendMsg({
        type: 'OPEN_VIEWER',
        payload: {
          ...(meta?.envId ? { envId: meta.envId } : {}),
          baseUrl: liveCtx.baseUrl,
          projectId: liveCtx.projectId,
          ...(meta?.projectSlotIdx != null ? { projectSlotIdx: meta.projectSlotIdx } : {}),
          sessionId: liveCtx.sessionId,
          traceId: liveCtx.traceId,
          observationId: liveCtx.observationId,
          mode: 'tab',
          ...(expectedCfgVer != null ? { configVersion: expectedCfgVer } : {}),
        },
      }).catch((err) => {
        if (isConfigChangedErr(err)) void reconcileConfigFromSw();
      });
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
    iframe.src = buildViewerUrl(ctx, 'drawer', openedCfgVer);

    panel.appendChild(bar);
    panel.appendChild(iframe);
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    drawerEl = backdrop;
    drawerIframeEl = iframe;
    drawerRouteIdentity = ctxRouteIdentity(ctx);
    drawerConfigVersion = openedCfgVer;
    drawerLoadedMeta = null;
    lastFabKey = '';
    updateFab();
  }

  window.addEventListener('message', (e) => {
    if (!e?.data || (e.data.type !== 'ZLF_CLOSE_DRAWER' && e.data.type !== 'ZLF_DRAWER_STATE')) return;
    if (!drawerEl || !drawerIframeEl || e.source !== drawerIframeEl.contentWindow) return;
    try {
      const expectedOrigin = new URL(drawerIframeEl.src).origin;
      if (e.origin !== expectedOrigin) return;
    } catch {
      return;
    }
    if (e.data.type === 'ZLF_CLOSE_DRAWER') {
      closeDrawer();
      return;
    }
    if (e.data.type === 'ZLF_DRAWER_STATE') {
      const reportedVer = e.data.configVersion != null ? Number(e.data.configVersion) : null;
      if (drawerConfigVersion != null && reportedVer != null && reportedVer !== drawerConfigVersion) return;
      const slot = e.data.projectSlotIdx;
      const validSlot =
        slot !== undefined && slot !== null && String(slot).trim() !== '' && Number.isSafeInteger(Number(slot)) && Number(slot) >= 0
          ? Number(slot)
          : null;
      drawerLoadedMeta = {
        envId: typeof e.data.envId === 'string' ? e.data.envId : '',
        projectId: typeof e.data.projectId === 'string' ? e.data.projectId : '',
        projectSlotIdx: validSlot,
      };
    }
  });

  function verifyLiveLangfuseCtx(expectedCtx) {
    const live = parseLangfuseLocation();
    if (!enabled || !live || !isAllowedLangfuseBase(live.baseUrl)) {
      lastUrl = location.href;
      closeDrawer();
      updateFab({ forceCleanup: true });
      return null;
    }
    if (expectedCtx && ctxRouteIdentity(live) !== ctxRouteIdentity(expectedCtx)) {
      lastUrl = location.href;
      closeDrawer();
      updateFab({ forceCleanup: true });
      return null;
    }
    return live;
  }

  function removeAllOverlayUi() {
    if (drawerEl) {
      drawerEl.remove();
      drawerEl = null;
      drawerIframeEl = null;
      drawerRouteIdentity = '';
      drawerConfigVersion = null;
      drawerLoadedMeta = null;
    }
    if (fabEl) {
      fabEl.remove();
      fabEl = null;
      lastFabKey = '';
    }
    currentCtx = null;
  }

  function updateFab({ forceCleanup = false } = {}) {
    if (!enabled) {
      clearFabPointerDown();
      pendingFabUpdate = false;
      removeAllOverlayUi();
      return;
    }
    if (pointerDownOnFab && !forceCleanup) {
      pendingFabUpdate = true;
      return;
    }
    const ctx = parseLangfuseLocation();
    if (!ctx || !isAllowedLangfuseBase(ctx.baseUrl)) {
      removeAllOverlayUi();
      return;
    }
    // If SPA navigated to a different trace/session/observation while drawer was open, close stale drawer
    if (drawerEl && drawerRouteIdentity && ctxRouteIdentity(ctx) !== drawerRouteIdentity) {
      drawerEl.remove();
      drawerEl = null;
      drawerIframeEl = null;
      drawerRouteIdentity = '';
      drawerConfigVersion = null;
      drawerLoadedMeta = null;
      lastFabKey = '';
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
    btnDrawer.onclick = async (e) => {
      e.stopPropagation();
      clearFabPointerDown();
      if (drawerEl) {
        closeDrawer();
        return;
      }
      if (drawerOpenInFlight) return;
      const initialLive = verifyLiveLangfuseCtx(currentCtx || ctx);
      if (!initialLive) return;
      drawerOpenInFlight = true;
      try {
        const startEvtCount = configEventCount;
        let freshCfg;
        try {
          freshCfg = await sendMsg({ type: 'GET_PREFERENCES' });
        } catch {
          // Do NOT open drawer with stale cached preferences when live preference verification fails!
          return;
        }
        if (!freshCfg) return;
        if (shouldAcceptConfigPayload(freshCfg, { isInitial: true, initEvtCount: startEvtCount })) {
          applyPublicPrefsPayload(freshCfg, { isInitial: false });
        }
        if (!enabled) return;
        const postLive = verifyLiveLangfuseCtx(initialLive);
        if (!postLive) return;
        openDrawer(postLive);
      } finally {
        drawerOpenInFlight = false;
      }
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
      const liveCtx = verifyLiveLangfuseCtx(currentCtx || ctx);
      if (!liveCtx) return;
      const expectedCfgVer = lastSwConfigVersion > 0 ? lastSwConfigVersion : undefined;
      sendMsg({
        type: 'OPEN_VIEWER',
        payload: {
          baseUrl: liveCtx.baseUrl,
          projectId: liveCtx.projectId,
          sessionId: liveCtx.sessionId,
          traceId: liveCtx.traceId,
          observationId: liveCtx.observationId,
          mode: 'tab',
          ...(expectedCfgVer != null ? { configVersion: expectedCfgVer } : {}),
        },
      }).catch((err) => {
        if (isConfigChangedErr(err)) void reconcileConfigFromSw();
      });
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

  function shouldAcceptConfigPayload(payload, { isInitial = false, initEvtCount = 0 } = {}) {
    const ver = typeof payload?.configVersion === 'number' ? payload.configVersion : null;
    if (isInitial) {
      if (configEventCount !== initEvtCount && (ver == null || ver <= lastSwConfigVersion)) {
        return false;
      }
    } else if (ver != null && ver < lastSwConfigVersion) {
      return false;
    }
    return true;
  }

  function applyPublicPrefsPayload(payload, { isInitial = false } = {}) {
    const ver = typeof payload?.configVersion === 'number' ? payload.configVersion : null;
    if (ver != null && ver > lastSwConfigVersion) lastSwConfigVersion = ver;
    if (!isInitial) configEventCount++;
    configReady = true;
    clearTimeout(initRetryTimer);
    initRetryTimer = null;

    enabled = payload?.preferences?.showLangfuseOverlayButton !== false;
    allowedLangfuseBaseUrls = Array.isArray(payload?.langfuseBaseUrls)
      ? payload.langfuseBaseUrls.map(canonicalBaseUrl).filter(Boolean)
      : [];
  }

  async function loadInitialConfig() {
    if (configReady) return;
    const initEvtCount = configEventCount;
    try {
      const cfg = await sendMsg({ type: 'GET_PREFERENCES' });
      if (!shouldAcceptConfigPayload(cfg, { isInitial: true, initEvtCount })) return;
      applyPublicPrefsPayload(cfg, { isInitial: true });
      lastUrl = '';
      lastFabKey = '';
      tick();
    } catch {
      if (configReady) return;
      // Fail-closed: remain hidden until valid config is fetched; retry with bounded backoff
      if (initRetryCount < 5) {
        const delay = Math.min(15000, 1500 * Math.pow(2, initRetryCount));
        initRetryCount++;
        clearTimeout(initRetryTimer);
        initRetryTimer = setTimeout(loadInitialConfig, delay);
      }
    }
  }

  function init() {
    if (chrome?.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener((msg) => {
        if (msg?.type === 'LF_EXT_CONFIG_UPDATED' && msg.payload) {
          if (!shouldAcceptConfigPayload(msg.payload, { isInitial: false })) return;
          applyPublicPrefsPayload(msg.payload, { isInitial: false });
          lastUrl = '';
          lastFabKey = '';
          updateFab({ forceCleanup: true });
        }
      });
    }
    void loadInitialConfig();
    setInterval(tick, 450);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
