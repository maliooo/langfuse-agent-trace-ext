import { isConfigPopulated, validateRawConfigUrls } from '../core/storage.js';
import { isPricingPopulated } from '../core/pricing.js';
import { cloneDefaultConfig, cloneDefaultPricing } from '../core/defaults.js';
import { normalizeGithubRepo } from '../core/updater.js';

let config = cloneDefaultConfig();
let pricing = cloneDefaultPricing();
let configLoadedOk = false;
let loadedConfigVersion = null;
let configCommitBusy = false;
let configCommitEpoch = 0;
let nativeUpdateBusy = false;
let updateCheckSeq = 0;
let lastCheckedUpdateRepo = '';

function invalidateUpdateCheckState({ clearBox = false } = {}) {
  updateCheckSeq++;
  lastCheckedUpdateRepo = '';
  const box = document.getElementById('update-result');
  if (!box || box.hidden) return;
  if (clearBox) {
    box.hidden = true;
    box.className = 'update-box';
    box.innerHTML = '';
    return;
  }
  box.querySelectorAll('#btn-upd-native, #btn-upd-zip, #btn-upd-rel, #btn-upd-git, #btn-upd-repo, #btn-upd-seen').forEach((b) => {
    b.disabled = true;
  });
  if (!box.querySelector('[data-role="stale-repo-note"]')) {
    const note = document.createElement('div');
    note.setAttribute('data-role', 'stale-repo-note');
    note.style.cssText = 'margin-top:6px;font-size:11.5px;color:#b45309;font-weight:600';
    note.textContent = '⚠ GitHub 仓库地址已修改，旧检查结果操作已禁用，请重新点击「检查更新」。';
    box.appendChild(note);
  }
}

function setConfigFormLocked(locked) {
  configCommitBusy = Boolean(locked);
  if (locked) {
    // Invalidate all in-flight TEST_PROJECT callbacks before locking so they cannot mutate the committing form
    configCommitEpoch++;
    document.querySelectorAll('#projects-list [data-role="status"]').forEach((el) => {
      el.className = 'project-status';
      el.textContent = '';
    });
  }
  const lockIds = [
    'github-repo',
    'pref-open-mode',
    'pref-jump-mode',
    'pref-theme',
    'pref-refresh-sec',
    'pref-cost-mode',
    'pref-per-turn',
    'pref-sidebar',
    'pref-lf-btn',
    'env-select',
    'env-name',
    'env-base-url',
    'btn-add-env',
    'btn-del-env',
    'btn-add-site',
    'btn-add-project',
    'btn-save',
    'btn-reset',
    'btn-import-json',
    'btn-dropzone-pick',
    'btn-load-local',
    'btn-apply-paste',
    'paste-json-input',
  ];
  for (const id of lockIds) {
    const el = document.getElementById(id);
    if (el) el.disabled = locked;
  }
  document.querySelectorAll('#sites-list input, #sites-list button, #projects-list input, #projects-list button').forEach((el) => {
    el.disabled = locked;
  });
  if (!locked) {
    const saveBtn = document.getElementById('btn-save');
    if (saveBtn) saveBtn.disabled = !configLoadedOk;
    const delEnvBtn = document.getElementById('btn-del-env');
    if (delEnvBtn) delEnvBtn.disabled = (config.environments?.length || 0) <= 1;
  }
}

