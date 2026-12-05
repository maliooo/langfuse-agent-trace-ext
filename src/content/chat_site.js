(() => {
  'use strict';

  const EXT_MARKER = 'data-lf-trace-ext';
  let currentUrl = '';
  let currentChatId = null;
  let currentEntryHint = null;
  let currentSessionData = null;
  let prefs = {
    defaultOpenMode: 'tab',
    showPerTurnButtons: true,
    showSidebarHoverButtons: true,
  };
  let openDropdownEl = null;

  function sendMsg(msg) {
    return new Promise((resolve, reject) => {
      if (!chrome?.runtime?.id) return reject(new Error('扩展已重新加载，请刷新页面'));
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!resp?.ok) return reject(new Error(resp?.error || '请求失败'));
        resolve(resp.data);
      });
    });
  }

  function parseChatFromLocation() {
    const path = location.pathname.replace(/\/+$/, '') || '/';
    let m = path.match(/^\/chat\/project\/([^/]+)\/c\/([^/]+)$/);
    if (m) return { chatId: decodeURIComponent(m[2]), projectId: decodeURIComponent(m[1]), entryHint: null };
    m = path.match(/^\/chat\/c\/([^/]+)$/);
    if (m) return { chatId: decodeURIComponent(m[1]), projectId: null, entryHint: new URLSearchParams(location.search).get('scene') };
    m = path.match(/^\/spec\/qa\/([^/]+)$/);
    if (m) return { chatId: decodeURIComponent(m[1]), projectId: null, entryHint: 'regulation' };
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
    if (s < 1) return `${Math.round(s * 1000)}ms`;
    if (s < 60) return `${s.toFixed(1)}s`;
    return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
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

  function openViewer(payload) {
    sendMsg({ type: 'OPEN_VIEWER', payload }).catch(() => {});
  }

  function openLangfuseUrl(url) {
    if (!url) return;
    sendMsg({ type: 'OPEN_URL', url }).catch(() => {});
  }

  async function refreshSession(chatId, entryHint, forceRefresh = false) {
    if (!chatId || !isRealChatId(chatId)) return;
    try {
      const data = await sendMsg({
        type: 'RESOLVE_SESSION',
        chatId,
        siteOrigin: location.origin,
        entryHint,
        includeIo: true,
        forceRefresh,
      });
      if (currentChatId !== chatId) return;
      currentSessionData = data;
      renderHeaderBar();
      if (prefs.showPerTurnButtons) {
        renderPerTurnBars();
      }
    } catch (err) {
      if (currentChatId !== chatId) return;
      currentSessionData = { chatId, error: err.message, turns: [], totalTraces: 0 };
      renderHeaderBar();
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
      const reqChatId = currentChatId;
      refBtn.textContent = '…';
      await refreshSession(reqChatId, currentEntryHint, true);
      if (currentChatId === reqChatId && anchorEl?.isConnected) {
        openDropdown(anchorEl);
      }
    };
    head.appendChild(refBtn);
    dd.appendChild(head);

    if (data?.sessionUrl) {
      const sBtn = document.createElement('button');
      sBtn.className = 'zlf-dd-session-btn';
      sBtn.innerHTML = `<span>↗ 在 Langfuse 打开整个 Session</span><span style="font-weight:400;font-size:11px">${data.totalTraces || 0} Traces</span>`;
      sBtn.onclick = () => {
        openLangfuseUrl(data.sessionUrl);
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
      empty.style.cssText = 'color:#64748b;padding:12px 6px;text-align:center;font-size:12px;';
      empty.textContent = '暂未查到 Trace（刚发出的轮次约 2~5 秒后入库，可点右上角刷新）';
      dd.appendChild(empty);
    } else {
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
            openViewer({
              baseUrl: data.baseUrl,
              projectId: data.project?.id,
              sessionId: currentChatId,
              traceId: tr.traceId,
              turnId: tr.turnId,
            });
            closeDropdown();
          };

          const bLf = document.createElement('button');
          bLf.className = 'zlf-mini-btn';
          bLf.textContent = '↗';
          bLf.title = '在 Langfuse 中查看此 Trace';
          bLf.onclick = () => {
            openLangfuseUrl(tr.defaultLangfuseUrl);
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
    const found = Boolean(data?.found);
    const projShort = data?.project?.shortLabel || data?.project?.name || 'Langfuse';
    const countLabel = !data
      ? '查询中…'
      : data.error
        ? '连接异常'
        : found
          ? `${projShort} · ${data.totalTraces}`
          : `${projShort} · 0`;

    bar.innerHTML = '';

    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = `zlf-badge${found ? '' : ' zlf-muted'}`;
    badge.title = '点击展开本会话全部轮次与 Trace 列表';
    badge.innerHTML = `<span class="zlf-dot${found ? '' : ' zlf-idle'}"></span><span>${escapeText(countLabel)}</span><span>▾</span>`;
    badge.onclick = (e) => {
      e.stopPropagation();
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
      if (!data) {
        refreshSession(currentChatId, currentEntryHint, true).then(() => {
          if (currentSessionData?.sessionUrl) openLangfuseUrl(currentSessionData.sessionUrl);
        });
        return;
      }
      const latestTurn = data.turns?.[data.turns.length - 1];
      const latestTrace = latestTurn?.traces?.[latestTurn.traces.length - 1];
      if (data.turns?.length === 1 && latestTurn.traces.length === 1 && latestTrace?.defaultLangfuseUrl) {
        openLangfuseUrl(latestTrace.defaultLangfuseUrl);
      } else if (data.sessionUrl) {
        openLangfuseUrl(data.sessionUrl);
      }
    };

    const btnView = document.createElement('button');
    btnView.type = 'button';
    btnView.className = 'zlf-btn zlf-btn-primary';
    btnView.textContent = '👁 对话回放';
    btnView.title = '以可视化 Agent 对话模式查看 Langfuse Trace';
    btnView.onclick = (e) => {
      e.stopPropagation();
      openViewer({
        baseUrl: data?.baseUrl,
        projectId: data?.project?.id,
        sessionId: currentChatId,
        mode: prefs.defaultOpenMode || 'tab',
      });
    };

    const btnSide = document.createElement('button');
    btnSide.type = 'button';
    btnSide.className = 'zlf-btn zlf-btn-icon';
    btnSide.textContent = '◧';
    btnSide.title = '在 Chrome 右侧边栏打开对话回放';
    btnSide.onclick = (e) => {
      e.stopPropagation();
      openViewer({
        baseUrl: data?.baseUrl,
        projectId: data?.project?.id,
        sessionId: currentChatId,
        mode: 'sidepanel',
      });
    };

    bar.appendChild(badge);
    bar.appendChild(btnJump);
    bar.appendChild(btnView);
    bar.appendChild(btnSide);
  }

  function renderPerTurnBars() {
    if (!prefs.showPerTurnButtons || !currentChatId || !isRealChatId(currentChatId)) return;
    const data = currentSessionData;
    const turnEls = document.querySelectorAll('[data-turn-id]');
    turnEls.forEach((turnEl) => {
      const turnId = turnEl.getAttribute('data-turn-id');
      const turnNum = turnEl.getAttribute('data-turn-num');
      if (!turnId) return;

      const matchedTurn = data?.turns?.find(
        (t) => t.turnId === turnId || (turnNum && String(t.turnNum) === String(turnNum)),
      );

      let bar = turnEl.querySelector(':scope > .zlf-turn-bar');
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'zlf-turn-bar';
        bar.setAttribute(EXT_MARKER, '1');
        turnEl.appendChild(bar);
      }

      const sig = matchedTurn
        ? `${turnId}:${matchedTurn.traces.map((t) => `${t.traceId}:${Math.round(t.latency)}`).join(',')}`
        : `${turnId}:empty:${data?.found ? '1' : '0'}`;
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
          tag.onclick = () =>
            openViewer({
              baseUrl: data.baseUrl,
              projectId: data.project?.id,
              sessionId: currentChatId,
              traceId: tr.traceId,
              turnId,
              mode: prefs.defaultOpenMode || 'tab',
            });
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
        openViewer({
          baseUrl: data?.baseUrl,
          projectId: data?.project?.id,
          sessionId: currentChatId,
          turnId,
          traceId: matchedTurn?.traces?.[0]?.traceId,
          mode: prefs.defaultOpenMode || 'tab',
        });
      };

      const bJump = document.createElement('button');
      bJump.type = 'button';
      bJump.className = 'zlf-mini-btn';
      bJump.textContent = '↗ Langfuse';
      bJump.onclick = () => {
        if (matchedTurn?.traces?.length === 1 && matchedTurn.traces[0].defaultLangfuseUrl) {
          openLangfuseUrl(matchedTurn.traces[0].defaultLangfuseUrl);
        } else if (data?.sessionUrl) {
          openLangfuseUrl(data.sessionUrl);
        } else {
          refreshSession(currentChatId, currentEntryHint, true).then(() => {
            if (currentSessionData?.sessionUrl) openLangfuseUrl(currentSessionData.sessionUrl);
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
        openViewer({ sessionId: chatId, mode: prefs.defaultOpenMode || 'tab' });
      };

      const btnLf = document.createElement('button');
      btnLf.type = 'button';
      btnLf.className = 'zlf-sider-btn';
      btnLf.textContent = '↗';
      btnLf.title = '直接跳转到 Langfuse 查看此任务';
      btnLf.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        btnLf.textContent = '…';
        try {
          const res = await sendMsg({
            type: 'RESOLVE_SESSION',
            chatId,
            siteOrigin: location.origin,
            includeIo: false,
          });
          const target = res.turns?.length === 1 && res.turns[0].traces.length === 1
            ? res.turns[0].traces[0].defaultLangfuseUrl
            : res.sessionUrl;
          if (target) openLangfuseUrl(target);
        } catch {
          // ignore
        } finally {
          btnLf.textContent = '↗';
        }
      };

      wrap.appendChild(btnView);
      wrap.appendChild(btnLf);
      row.appendChild(wrap);
    });
  }

  function checkRouteAndDom() {
    const href = location.href;
    if (href !== currentUrl) {
      currentUrl = href;
      closeDropdown();
      const parsed = parseChatFromLocation();
      const nextChatId = parsed && isRealChatId(parsed.chatId) ? parsed.chatId : null;
      if (nextChatId !== currentChatId) {
        currentChatId = nextChatId;
        currentEntryHint = parsed?.entryHint || null;
        currentSessionData = null;
        if (currentChatId) {
          renderHeaderBar();
          refreshSession(currentChatId, currentEntryHint, false);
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
      }
    }
    enhanceSidebarRows();
  }

  async function bootstrap() {
    try {
      const cfg = await sendMsg({ type: 'GET_CONFIG' });
      if (cfg?.preferences) prefs = { ...prefs, ...cfg.preferences };
    } catch {
      // use defaults
    }

    checkRouteAndDom();

    let debounce = null;
    const observer = new MutationObserver(() => {
      if (debounce) return;
      debounce = setTimeout(() => {
        debounce = null;
        checkRouteAndDom();
      }, 250);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    setInterval(checkRouteAndDom, 600);

    setInterval(() => {
      if (!currentChatId || !currentSessionData) return;
      if (!currentSessionData.found) {
        refreshSession(currentChatId, currentEntryHint, true);
        return;
      }
      const domTurnIds = Array.from(document.querySelectorAll('[data-turn-id]'))
        .map((el) => el.getAttribute('data-turn-id'))
        .filter(Boolean);
      const knownTurnIds = new Set((currentSessionData.turns || []).map((t) => t.turnId));
      if (domTurnIds.some((tid) => !knownTurnIds.has(tid))) {
        refreshSession(currentChatId, currentEntryHint, true);
      }
    }, 6000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})();
