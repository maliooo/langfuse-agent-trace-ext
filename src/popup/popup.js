import { parseChatSiteUrl, parseLangfuseUrl, isRealChatId } from '../core/url_builder.js';
import { formatDuration } from '../core/trace_parser.js';
import { escapeHtml } from '../core/markdown.js';

let activeLangfuseCtx = null;
let loadedConfig = null;

function sendMsg(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!resp?.ok) return reject(new Error(resp?.error || '请求失败'));
      resolve(resp.data);
    });
  });
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

function roleBadgeClass(role) {
  if (role === 'verifier') return 'purple';
  if (role === 'retry') return 'amber';
  return 'green';
}

async function handleCheckUpdate() {
  const banner = document.getElementById('update-banner');
  banner.hidden = false;
  banner.className = 'update-banner';
  banner.textContent = '正在从 GitHub 检查更新…';
  try {
    const res = await sendMsg({ type: 'CHECK_GITHUB_UPDATE' });
    banner.className = `update-banner ${res.hasUpdate ? '' : 'ok'}`;
    const shortCommit = res.latestCommit ? ` · ${res.latestCommit.shortSha}` : '';
    const hasNative = Boolean(res.nativeUpdater?.installed);
    banner.innerHTML = `
      <div><strong>${res.hasUpdate ? '🆕 发现 GitHub 更新' : '✅ 已是最新版本'}</strong> (v${escapeHtml(res.currentVersion)} / 远端 v${escapeHtml(res.remoteVersion)}${escapeHtml(shortCommit)})</div>
      ${res.latestCommit?.message ? `<div style="opacity:0.85">${escapeHtml(res.latestCommit.message)}</div>` : ''}
      <div class="update-banner-actions">
        <button class="btn-mini accent" id="pop-upd-native">${hasNative ? '⚡ 一键更新并重载' : '⚡ 一键更新'}</button>
        <button class="btn-mini" id="pop-upd-zip">⬇ ZIP</button>
        <button class="btn-mini" id="pop-upd-git">⧉ git pull</button>
        <button class="btn-mini" id="pop-upd-reload">🔄 重载</button>
      </div>
    `;
    document.getElementById('pop-upd-native')?.addEventListener('click', async () => {
      const btn = document.getElementById('pop-upd-native');
      btn.disabled = true;
      btn.textContent = '⏳ 更新中…';
      try {
        const upd = await sendMsg({ type: 'RUN_NATIVE_UPDATE', targetSha: res.latestCommit?.sha || '' });
        banner.className = 'update-banner up-to-date';
        banner.textContent = `✅ 已更新至 v${upd.newVersion || res.remoteVersion}，正在自动重载插件…`;
      } catch (err) {
        banner.className = 'update-banner err';
        banner.textContent = `❌ ${err.message}`;
      }
    });
    document.getElementById('pop-upd-zip')?.addEventListener('click', () => sendMsg({ type: 'OPEN_URL', url: res.downloadZipUrl }));
    document.getElementById('pop-upd-git')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText(res.gitPullCommand);
      document.getElementById('pop-upd-git').textContent = '✓ 已复制';
    });
    document.getElementById('pop-upd-reload')?.addEventListener('click', () => sendMsg({ type: 'RELOAD_EXTENSION' }).catch(() => {}));
  } catch (err) {
    banner.className = 'update-banner err';
    banner.textContent = `❌ 检查更新失败：${err.message}`;
  }
}

