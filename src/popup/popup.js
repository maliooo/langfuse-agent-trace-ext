import { parseChatSiteUrl, parseLangfuseUrl, isRealChatId } from '../core/url_builder.js';
import { normalizeBaseUrl } from '../core/storage.js';
import { formatDuration } from '../core/trace_parser.js';
import { escapeHtml } from '../core/markdown.js';
import { normalizeGithubRepo } from '../core/updater.js';

let activeLangfuseCtx = null;
let loadedConfig = null;
let popupInitSeq = 0;
let popupUpdateCheckSeq = 0;
let lastLoadedGithubRepo = '';
let lastCheckedUpdateRepo = '';
let manualContextReady = false;

function invalidatePopupUpdateBanner() {
  popupUpdateCheckSeq++;
  lastCheckedUpdateRepo = '';
  const banner = document.getElementById('update-banner');
  if (banner) {
    banner.hidden = true;
    banner.className = 'update-banner';
    banner.innerHTML = '';
  }
}

function setManualLookupReady(ready) {
  manualContextReady = Boolean(ready);
  const kindEl = document.getElementById('manual-kind');
  const inputEl = document.getElementById('manual-id');
  const goBtn = document.getElementById('btn-manual-go');
  if (kindEl) kindEl.disabled = !manualContextReady;
  if (inputEl) inputEl.disabled = !manualContextReady;
  if (goBtn) goBtn.disabled = !manualContextReady;
}

