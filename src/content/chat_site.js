(() => {
  'use strict';

  const EXT_MARKER = 'data-lf-trace-ext';
  let currentUrl = '';
  let currentChatId = null;
  let currentEntryHint = null;
  let currentSessionData = null;
  let truncatedUnmatchedDomKeys = new Set();
  let siteConfig = null;
  let revoked = false;
  let sessionReqSeq = 0;
  let pageConfigVersion = 0;
  let lastSwConfigVersion = 0;
  let configEventCount = 0;
  let configApplied = false;
  let initRetryTimer = null;
  let initRetryCount = 0;
  let mutationObserver = null;
  let domIntervalId = null;
  let pollTimerId = null;
  let pollGen = 0;
  let pollInFlight = false;
  let pollBackoffMs = 6000;
  let runtimeActive = false;
  let prefs = {
    defaultOpenMode: 'tab',
    showPerTurnButtons: true,
    showSidebarHoverButtons: true,
  };
  let openDropdownEl = null;

  function safeDecode(seg) {
    try {
      return decodeURIComponent(seg);
    } catch {
      return null;
    }
  }

  function matchChatTemplate(path, template) {
    const tpl = String(template || '').trim().replace(/\/+$/, '');
    if (!tpl || !tpl.includes('{chatId}')) return null;
    const paramNames = [];
    const escaped = tpl
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\\\{([^}]+)\\\}/g, (_, name) => {
        paramNames.push(name);
        return '([^/]+)';
      });
    const re = new RegExp(`^${escaped.startsWith('/') ? escaped : `/${escaped}`}$`);
    const m = path.match(re);
    if (!m) return null;
    const params = {};
    for (let i = 0; i < paramNames.length; i++) {
      const dec = safeDecode(m[i + 1]);
      if (!dec) return null;
      params[paramNames[i]] = dec;
    }
    return params.chatId ? { chatId: params.chatId, projectId: params.projectId || null } : null;
  }

  function sendMsg(msg) {
    return new Promise((resolve, reject) => {
      if (!chrome?.runtime?.id) return reject(new Error('扩展已重新加载，请刷新页面'));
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

  function isLocationMatchingTarget(expectedChatId, expectedHint) {
    const live = parseChatFromLocation();
    const liveChatId = live && isRealChatId(live.chatId) ? live.chatId : null;
    const liveHint = live?.entryHint || null;
    return liveChatId === expectedChatId && liveHint === (expectedHint || null);
  }

  function isConfigChangedErr(err) {
    return err?.code === 'CONFIG_CHANGED' || /配置已变更/.test(String(err?.message || ''));
  }

  let reconcileInFlight = false;
  let reconcileRetryTimer = null;
  let reconcileRetryCount = 0;
  async function reconcileConfigFromSw({ isRetry = false } = {}) {
    if (reconcileInFlight) return;
    reconcileInFlight = true;
    if (!isRetry) {
      reconcileRetryCount = 0;
      clearTimeout(reconcileRetryTimer);
      reconcileRetryTimer = null;
    }
    // Immediately clear potentially stale rendered UI before fetching fresh config
    closeDropdown();
    removeHeaderBar();
    document.querySelectorAll('.zlf-turn-bar').forEach((el) => el.remove());
    currentSessionData = null;
    const startEvtCount = configEventCount;
    try {
      const cfg = await sendMsg({ type: 'GET_PREFERENCES' });
      if (!shouldAcceptConfigPayload(cfg, { isInitial: true, initEvtCount: startEvtCount })) return;
      reconcileRetryCount = 0;
      clearTimeout(reconcileRetryTimer);
      reconcileRetryTimer = null;
      applyConfigPayload(cfg, { isInitial: false });
    } catch {
      if (configEventCount !== startEvtCount || revoked) return;
      if (currentChatId && isRealChatId(currentChatId)) {
        currentSessionData = {
          chatId: currentChatId,
          error: '配置已变更，正在重新同步…',
          turns: [],
          totalTraces: 0,
        };
        renderHeaderBar();
      }
      if (reconcileRetryCount < 5) {
        const delay = Math.min(15000, 1500 * Math.pow(2, reconcileRetryCount));
        reconcileRetryCount++;
        clearTimeout(reconcileRetryTimer);
        reconcileRetryTimer = setTimeout(() => {
          reconcileRetryTimer = null;
          void reconcileConfigFromSw({ isRetry: true });
        }, delay);
      }
    } finally {
      reconcileInFlight = false;
    }
  }

  function parseChatFromLocation() {
    const path = location.pathname.replace(/\/+$/, '') || '/';
    let m = path.match(/^\/chat\/project\/([^/]+)\/c\/([^/]+)$/);
    if (m) {
      const projectId = safeDecode(m[1]);
      const chatId = safeDecode(m[2]);
      if (projectId && chatId) return { chatId, projectId, entryHint: null };
    }
    m = path.match(/^\/chat\/c\/([^/]+)$/);
    if (m) {
      const chatId = safeDecode(m[1]);
      if (chatId) return { chatId, projectId: null, entryHint: new URLSearchParams(location.search).get('scene') || null };
    }
    m = path.match(/^\/spec\/qa\/([^/]+)$/);
    if (m) {
      const chatId = safeDecode(m[1]);
      if (chatId) return { chatId, projectId: null, entryHint: 'regulation' };
    }
    // Exclude built-in home & project routes BEFORE applying custom chatPathTemplate
    // so /chat/modeling or /chat/project/<id> matches Popup/url_builder.js semantics identically.
    if (/^\/chat(?:\/(image|modeling|report|regulation))?$/.test(path)) {
      return null;
    }
    if (/^\/chat\/project\/([^/]+)$/.test(path)) {
      return null;
    }
    if (siteConfig?.chatPathTemplate) {
      const tplHit = matchChatTemplate(path, siteConfig.chatPathTemplate);
      if (tplHit) {
        return {
          chatId: tplHit.chatId,
          projectId: tplHit.projectId || null,
          entryHint: new URLSearchParams(location.search).get('scene') || null,
        };
      }
    }
    return null;
  }

  function isRealChatId(id) {
    if (!id || id.length < 6) return false;
    return !/^(temp|tmp|local|new)[-_]/i.test(id);
  }

  function parseScrollKey(key) {
    if (!key) return null;
    const m = key.match(/^task-(?:flat|nested):(.+)$/);
    return m ? m[1] : null;
  }

  function fmtDur(sec) {
    const s = Number(sec || 0);
    if (!Number.isFinite(s) || s <= 0) return '0s';
    if (s < 0.9995) return `${Math.round(s * 1000)}ms`;
    if (s < 59.95) return `${s.toFixed(1)}s`;
    const totalSec = Math.round(s);
    return `${Math.floor(totalSec / 60)}m${totalSec % 60}s`;
  }

  function closeDropdown() {
    if (openDropdownEl) {
      openDropdownEl.remove();
      openDropdownEl = null;
    }
  }

  document.addEventListener('click', (e) => {
    if (openDropdownEl && !openDropdownEl.contains(e.target) && !e.target.closest('.zlf-header-bar')) {
      closeDropdown();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDropdown();
  });

  function openViewer(payload, expectedConfigVer = null) {
    const ver = expectedConfigVer ?? (lastSwConfigVersion > 0 ? lastSwConfigVersion : undefined);
    const effectivePayload = {
      mode: prefs.defaultOpenMode || 'tab',
      ...payload,
      ...(ver != null ? { configVersion: ver } : {}),
    };
    sendMsg({ type: 'OPEN_VIEWER', payload: effectivePayload }).catch((err) => {
      if (isConfigChangedErr(err)) {
        void reconcileConfigFromSw();
        return;
      }
      if (effectivePayload.mode === 'sidepanel') {
        sendMsg({ type: 'OPEN_VIEWER', payload: { ...effectivePayload, mode: 'tab' } }).catch((err2) => {
          if (isConfigChangedErr(err2)) void reconcileConfigFromSw();
        });
      } else {
        console.warn('[lf-ext] openViewer failed:', err?.message || err);
      }
    });
  }

  function openLangfuseUrl(url, expectedConfigVer = null) {
    if (!url) return;
    const ver = expectedConfigVer ?? (lastSwConfigVersion > 0 ? lastSwConfigVersion : undefined);
    sendMsg({ type: 'OPEN_URL', url, ...(ver != null ? { configVersion: ver } : {}) }).catch((err) => {
      if (isConfigChangedErr(err)) {
        void reconcileConfigFromSw();
      }
    });
  }

  function stopPolling() {
    pollGen++;
    clearTimeout(pollTimerId);
    pollTimerId = null;
    pollInFlight = false;
  }

  function teardownExtensionUi() {
    revoked = true;
    runtimeActive = false;
    pageConfigVersion++;
    sessionReqSeq++;
    currentSessionData = null;
    currentChatId = null;
    currentEntryHint = null;
    truncatedUnmatchedDomKeys = new Set();
    currentUrl = '';
    clearTimeout(reconcileRetryTimer);
    reconcileRetryTimer = null;
    reconcileRetryCount = 0;
    stopPolling();
    closeDropdown();
    document.querySelectorAll(`[${EXT_MARKER}="1"]`).forEach((el) => el.remove());
    if (mutationObserver) { mutationObserver.disconnect(); mutationObserver = null; }
    if (domIntervalId) { clearInterval(domIntervalId); domIntervalId = null; }
  }

  async function refreshSession(chatId, entryHint, forceRefresh = false) {
    if (revoked || !chatId || !isRealChatId(chatId)) return null;
    const reqSeq = ++sessionReqSeq;
    const reqCfgVer = pageConfigVersion;
    const reqSwCfgVer = lastSwConfigVersion > 0 ? lastSwConfigVersion : undefined;
    const reqHint = entryHint || null;
    // Snapshot DOM turns BEFORE sending the request so any new turn appearing while the request is in-flight
    // is NEVER mistaken for a historical out-of-window turn when the response arrives!
    const preReqDomTurns = Array.from(document.querySelectorAll('[data-turn-id]'))
      .map((el, domIdx) => {
        const turnId = el.getAttribute('data-turn-id') || '';
        const turnNum = el.getAttribute('data-turn-num');
        return { turnId, turnNum, key: `${turnId}|${turnNum || ''}`, domIdx };
      })
      .filter((x) => Boolean(x.turnId));
    const prevTurnsSig = (currentSessionData?.turns || [])
      .map((t) => `${t.turnId || ''}:${(t.traces || []).map((tr) => tr.traceId).join(',')}`)
      .join('|');
    try {
      const data = await sendMsg({
        type: 'RESOLVE_SESSION',
        chatId,
        entryHint: reqHint,
        includeIo: true,
        forceRefresh,
        ...(reqSwCfgVer != null ? { configVersion: reqSwCfgVer } : {}),
      });
      if (
        revoked ||
        reqCfgVer !== pageConfigVersion ||
        reqSeq !== sessionReqSeq ||
        currentChatId !== chatId ||
        (currentEntryHint || null) !== reqHint ||
        !isLocationMatchingTarget(chatId, reqHint)
      ) {
        if (!revoked && !isLocationMatchingTarget(chatId, reqHint)) {
          checkRouteAndDom();
        }
        return null;
      }
      const nextTurnsSig = (data?.turns || [])
        .map((t) => `${t.turnId || ''}:${(t.traces || []).map((tr) => tr.traceId).join(',')}`)
        .join('|');
      currentSessionData = data;
      // On a truncated window, silence ONLY pre-request DOM turns provably OLDER than the returned window
      // (preceding an already-matched turn in DOM order, or turnNum strictly below the window's minimum turnNum).
      // Never silence turns that appeared during/after the request, trail the window, or have uncertain position!
      if (data?.truncated) {
        const knownTurns = data.turns || [];
        if (forceRefresh) {
          let firstMatchedDomIdx = Infinity;
          let minMatchedTurnNum = Infinity;
          for (const kt of knownTurns) {
            const n = Number(kt?.turnNum);
            if (Number.isFinite(n) && n < minMatchedTurnNum) minMatchedTurnNum = n;
          }
          const matchedPreKeys = new Set();
          for (const item of preReqDomTurns) {
            if (findMatchingTurnForDom(knownTurns, item.turnId, item.turnNum)) {
              matchedPreKeys.add(item.key);
              if (item.domIdx < firstMatchedDomIdx) firstMatchedDomIdx = item.domIdx;
              const n = Number(item.turnNum);
              if (Number.isFinite(n) && n < minMatchedTurnNum) minMatchedTurnNum = n;
            }
          }
          for (const item of preReqDomTurns) {
            if (matchedPreKeys.has(item.key)) {
              truncatedUnmatchedDomKeys.delete(item.key);
              continue;
            }
            const itemNum = item.turnNum !== null && item.turnNum !== '' ? Number(item.turnNum) : NaN;
            const isProvablyOlder =
              (firstMatchedDomIdx !== Infinity && item.domIdx < firstMatchedDomIdx) ||
              (minMatchedTurnNum !== Infinity && Number.isFinite(itemNum) && itemNum < minMatchedTurnNum);
            if (isProvablyOlder) {
              truncatedUnmatchedDomKeys.add(item.key);
            }
          }
        }
        // Back off gently if forced truncated polling saw no new traces yet (e.g. delayed ingestion of a new turn)
        if (forceRefresh && nextTurnsSig === prevTurnsSig) {
          pollBackoffMs = Math.min(30000, Math.round(pollBackoffMs * 1.5));
        } else {
          pollBackoffMs = 6000;
        }
      } else {
        truncatedUnmatchedDomKeys.clear();
        pollBackoffMs = 6000;
      }
      renderHeaderBar();
      if (prefs.showPerTurnButtons) {
        renderPerTurnBars();
      }
      return data;
    } catch (err) {
      if (isConfigChangedErr(err)) {
        void reconcileConfigFromSw();
        return null;
      }
      if (
        revoked ||
        reqCfgVer !== pageConfigVersion ||
        reqSeq !== sessionReqSeq ||
        currentChatId !== chatId ||
        !isLocationMatchingTarget(chatId, reqHint)
      ) {
        return null;
      }
      if (/已从插件配置中移除/.test(String(err?.message || ''))) {
        teardownExtensionUi();
        return null;
      }
      pollBackoffMs = Math.min(30000, Math.round(pollBackoffMs * 1.6));
      currentSessionData = { chatId, error: err.message, turns: [], totalTraces: 0 };
      renderHeaderBar();
      return null;
    }
  }

  function escapeText(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function openDropdown(anchorEl) {
    closeDropdown();
    const data = currentSessionData;
    const renderedChatId = currentChatId;
    const renderedHint = currentEntryHint;
    const renderedCfgVer = pageConfigVersion;
    const dataConfigVer = data?.configVersion ?? null;
    if (!renderedChatId || !isLocationMatchingTarget(renderedChatId, renderedHint)) {
      checkRouteAndDom();
      return;
    }
    const guardCurrentTarget = () => {
      if (revoked || pageConfigVersion !== renderedCfgVer || !isLocationMatchingTarget(renderedChatId, renderedHint)) {
        closeDropdown();
        checkRouteAndDom();
        return false;
      }
      return true;
    };
    const dd = document.createElement('div');
    dd.className = 'zlf-dropdown';
    dd.setAttribute(EXT_MARKER, '1');

    const rect = anchorEl.getBoundingClientRect();
    dd.style.top = `${Math.min(window.innerHeight - 100, rect.bottom + 6)}px`;
    dd.style.right = `${Math.max(12, window.innerWidth - rect.right)}px`;

    const head = document.createElement('div');
    head.className = 'zlf-dd-head';
    head.innerHTML = `<span>Langfuse · ${escapeText(data?.project?.label || data?.project?.name || '未匹配')}</span>`;
    const refBtn = document.createElement('button');
    refBtn.className = 'zlf-mini-btn';
    refBtn.textContent = '↻ 刷新';
    refBtn.onclick = async () => {
      if (!guardCurrentTarget()) return;
      truncatedUnmatchedDomKeys.clear();
      refBtn.textContent = '…';
      await refreshSession(renderedChatId, renderedHint, true);
      if (!revoked && pageConfigVersion === renderedCfgVer && currentChatId === renderedChatId && isLocationMatchingTarget(renderedChatId, renderedHint) && anchorEl?.isConnected) {
        openDropdown(anchorEl);
      }
    };
    head.appendChild(refBtn);
    dd.appendChild(head);

    if (data?.sessionUrl) {
      const sBtn = document.createElement('button');
      sBtn.className = 'zlf-dd-session-btn';
      const countLabel = `${data.truncated ? '至少 ' : ''}${data.totalTraces || 0} Traces`;
      sBtn.innerHTML = `<span>↗ 在 Langfuse 打开整个 Session</span><span style="font-weight:400;font-size:11px">${countLabel}</span>`;
      sBtn.onclick = () => {
        if (!guardCurrentTarget()) return;
        openLangfuseUrl(data.sessionUrl, dataConfigVer);
        closeDropdown();
      };
      dd.appendChild(sBtn);
    }

    if (data?.error) {
      const errDiv = document.createElement('div');
      errDiv.style.cssText = 'color:#b91c1c;padding:8px;font-size:12px;';
      errDiv.textContent = `查询失败：${data.error}`;
      dd.appendChild(errDiv);
    } else if (!data?.turns?.length) {
      const empty = document.createElement('div');
      empty.style.cssText = data?.probeErrors?.length
        ? 'color:#b91c1c;padding:10px 8px;font-size:12px;'
        : 'color:#64748b;padding:12px 6px;text-align:center;font-size:12px;';
      empty.textContent = data?.probeErrors?.length
        ? `部分项目查询失败：${data.probeErrors.map((e) => `${e.project}: ${e.error}`).join('；')}`
        : '暂未查到 Trace（刚发出的轮次约 2~5 秒后入库，可点右上角刷新）';
      dd.appendChild(empty);
    } else {
      if (data?.probeErrors?.length) {
        const warnDiv = document.createElement('div');
        warnDiv.style.cssText = 'color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:6px 8px;margin-bottom:6px;font-size:11px;';
        warnDiv.textContent = `⚠ 部分项目探测失败：${data.probeErrors.map((e) => `${e.project}: ${e.error}`).join('；')}`;
        dd.appendChild(warnDiv);
      }
      for (let i = data.turns.length - 1; i >= 0; i--) {
        const turn = data.turns[i];
        const tWrap = document.createElement('div');
        tWrap.className = 'zlf-dd-turn';
        const tHead = document.createElement('div');
        tHead.className = 'zlf-dd-turn-title';
        tHead.innerHTML = `<span>第 ${turn.turnNum ?? '?'} 轮</span><span>${fmtDur(turn.totalLatency)}</span>`;
        tWrap.appendChild(tHead);

        for (const tr of turn.traces) {
          const row = document.createElement('div');
          row.className = 'zlf-dd-item';
          const tagCls =
            tr.role === 'verifier' ? 'zlf-tag-verifier' : tr.role === 'retry' ? 'zlf-tag-retry' : 'zlf-tag-main';
          const main = document.createElement('div');
          main.className = 'zlf-dd-item-main';
          main.innerHTML = `
            <div class="zlf-dd-item-top">
              <span class="zlf-tag ${tagCls}">${escapeText(tr.passLabel || tr.roleLabel)}</span>
              <span>${fmtDur(tr.latency)}</span>
            </div>
            <div class="zlf-dd-item-sub">${escapeText(tr.preview || tr.traceId)}</div>
          `;
          const btns = document.createElement('div');
          btns.style.cssText = 'display:flex;gap:4px;flex-shrink:0;';

          const bView = document.createElement('button');
          bView.className = 'zlf-mini-btn accent';
          bView.textContent = '回放';
          bView.onclick = () => {
            if (!guardCurrentTarget()) return;
            openViewer(
              {
                ...(data.envId ? { envId: data.envId } : {}),
                baseUrl: data.baseUrl,
                projectId: data.project?.id,
                ...(data.projectSlotIdx != null ? { projectSlotIdx: data.projectSlotIdx } : {}),
                sessionId: renderedChatId,
                traceId: tr.traceId,
                turnId: tr.turnId,
              },
              dataConfigVer,
            );
            closeDropdown();
          };

          const bLf = document.createElement('button');
          bLf.className = 'zlf-mini-btn';
          bLf.textContent = '↗';
          bLf.title = '在 Langfuse 中查看此 Trace';
          bLf.onclick = () => {
            if (!guardCurrentTarget()) return;
            openLangfuseUrl(tr.defaultLangfuseUrl, dataConfigVer);
            closeDropdown();
          };

          btns.appendChild(bView);
          btns.appendChild(bLf);
          row.appendChild(main);
          row.appendChild(btns);
          tWrap.appendChild(row);
        }
        dd.appendChild(tWrap);
      }
    }

    document.body.appendChild(dd);
    openDropdownEl = dd;
  }

  function removeHeaderBar() {
    document.querySelectorAll('#lf-ext-header-bar').forEach((el) => el.remove());
  }

  function renderHeaderBar() {
    if (!currentChatId || !isRealChatId(currentChatId)) {
      removeHeaderBar();
      return;
    }

    const actionsHost = document.querySelector('[class*="TaskDetailHeader__actions"]');
    let bar = document.getElementById('lf-ext-header-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'lf-ext-header-bar';
      bar.setAttribute(EXT_MARKER, '1');
    }

    if (actionsHost) {
      bar.className = 'zlf-header-bar';
      if (bar.parentElement !== actionsHost) {
        actionsHost.insertBefore(bar, actionsHost.firstChild);
      }
    } else {
      bar.className = 'zlf-header-bar zlf-floating';
      if (!bar.parentElement) document.body.appendChild(bar);
    }

    const data = currentSessionData;
    const renderedChatId = currentChatId;
    const renderedHint = currentEntryHint;
    const renderedCfgVer = pageConfigVersion;
    const dataConfigVer = data?.configVersion ?? null;
    const guardHeaderClick = () => {
      if (revoked || pageConfigVersion !== renderedCfgVer || !isLocationMatchingTarget(renderedChatId, renderedHint)) {
        checkRouteAndDom();
        return false;
      }
      return true;
    };
    const found = Boolean(data?.found);
    const hasPartialErr = Boolean(data?.probeErrors?.length);
    const projShort = data?.project?.shortLabel || data?.project?.name || 'Langfuse';
    const countLabel = !data
      ? '查询中…'
      : data.error
        ? '连接异常'
        : found
          ? `${projShort} · ${data.truncated ? '至少 ' : ''}${data.totalTraces}${hasPartialErr ? ' ⚠' : ''}`
          : hasPartialErr
            ? `${projShort} · ⚠`
            : `${projShort} · 0`;

    bar.innerHTML = '';

    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = `zlf-badge${found ? '' : ' zlf-muted'}`;
    badge.title = hasPartialErr
      ? `部分项目查询失败，点击展开查看详情`
      : '点击展开本会话全部轮次与 Trace 列表';
    badge.innerHTML = `<span class="zlf-dot${found ? '' : ' zlf-idle'}"></span><span>${escapeText(countLabel)}</span><span>▾</span>`;
    badge.onclick = (e) => {
      e.stopPropagation();
      if (!guardHeaderClick()) return;
      if (openDropdownEl) closeDropdown();
      else openDropdown(bar);
    };

    const btnJump = document.createElement('button');
    btnJump.type = 'button';
    btnJump.className = 'zlf-btn';
    btnJump.textContent = '↗ Langfuse';
    btnJump.title = '一键跳转到 Langfuse 查看对应 Trace / Session';
    btnJump.onclick = (e) => {
      e.stopPropagation();
      if (!guardHeaderClick()) return;
      if (!data) {
        refreshSession(renderedChatId, renderedHint, true).then((fresh) => {
          if (
            !fresh ||
            revoked ||
            currentChatId !== renderedChatId ||
            pageConfigVersion !== renderedCfgVer ||
            !isLocationMatchingTarget(renderedChatId, renderedHint)
          ) {
            return;
          }
          const lt = fresh.turns?.[fresh.turns.length - 1];
          const ltr = lt?.traces?.[lt.traces.length - 1];
          if (fresh.turns?.length === 1 && lt.traces.length === 1 && ltr?.defaultLangfuseUrl) {
            openLangfuseUrl(ltr.defaultLangfuseUrl, fresh.configVersion ?? null);
          } else if (fresh.sessionUrl) {
            openLangfuseUrl(fresh.sessionUrl, fresh.configVersion ?? null);
          }
        });
        return;
      }
      const latestTurn = data.turns?.[data.turns.length - 1];
      const latestTrace = latestTurn?.traces?.[latestTurn.traces.length - 1];
      if (data.turns?.length === 1 && latestTurn.traces.length === 1 && latestTrace?.defaultLangfuseUrl) {
        openLangfuseUrl(latestTrace.defaultLangfuseUrl, dataConfigVer);
      } else if (data.sessionUrl) {
        openLangfuseUrl(data.sessionUrl, dataConfigVer);
      }
    };

    const btnView = document.createElement('button');
    btnView.type = 'button';
    btnView.className = 'zlf-btn zlf-btn-primary';
    btnView.textContent = '👁 对话回放';
    btnView.title = '以可视化 Agent 对话模式查看 Langfuse Trace';
    btnView.onclick = (e) => {
      e.stopPropagation();
      if (!guardHeaderClick()) return;
      openViewer(
        {
          ...(data?.envId ? { envId: data.envId } : {}),
          baseUrl: data?.baseUrl,
          projectId: data?.project?.id,
          ...(data?.projectSlotIdx != null ? { projectSlotIdx: data.projectSlotIdx } : {}),
          sessionId: renderedChatId,
          mode: prefs.defaultOpenMode || 'tab',
        },
        dataConfigVer,
      );
    };

    const btnSide = document.createElement('button');
    btnSide.type = 'button';
    btnSide.className = 'zlf-btn zlf-btn-icon';
    btnSide.textContent = '◧';
    btnSide.title = '在 Chrome 右侧边栏打开对话回放';
    btnSide.onclick = (e) => {
      e.stopPropagation();
      if (!guardHeaderClick()) return;
      openViewer(
        {
          ...(data?.envId ? { envId: data.envId } : {}),
          baseUrl: data?.baseUrl,
          projectId: data?.project?.id,
          ...(data?.projectSlotIdx != null ? { projectSlotIdx: data.projectSlotIdx } : {}),
          sessionId: renderedChatId,
          mode: 'sidepanel',
        },
        dataConfigVer,
      );
    };

    bar.appendChild(badge);
    bar.appendChild(btnJump);
    bar.appendChild(btnView);
    bar.appendChild(btnSide);
  }

  function findMatchingTurnForDom(turns, domTurnId, domTurnNum) {
    if (!Array.isArray(turns) || turns.length === 0) return null;
    if (domTurnId) {
      const exact = turns.find((t) => t?.turnId === domTurnId);
      if (exact) return exact;
    }
    if (domTurnNum != null && String(domTurnNum) !== '') {
      const targetNum = String(domTurnNum);
      return (
        turns.find((t) => {
          if (!t || String(t.turnNum) !== targetNum) return false;
          const candId = String(t.turnId || '').trim();
          const lacksRealTurnId = !candId || candId.startsWith('trace:');
          return !domTurnId || lacksRealTurnId || candId === domTurnId;
        }) || null
      );
    }
    return null;
  }

  function renderPerTurnBars() {
    if (!prefs.showPerTurnButtons || !currentChatId || !isRealChatId(currentChatId)) return;
    const data = currentSessionData;
    const renderedChatId = currentChatId;
    const renderedHint = currentEntryHint;
    const renderedCfgVer = pageConfigVersion;
    const dataConfigVer = data?.configVersion ?? null;
    const guardTurnClick = () => {
      if (revoked || pageConfigVersion !== renderedCfgVer || !isLocationMatchingTarget(renderedChatId, renderedHint)) {
        checkRouteAndDom();
        return false;
      }
      return true;
    };
    const turnEls = document.querySelectorAll('[data-turn-id]');
    turnEls.forEach((turnEl) => {
      const turnId = turnEl.getAttribute('data-turn-id');
      const turnNum = turnEl.getAttribute('data-turn-num');
      if (!turnId) return;

      const matchedTurn = findMatchingTurnForDom(data?.turns, turnId, turnNum);

      let bar = turnEl.querySelector(':scope > .zlf-turn-bar');
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'zlf-turn-bar';
        bar.setAttribute(EXT_MARKER, '1');
        turnEl.appendChild(bar);
      }

      const expectedTurnId = turnId;
      const expectedTurnNum = turnNum;
      const guardThisTurnClick = () => {
        if (!guardTurnClick()) return false;
        const liveTurnId = turnEl.getAttribute('data-turn-id') || '';
        const liveTurnNum = turnEl.getAttribute('data-turn-num');
        if (!turnEl.isConnected || liveTurnId !== expectedTurnId || (expectedTurnNum != null && liveTurnNum !== expectedTurnNum)) {
          renderPerTurnBars();
          return false;
        }
        return true;
      };

      const metaSig = `${renderedChatId}:${renderedHint || ''}:${renderedCfgVer}:${dataConfigVer ?? ''}:${data?.envId || ''}:${data?.projectSlotIdx ?? ''}:${data?.project?.id || ''}:${data?.baseUrl || ''}:${turnNum || ''}`;
      const sig = matchedTurn
        ? `${metaSig}:${turnId}:${matchedTurn.traces.map((t) => `${t.traceId}:${Math.round(t.latency)}`).join(',')}`
        : `${metaSig}:${turnId}:empty:${data?.found ? '1' : '0'}`;
      if (bar.dataset.zlfSig === sig) return;
      bar.dataset.zlfSig = sig;
      bar.innerHTML = '';

      const label = document.createElement('span');
      label.className = 'zlf-turn-label';
      label.textContent = matchedTurn
        ? `⚡ Trace · 第 ${turnNum || matchedTurn.turnNum || '?'} 轮 (${matchedTurn.traces.length} 条 · ${fmtDur(matchedTurn.totalLatency)})`
        : `⚡ Trace · 第 ${turnNum || '?'} 轮`;
      bar.appendChild(label);

      if (matchedTurn) {
        for (const tr of matchedTurn.traces) {
          const tag = document.createElement('span');
          const cls =
            tr.role === 'verifier' ? 'zlf-tag-verifier' : tr.role === 'retry' ? 'zlf-tag-retry' : 'zlf-tag-main';
          tag.className = `zlf-tag ${cls}`;
          tag.textContent = `${tr.passLabel || tr.roleLabel} ${fmtDur(tr.latency)}`;
          tag.style.cursor = 'pointer';
          tag.title = `点击回放 ${tr.passLabel || tr.traceId}`;
          tag.onclick = () => {
            if (!guardThisTurnClick()) return;
            openViewer(
              {
                ...(data?.envId ? { envId: data.envId } : {}),
                baseUrl: data.baseUrl,
                projectId: data.project?.id,
                ...(data?.projectSlotIdx != null ? { projectSlotIdx: data.projectSlotIdx } : {}),
                sessionId: renderedChatId,
                traceId: tr.traceId,
                turnId,
                mode: prefs.defaultOpenMode || 'tab',
              },
              dataConfigVer,
            );
          };
          bar.appendChild(tag);
        }
      }

      const spacer = document.createElement('span');
      spacer.className = 'zlf-turn-spacer';
      bar.appendChild(spacer);

      const bReplay = document.createElement('button');
      bReplay.type = 'button';
      bReplay.className = 'zlf-mini-btn accent';
      bReplay.textContent = '👁 回放本轮';
      bReplay.onclick = () => {
        if (!guardThisTurnClick()) return;
        openViewer(
          {
            ...(data?.envId ? { envId: data.envId } : {}),
            baseUrl: data?.baseUrl,
            projectId: data?.project?.id,
            ...(data?.projectSlotIdx != null ? { projectSlotIdx: data.projectSlotIdx } : {}),
            sessionId: renderedChatId,
            turnId,
            traceId: matchedTurn?.traces?.[0]?.traceId,
            mode: prefs.defaultOpenMode || 'tab',
          },
          dataConfigVer,
        );
      };

      const bJump = document.createElement('button');
      bJump.type = 'button';
      bJump.className = 'zlf-mini-btn';
      bJump.textContent = '↗ Langfuse';
      bJump.onclick = () => {
        if (!guardThisTurnClick()) return;
        if (matchedTurn?.traces?.length === 1 && matchedTurn.traces[0].defaultLangfuseUrl) {
          openLangfuseUrl(matchedTurn.traces[0].defaultLangfuseUrl, dataConfigVer);
        } else if (data?.sessionUrl) {
          openLangfuseUrl(data.sessionUrl, dataConfigVer);
        } else {
          refreshSession(renderedChatId, renderedHint, true).then((fresh) => {
            if (
              !fresh ||
              revoked ||
              currentChatId !== renderedChatId ||
              pageConfigVersion !== renderedCfgVer ||
              !isLocationMatchingTarget(renderedChatId, renderedHint) ||
              !guardThisTurnClick()
            ) {
              return;
            }
            const freshTurn = findMatchingTurnForDom(fresh.turns, turnId, turnNum);
            if (freshTurn?.traces?.length === 1 && freshTurn.traces[0].defaultLangfuseUrl) {
              openLangfuseUrl(freshTurn.traces[0].defaultLangfuseUrl, fresh.configVersion ?? null);
            } else if (fresh.sessionUrl) {
              openLangfuseUrl(fresh.sessionUrl, fresh.configVersion ?? null);
            }
          });
        }
      };

      bar.appendChild(bReplay);
      bar.appendChild(bJump);
    });
  }

  function enhanceSidebarRows() {
    if (!prefs.showSidebarHoverButtons) return;
    const rows = document.querySelectorAll('[data-testid="sider-task-row"]');
    rows.forEach((row) => {
      if (row.querySelector('.zlf-sider-actions')) return;
      const chatId = parseScrollKey(row.getAttribute('data-scroll-key'));
      if (!isRealChatId(chatId)) return;

      const wrap = document.createElement('div');
      wrap.className = 'zlf-sider-actions';
      wrap.setAttribute(EXT_MARKER, '1');

      const btnView = document.createElement('button');
      btnView.type = 'button';
      btnView.className = 'zlf-sider-btn';
      btnView.textContent = '👁';
      btnView.title = '可视化回放此任务的 Langfuse Trace';
      btnView.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const liveChatId = parseScrollKey(row.getAttribute('data-scroll-key'));
        if (!isRealChatId(liveChatId)) return;
        openViewer({ sessionId: liveChatId, mode: prefs.defaultOpenMode || 'tab' });
      };

      const btnLf = document.createElement('button');
      btnLf.type = 'button';
      btnLf.className = 'zlf-sider-btn';
      btnLf.textContent = '↗';
      btnLf.title = '直接跳转到 Langfuse 查看此任务';
      btnLf.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const liveChatId = parseScrollKey(row.getAttribute('data-scroll-key'));
        if (!isRealChatId(liveChatId) || revoked) return;
        const reqCfgVer = pageConfigVersion;
        const reqSwCfgVer = lastSwConfigVersion > 0 ? lastSwConfigVersion : undefined;
        btnLf.textContent = '…';
        try {
          const res = await sendMsg({
            type: 'RESOLVE_SESSION',
            chatId: liveChatId,
            siteOrigin: location.origin,
            includeIo: false,
            ...(reqSwCfgVer != null ? { configVersion: reqSwCfgVer } : {}),
          });
          if (revoked || reqCfgVer !== pageConfigVersion || !row.isConnected) return;
          const currentRowChatId = parseScrollKey(row.getAttribute('data-scroll-key'));
          if (currentRowChatId !== liveChatId) return;
          const target = res.turns?.length === 1 && res.turns[0].traces.length === 1
            ? res.turns[0].traces[0].defaultLangfuseUrl
            : res.sessionUrl;
          if (target) openLangfuseUrl(target, res.configVersion ?? null);
        } catch (err) {
          if (isConfigChangedErr(err)) void reconcileConfigFromSw();
        } finally {
          if (btnLf.isConnected) btnLf.textContent = '↗';
        }
      };

      wrap.appendChild(btnView);
      wrap.appendChild(btnLf);
      row.appendChild(wrap);
    });
  }

  function checkRouteAndDom({ forceRefresh = false } = {}) {
    if (revoked || !configApplied) return;
    const href = location.href;
    if (href !== currentUrl) {
      currentUrl = href;
      closeDropdown();
      const parsed = parseChatFromLocation();
      const nextChatId = parsed && isRealChatId(parsed.chatId) ? parsed.chatId : null;
      const nextHint = parsed?.entryHint || null;
      if (nextChatId !== currentChatId || nextHint !== currentEntryHint) {
        currentChatId = nextChatId;
        currentEntryHint = nextHint;
        currentSessionData = null;
        truncatedUnmatchedDomKeys.clear();
        document.querySelectorAll('.zlf-turn-bar').forEach((el) => el.remove());
        if (currentChatId) {
          renderHeaderBar();
          void refreshSession(currentChatId, currentEntryHint, forceRefresh);
        } else {
          removeHeaderBar();
        }
      }
    }

    if (currentChatId) {
      if (!document.getElementById('lf-ext-header-bar')) {
        renderHeaderBar();
      }
      if (prefs.showPerTurnButtons) {
        renderPerTurnBars();
      } else {
        document.querySelectorAll('.zlf-turn-bar').forEach((el) => el.remove());
      }
    } else {
      removeHeaderBar();
      document.querySelectorAll('.zlf-turn-bar').forEach((el) => el.remove());
    }
    if (prefs.showSidebarHoverButtons) {
      enhanceSidebarRows();
    } else {
      document.querySelectorAll('.zlf-sider-actions').forEach((el) => el.remove());
    }
  }

  function scheduleNextPoll(expectedGen) {
    if (revoked || !runtimeActive || expectedGen !== pollGen) return;
    clearTimeout(pollTimerId);
    pollTimerId = setTimeout(async () => {
      if (revoked || !runtimeActive || expectedGen !== pollGen) return;
      if (!pollInFlight && !reconcileInFlight && !reconcileRetryTimer && currentChatId && currentSessionData) {
        let shouldPoll = false;
        if (currentSessionData.error || !currentSessionData.found) {
          shouldPoll = true;
        } else {
          const domTurnEls = Array.from(document.querySelectorAll('[data-turn-id]')).filter((el) =>
            Boolean(el.getAttribute('data-turn-id')),
          );
          const knownTurns = currentSessionData.turns || [];
          const isTruncated = Boolean(currentSessionData.truncated);
          shouldPoll = domTurnEls.some((el) => {
            const tid = el.getAttribute('data-turn-id');
            const tnum = el.getAttribute('data-turn-num');
            if (findMatchingTurnForDom(knownTurns, tid, tnum)) return false;
            if (isTruncated && truncatedUnmatchedDomKeys.has(`${tid || ''}|${tnum || ''}`)) return false;
            return true;
          });
        }
        if (shouldPoll) {
          pollInFlight = true;
          try {
            await refreshSession(currentChatId, currentEntryHint, true);
          } finally {
            pollInFlight = false;
          }
        }
      }
      scheduleNextPoll(expectedGen);
    }, pollBackoffMs);
  }

  function startRuntime() {
    revoked = false;
    if (runtimeActive) return;
    runtimeActive = true;
    pollBackoffMs = 6000;
    const myPollGen = ++pollGen;

    let debounce = null;
    mutationObserver = new MutationObserver(() => {
      if (debounce) return;
      debounce = setTimeout(() => {
        debounce = null;
        checkRouteAndDom();
      }, 250);
    });
    mutationObserver.observe(document.body, { childList: true, subtree: true });
    domIntervalId = setInterval(checkRouteAndDom, 600);
    scheduleNextPoll(myPollGen);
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

  function applyConfigPayload(payload, { isInitial = false } = {}) {
    const ver = typeof payload?.configVersion === 'number' ? payload.configVersion : null;
    if (ver != null && ver > lastSwConfigVersion) lastSwConfigVersion = ver;
    if (!isInitial) configEventCount++;
    configApplied = true;
    clearTimeout(initRetryTimer);
    initRetryTimer = null;
    clearTimeout(reconcileRetryTimer);
    reconcileRetryTimer = null;
    reconcileRetryCount = 0;

    if (!payload?.chatSite) {
      teardownExtensionUi();
      return;
    }
    pageConfigVersion++;
    siteConfig = payload.chatSite;
    if (payload.preferences) prefs = { ...prefs, ...payload.preferences };

    // Always reset cached session, header & per-turn bars on config/env change and re-query cleanly ONCE
    sessionReqSeq++;
    closeDropdown();
    currentSessionData = null;
    removeHeaderBar();
    document.querySelectorAll('.zlf-turn-bar').forEach((el) => el.remove());
    if (!runtimeActive) {
      startRuntime();
    }
    // Force route re-evaluation under the potentially updated chatPathTemplate + new active environment
    currentUrl = '';
    currentChatId = null;
    currentEntryHint = null;
    checkRouteAndDom({ forceRefresh: !isInitial });
  }

  function handleConfigUpdated(payload) {
    if (!shouldAcceptConfigPayload(payload, { isInitial: false })) return;
    // If targetOrigin is missing or differs from this document's origin,
    // never apply another origin's chatSite/template (or null); re-query for THIS document's real origin!
    if (!payload?.targetOrigin || payload.targetOrigin !== location.origin) {
      void reconcileConfigFromSw();
      return;
    }
    applyConfigPayload(payload, { isInitial: false });
  }

  async function loadInitialConfig() {
    if (configApplied) return;
    const initEvtCount = configEventCount;
    try {
      const cfg = await sendMsg({ type: 'GET_PREFERENCES' });
      if (!shouldAcceptConfigPayload(cfg, { isInitial: true, initEvtCount })) return;
      applyConfigPayload(cfg, { isInitial: true });
    } catch {
      if (configApplied) return;
      // Fail-closed: do NOT start UI without valid config; retry with bounded backoff
      if (initRetryCount < 5) {
        const delay = Math.min(15000, 1500 * Math.pow(2, initRetryCount));
        initRetryCount++;
        clearTimeout(initRetryTimer);
        initRetryTimer = setTimeout(loadInitialConfig, delay);
      }
    }
  }

  function bootstrap() {
    if (chrome?.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener((msg) => {
        if (msg?.type === 'LF_EXT_CONFIG_UPDATED' && msg.payload) {
          handleConfigUpdated(msg.payload);
        }
      });
    }
    void loadInitialConfig();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})();