async function renderChatContext(chatId, entryHint, siteOrigin) {
  const content = document.getElementById('content');
  content.innerHTML = `<div class="loading">正在查询 Langfuse 会话 <code>${escapeHtml(chatId.slice(0, 12))}…</code></div>`;

  const res = await sendMsg({ type: 'RESOLVE_SESSION', chatId, siteOrigin, includeIo: true, entryHint });
  const projLabel = res.project ? `${res.project.label || res.project.name}` : '未匹配项目';

  let html = `
    <div class="ctx-card">
      <div class="ctx-meta">
        <span class="pill">${escapeHtml(projLabel)}</span>
        <span class="pill gray">${res.totalTraces} 条 Trace</span>
      </div>
      <div class="id-code">chatId: ${escapeHtml(chatId)}</div>
      <div class="cta-row">
        <button class="btn btn-primary" id="btn-open-viewer">👁 Agent 对话回放</button>
        <button class="btn btn-outline btn-side" id="btn-open-side" title="在 Chrome 侧边栏打开">◧</button>
        <button class="btn btn-outline" id="btn-open-lf">↗ Langfuse</button>
      </div>
    </div>
  `;

  if (!res.found || res.turns.length === 0) {
    html += `<div class="empty">当前会话在 Langfuse 中暂未查到 Trace（刚发送的对话可能需要 2~5 秒上报，点右上角 ↻ 重试）</div>`;
  } else {
    html += `<div class="section-title">会话轮次 (${res.turns.length} 轮)</div>`;
    for (let i = res.turns.length - 1; i >= 0; i--) {
      const turn = res.turns[i];
      html += `<div class="turn-group">
        <div class="turn-head">
          <span>第 ${turn.turnNum ?? '?'} 轮 · ${turn.traces.length} 条 Trace</span>
          <span>${formatDuration(turn.totalLatency)}</span>
        </div>`;
      for (const tr of turn.traces) {
        html += `<div class="trace-row">
          <div class="trace-info">
            <div class="trace-label">
              <span class="pill ${roleBadgeClass(tr.role)}">${escapeHtml(tr.passLabel || tr.roleLabel)}</span>
              <span>${formatDuration(tr.latency)}</span>
            </div>
            <div class="trace-preview" title="${escapeHtml(tr.preview)}">${escapeHtml(tr.preview || tr.traceId)}</div>
          </div>
          <div class="trace-btns">
            <button class="btn-mini accent" data-action="view" data-tid="${escapeHtml(tr.traceId)}">回放</button>
            <button class="btn-mini" data-action="lf" data-url="${escapeHtml(tr.defaultLangfuseUrl)}">↗</button>
          </div>
        </div>`;
      }
      html += `</div>`;
    }
  }

  content.innerHTML = html;

  document.getElementById('btn-open-viewer')?.addEventListener('click', () => {
    sendMsg({
      type: 'OPEN_VIEWER',
      payload: { baseUrl: res.baseUrl, projectId: res.project?.id, sessionId: chatId, mode: 'tab' },
    });
  });

  document.getElementById('btn-open-side')?.addEventListener('click', () => {
    sendMsg({
      type: 'OPEN_VIEWER',
      payload: { baseUrl: res.baseUrl, projectId: res.project?.id, sessionId: chatId, mode: 'sidepanel' },
    });
  });

  document.getElementById('btn-open-lf')?.addEventListener('click', () => {
    const latestTurn = res.turns[res.turns.length - 1];
    const latestTrace = latestTurn?.traces?.[latestTurn.traces.length - 1];
    const url = res.turns.length === 1 && latestTurn.traces.length === 1
      ? latestTrace.defaultLangfuseUrl
      : res.sessionUrl;
    if (url) sendMsg({ type: 'OPEN_URL', url });
  });

  content.querySelectorAll('[data-action="view"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sendMsg({
        type: 'OPEN_VIEWER',
        payload: { baseUrl: res.baseUrl, projectId: res.project?.id, sessionId: chatId, traceId: btn.dataset.tid, mode: 'tab' },
      });
    });
  });

  content.querySelectorAll('[data-action="lf"]').forEach((btn) => {
    btn.addEventListener('click', () => sendMsg({ type: 'OPEN_URL', url: btn.dataset.url }));
  });
}

async function renderLangfuseContext(lf) {
  const content = document.getElementById('content');
  const label = lf.traceId
    ? `Trace: ${lf.traceId}`
    : lf.sessionId
      ? `Session: ${lf.sessionId}`
      : `Project: ${lf.projectId}`;

  content.innerHTML = `
    <div class="ctx-card">
      <div class="ctx-meta">
        <span class="pill">Langfuse 页面</span>
        <span class="pill gray">${escapeHtml(lf.section)}</span>
      </div>
      <div class="id-code">${escapeHtml(label)}</div>
      <div class="cta-row">
        <button class="btn btn-primary" id="btn-lf-viewer" ${!(lf.traceId || lf.sessionId) ? 'disabled' : ''}>✨ 转为 Agent 对话模式</button>
        <button class="btn btn-outline btn-side" id="btn-lf-side" ${!(lf.traceId || lf.sessionId) ? 'disabled' : ''} title="侧栏打开">◧</button>
      </div>
    </div>
    <div id="recent-slot"><div class="loading">正在加载项目最近 Trace…</div></div>
  `;

  if (lf.traceId || lf.sessionId) {
    document.getElementById('btn-lf-viewer')?.addEventListener('click', () => {
      sendMsg({
        type: 'OPEN_VIEWER',
        payload: { baseUrl: lf.baseUrl, projectId: lf.projectId, sessionId: lf.sessionId, traceId: lf.traceId, observationId: lf.observationId, mode: 'tab' },
      });
    });
    document.getElementById('btn-lf-side')?.addEventListener('click', () => {
      sendMsg({
        type: 'OPEN_VIEWER',
        payload: { baseUrl: lf.baseUrl, projectId: lf.projectId, sessionId: lf.sessionId, traceId: lf.traceId, observationId: lf.observationId, mode: 'sidepanel' },
      });
    });
  }

  await renderRecentTraces(document.getElementById('recent-slot'), lf.projectId, lf.baseUrl);
}