function sendMsg(msg) {
  return new Promise((resolve, reject) => {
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

function openPopupViewer(payload, { fallbackToTab = false } = {}) {
  return sendMsg({ type: 'OPEN_VIEWER', payload }).catch((err) => {
    if (isConfigChangedErr(err)) {
      void init({ forceRefresh: true });
      return;
    }
    if (fallbackToTab && payload?.mode === 'sidepanel') {
      return sendMsg({ type: 'OPEN_VIEWER', payload: { ...payload, mode: 'tab' } }).catch((err2) => {
        if (isConfigChangedErr(err2)) void init({ forceRefresh: true });
      });
    }
  });
}

function openPopupUrl(url, configVersion = null) {
  if (!url) return;
  return sendMsg({
    type: 'OPEN_URL',
    url,
    ...(configVersion != null ? { configVersion } : {}),
  }).catch((err) => {
    if (isConfigChangedErr(err)) void init({ forceRefresh: true });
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
  const mySeq = ++popupUpdateCheckSeq;
  const checkCfgVer = loadedConfig?._configVersion ?? null;
  const checkCfgRepo = normalizeGithubRepo(loadedConfig?.githubRepo);
  lastCheckedUpdateRepo = checkCfgRepo;
  const banner = document.getElementById('update-banner');
  banner.hidden = false;
  banner.className = 'update-banner';
  banner.textContent = '正在从 GitHub 检查更新…';
  try {
    const res = await sendMsg({ type: 'CHECK_GITHUB_UPDATE' });
    if (mySeq !== popupUpdateCheckSeq) return;
    const isUnknownStatus = !res.hasUpdate && Boolean(res.versionUnknown);
    const isReleaseTarget = res.versionSource === 'release';
    const isPartialReleaseOnly = isUnknownStatus && res.versionSource === 'release_only' && Boolean(res.remoteVersion);
    const isCommitOrReleaseUnknown =
      isUnknownStatus && !isPartialReleaseOnly && !res.branchVersionUnknown && Boolean(res.commitStatusUnknown || res.releaseStatusUnknown);
    banner.className = `update-banner ${res.hasUpdate ? '' : (isUnknownStatus ? 'warn' : 'ok')}`;
    const shortCommit = res.latestCommit ? ` · ${res.latestCommit.shortSha}` : '';
    const hasNative = Boolean(res.nativeUpdater?.installed);
    const remoteVerText = res.remoteVersion ? `v${res.remoteVersion}` : '未知版本';
    const checkedRepo = res.repo || '';
    const checkedBranch = res.branch || 'main';
    const effectiveCfgVer = res.configVersion ?? checkCfgVer;
    lastCheckedUpdateRepo = normalizeGithubRepo(checkedRepo || loadedConfig?.githubRepo);
    const isPopupUpdateStillCurrent = () =>
      mySeq === popupUpdateCheckSeq &&
      normalizeGithubRepo(checkedRepo || lastCheckedUpdateRepo) === normalizeGithubRepo(loadedConfig?.githubRepo);
    const statusTitle = res.hasUpdate
      ? '🆕 发现 GitHub 更新'
      : isPartialReleaseOnly
        ? `⚠ 最新 Release 为 ${remoteVerText}，${checkedBranch} 分支版本未能确认`
        : isCommitOrReleaseUnknown
          ? res.commitStatusUnknown && res.releaseStatusUnknown
            ? `⚠ 分支版本号相同 (${remoteVerText})，提交与 Release 状态未确认`
            : res.commitStatusUnknown
              ? `⚠ 分支版本号相同 (${remoteVerText})，提交状态未确认`
              : `⚠ 分支版本号相同 (${remoteVerText})，Release 状态未确认`
          : isUnknownStatus
            ? '⚠ 未能确认远端版本（请重试）'
            : '✅ 已是最新版本';
    const unknownDetail = isPartialReleaseOnly
      ? `仅获取到旧/同版 Release，未能读取 ${escapeHtml(checkedBranch)} 分支 manifest，请重试确认。`
      : isCommitOrReleaseUnknown
        ? `仅核对了 ${escapeHtml(checkedBranch)} 分支 manifest（${escapeHtml(remoteVerText)}），未能获取最新提交或 Release 信息，请稍后重试确认。`
        : '未能读取远端 manifest 版本，请稍后重试确认。';
    banner.innerHTML = `
      <div><strong>${escapeHtml(statusTitle)}</strong> (v${escapeHtml(res.currentVersion)} / 远端 ${escapeHtml(remoteVerText)}${escapeHtml(shortCommit)})</div>
      ${res.latestCommit?.message ? `<div style="opacity:0.85">${escapeHtml(res.latestCommit.message)}</div>` : ''}
      ${isUnknownStatus ? `<div style="opacity:0.85;font-size:11px">${unknownDetail}</div>` : ''}
      ${res.downloadTargetUnavailable ? `<div style="opacity:0.8;font-size:11px">⚠ 暂未取得精确提交 SHA，ZIP 下载已暂停；请稍后重试或用 git pull 更新</div>` : ''}
      <div class="update-banner-actions">
        ${!isReleaseTarget ? `<button class="btn-mini accent" id="pop-upd-native">${hasNative ? `⚡ 同步 ${escapeHtml(checkedBranch)} 并重载` : `⚡ 同步 ${escapeHtml(checkedBranch)}`}</button>` : ''}
        ${res.downloadZipUrl ? `<button class="btn-mini${isReleaseTarget ? ' accent' : ''}" id="pop-upd-zip">${isReleaseTarget ? '⬇ Release ZIP' : '⬇ ZIP'}</button>` : ''}
        ${isReleaseTarget && res.release?.url ? `<button class="btn-mini" id="pop-upd-rel">↗ Release</button>` : ''}
        ${!isReleaseTarget ? `<button class="btn-mini" id="pop-upd-git">⧉ git pull</button>` : ''}
        <button class="btn-mini" id="pop-upd-reload">🔄 重载</button>
      </div>
    `;
    document.getElementById('pop-upd-native')?.addEventListener('click', async () => {
      if (!isPopupUpdateStillCurrent()) return;
      const btn = document.getElementById('pop-upd-native');
      btn.disabled = true;
      btn.textContent = '⏳ 更新中…';
      try {
        const upd = await sendMsg({
          type: 'RUN_NATIVE_UPDATE',
          githubRepo: checkedRepo || undefined,
          branch: checkedBranch,
          expectedConfigRepo: normalizeGithubRepo(checkedRepo || checkCfgRepo),
          ...(effectiveCfgVer != null ? { expectedConfigVersion: effectiveCfgVer } : {}),
        });
        if (!isPopupUpdateStillCurrent()) return;
        banner.className = 'update-banner ok';
        banner.textContent = `✅ 已更新至 ${upd.newVersion ? `v${upd.newVersion}` : remoteVerText}，正在自动重载插件…`;
      } catch (err) {
        if (!isPopupUpdateStillCurrent()) return;
        banner.className = 'update-banner err';
        banner.textContent = `❌ ${err.message}`;
      }
    });
    document.getElementById('pop-upd-zip')?.addEventListener('click', () => {
      if (!isPopupUpdateStillCurrent()) return;
      if (res.downloadZipUrl) openPopupUrl(res.downloadZipUrl);
    });
    document.getElementById('pop-upd-rel')?.addEventListener('click', () => {
      if (!isPopupUpdateStillCurrent()) return;
      if (res.release?.url) openPopupUrl(res.release.url);
    });
    document.getElementById('pop-upd-git')?.addEventListener('click', async () => {
      if (!isPopupUpdateStillCurrent()) return;
      await navigator.clipboard.writeText(res.gitPullCommand);
      document.getElementById('pop-upd-git').textContent = '✓ 已复制';
    });
    document.getElementById('pop-upd-reload')?.addEventListener('click', () => {
      if (!isPopupUpdateStillCurrent()) return;
      sendMsg({ type: 'RELOAD_EXTENSION' }).catch(() => {});
    });
  } catch (err) {
    if (mySeq !== popupUpdateCheckSeq) return;
    banner.className = 'update-banner err';
    banner.textContent = `❌ 检查更新失败：${err.message}`;
  }
}

async function renderChatContext(chatId, entryHint, siteOrigin, { reqSeq = popupInitSeq, forceRefresh = false, configVersion = null } = {}) {
  const content = document.getElementById('content');
  content.innerHTML = `<div class="loading">正在查询 Langfuse 会话 <code>${escapeHtml(chatId.slice(0, 12))}…</code></div>`;

  const res = await sendMsg({
    type: 'RESOLVE_SESSION',
    chatId,
    siteOrigin,
    includeIo: true,
    entryHint,
    forceRefresh,
    ...(configVersion != null ? { configVersion } : {}),
  });
  if (reqSeq !== popupInitSeq) return;
  const projLabel = res.project ? `${res.project.label || res.project.name}` : '未匹配项目';
  const countText = `${res.truncated ? '至少 ' : ''}${res.totalTraces} 条 Trace`;

  let html = `
    <div class="ctx-card">
      <div class="ctx-meta">
        <span class="pill">${escapeHtml(projLabel)}</span>
        <span class="pill gray">${escapeHtml(countText)}</span>
      </div>
      <div class="id-code">chatId: ${escapeHtml(chatId)}</div>
      <div class="cta-row">
        <button class="btn btn-primary" id="btn-open-viewer">👁 Agent 对话回放</button>
        <button class="btn btn-outline btn-side" id="btn-open-side" title="在 Chrome 侧边栏打开">◧</button>
        <button class="btn btn-outline" id="btn-open-lf">↗ Langfuse</button>
      </div>
    </div>
  `;

  if (res.probeErrors?.length) {
    html += `<div class="err-box" style="margin-bottom:8px">⚠ 部分项目查询失败：${escapeHtml(res.probeErrors.map((e) => `${e.project}: ${e.error}`).join('；'))}</div>`;
  }

  if (!res.found || res.turns.length === 0) {
    if (!res.probeErrors?.length) {
      html += `<div class="empty">当前会话在 Langfuse 中暂未查到 Trace（刚发送的对话可能需要 2~5 秒上报，点右上角 ↻ 重试）</div>`;
    }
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

  const resCfgVer = res.configVersion ?? null;
  const resSlotIdx = res.projectSlotIdx ?? null;
  document.getElementById('btn-open-viewer')?.addEventListener('click', () => {
    openPopupViewer({
      ...(res.envId ? { envId: res.envId } : {}),
      baseUrl: res.baseUrl,
      projectId: res.project?.id,
      ...(resSlotIdx != null ? { projectSlotIdx: resSlotIdx } : {}),
      sessionId: chatId,
      mode: 'tab',
      ...(resCfgVer != null ? { configVersion: resCfgVer } : {}),
    });
  });

  document.getElementById('btn-open-side')?.addEventListener('click', () => {
    openPopupViewer(
      {
        ...(res.envId ? { envId: res.envId } : {}),
        baseUrl: res.baseUrl,
        projectId: res.project?.id,
        ...(resSlotIdx != null ? { projectSlotIdx: resSlotIdx } : {}),
        sessionId: chatId,
        mode: 'sidepanel',
        ...(resCfgVer != null ? { configVersion: resCfgVer } : {}),
      },
      { fallbackToTab: true },
    );
  });

  document.getElementById('btn-open-lf')?.addEventListener('click', () => {
    const latestTurn = res.turns[res.turns.length - 1];
    const latestTrace = latestTurn?.traces?.[latestTurn.traces.length - 1];
    const url = res.turns.length === 1 && latestTurn.traces.length === 1
      ? latestTrace.defaultLangfuseUrl
      : res.sessionUrl;
    if (url) openPopupUrl(url, resCfgVer);
  });

  content.querySelectorAll('[data-action="view"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openPopupViewer({
        ...(res.envId ? { envId: res.envId } : {}),
        baseUrl: res.baseUrl,
        projectId: res.project?.id,
        ...(resSlotIdx != null ? { projectSlotIdx: resSlotIdx } : {}),
        sessionId: chatId,
        traceId: btn.dataset.tid,
        mode: 'tab',
        ...(resCfgVer != null ? { configVersion: resCfgVer } : {}),
      });
    });
  });

  content.querySelectorAll('[data-action="lf"]').forEach((btn) => {
    btn.addEventListener('click', () => openPopupUrl(btn.dataset.url, resCfgVer));
  });
}

async function renderLangfuseContext(lf, { reqSeq = popupInitSeq, configVersion = null } = {}) {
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
    const lfPayloadBase = {
      baseUrl: lf.baseUrl,
      projectId: lf.projectId,
      sessionId: lf.sessionId,
      traceId: lf.traceId,
      observationId: lf.observationId,
      ...(configVersion != null ? { configVersion } : {}),
    };
    document.getElementById('btn-lf-viewer')?.addEventListener('click', () => {
      openPopupViewer({ ...lfPayloadBase, mode: 'tab' });
    });
    document.getElementById('btn-lf-side')?.addEventListener('click', () => {
      openPopupViewer({ ...lfPayloadBase, mode: 'sidepanel' }, { fallbackToTab: true });
    });
  }

  await renderRecentTraces(document.getElementById('recent-slot'), lf.projectId, lf.baseUrl, { reqSeq, configVersion });
}