function sendMsg(msg, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error(`后台响应超时（${Math.round(timeoutMs / 1000)}s），请尝试先点「🔄 重载插件」后再操作`));
          }
        }, timeoutMs)
      : null;
    chrome.runtime.sendMessage(msg, (resp) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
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

let toastTimer = null;
function showToast(text, kind = 'ok') {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function activeEnv() {
  return config.environments.find((e) => e.id === config.activeEnvId) || config.environments[0];
}

function escapeAttr(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderAll() {
  const configured = isConfigPopulated(config);
  const card = document.getElementById('json-loader-card');
  card.classList.toggle('needs-setup', !configured);
  if (!configured) {
    document.getElementById('paste-details').open = true;
  }
  const repoEl = document.getElementById('github-repo');
  const prevRepoVal = repoEl.value.trim();
  const nextRepoVal = config.githubRepo || 'maliooo/langfuse-agent-trace-ext';
  repoEl.value = nextRepoVal;
  if (
    (prevRepoVal && normalizeGithubRepo(prevRepoVal) !== normalizeGithubRepo(nextRepoVal)) ||
    (lastCheckedUpdateRepo && normalizeGithubRepo(lastCheckedUpdateRepo) !== normalizeGithubRepo(nextRepoVal))
  ) {
    invalidateUpdateCheckState({ clearBox: true });
  }
  const manifest = chrome.runtime.getManifest?.();
  if (manifest?.version) {
    document.getElementById('local-version-text').textContent = `v${manifest.version}`;
  }
  renderPreferences();
  renderChatSites();
  renderEnvSelector();
  renderProjects();
}

function renderPreferences() {
  const p = config.preferences;
  document.getElementById('pref-open-mode').value = p.defaultOpenMode || 'tab';
  document.getElementById('pref-jump-mode').value = p.defaultLangfuseJump || 'peek';
  document.getElementById('pref-theme').value = p.theme || 'light';
  document.getElementById('pref-refresh-sec').value = p.autoRefreshIntervalSec || 5;
  document.getElementById('pref-cost-mode').value = p.costDisplayMode || 'points';
  document.getElementById('pref-per-turn').checked = p.showPerTurnButtons !== false;
  document.getElementById('pref-sidebar').checked = p.showSidebarHoverButtons !== false;
  document.getElementById('pref-lf-btn').checked = p.showLangfuseOverlayButton !== false;
}

function renderChatSites() {
  const list = document.getElementById('sites-list');
  list.innerHTML = '';
  const sites = config.chatSites || [];
  if (sites.length === 0) {
    list.innerHTML = `<div style="padding:14px;text-align:center;color:#64748b;border:1px dashed #cbd5e1;border-radius:10px;font-size:12.5px">暂未配置对话站点（仅在 Langfuse 页面使用可留空；若需在对话页一键跳转，请导入 JSON 或点击「+ 添加对话站点」）。</div>`;
    return;
  }

  sites.forEach((site, idx) => {
    const item = document.createElement('div');
    item.className = 'project-item';
    item.innerHTML = `
      <div class="project-top">
        <strong>对话站点 #${idx + 1}</strong>
        <button type="button" class="btn btn-danger-ghost btn-sm" data-action="remove-site">删除</button>
      </div>
      <div class="project-grid">
        <label class="field">
          <span>站点 Origin</span>
          <input type="url" data-field="origin" value="${escapeAttr(site.origin)}" placeholder="https://your-chat-app.example.com" />
        </label>
        <label class="field">
          <span>后端 API Base URL（可选）</span>
          <input type="url" data-field="apiBaseUrl" value="${escapeAttr(site.apiBaseUrl)}" placeholder="https://api.your-chat-app.example.com" />
        </label>
        <label class="field">
          <span>会话页路径模板</span>
          <input type="text" data-field="chatPathTemplate" value="${escapeAttr(site.chatPathTemplate || '/chat/c/{chatId}')}" placeholder="/chat/c/{chatId}" />
        </label>
      </div>
    `;
    item.querySelectorAll('input').forEach((inp) => {
      const syncSite = () => {
        site[inp.dataset.field] = inp.value.trim();
      };
      inp.addEventListener('input', syncSite);
      inp.addEventListener('change', syncSite);
    });
    item.querySelector('[data-action="remove-site"]').addEventListener('click', () => {
      config.chatSites.splice(idx, 1);
      renderChatSites();
    });
    list.appendChild(item);
  });
}

function renderEnvSelector() {
  const sel = document.getElementById('env-select');
  sel.innerHTML = '';
  for (const env of config.environments) {
    const opt = document.createElement('option');
    opt.value = env.id;
    opt.textContent = env.name;
    opt.selected = env.id === config.activeEnvId;
    sel.appendChild(opt);
  }
  const env = activeEnv();
  document.getElementById('env-name').value = env.name || '';
  document.getElementById('env-base-url').value = env.baseUrl || '';
  document.getElementById('btn-del-env').disabled = config.environments.length <= 1;
}

let projectsTestAbort = null;
function renderProjects() {
  if (projectsTestAbort) {
    projectsTestAbort.abort();
  }
  projectsTestAbort = typeof AbortController === 'function' ? new AbortController() : null;
  const env = activeEnv();
  const container = document.getElementById('projects-list');
  container.innerHTML = '';

  if (env.projects.length === 0) {
    container.innerHTML = `<div style="padding:18px;text-align:center;color:#64748b;border:1px dashed #cbd5e1;border-radius:10px;font-size:13px">当前环境还没有项目：请在上方导入 JSON 配置文件，或点击「+ 添加 Langfuse 项目」手动填写。</div>`;
    return;
  }

  env.projects.forEach((proj, idx) => {
    const item = document.createElement('div');
    item.className = `project-item${proj.enabled ? '' : ' disabled'}`;

    item.innerHTML = `
      <div class="project-top">
        <div class="project-top-left">
          <label class="check">
            <input type="checkbox" data-field="enabled" ${proj.enabled ? 'checked' : ''} />
            <strong>${escapeAttr(proj.label || proj.name || `项目 #${idx + 1}`)}</strong>
          </label>
        </div>
        <div class="project-top-right">
          <button type="button" class="btn btn-secondary btn-sm" data-action="test">测试连接并自动填 ID</button>
          <button type="button" class="btn btn-danger-ghost btn-sm" data-action="remove">删除</button>
        </div>
      </div>
      <div class="project-grid">
        <label class="field">
          <span>显示名称</span>
          <input type="text" data-field="label" value="${escapeAttr(proj.label)}" placeholder="Image Agent" />
        </label>
        <label class="field">
          <span>Langfuse 项目名</span>
          <input type="text" data-field="name" value="${escapeAttr(proj.name)}" placeholder="my-agent-project" />
        </label>
        <label class="field">
          <span>Project ID</span>
          <input type="text" data-field="id" value="${escapeAttr(proj.id)}" placeholder="自动获取或手填" />
        </label>
        <label class="field">
          <span>Public Key</span>
          <input type="text" data-field="publicKey" value="${escapeAttr(proj.publicKey)}" placeholder="pk-lf-..." />
        </label>
        <label class="field">
          <span>Secret Key</span>
          <input type="password" data-field="secretKey" value="${escapeAttr(proj.secretKey)}" placeholder="sk-lf-..." />
        </label>
        <label class="field">
          <span>关联前端 entryMode（逗号分隔）</span>
          <input type="text" data-field="entryModes" value="${escapeAttr((proj.entryModes || []).join(','))}" placeholder="image 或 general,modeling" />
        </label>
      </div>
      <div class="project-status" data-role="status"></div>
    `;

    item.querySelectorAll('input').forEach((input) => {
      const syncProj = () => {
        const field = input.dataset.field;
        if (field === 'enabled') {
          proj.enabled = input.checked;
          item.classList.toggle('disabled', !proj.enabled);
        } else if (field === 'entryModes') {
          proj.entryModes = input.value.split(',').map((s) => s.trim()).filter(Boolean);
        } else {
          proj[field] = input.value.trim();
        }
      };
      input.addEventListener(input.type === 'checkbox' ? 'change' : 'input', syncProj);
      if (input.type !== 'checkbox') input.addEventListener('change', syncProj);
    });

    item.querySelector('[data-action="remove"]').addEventListener('click', () => {
      env.projects.splice(idx, 1);
      renderProjects();
    });

    const myAbortSignal = projectsTestAbort?.signal || null;
    let testSeq = 0;
    const statusEl = item.querySelector('[data-role="status"]');
    const invalidateProjectTest = () => {
      testSeq++;
      if (statusEl) {
        statusEl.className = 'project-status';
        statusEl.textContent = '';
      }
    };
    item.querySelectorAll('input[data-field="publicKey"], input[data-field="secretKey"], input[data-field="id"], input[data-field="name"]').forEach((el) => {
      el.addEventListener('input', invalidateProjectTest);
    });
    const baseUrlInput = document.getElementById('env-base-url');
    baseUrlInput?.addEventListener('input', invalidateProjectTest, myAbortSignal ? { signal: myAbortSignal } : undefined);

    item.querySelector('[data-action="test"]').addEventListener('click', async () => {
      if (configCommitBusy) return;
      const seq = ++testSeq;
      const reqCommitEpoch = configCommitEpoch;
      const reqBaseUrl = document.getElementById('env-base-url').value.trim();
      const reqPk = proj.publicKey;
      const reqSk = proj.secretKey;
      const reqId = proj.id;
      const reqName = proj.name;
      const isStillCurrent = () =>
        !configCommitBusy &&
        reqCommitEpoch === configCommitEpoch &&
        !myAbortSignal?.aborted &&
        item.isConnected &&
        seq === testSeq &&
        document.getElementById('env-base-url').value.trim() === reqBaseUrl &&
        proj.publicKey === reqPk &&
        proj.secretKey === reqSk &&
        proj.id === reqId &&
        proj.name === reqName;

      statusEl.className = 'project-status';
      statusEl.textContent = '正在测试连接…';
      try {
        const res = await sendMsg({
          type: 'TEST_PROJECT',
          baseUrl: reqBaseUrl,
          publicKey: reqPk,
          secretKey: reqSk,
        });
        if (!isStillCurrent()) return;
        proj.id = res.id;
        proj.name = res.name;
        item.querySelector('input[data-field="id"]').value = res.id;
        item.querySelector('input[data-field="name"]').value = res.name;
        statusEl.className = 'project-status ok';
        statusEl.textContent = `✅ 连接成功：${res.name} (id=${res.id}${res.organization ? `, org=${res.organization}` : ''})`;
      } catch (err) {
        if (!isStillCurrent()) return;
        statusEl.className = 'project-status err';
        statusEl.textContent = `❌ ${err.message}`;
      }
    });

    container.appendChild(item);
  });
}

function syncFormToState() {
  config.githubRepo = document.getElementById('github-repo').value.trim() || config.githubRepo;
  config.preferences.defaultOpenMode = document.getElementById('pref-open-mode').value;
  config.preferences.defaultLangfuseJump = document.getElementById('pref-jump-mode').value;
  config.preferences.theme = document.getElementById('pref-theme').value;
  config.preferences.autoRefreshIntervalSec = Math.max(2, Number(document.getElementById('pref-refresh-sec').value) || 5);
  config.preferences.costDisplayMode = document.getElementById('pref-cost-mode').value || 'points';
  config.preferences.showPerTurnButtons = document.getElementById('pref-per-turn').checked;
  config.preferences.showSidebarHoverButtons = document.getElementById('pref-sidebar').checked;
  config.preferences.showLangfuseOverlayButton = document.getElementById('pref-lf-btn').checked;

  const env = activeEnv();
  env.name = document.getElementById('env-name').value.trim() || env.name;
  env.baseUrl = document.getElementById('env-base-url').value.trim();
}

async function importJsonText(text, sourceLabel) {
  if (configCommitBusy) return;
  setConfigFormLocked(true);
  try {
    config = await sendMsg({ type: 'IMPORT_CONFIG_JSON', jsonText: text });
    loadedConfigVersion = config?._configVersion ?? loadedConfigVersion;
    configLoadedOk = true;
    renderAll();
    if (config.scriptSyncErrors?.length) {
      showToast(
        `⚠ 已从${sourceLabel}导入并保存配置，但部分动态注入规则同步失败：${config.scriptSyncErrors.join('；')}（可点「保存设置」重试）`,
        'err',
      );
    } else {
      showToast(`✅ 已从${sourceLabel}导入配置并自动注册页面脚本`, 'ok');
    }
  } catch (err) {
    showToast(`❌ 导入失败：${err.message}`, 'err');
  } finally {
    setConfigFormLocked(false);
  }
}

function renderNativeUpdaterStatus(status) {
  const el = document.getElementById('native-updater-status');
  if (!el) return;
  if (status?.installed) {
    const modeText = status.mode === 'git' ? 'Git 自动拉取模式' : 'GitHub ZIP 自动覆盖模式';
    el.style.color = '#15803d';
    el.textContent = `🟢 本地一键更新已就绪（${modeText}）`;
  } else {
    el.style.color = '#b45309';
    el.innerHTML = `⚪ 未注册本地助手：双击目录内 <code>install-updater.bat</code>（macOS 为 <code>.command</code>）即可启用一键直更`;
  }
}

function setNativeUpdateButtonsDisabled(disabled) {
  ['btn-native-update', 'btn-upd-native'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = disabled;
  });
}

async function runNativeOneClickUpdate(targetSha = '', { githubRepo = '', branch = 'main' } = {}) {
  if (nativeUpdateBusy) return;
  nativeUpdateBusy = true;
  const box = document.getElementById('update-result');
  box.hidden = false;
  box.className = 'update-box';
  box.textContent = '⏳ 正在通过本地更新助手从 GitHub 拉取最新版本（不会修改你的 config.local.json）…';
  setNativeUpdateButtonsDisabled(true);

  try {
    const repoToUpdate = githubRepo || document.getElementById('github-repo').value.trim();
    const res = await sendMsg({ type: 'RUN_NATIVE_UPDATE', githubRepo: repoToUpdate, branch, targetSha });
    const methodLabel = res.method === 'git' ? 'git pull' : 'GitHub ZIP';
    box.className = 'update-box up-to-date';
    box.innerHTML = `<strong>✅ 更新成功（${escapeAttr(methodLabel)}）！</strong> v${escapeAttr(res.previousVersion || '?')} → v${escapeAttr(res.newVersion || '?')}，正在自动重载插件使其生效…`;
    showToast('✅ 更新完成，正在自动重载插件…', 'ok');
  } catch (err) {
    box.className = 'update-box err';
    const isTimeout = /后台响应超时/.test(String(err?.message || ''));
    box.innerHTML = isTimeout
      ? `<strong>⏳ 更新结果待确认：</strong>${escapeAttr(err.message)}（后台更新可能仍在进行中，请稍候点「⬆ 检查更新」确认）`
      : `<strong>❌ 一键更新未完成：</strong>${escapeAttr(err.message)}`;
  } finally {
    nativeUpdateBusy = false;
    setNativeUpdateButtonsDisabled(false);
  }
}

async function runGithubUpdateCheck() {
  const mySeq = ++updateCheckSeq;
  const box = document.getElementById('update-result');
  box.hidden = false;
  box.className = 'update-box';
  box.textContent = '正在连接 GitHub 检查最新版本…';

  try {
    const repoInput = document.getElementById('github-repo').value.trim();
    lastCheckedUpdateRepo = normalizeGithubRepo(repoInput);
    const res = await sendMsg({ type: 'CHECK_GITHUB_UPDATE', githubRepo: repoInput });
    if (mySeq !== updateCheckSeq) return;
    renderNativeUpdaterStatus(res.nativeUpdater);
    const checkedRepo = res.repo || repoInput;
    const checkedBranch = res.branch || 'main';
    lastCheckedUpdateRepo = checkedRepo;
    const remoteVerText = res.remoteVersion ? `v${res.remoteVersion}` : '未知版本';
    const commitInfo = res.latestCommit
      ? `最新提交 <code>${escapeAttr(res.latestCommit.shortSha)}</code>：${escapeAttr(res.latestCommit.message)} (${res.latestCommit.date ? new Date(res.latestCommit.date).toLocaleString('zh-CN') : ''})`
      : '';
    const hasNative = Boolean(res.nativeUpdater?.installed);
    const isUnknownStatus = !res.hasUpdate && Boolean(res.versionUnknown);
    const isReleaseTarget = res.versionSource === 'release';
    const isPartialReleaseOnly = isUnknownStatus && res.versionSource === 'release_only' && Boolean(res.remoteVersion);
    const isCommitOrReleaseUnknown =
      isUnknownStatus && !isPartialReleaseOnly && !res.branchVersionUnknown && Boolean(res.commitStatusUnknown || res.releaseStatusUnknown);
    const statusTitle = res.hasUpdate
      ? '🆕 发现 GitHub 更新！'
      : isPartialReleaseOnly
        ? `⚠ 最新 Release 为 ${remoteVerText}，${checkedBranch} 分支版本未能确认`
        : isCommitOrReleaseUnknown
          ? res.commitStatusUnknown && res.releaseStatusUnknown
            ? `⚠ 分支版本号相同 (${remoteVerText})，提交与 Release 状态未确认`
            : res.commitStatusUnknown
              ? `⚠ 分支版本号相同 (${remoteVerText})，提交状态未确认`
              : `⚠ 分支版本号相同 (${remoteVerText})，Release 状态未确认`
          : isUnknownStatus
            ? '⚠ 未能确认远端版本（请稍后重试）'
            : '✅ 当前已是最新版本';
    const unknownDetail = isPartialReleaseOnly
      ? `⚠ 仅获取到 Release ${escapeAttr(remoteVerText)}，未能读取 ${escapeAttr(checkedBranch)} 分支 manifest.json，暂无法确认分支是否为最新，请稍后重试。`
      : isCommitOrReleaseUnknown
        ? `⚠ 分支 ${escapeAttr(checkedBranch)} 的 manifest.json 版本号相同（${escapeAttr(remoteVerText)}），但提交或 Release 接口请求失败，暂无法确认是否为最新，请稍后重试。`
        : '⚠ 未能读取远端 manifest.json 版本号，暂无法确认当前是否为最新，请稍后重试。';

    box.className = `update-box ${res.hasUpdate ? 'has-update' : (isUnknownStatus ? 'has-update' : 'up-to-date')}`;
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div>
          <strong>${escapeAttr(statusTitle)}</strong>
          <span style="margin-left:8px">目标 <code>${escapeAttr(checkedRepo)}#${escapeAttr(checkedBranch)}</code> · 本地 v${escapeAttr(res.currentVersion)} · 远端 ${escapeAttr(remoteVerText)}</span>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${!isReleaseTarget ? `<button type="button" class="btn btn-primary btn-sm" id="btn-upd-native">${hasNative ? `⚡ 同步 ${escapeAttr(checkedBranch)} 分支并重载` : `⚡ 同步 ${escapeAttr(checkedBranch)} 分支（需先注册助手）`}</button>` : ''}
          ${res.downloadZipUrl ? `<button type="button" class="btn ${isReleaseTarget ? 'btn-primary' : 'btn-secondary'} btn-sm" id="btn-upd-zip">${isReleaseTarget ? '⬇ 下载 Release ZIP' : '⬇ 下载 ZIP'}</button>` : ''}
          ${isReleaseTarget && res.release?.url ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-upd-rel">↗ 查看 Release</button>` : ''}
          ${!isReleaseTarget ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-upd-git">⧉ 复制 git pull</button>` : ''}
          <button type="button" class="btn btn-secondary btn-sm" id="btn-upd-repo">↗ GitHub</button>
          ${res.hasUpdate && res.latestCommit?.sha && !isReleaseTarget ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-upd-seen">✓ 标为已更新</button>` : ''}
        </div>
      </div>
      ${commitInfo ? `<div style="margin-top:6px;font-size:12px;color:#475569">${commitInfo}</div>` : ''}
      ${isUnknownStatus ? `<div style="margin-top:6px;font-size:12px;color:#b45309">${unknownDetail}</div>` : ''}
      ${res.downloadTargetUnavailable ? `<div style="margin-top:6px;font-size:12px;color:#b45309">⚠ 暂未取得精确提交 SHA，已暂停 ZIP 下载以避免版本漂移；请稍后重试或用 <code>git pull</code> 更新。</div>` : ''}
      <div style="margin-top:6px;font-size:11.5px;color:#64748b">${
        isReleaseTarget
          ? '本次检查命中了新版本 Release，请下载上方对应 Release ZIP 或在 GitHub Release 页获取完整发布包。'
          : hasNative
            ? `已检测到本地更新助手，点击「⚡ 同步 ${escapeAttr(checkedBranch)} 分支并重载」将同步 <code>${escapeAttr(checkedRepo)}#${escapeAttr(checkedBranch)}</code> 最新文件并自动重载插件（本地 JSON 配置保持不变）。`
            : '想在插件内直接同步分支更新？双击插件目录中的 <code>install-updater.bat</code>（macOS 双击 <code>install-updater.command</code>）注册一次即可；或手动下载 ZIP / <code>git pull</code> 后点「🔄 重载插件」。'
      }</div>
    `;

    const isResultStillCurrent = () =>
      mySeq === updateCheckSeq &&
      normalizeGithubRepo(document.getElementById('github-repo')?.value?.trim()) === normalizeGithubRepo(checkedRepo);

    document.getElementById('btn-upd-native')?.addEventListener('click', () => {
      if (!isResultStillCurrent()) return;
      runNativeOneClickUpdate('', { githubRepo: checkedRepo, branch: checkedBranch });
    });
    document.getElementById('btn-upd-zip')?.addEventListener('click', () => {
      if (!isResultStillCurrent()) return;
      if (res.downloadZipUrl) sendMsg({ type: 'OPEN_URL', url: res.downloadZipUrl });
    });
    document.getElementById('btn-upd-rel')?.addEventListener('click', () => {
      if (!isResultStillCurrent()) return;
      if (res.release?.url) sendMsg({ type: 'OPEN_URL', url: res.release.url });
    });
    document.getElementById('btn-upd-git')?.addEventListener('click', async () => {
      if (!isResultStillCurrent()) return;
      await navigator.clipboard.writeText(res.gitPullCommand);
      showToast(`已复制：${res.gitPullCommand}`, 'ok');
    });
    document.getElementById('btn-upd-repo')?.addEventListener('click', () => {
      if (!isResultStillCurrent()) return;
      sendMsg({ type: 'OPEN_URL', url: res.repoUrl });
    });
    document.getElementById('btn-upd-seen')?.addEventListener('click', async () => {
      if (!isResultStillCurrent()) return;
      await sendMsg({
        type: 'MARK_UPDATE_SEEN',
        sha: res.latestCommit.sha,
        githubRepo: checkedRepo || undefined,
        branch: checkedBranch,
      });
      showToast('已标记当前提交为最新', 'ok');
      runGithubUpdateCheck();
    });
  } catch (err) {
    if (mySeq !== updateCheckSeq) return;
    box.className = 'update-box err';
    box.textContent = `❌ 检查更新失败：${err.message}`;
  }
}

function renderPricingPanel() {
  const bar = document.getElementById('pricing-status-bar');
  const summary = document.getElementById('pricing-preview-summary');
  const wrap = document.getElementById('pricing-table-wrap');
  const q = (document.getElementById('pricing-search-input')?.value || '').trim().toLowerCase();
  if (!bar || !wrap) return;

  const populated = isPricingPopulated(pricing);
  const models = pricing?.models || [];
  const sym = pricing?.symbol || '¥';
  const cur = pricing?.currency || 'CNY';
  const pts = pricing?.points || { label: '点数', unitPriceCny: 0.027, defaultMultiplier: 2.0 };

  if (populated) {
    bar.className = 'pricing-status-bar ok';
    bar.innerHTML = `<span>🟢 已加载 <strong>${models.length}</strong> 条模型单价（${escapeAttr(cur)} ${escapeAttr(sym)} · 汇率 ${escapeAttr(pricing.usdToCny || 6.71)} · ${escapeAttr(pts.label)} ¥${escapeAttr(pts.unitPriceCny)}/点 · 默认倍率 ×${escapeAttr(pts.defaultMultiplier)}）</span>${pricing.updatedAt ? `<span style="font-size:11.5px;opacity:0.85">更新：${escapeAttr(pricing.updatedAt)}</span>` : ''}`;
  } else {
    bar.className = 'pricing-status-bar';
    bar.innerHTML = `<span>⚪ 尚未加载本地模型单价表（将仅显示 Langfuse 原生费用；可点击上方「读取本地 pricing.local.json」或拖入计费 JSON）</span>`;
  }

  summary.textContent = `查看已加载的模型单价明细 (${models.length} 条)`;
  const filtered = q
    ? models.filter((m) => `${m.provider} ${m.model} ${m.label || ''}`.toLowerCase().includes(q))
    : models;

  if (filtered.length === 0) {
    wrap.innerHTML = `<div style="padding:12px;text-align:center;color:#64748b;font-size:12px">${models.length ? '无匹配的模型行' : '暂无单价数据'}</div>`;
    return;
  }

  const safeSym = escapeAttr(sym);
  const fmtP = (v) => {
    if (v === null || v === undefined || v === '') return '-';
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return '-';
    return `${safeSym}${n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
  };
  const rows = filtered
    .map(
      (m) => `
      <tr>
        <td>${escapeAttr(m.provider || '-')}</td>
        <td><code>${escapeAttr(m.model)}</code>${m.label ? ` <span style="color:#64748b">(${escapeAttr(m.label)})</span>` : ''}</td>
        <td class="num">${fmtP(m.inputPer1k)}</td>
        <td class="num">${fmtP(m.outputPer1k)}</td>
        <td class="num">${fmtP(m.cacheReadPer1k)}</td>
        <td class="num">${fmtP(m.cacheWritePer1k)}</td>
        <td class="num">×${escapeAttr(m.profitMultiplier ?? pts.defaultMultiplier)}</td>
      </tr>`,
    )
    .join('');

  wrap.innerHTML = `
    <table class="pricing-table">
      <thead>
        <tr>
          <th>渠道 (provider)</th>
          <th>模型 (model)</th>
          <th style="text-align:right">输入 /1k</th>
          <th style="text-align:right">输出 /1k</th>
          <th style="text-align:right">缓存读 /1k</th>
          <th style="text-align:right">缓存写 /1k</th>
          <th style="text-align:right">倍率</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

async function importPricingJsonText(text, sourceLabel) {
  try {
    pricing = await sendMsg({ type: 'IMPORT_PRICING_JSON', jsonText: text });
    renderPricingPanel();
    document.getElementById('pricing-paste-details').open = false;
    showToast(`✅ 已从 ${sourceLabel} 导入 ${pricing.models?.length || 0} 条模型单价`, 'ok');
  } catch (err) {
    showToast(`❌ 导入计费 JSON 失败：${err.message}`, 'err');
  }
}

function reloadExtensionNow() {
  showToast('正在重载插件…', 'ok');
  try {
    if (chrome.runtime?.reload) {
      chrome.runtime.reload();
      return;
    }
  } catch {
    // fallback to background message
  }
  sendMsg({ type: 'RELOAD_EXTENSION' }, 5000).catch(() => {});
}

async function init() {
  // 1. Immediately display local manifest version and bind critical buttons BEFORE any async IPC
  //    so even if the background service worker is stale after a disk update, buttons always work!
  const manifest = chrome.runtime.getManifest?.();
  if (manifest?.version) {
    document.getElementById('local-version-text').textContent = `v${manifest.version}`;
  }

  document.getElementById('btn-native-update').addEventListener('click', () => runNativeOneClickUpdate(''));
  document.getElementById('btn-check-update').addEventListener('click', runGithubUpdateCheck);
  document.getElementById('btn-reload-ext').addEventListener('click', reloadExtensionNow);
  document.getElementById('github-repo')?.addEventListener('input', () => {
    invalidateUpdateCheckState({ clearBox: false });
  });

  let staleWorker = false;
  let cfgLoadError = null;
  const [cfgRes, pricingRes] = await Promise.all([
    sendMsg({ type: 'GET_CONFIG' }, 10000).catch((err) => {
      cfgLoadError = err;
      showToast(`读取配置失败：${err.message}`, 'err');
      return null;
    }),
    sendMsg({ type: 'GET_PRICING' }, 10000).catch((err) => {
      if (/未知消息类型/.test(String(err?.message || ''))) staleWorker = true;
      return cloneDefaultPricing();
    }),
  ]);
  configLoadedOk = Boolean(cfgRes);
  loadedConfigVersion = cfgRes?._configVersion ?? null;
  config = cfgRes || cloneDefaultConfig();
  pricing = pricingRes || cloneDefaultPricing();
  renderAll();
  renderPricingPanel();

  if (!configLoadedOk) {
    const saveBtn = document.getElementById('btn-save');
    if (saveBtn) saveBtn.disabled = true;
    const box = document.getElementById('update-result');
    box.hidden = false;
    box.className = 'update-box err';
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <span>❌ 读取已有配置失败（${escapeAttr(cfgLoadError?.message || '未知错误')}）。为防止默认空配置覆盖原有密钥，已暂时锁定「保存设置」。</span>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-retry-cfg-load">↻ 重新读取配置</button>
      </div>`;
    document.getElementById('btn-retry-cfg-load')?.addEventListener('click', () => location.reload());
  }

  if (staleWorker) {
    const box = document.getElementById('update-result');
    box.hidden = false;
    box.className = 'update-box has-update';
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <span>⚠️ 检测到扩展本地文件已是新版，但浏览器后台服务仍在运行旧版本。点击右侧按钮重载即可立刻启用全部新功能（含独立计费表）。</span>
        <button type="button" class="btn btn-primary btn-sm" id="btn-stale-reload">🔄 立即重载插件</button>
      </div>`;
    document.getElementById('btn-stale-reload')?.addEventListener('click', reloadExtensionNow);
  }

  sendMsg({ type: 'PING_NATIVE_UPDATER' }, 10000)
    .then(renderNativeUpdaterStatus)
    .catch(() => renderNativeUpdaterStatus(null));

  document.getElementById('btn-add-site').addEventListener('click', () => {
    config.chatSites = config.chatSites || [];
    config.chatSites.push({
      origin: '',
      apiBaseUrl: '',
      turnsApiPathTemplate: '/agent/v2/chats/{chatId}/turns?limit=1',
      chatPathTemplate: '/chat/c/{chatId}',
    });
    renderChatSites();
  });

  document.getElementById('env-select').addEventListener('change', (e) => {
    syncFormToState();
    config.activeEnvId = e.target.value;
    renderEnvSelector();
    renderProjects();
  });

  document.getElementById('btn-add-env').addEventListener('click', () => {
    syncFormToState();
    const id = `env-${Date.now()}`;
    config.environments.push({
      id,
      name: '新环境',
      baseUrl: '',
      projects: [],
    });
    config.activeEnvId = id;
    renderEnvSelector();
    renderProjects();
  });

  document.getElementById('btn-del-env').addEventListener('click', () => {
    if (config.environments.length <= 1) return;
    config.environments = config.environments.filter((e) => e.id !== config.activeEnvId);
    config.activeEnvId = config.environments[0].id;
    renderEnvSelector();
    renderProjects();
  });

  document.getElementById('btn-add-project').addEventListener('click', () => {
    const env = activeEnv();
    env.projects.push({
      id: '',
      key: `proj-${env.projects.length + 1}`,
      name: '',
      label: `新项目 ${env.projects.length + 1}`,
      shortLabel: '',
      entryModes: [],
      publicKey: '',
      secretKey: '',
      enabled: true,
      priority: env.projects.length + 1,
    });
    renderProjects();
  });

  document.getElementById('btn-save').addEventListener('click', async () => {
    if (configCommitBusy) return;
    if (!configLoadedOk) {
      showToast('读取原配置失败，请先重新读取或显式导入 JSON 配置', 'err');
      return;
    }
    setConfigFormLocked(true);
    try {
      syncFormToState();
      validateRawConfigUrls(config);
      config = await sendMsg({
        type: 'SAVE_CONFIG',
        config,
        ...(loadedConfigVersion != null ? { expectedConfigVersion: loadedConfigVersion } : {}),
      });
      loadedConfigVersion = config?._configVersion ?? loadedConfigVersion;
      renderAll();
      if (config.scriptSyncErrors?.length) {
        showToast(`⚠ 配置已保存，但部分动态注入规则同步失败：${config.scriptSyncErrors.join('；')}（可再点一次保存重试）`, 'err');
      } else {
        showToast('✅ 设置已保存并同步动态注入规则', 'ok');
      }
    } catch (err) {
      if (err?.code === 'CONFIG_CONFLICT') {
        const box = document.getElementById('update-result');
        if (box) {
          box.hidden = false;
          box.className = 'update-box err';
          box.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
              <span>⚠ ${escapeAttr(err.message)}。当前页面未保存的修改已保留，避免覆盖其他标签页的改动。</span>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-reload-latest-cfg">↻ 重新读取最新配置</button>
            </div>`;
          document.getElementById('btn-reload-latest-cfg')?.addEventListener('click', async () => {
            if (configCommitBusy) return;
            setConfigFormLocked(true);
            try {
              const fresh = await sendMsg({ type: 'GET_CONFIG' }, 10000);
              config = fresh;
              loadedConfigVersion = fresh?._configVersion ?? null;
              configLoadedOk = true;
              renderAll();
              box.hidden = true;
              showToast('✅ 已重新读取最新配置', 'ok');
            } catch (reloadErr) {
              showToast(`重新读取失败：${reloadErr.message}`, 'err');
            } finally {
              setConfigFormLocked(false);
            }
          });
        }
      }
      showToast(`保存失败：${err.message}`, 'err');
    } finally {
      setConfigFormLocked(false);
    }
  });

  document.getElementById('btn-reset').addEventListener('click', async () => {
    if (configCommitBusy) return;
    if (!confirm('确认清空当前浏览器保存的 Langfuse 配置？')) return;
    setConfigFormLocked(true);
    try {
      config = await sendMsg({ type: 'RESET_CONFIG' });
      loadedConfigVersion = config?._configVersion ?? loadedConfigVersion;
      configLoadedOk = true;
      renderAll();
      if (config.scriptSyncErrors?.length) {
        showToast(`⚠ 配置已清空，但动态注入清理未完全成功：${config.scriptSyncErrors.join('；')}`, 'err');
      } else {
        showToast('已清空配置，可重新导入 JSON', 'ok');
      }
    } catch (err) {
      showToast(`清空配置失败：${err.message}`, 'err');
    } finally {
      setConfigFormLocked(false);
    }
  });

  document.getElementById('btn-load-local').addEventListener('click', async () => {
    if (configCommitBusy) return;
    setConfigFormLocked(true);
    try {
      config = await sendMsg({ type: 'LOAD_LOCAL_JSON' });
      loadedConfigVersion = config?._configVersion ?? loadedConfigVersion;
      configLoadedOk = true;
      renderAll();
      if (config.scriptSyncErrors?.length) {
        showToast(`⚠ 已加载 config.local.json，但部分动态注入规则同步失败：${config.scriptSyncErrors.join('；')}（可点「保存设置」重试）`, 'err');
      } else {
        showToast('✅ 已成功加载扩展根目录的 config.local.json', 'ok');
      }
    } catch (err) {
      showToast(`❌ ${err.message}`, 'err');
    } finally {
      setConfigFormLocked(false);
    }
  });

  document.getElementById('btn-download-template').addEventListener('click', async () => {
    try {
      const resp = await fetch(chrome.runtime.getURL('config.example.json'));
      const text = await resp.text();
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'config.local.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast(`下载模板失败：${err.message}`, 'err');
    }
  });

  document.getElementById('btn-export-json').addEventListener('click', () => {
    syncFormToState();
    const { _configured, _configVersion, scriptSyncErrors, ...clean } = config;
    const blob = new Blob([JSON.stringify(clean, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'config.local.json';
    a.click();
    URL.revokeObjectURL(url);
  });

  const fileInput = document.getElementById('file-import');
  document.getElementById('btn-import-json').addEventListener('click', () => fileInput.click());
  document.getElementById('btn-dropzone-pick').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    await importJsonText(await file.text(), `文件 ${file.name}`);
    fileInput.value = '';
  });

  const dz = document.getElementById('dropzone');
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('dragover');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', async (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) await importJsonText(await file.text(), `文件 ${file.name}`);
  });

  document.getElementById('btn-apply-paste').addEventListener('click', async () => {
    const text = document.getElementById('paste-json-input').value;
    await importJsonText(text, '粘贴的 JSON');
  });

  // Dedicated Pricing JSON events
  document.getElementById('btn-pricing-load-local').addEventListener('click', async () => {
    try {
      pricing = await sendMsg({ type: 'LOAD_LOCAL_PRICING' });
      renderPricingPanel();
      showToast(`✅ 已加载本地 pricing.local.json（${pricing.models?.length || 0} 条模型单价）`, 'ok');
    } catch (err) {
      showToast(`❌ ${err.message}`, 'err');
    }
  });

  document.getElementById('btn-pricing-export').addEventListener('click', () => {
    const { _populated, ...clean } = pricing || { version: 1, currency: 'CNY', symbol: '¥', usdToCny: 6.71, unit: 'per_1k', models: [] };
    const blob = new Blob([JSON.stringify(clean, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pricing.local.json';
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('btn-pricing-template').addEventListener('click', async () => {
    try {
      const resp = await fetch(chrome.runtime.getURL('pricing.example.json'));
      const text = await resp.text();
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'pricing.local.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast(`下载计费模板失败：${err.message}`, 'err');
    }
  });

  document.getElementById('btn-pricing-reset').addEventListener('click', async () => {
    if (!confirm('确认清空当前浏览器保存的模型单价表？')) return;
    pricing = await sendMsg({ type: 'RESET_PRICING' });
    renderPricingPanel();
    showToast('已清空模型单价表', 'ok');
  });

  const pricingFileInput = document.getElementById('file-import-pricing');
  document.getElementById('btn-pricing-pick').addEventListener('click', () => pricingFileInput.click());
  pricingFileInput.addEventListener('change', async () => {
    const file = pricingFileInput.files?.[0];
    if (!file) return;
    await importPricingJsonText(await file.text(), `文件 ${file.name}`);
    pricingFileInput.value = '';
  });

  const pdz = document.getElementById('pricing-dropzone');
  pdz.addEventListener('dragover', (e) => {
    e.preventDefault();
    pdz.classList.add('dragover');
  });
  pdz.addEventListener('dragleave', () => pdz.classList.remove('dragover'));
  pdz.addEventListener('drop', async (e) => {
    e.preventDefault();
    pdz.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) await importPricingJsonText(await file.text(), `文件 ${file.name}`);
  });

  document.getElementById('btn-apply-pricing-paste').addEventListener('click', async () => {
    const text = document.getElementById('paste-pricing-input').value;
    await importPricingJsonText(text, '粘贴的计费 JSON');
  });

  document.getElementById('pricing-search-input').addEventListener('input', () => {
    renderPricingPanel();
  });
}

init().catch((err) => showToast(err.message, 'err'));