async function renderRecentTraces(targetEl, projectId = null, baseUrl = null) {
  try {
    const res = await sendMsg({ type: 'FETCH_RECENT_TRACES', projectId, baseUrl, limit: 10 });
    if (res.unconfiguredProjectId) {
      targetEl.innerHTML = `
        <div class="err-box" style="display:flex;flex-direction:column;gap:8px">
          <div>当前 Langfuse 项目 (<code>${escapeHtml(res.unconfiguredProjectId)}</code>) 尚未在插件配置中添加 API Key。</div>
          <div><button type="button" class="btn-mini accent" id="btn-pop-open-opt-unconf">⚙ 前往设置添加项目密钥</button></div>
        </div>`;
      document.getElementById('btn-pop-open-opt-unconf')?.addEventListener('click', () => sendMsg({ type: 'OPEN_OPTIONS' }));
      return;
    }
    if (!res.traces?.length) {
      targetEl.innerHTML = `<div class="empty">暂无最近 Trace</div>`;
      return;
    }
    let html = `<div class="section-title">最近 Trace · ${escapeHtml(res.project?.label || res.project?.name || '')}</div><div class="turn-group">`;
    for (const tr of res.traces) {
      const time = tr.startTime ? new Date(tr.startTime).toLocaleTimeString('zh-CN', { hour12: false }) : '';
      html += `<div class="trace-row">
        <div class="trace-info">
          <div class="trace-label">
            <span>${escapeHtml(tr.turnId ? `#${tr.turnNum ?? '?'} ` : '')}${escapeHtml(tr.sessionId ? tr.sessionId.slice(0, 8) : tr.traceId.slice(0, 10))}</span>
            <span class="pill gray">${formatDuration(tr.latency)}</span>
            <span style="color:#94a3b8;font-weight:400;font-size:11px">${time}</span>
          </div>
          <div class="trace-preview">trace: ${escapeHtml(tr.traceId)}</div>
        </div>
        <div class="trace-btns">
          <button class="btn-mini accent" data-r-view="${escapeHtml(tr.traceId)}" data-r-sid="${escapeHtml(tr.sessionId || '')}">回放</button>
          <button class="btn-mini" data-r-lf="${escapeHtml(tr.langfusePeekUrl)}">↗</button>
        </div>
      </div>`;
    }
    html += `</div>`;
    targetEl.innerHTML = html;

    targetEl.querySelectorAll('[data-r-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sendMsg({
          type: 'OPEN_VIEWER',
          payload: { baseUrl: res.baseUrl, projectId: res.project?.id, sessionId: btn.dataset.rSid || undefined, traceId: btn.dataset.rView, mode: 'tab' },
        });
      });
    });
    targetEl.querySelectorAll('[data-r-lf]').forEach((btn) => {
      btn.addEventListener('click', () => sendMsg({ type: 'OPEN_URL', url: btn.dataset.rLf }));
    });
  } catch (err) {
    targetEl.innerHTML = `<div class="err-box">${escapeHtml(err.message)}</div>`;
  }
}

async function init() {
  const cfg = await sendMsg({ type: 'GET_CONFIG' });
  loadedConfig = cfg;
  activeLangfuseCtx = null;
  const env = cfg.environments?.find((e) => e.id === cfg.activeEnvId) || cfg.environments?.[0] || { name: '', baseUrl: '', projects: [] };
  document.getElementById('env-badge').textContent = cfg._configured
    ? `${env.name} · ${env.baseUrl}`
    : '未导入 JSON 配置';

  if (!cfg._configured) {
    const content = document.getElementById('content');
    content.innerHTML = `
      <div class="ctx-card">
        <div class="ctx-meta">
          <span class="pill amber">尚未配置 Langfuse</span>
        </div>
        <div style="font-size:12px;color:#475569;line-height:1.5">
          本插件开源仓库不包含任何私有配置。请导入你的本地 JSON 配置文件，或将 <code>config.local.json</code> 放在扩展根目录后点读取。
        </div>
        <div class="cta-row">
          <button class="btn btn-primary" id="btn-pop-import">📁 导入 JSON 配置</button>
          <button class="btn btn-outline" id="btn-pop-local">📂 读本地 JSON</button>
        </div>
        <input id="pop-file-input" type="file" accept="application/json" hidden />
      </div>
      <div id="pop-err-slot"></div>
    `;
    const errSlot = document.getElementById('pop-err-slot');
    const showImportErr = (msg) => {
      errSlot.innerHTML = `<div class="err-box" style="margin-top:8px">${escapeHtml(msg)}</div>`;
    };
    const fileInput = document.getElementById('pop-file-input');
    document.getElementById('btn-pop-import')?.addEventListener('click', () => fileInput.click());
    fileInput?.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      try {
        await sendMsg({ type: 'IMPORT_CONFIG_JSON', jsonText: await f.text() });
        init();
      } catch (err) {
        showImportErr(err.message);
      } finally {
        fileInput.value = '';
      }
    });
    document.getElementById('btn-pop-local')?.addEventListener('click', async () => {
      try {
        await sendMsg({ type: 'LOAD_LOCAL_JSON' });
        init();
      } catch (err) {
        showImportErr(err.message);
      }
    });
    return;
  }

  const tab = await getActiveTab();
  const url = tab?.url || '';
  const chatCtx = parseChatSiteUrl(url, cfg.chatSites || []);
  const lf = parseLangfuseUrl(url);
  if (lf) activeLangfuseCtx = lf;

  try {
    if (chatCtx?.kind === 'chat' && isRealChatId(chatCtx.chatId)) {
      await renderChatContext(chatCtx.chatId, chatCtx.entryHint, chatCtx.site?.origin || null);
    } else if (lf) {
      await renderLangfuseContext(lf);
    } else {
      const content = document.getElementById('content');
      const hint = chatCtx?.kind === 'home'
        ? `当前在新建任务首页（${chatCtx.entryHint}），发送对话或点开左侧任意任务即可自动识别 chatId；也可以直接悬停左侧任务行跳转！`
        : '打开已配置的对话页或 Langfuse 页面即可自动关联 Trace。';
      content.innerHTML = `<div class="ctx-card" style="font-size:12px;color:#475569">${escapeHtml(hint)}</div><div id="recent-slot"><div class="loading">加载最近 Trace…</div></div>`;
      const preferProj = chatCtx?.entryHint
        ? env.projects.find((p) => p.entryModes?.includes(chatCtx.entryHint))?.id
        : null;
      await renderRecentTraces(document.getElementById('recent-slot'), preferProj);
    }
  } catch (err) {
    document.getElementById('content').innerHTML = `<div class="err-box">${escapeHtml(err.message)}</div>`;
  }
}

document.getElementById('btn-update').addEventListener('click', handleCheckUpdate);
document.getElementById('btn-options').addEventListener('click', () => sendMsg({ type: 'OPEN_OPTIONS' }));
document.getElementById('btn-refresh').addEventListener('click', () => init());
function submitManualLookup() {
  const val = document.getElementById('manual-id').value.trim();
  if (!val) return;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  const payload = isUuid ? { sessionId: val, mode: 'tab' } : { traceId: val, mode: 'tab' };
  if (activeLangfuseCtx?.projectId && loadedConfig?.environments) {
    const isKnown = loadedConfig.environments.some((e) =>
      (e.projects || []).some((p) => p.id === activeLangfuseCtx.projectId && p.publicKey && p.secretKey),
    );
    if (isKnown) {
      payload.projectId = activeLangfuseCtx.projectId;
      if (activeLangfuseCtx.baseUrl) payload.baseUrl = activeLangfuseCtx.baseUrl;
    }
  }
  sendMsg({ type: 'OPEN_VIEWER', payload });
}

document.getElementById('btn-manual-go').addEventListener('click', submitManualLookup);
document.getElementById('manual-id').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitManualLookup();
  }
});

init();