async function renderRecentTraces(targetEl, projectId = null, baseUrl = undefined, { reqSeq = popupInitSeq, envId = null, entryHint = null, configVersion = null } = {}) {
  try {
    const res = await sendMsg({
      type: 'FETCH_RECENT_TRACES',
      projectId,
      baseUrl,
      ...(envId ? { envId } : {}),
      entryHint,
      limit: 10,
      ...(configVersion != null ? { configVersion } : {}),
    });
    if (reqSeq !== popupInitSeq || !targetEl?.isConnected) return;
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
      const evalCnt = Array.isArray(tr.inlineVerdicts) ? tr.inlineVerdicts.length : 0;
      const evalPill = evalCnt > 0
        ? `<span class="pill purple" title="含 ${evalCnt} 轮质量验收">⚖️ ${evalCnt}轮</span>`
        : '';
      html += `<div class="trace-row">
        <div class="trace-info">
          <div class="trace-label">
            <span>${escapeHtml(tr.turnId ? `#${tr.turnNum ?? '?'} ` : '')}${escapeHtml(tr.sessionId ? tr.sessionId.slice(0, 8) : tr.traceId.slice(0, 10))}</span>
            <span class="pill gray">${formatDuration(tr.latency)}</span>
            ${evalPill}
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

    const recentCfgVer = res.configVersion ?? null;
    const recentSlotIdx = res.projectSlotIdx ?? null;
    targetEl.querySelectorAll('[data-r-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openPopupViewer({
          ...(res.envId ? { envId: res.envId } : {}),
          baseUrl: res.baseUrl,
          projectId: res.project?.id,
          ...(recentSlotIdx != null ? { projectSlotIdx: recentSlotIdx } : {}),
          sessionId: btn.dataset.rSid || undefined,
          traceId: btn.dataset.rView,
          mode: 'tab',
          ...(recentCfgVer != null ? { configVersion: recentCfgVer } : {}),
        });
      });
    });
    targetEl.querySelectorAll('[data-r-lf]').forEach((btn) => {
      btn.addEventListener('click', () => openPopupUrl(btn.dataset.rLf, recentCfgVer));
    });
  } catch (err) {
    if (reqSeq !== popupInitSeq || !targetEl?.isConnected) return;
    if (isConfigChangedErr(err)) {
      void init({ forceRefresh: true });
      return;
    }
    targetEl.innerHTML = `<div class="err-box">${escapeHtml(err.message)}</div>`;
  }
}

