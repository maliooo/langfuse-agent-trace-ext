import { isConfigPopulated } from '../core/storage.js';
import { isPricingPopulated } from '../core/pricing.js';
import { cloneDefaultConfig, cloneDefaultPricing } from '../core/defaults.js';

let config = cloneDefaultConfig();
let pricing = cloneDefaultPricing();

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
      if (!resp?.ok) return reject(new Error(resp?.error || '请求失败'));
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
  document.getElementById('github-repo').value = config.githubRepo || 'maliooo/langfuse-agent-trace-ext';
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

function renderProjects() {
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

    item.querySelector('[data-action="test"]').addEventListener('click', async () => {
      const statusEl = item.querySelector('[data-role="status"]');
      statusEl.className = 'project-status';
      statusEl.textContent = '正在测试连接…';
      try {
        const res = await sendMsg({
          type: 'TEST_PROJECT',
          baseUrl: document.getElementById('env-base-url').value.trim(),
          publicKey: proj.publicKey,
          secretKey: proj.secretKey,
        });
        proj.id = res.id;
        proj.name = res.name;
        item.querySelector('input[data-field="id"]').value = res.id;
        item.querySelector('input[data-field="name"]').value = res.name;
        statusEl.className = 'project-status ok';
        statusEl.textContent = `✅ 连接成功：${res.name} (id=${res.id}${res.organization ? `, org=${res.organization}` : ''})`;
      } catch (err) {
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
  env.baseUrl = document.getElementById('env-base-url').value.trim().replace(/\/+$/, '');
}

async function importJsonText(text, sourceLabel) {
  try {
    config = await sendMsg({ type: 'IMPORT_CONFIG_JSON', jsonText: text });
    renderAll();
    showToast(`✅ 已从${sourceLabel}导入配置并自动注册页面脚本`, 'ok');
  } catch (err) {
    showToast(`❌ 导入失败：${err.message}`, 'err');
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

async function runNativeOneClickUpdate(targetSha = '') {
  const box = document.getElementById('update-result');
  const btn = document.getElementById('btn-native-update');
  box.hidden = false;
  box.className = 'update-box';
  box.textContent = '⏳ 正在通过本地更新助手从 GitHub 拉取最新版本（不会修改你的 config.local.json）…';
  if (btn) btn.disabled = true;

  try {
    const repoInput = document.getElementById('github-repo').value.trim();
    const res = await sendMsg({ type: 'RUN_NATIVE_UPDATE', githubRepo: repoInput, targetSha });
    const methodLabel = res.method === 'git' ? 'git pull' : 'GitHub ZIP';
    box.className = 'update-box up-to-date';
    box.innerHTML = `<strong>✅ 更新成功（${escapeAttr(methodLabel)}）！</strong> v${escapeAttr(res.previousVersion || '?')} → v${escapeAttr(res.newVersion || '?')}，正在自动重载插件使其生效…`;
    showToast('✅ 更新完成，正在自动重载插件…', 'ok');
  } catch (err) {
    box.className = 'update-box err';
    box.innerHTML = `<strong>❌ 一键更新未完成：</strong>${escapeAttr(err.message)}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function runGithubUpdateCheck() {
  const box = document.getElementById('update-result');
  box.hidden = false;
  box.className = 'update-box';
  box.textContent = '正在连接 GitHub 检查最新版本…';

  try {
    const repoInput = document.getElementById('github-repo').value.trim();
    const res = await sendMsg({ type: 'CHECK_GITHUB_UPDATE', githubRepo: repoInput });
    renderNativeUpdaterStatus(res.nativeUpdater);
    const commitInfo = res.latestCommit
      ? `最新提交 <code>${escapeAttr(res.latestCommit.shortSha)}</code>：${escapeAttr(res.latestCommit.message)} (${res.latestCommit.date ? new Date(res.latestCommit.date).toLocaleString('zh-CN') : ''})`
      : '';
    const hasNative = Boolean(res.nativeUpdater?.installed);

    box.className = `update-box ${res.hasUpdate ? 'has-update' : 'up-to-date'}`;
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div>
          <strong>${res.hasUpdate ? `🆕 发现 GitHub 更新！` : `✅ 当前已是最新版本`}</strong>
          <span style="margin-left:8px">本地 v${escapeAttr(res.currentVersion)} · 远端 v${escapeAttr(res.remoteVersion)}</span>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="btn btn-primary btn-sm" id="btn-upd-native">${hasNative ? '⚡ 立即一键更新并重载' : '⚡ 一键更新（需先注册助手）'}</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-upd-zip">⬇ 下载 ZIP</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-upd-git">⧉ 复制 git pull</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-upd-repo">↗ GitHub</button>
          ${res.hasUpdate && res.latestCommit?.sha ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-upd-seen">✓ 标为已更新</button>` : ''}
        </div>
      </div>
      ${commitInfo ? `<div style="margin-top:6px;font-size:12px;color:#475569">${commitInfo}</div>` : ''}
      <div style="margin-top:6px;font-size:11.5px;color:#64748b">${
        hasNative
          ? '已检测到本地更新助手，点击「⚡ 立即一键更新并重载」将直接同步最新文件并自动重载插件（本地 JSON 配置保持不变）。'
          : '想在插件内直接一键更新？双击插件目录中的 <code>install-updater.bat</code>（macOS 双击 <code>install-updater.command</code>）注册一次即可；或手动下载 ZIP / <code>git pull</code> 后点「🔄 重载插件」。'
      }</div>
    `;

    document.getElementById('btn-upd-native')?.addEventListener('click', () => {
      runNativeOneClickUpdate(res.latestCommit?.sha || '');
    });
    document.getElementById('btn-upd-zip')?.addEventListener('click', () => {
      sendMsg({ type: 'OPEN_URL', url: res.downloadZipUrl });
    });
    document.getElementById('btn-upd-git')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText(res.gitPullCommand);
      showToast(`已复制：${res.gitPullCommand}`, 'ok');
    });
    document.getElementById('btn-upd-repo')?.addEventListener('click', () => {
      sendMsg({ type: 'OPEN_URL', url: res.repoUrl });
    });
    document.getElementById('btn-upd-seen')?.addEventListener('click', async () => {
      await sendMsg({ type: 'MARK_UPDATE_SEEN', sha: res.latestCommit.sha });
      showToast('已标记当前提交为最新', 'ok');
      runGithubUpdateCheck();
    });
  } catch (err) {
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

  const fmtP = (v) => (Number(v) > 0 ? `${sym}${Number(v).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}` : '-');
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

  let staleWorker = false;
  const [cfgRes, pricingRes] = await Promise.all([
    sendMsg({ type: 'GET_CONFIG' }, 10000).catch((err) => {
      showToast(`读取配置失败：${err.message}`, 'err');
      return cloneDefaultConfig();
    }),
    sendMsg({ type: 'GET_PRICING' }, 10000).catch((err) => {
      if (/未知消息类型/.test(String(err?.message || ''))) staleWorker = true;
      return cloneDefaultPricing();
    }),
  ]);
  config = cfgRes || cloneDefaultConfig();
  pricing = pricingRes || cloneDefaultPricing();
  renderAll();
  renderPricingPanel();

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
    try {
      syncFormToState();
      config = await sendMsg({ type: 'SAVE_CONFIG', config });
      renderAll();
      showToast('✅ 设置已保存并同步动态注入规则', 'ok');
    } catch (err) {
      showToast(`保存失败：${err.message}`, 'err');
    }
  });

  document.getElementById('btn-reset').addEventListener('click', async () => {
    if (!confirm('确认清空当前浏览器保存的 Langfuse 配置？')) return;
    config = await sendMsg({ type: 'RESET_CONFIG' });
    renderAll();
    showToast('已清空配置，可重新导入 JSON', 'ok');
  });

  document.getElementById('btn-load-local').addEventListener('click', async () => {
    try {
      config = await sendMsg({ type: 'LOAD_LOCAL_JSON' });
      renderAll();
      showToast('✅ 已成功加载扩展根目录的 config.local.json', 'ok');
    } catch (err) {
      showToast(`❌ ${err.message}`, 'err');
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
    const { _configured, ...clean } = config;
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