function showScriptSyncWarning(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return;
  let warnBanner = document.getElementById('script-sync-banner');
  if (!warnBanner) {
    const anchor = document.getElementById('update-banner');
    if (!anchor?.parentNode) return;
    warnBanner = document.createElement('div');
    warnBanner.id = 'script-sync-banner';
    anchor.insertAdjacentElement('afterend', warnBanner);
  }
  warnBanner.hidden = false;
  warnBanner.className = 'update-banner warn';
  warnBanner.innerHTML = `
    <div><strong>⚠ 配置已保存，但部分页面脚本注册失败：</strong>${escapeHtml(errors.join('；'))}</div>
    <div class="update-banner-actions">
      <button type="button" class="btn-mini accent" id="pop-sync-open-opt">⚙ 前往设置重试</button>
      <button type="button" class="btn-mini" id="pop-sync-dismiss">知道了</button>
    </div>
  `;
  document.getElementById('pop-sync-open-opt')?.addEventListener('click', () => {
    sendMsg({ type: 'OPEN_OPTIONS' }).catch(() => {});
  });
  document.getElementById('pop-sync-dismiss')?.addEventListener('click', () => {
    warnBanner.hidden = true;
  });
}

async function init({ forceRefresh = false, reinitDepth = 0 } = {}) {
  const reqSeq = ++popupInitSeq;
  activeLangfuseCtx = null;
  setManualLookupReady(false);
  const content = document.getElementById('content');
  content.innerHTML = `<div class="loading">${forceRefresh ? '正在刷新…' : '正在识别当前标签页…'}</div>`;

  try {
    const cfg = await sendMsg({ type: 'GET_CONFIG' });
    if (reqSeq !== popupInitSeq) return;
    loadedConfig = cfg;
    const nextRepo = normalizeGithubRepo(cfg?.githubRepo);
    if (
      (lastLoadedGithubRepo && lastLoadedGithubRepo !== nextRepo) ||
      (lastCheckedUpdateRepo && lastCheckedUpdateRepo !== nextRepo)
    ) {
      invalidatePopupUpdateBanner();
    }
    lastLoadedGithubRepo = nextRepo;
    const cfgVer = cfg._configVersion ?? null;
    const env = cfg.environments?.find((e) => e.id === cfg.activeEnvId) || cfg.environments?.[0] || { name: '', baseUrl: '', projects: [] };
    const activeBaseUrl = normalizeBaseUrl(env?.baseUrl || '');
    document.getElementById('env-badge').textContent = cfg._configured
      ? `${env.name} · ${activeBaseUrl || '未配置地址'}`
      : '未导入 JSON 配置';

    if (!cfg._configured) {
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
        // Invalidate any stale update check banner/actions BEFORE committing the new config
        invalidatePopupUpdateBanner();
        try {
          const saved = await sendMsg({ type: 'IMPORT_CONFIG_JSON', jsonText: await f.text() });
          invalidatePopupUpdateBanner();
          if (saved?.scriptSyncErrors?.length) {
            showScriptSyncWarning(saved.scriptSyncErrors);
          }
          await init({ forceRefresh: true });
        } catch (err) {
          showImportErr(err.message);
        } finally {
          fileInput.value = '';
        }
      });
      document.getElementById('btn-pop-local')?.addEventListener('click', async () => {
        // Invalidate any stale update check banner/actions BEFORE committing the new config
        invalidatePopupUpdateBanner();
        try {
          const saved = await sendMsg({ type: 'LOAD_LOCAL_JSON' });
          invalidatePopupUpdateBanner();
          if (saved?.scriptSyncErrors?.length) {
            showScriptSyncWarning(saved.scriptSyncErrors);
          }
          await init({ forceRefresh: true });
        } catch (err) {
          showImportErr(err.message);
        }
      });
      return;
    }

    const tab = await getActiveTab();
    if (reqSeq !== popupInitSeq) return;
    const url = tab?.url || '';
    if (!url) {
      setManualLookupReady(false);
      if (!activeBaseUrl) {
        content.innerHTML = `<div class="err-box">当前活动环境「${escapeHtml(env?.name || '')}」未配置有效的 Langfuse Base URL，请前往设置页补全。</div>`;
        return;
      }
      content.innerHTML = `<div class="ctx-card" style="font-size:12px;color:#475569">未能读取当前标签页地址（请切换到有效网页后刷新）。</div><div id="recent-slot"><div class="loading">加载最近 Trace…</div></div>`;
      await renderRecentTraces(document.getElementById('recent-slot'), null, activeBaseUrl, {
        reqSeq,
        envId: env?.id || null,
        configVersion: cfgVer,
      });
      return;
    }
    const rawChatCtx =
      Array.isArray(cfg.chatSites) && cfg.chatSites.length > 0
        ? parseChatSiteUrl(url, cfg.chatSites)
        : null;
    const chatCtx = rawChatCtx?.site ? rawChatCtx : null;
    const lf = parseLangfuseUrl(url);
    if (lf) activeLangfuseCtx = lf;
    setManualLookupReady(true);

    if (chatCtx?.site && chatCtx.kind === 'chat' && isRealChatId(chatCtx.chatId)) {
      await renderChatContext(chatCtx.chatId, chatCtx.entryHint, chatCtx.site.origin || null, { reqSeq, forceRefresh, configVersion: cfgVer });
    } else if (lf) {
      await renderLangfuseContext(lf, { reqSeq, configVersion: cfgVer });
    } else {
      const hint = chatCtx?.kind === 'home'
        ? `当前在新建任务首页（${chatCtx.entryHint}），发送对话或点开左侧任意任务即可自动识别 chatId；也可以直接悬停左侧任务行跳转！`
        : '打开已配置的对话页或 Langfuse 页面即可自动关联 Trace。';
      if (!activeBaseUrl) {
        content.innerHTML = `<div class="ctx-card" style="font-size:12px;color:#475569">${escapeHtml(hint)}</div><div class="err-box">当前活动环境「${escapeHtml(env?.name || '')}」未配置有效的 Langfuse Base URL，请前往设置页补全。</div>`;
        return;
      }
      content.innerHTML = `<div class="ctx-card" style="font-size:12px;color:#475569">${escapeHtml(hint)}</div><div id="recent-slot"><div class="loading">加载最近 Trace…</div></div>`;
      await renderRecentTraces(document.getElementById('recent-slot'), null, activeBaseUrl, {
        reqSeq,
        envId: env?.id || null,
        entryHint: chatCtx?.entryHint || null,
        configVersion: cfgVer,
      });
    }
  } catch (err) {
    if (reqSeq !== popupInitSeq) return;
    if (isConfigChangedErr(err) && reinitDepth < 2) {
      void init({ forceRefresh: true, reinitDepth: reinitDepth + 1 });
      return;
    }
    document.getElementById('env-badge').textContent = '加载失败';
    content.innerHTML = `
      <div class="err-box" style="display:flex;flex-direction:column;gap:8px">
        <div>${escapeHtml(err?.message || String(err))}</div>
        <div><button type="button" class="btn-mini accent" id="btn-pop-retry-init">↻ 重试</button></div>
      </div>
    `;
    document.getElementById('btn-pop-retry-init')?.addEventListener('click', () => {
      void init({ forceRefresh: true });
    });
  }
}

document.getElementById('btn-update').addEventListener('click', handleCheckUpdate);
document.getElementById('btn-options').addEventListener('click', () => sendMsg({ type: 'OPEN_OPTIONS' }).catch(() => {}));
document.getElementById('btn-refresh').addEventListener('click', () => {
  void init({ forceRefresh: true });
});
function submitManualLookup() {
  if (!manualContextReady) return;
  const val = document.getElementById('manual-id').value.trim();
  if (!val) return;
  const kind = document.getElementById('manual-kind')?.value || 'auto';
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  const effectiveKind = kind === 'trace' || kind === 'session' ? kind : (isUuid ? 'session' : 'trace');
  const payload =
    effectiveKind === 'session'
      ? { sessionId: val, mode: 'tab', ...(kind === 'auto' && isUuid ? { allowTraceFallback: true } : {}) }
      : { traceId: val, mode: 'tab' };

  const cfgVer = loadedConfig?._configVersion ?? null;
  if (cfgVer != null) {
    payload.configVersion = cfgVer;
  }
  if (activeLangfuseCtx?.baseUrl) {
    const normActiveBase = normalizeBaseUrl(activeLangfuseCtx.baseUrl);
    const matchingEnvs = (loadedConfig?.environments || []).filter((e) => normalizeBaseUrl(e.baseUrl) === normActiveBase);
    if (matchingEnvs.length > 0) {
      payload.baseUrl = matchingEnvs[0].baseUrl;
      const canMatchCurrentProject =
        Boolean(activeLangfuseCtx.projectId) &&
        matchingEnvs.some((e) =>
          (e.projects || []).some((p) => (p.id === activeLangfuseCtx.projectId || !p.id) && p.publicKey && p.secretKey),
        );
      if (canMatchCurrentProject) {
        if (effectiveKind === 'session') {
          // Pass current page's projectId so SW explicit resolver matches both stored-ID and blank-ID disabled projects
          payload.projectId = activeLangfuseCtx.projectId;
        } else {
          // Pass current project as preferred hint so pasting another project's traceId still auto-probes cleanly
          payload.preferredProjectId = activeLangfuseCtx.projectId;
        }
      }
    } else {
      // Preserve unregistered Langfuse page's baseUrl so Viewer/SW reports unregistered environment explicitly
      payload.baseUrl = normActiveBase || activeLangfuseCtx.baseUrl;
    }
  } else {
    // Pin normal-page manual lookup to the exact active env (id + baseUrl) displayed in the Popup badge (verified by configVersion)
    const activeEnvObj =
      loadedConfig?.environments?.find((e) => e.id === loadedConfig.activeEnvId) ||
      loadedConfig?.environments?.[0] ||
      null;
    const activeBase = normalizeBaseUrl(activeEnvObj?.baseUrl || '');
    if (!activeBase) {
      const content = document.getElementById('content');
      if (content) {
        content.innerHTML = `<div class="err-box">当前活动环境「${escapeHtml(activeEnvObj?.name || '')}」未配置有效的 Langfuse Base URL，请前往设置页补全后再查询。</div>`;
      }
      return;
    }
    payload.baseUrl = activeBase;
    if (activeEnvObj?.id) {
      payload.envId = activeEnvObj.id;
    }
  }
  openPopupViewer(payload);
}

document.getElementById('btn-manual-go').addEventListener('click', submitManualLookup);
document.getElementById('manual-id').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitManualLookup();
  }
});

init();
