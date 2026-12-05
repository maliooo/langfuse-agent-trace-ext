import { cloneDefaultConfig, cloneDefaultPricing } from '../core/defaults.js';
import {
  loadConfig,
  saveConfig,
  loadPricing,
  savePricing,
  loadUpdateMeta,
  saveUpdateMeta,
  getActiveEnv,
  findProjectById,
  findProjectForEntryMode,
  normalizeBaseUrl,
  extractOriginPattern,
  isConfigPopulated,
  parseConfigJsonText,
  tryLoadLocalConfigFile,
  tryLoadLocalPricingFile,
} from '../core/storage.js';
import { isPricingPopulated, parsePricingJsonText } from '../core/pricing.js';
import {
  testProjectConnection,
  fetchSessionRootTraces,
  fetchTraceObservations,
  probeTraceExists,
  fetchObservationById,
  fetchRecentRootTraces,
  resolveMediaBatch,
} from '../core/langfuse_client.js';
import {
  parseTraceToConversation,
  groupSessionTracesByTurn,
  summarizeRootTrace,
} from '../core/trace_parser.js';
import {
  buildLangfuseSessionUrl,
  buildLangfuseTraceUrl,
  buildLangfusePeekUrl,
  buildViewerParams,
} from '../core/url_builder.js';
import { checkGithubUpdate, normalizeGithubRepo } from '../core/updater.js';
import {
  resolveMediaMetaBatch,
  cleanMediaMetaUrl,
  isMediaMetaEnabled,
} from '../core/media_meta.js';

const LANGFUSE_SCRIPT_ID = 'lf-ext-langfuse-injector';
const CHAT_SITE_SCRIPT_ID = 'lf-ext-chat-site-injector';
const SIDEPANEL_TARGET_KEY = 'lf_ext_sidepanel_target';
const NATIVE_UPDATER_HOST = 'com.langfuse_trace_ext.updater';

function callNativeUpdater(payload) {
  return new Promise((resolve) => {
    if (!chrome.runtime?.sendNativeMessage) {
      return resolve({ ok: false, installed: false, error: '当前浏览器不支持 Native Messaging' });
    }
    chrome.runtime.sendNativeMessage(NATIVE_UPDATER_HOST, payload, (resp) => {
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || 'Native host unavailable';
        const notInstalled = /not found|forbidden|exited|specified native messaging host/i.test(msg);
        return resolve({ ok: false, installed: false, notInstalled, error: msg });
      }
      if (!resp || typeof resp !== 'object') {
        return resolve({ ok: false, installed: false, error: '本地更新助手返回空响应' });
      }
      resolve(resp);
    });
  });
}

async function pingNativeUpdater() {
  const res = await callNativeUpdater({ action: 'ping' });
  if (res.ok && res.installed) {
    return {
      installed: true,
      mode: res.mode || 'zip',
      platform: res.platform || '',
      extDir: res.extDir || '',
      currentVersion: res.currentVersion || '',
    };
  }
  return {
    installed: false,
    error: res.error || '',
  };
}

const sessionCache = new Map();
const mediaCache = new Map();
const mediaMetaCache = new Map(); // cleanUrl -> { ts, ttl, data }
const rawObsCache = new Map(); // traceId -> { ts, byId } (keeps 64MiB MV3 IPC slim!)
const SESSION_TTL_MS = 10_000;
const MEDIA_TTL_MS = 30 * 60_000;
const MEDIA_META_HIT_TTL_MS = 30 * 60_000;
const MEDIA_META_MISS_TTL_MS = 5 * 60_000;
const MEDIA_META_CACHE_MAX = 500;
const RAW_OBS_CACHE_MAX = 15;

function cacheRawObservations(traceId, byId) {
  if (!traceId || !byId) return;
  if (rawObsCache.has(traceId)) rawObsCache.delete(traceId);
  rawObsCache.set(traceId, { ts: Date.now(), byId });
  while (rawObsCache.size > RAW_OBS_CACHE_MAX) {
    const oldestKey = rawObsCache.keys().next().value;
    rawObsCache.delete(oldestKey);
  }
}

async function syncSingleDynamicScript(id, matches, js, css) {
  if (!chrome.scripting?.registerContentScripts) return;
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
    if (existing.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: [id] });
    }
  } catch {
    // ignore if not previously registered
  }

  if (matches.length > 0) {
    try {
      await chrome.scripting.registerContentScripts([
        {
          id,
          matches,
          js,
          css,
          runAt: 'document_idle',
          persistAcrossSessions: true,
        },
      ]);
    } catch (err) {
      console.warn(`[lf-ext] Dynamic content script registration failed (${id}):`, err);
    }
  }
}

/**
 * Dynamically register BOTH Langfuse page scripts AND configured web chat site scripts
 * purely from the loaded JSON configuration (zero domains hardcoded in manifest.json!).
 */
async function syncDynamicContentScripts(config) {
  const cfg = config || (await loadConfig());
  const lfMatches = Array.from(
    new Set((cfg.environments || []).map((e) => extractOriginPattern(e.baseUrl)).filter(Boolean)),
  );
  const chatMatches = Array.from(
    new Set((cfg.chatSites || []).map((s) => extractOriginPattern(s.origin)).filter(Boolean)),
  );

  await Promise.all([
    syncSingleDynamicScript(
      LANGFUSE_SCRIPT_ID,
      lfMatches,
      ['src/content/langfuse.js'],
      ['src/content/langfuse.css'],
    ),
    syncSingleDynamicScript(
      CHAT_SITE_SCRIPT_ID,
      chatMatches,
      ['src/content/chat_site.js'],
      ['src/content/chat_site.css'],
    ),
  ]);
  return { lfMatches, chatMatches };
}

async function bootstrapConfigAndScripts() {
  const [cfg, pricing] = await Promise.all([loadConfig(), loadPricing()]);
  await Promise.all([saveConfig(cfg), savePricing(pricing)]);
  await syncDynamicContentScripts(cfg);
}

chrome.runtime.onInstalled.addListener(() => {
  void bootstrapConfigAndScripts();
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrapConfigAndScripts();
});

void loadConfig().then((cfg) => syncDynamicContentScripts(cfg)).catch(() => {});

async function probeChatEntryMode(config, chatId, siteOrigin) {
  const sites = config.chatSites || [];
  const site =
    (siteOrigin && sites.find((s) => normalizeBaseUrl(s.origin) === normalizeBaseUrl(siteOrigin))) ||
    sites.find((s) => s.apiBaseUrl);
  if (!site?.apiBaseUrl) return null;

  const tpl = site.turnsApiPathTemplate || '/agent/v2/chats/{chatId}/turns?limit=1';
  const path = tpl.replace('{chatId}', encodeURIComponent(chatId));
  const url = `${normalizeBaseUrl(site.apiBaseUrl)}${path.startsWith('/') ? path : `/${path}`}`;
  try {
    const resp = await fetch(url, { credentials: 'include' });
    if (!resp.ok) return null;
    const json = await resp.json();
    return json?.data?.entryMode || null;
  } catch {
    return null;
  }
}

async function resolveSession({ chatId, siteOrigin = null, includeIo = true, entryHint = null, forceRefresh = false }) {
  if (!chatId) throw new Error('缺少 chatId');
  const config = await loadConfig();
  if (!isConfigPopulated(config)) {
    throw new Error('尚未导入 Langfuse JSON 配置，请点击扩展图标或进入设置页导入配置');
  }
  const env = getActiveEnv(config);
  if (!env.baseUrl) {
    throw new Error('当前环境未配置 Langfuse Base URL，请导入 JSON 配置');
  }

  const cacheKey = `${env.id}:${chatId}:${includeIo ? 'io' : 'lite'}`;
  const cached = sessionCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.ts < SESSION_TTL_MS) {
    return cached.data;
  }

  const enabledProjects = env.projects
    .filter((p) => p.enabled && p.publicKey && p.secretKey && p.id)
    .sort((a, b) => (a.priority || 99) - (b.priority || 99));

  if (enabledProjects.length === 0) {
    throw new Error('尚未启用任何 Langfuse 项目，请在设置页导入 JSON 配置');
  }

  const probeResults = await Promise.all(
    enabledProjects.map(async (project) => {
      try {
        const roots = await fetchSessionRootTraces({
          baseUrl: env.baseUrl,
          publicKey: project.publicKey,
          secretKey: project.secretKey,
          sessionId: chatId,
          includeIo,
        });
        return { project, roots, error: null };
      } catch (err) {
        return { project, roots: [], error: err?.message || String(err) };
      }
    }),
  );

  const nonEmpty = probeResults.filter((r) => r.roots.length > 0);
  nonEmpty.sort((a, b) => {
    const latestA = a.roots[a.roots.length - 1]?.startTime || '';
    const latestB = b.roots[b.roots.length - 1]?.startTime || '';
    if (latestA !== latestB) return latestB.localeCompare(latestA);
    return (a.project.priority || 99) - (b.project.priority || 99);
  });

  const matched = nonEmpty[0] || null;
  let entryMode = entryHint || null;
  let fallbackProject = null;

  if (!matched) {
    if (!entryMode) {
      entryMode = await probeChatEntryMode(config, chatId, siteOrigin);
    }
    fallbackProject = findProjectForEntryMode(env, entryMode) || enabledProjects[0];
  }

  const activeProject = matched?.project || fallbackProject;
  const turns = matched ? groupSessionTracesByTurn(matched.roots) : [];
  const allMatches = nonEmpty.map((m) => ({
    projectId: m.project.id,
    projectName: m.project.name,
    projectLabel: m.project.label,
    traceCount: m.roots.length,
    turns: groupSessionTracesByTurn(m.roots),
  }));

  const jumpMode = config.preferences?.defaultLangfuseJump || 'peek';
  const sessionUrl = activeProject
    ? buildLangfuseSessionUrl(env.baseUrl, activeProject.id, chatId)
    : '';

  for (const turn of turns) {
    for (const tr of turn.traces) {
      tr.langfuseTraceUrl = buildLangfuseTraceUrl(env.baseUrl, activeProject.id, tr.traceId, {
        observationId: tr.rootObsId,
        timestamp: tr.startTime,
      });
      tr.langfusePeekUrl = buildLangfusePeekUrl(env.baseUrl, activeProject.id, tr.traceId, {
        rootObsId: tr.rootObsId,
        timestamp: tr.startTime,
      });
      tr.defaultLangfuseUrl = jumpMode === 'trace' ? tr.langfuseTraceUrl : tr.langfusePeekUrl;
    }
  }

  const data = {
    chatId,
    envId: env.id,
    envName: env.name,
    baseUrl: env.baseUrl,
    entryMode,
    found: Boolean(matched),
    project: activeProject
      ? {
          id: activeProject.id,
          key: activeProject.key,
          name: activeProject.name,
          label: activeProject.label,
          shortLabel: activeProject.shortLabel || '',
        }
      : null,
    sessionUrl,
    turns,
    totalTraces: matched ? matched.roots.length : 0,
    allMatches,
    probeErrors: probeResults.filter((r) => r.error).map((r) => ({
      project: r.project.name,
      error: r.error,
    })),
  };

  sessionCache.set(cacheKey, { ts: Date.now(), data });
  return data;
}

async function resolveProjectCredentials({ projectId, baseUrl }) {
  const config = await loadConfig();
  if (!isConfigPopulated(config)) {
    throw new Error('尚未导入 Langfuse JSON 配置，请进入扩展设置页导入配置文件');
  }
  if (projectId) {
    const hit = findProjectById(config, projectId, baseUrl);
    if (!hit) {
      throw new Error(
        `项目 ${projectId} 尚未在插件配置中添加 API Key，请点击「⚙ 检查设置」为该项目添加 publicKey / secretKey 后重试`,
      );
    }
    if (!hit.project.publicKey || !hit.project.secretKey) {
      throw new Error(
        `项目 ${hit.project.name || projectId} 缺少 publicKey / secretKey，请点击「⚙ 检查设置」补全后重试`,
      );
    }
    return { env: hit.env, project: hit.project, config };
  }
  const env = getActiveEnv(config);
  const project =
    env.projects.find((p) => p.enabled && p.publicKey && p.secretKey) ||
    env.projects.find((p) => p.publicKey && p.secretKey) ||
    env.projects[0];
  if (!project) throw new Error('未找到匹配的 Langfuse 项目配置，请检查插件设置');
  return { env, project, config };
}

async function resolveTraceOwnerProject({ baseUrl, traceId }) {
  const config = await loadConfig();
  if (!isConfigPopulated(config)) {
    throw new Error('尚未导入 Langfuse JSON 配置，请进入扩展设置页导入配置文件');
  }
  const normBase = baseUrl ? normalizeBaseUrl(baseUrl) : null;
  const env =
    (normBase && config.environments.find((e) => normalizeBaseUrl(e.baseUrl) === normBase)) ||
    getActiveEnv(config);
  const effectiveBase = normalizeBaseUrl(baseUrl || env.baseUrl);
  const candidates = (env.projects || [])
    .filter((p) => p.publicKey && p.secretKey && p.id)
    .sort((a, b) => {
      const enDiff = (a.enabled ? 0 : 1) - (b.enabled ? 0 : 1);
      if (enDiff !== 0) return enDiff;
      return (a.priority || 99) - (b.priority || 99);
    });
  if (candidates.length === 0) {
    throw new Error('未找到任何已配置 API Key 的 Langfuse 项目，请检查插件设置');
  }
  if (candidates.length === 1) {
    return { env, project: candidates[0], config, effectiveBase };
  }

  const probeResults = await Promise.all(
    candidates.map(async (project) => {
      try {
        const exists = await probeTraceExists({
          baseUrl: effectiveBase,
          publicKey: project.publicKey,
          secretKey: project.secretKey,
          traceId,
        });
        return { project, exists };
      } catch {
        return { project, exists: false };
      }
    }),
  );
  const matched = probeResults.find((r) => r.exists);
  if (!matched) {
    throw new Error(`未在已配置的 ${candidates.length} 个 Langfuse 项目中找到 Trace (${traceId})`);
  }
  return { env, project: matched.project, config, effectiveBase };
}

async function loadTrace({ baseUrl, projectId, traceId }) {
  if (!traceId) throw new Error('缺少 traceId');
  const resolved = projectId
    ? await resolveProjectCredentials({ projectId, baseUrl })
    : await resolveTraceOwnerProject({ baseUrl, traceId });
  const { env, project } = resolved;
  const effectiveBase = resolved.effectiveBase || normalizeBaseUrl(baseUrl || env.baseUrl);
  const { observations, truncated } = await fetchTraceObservations({
    baseUrl: effectiveBase,
    publicKey: project.publicKey,
    secretKey: project.secretKey,
    traceId,
  });

  const conversation = parseTraceToConversation(observations, { hints: project.hints || null });
  if (!conversation) {
    throw new Error(`未在项目 ${project.name} 中找到 Trace (${traceId})`);
  }

  // Keep raw observationsById in Service Worker memory & serve on-demand via GET_OBSERVATION_DETAIL
  // so huge 50-step / 30K-prompt traces never hit Chrome MV3's 64MiB sendMessage IPC limit!
  if (conversation.observationsById) {
    cacheRawObservations(traceId, conversation.observationsById);
    conversation.observationsById = null;
    conversation.hasRemoteRawObs = true;
  }

  return {
    baseUrl: effectiveBase,
    project: {
      id: project.id,
      key: project.key,
      name: project.name,
      label: project.label,
      shortLabel: project.shortLabel || '',
    },
    traceId,
    truncated,
    conversation,
    langfuseTraceUrl: buildLangfuseTraceUrl(effectiveBase, project.id, traceId, {
      observationId: conversation.rootObsId,
      timestamp: conversation.startTime,
    }),
    langfusePeekUrl: buildLangfusePeekUrl(effectiveBase, project.id, traceId, {
      rootObsId: conversation.rootObsId,
      timestamp: conversation.startTime,
    }),
    langfuseSessionUrl: conversation.sessionId
      ? buildLangfuseSessionUrl(effectiveBase, project.id, conversation.sessionId)
      : '',
  };
}

async function loadSession({ baseUrl, projectId, sessionId, forceRefresh = false }) {
  if (!sessionId) throw new Error('缺少 sessionId');
  if (!projectId) {
    return resolveSession({ chatId: sessionId, includeIo: true, forceRefresh });
  }
  const { env, project, config } = await resolveProjectCredentials({ projectId, baseUrl });
  const effectiveBase = normalizeBaseUrl(baseUrl || env.baseUrl);
  const roots = await fetchSessionRootTraces({
    baseUrl: effectiveBase,
    publicKey: project.publicKey,
    secretKey: project.secretKey,
    sessionId,
    includeIo: true,
  });
  const turns = groupSessionTracesByTurn(roots);
  const jumpMode = config.preferences?.defaultLangfuseJump || 'peek';
  for (const turn of turns) {
    for (const tr of turn.traces) {
      tr.langfuseTraceUrl = buildLangfuseTraceUrl(effectiveBase, project.id, tr.traceId, {
        observationId: tr.rootObsId,
        timestamp: tr.startTime,
      });
      tr.langfusePeekUrl = buildLangfusePeekUrl(effectiveBase, project.id, tr.traceId, {
        rootObsId: tr.rootObsId,
        timestamp: tr.startTime,
      });
      tr.defaultLangfuseUrl = jumpMode === 'trace' ? tr.langfuseTraceUrl : tr.langfusePeekUrl;
    }
  }
  return {
    chatId: sessionId,
    baseUrl: effectiveBase,
    found: roots.length > 0,
    project: {
      id: project.id,
      key: project.key,
      name: project.name,
      label: project.label,
      shortLabel: project.shortLabel || '',
    },
    sessionUrl: buildLangfuseSessionUrl(effectiveBase, project.id, sessionId),
    turns,
    totalTraces: roots.length,
  };
}

async function getObservationDetail({ baseUrl, projectId, traceId, obsId }) {
  if (!obsId) throw new Error('缺少 obsId');
  const cached = traceId ? rawObsCache.get(traceId)?.byId?.[obsId] : null;
  if (cached) return cached;

  const { env, project } = await resolveProjectCredentials({ projectId, baseUrl });
  const effectiveBase = normalizeBaseUrl(baseUrl || env.baseUrl);
  try {
    const single = await fetchObservationById({
      baseUrl: effectiveBase,
      publicKey: project.publicKey,
      secretKey: project.secretKey,
      observationId: obsId,
    });
    if (single && single.id) return single;
  } catch {
    // Fallback: re-fetch trace observations if single-obs endpoint isn't enabled on this Langfuse build
  }
  if (!traceId) throw new Error(`未找到 Observation (${obsId})`);
  const { observations } = await fetchTraceObservations({
    baseUrl: effectiveBase,
    publicKey: project.publicKey,
    secretKey: project.secretKey,
    traceId,
  });
  const byId = Object.fromEntries(observations.map((o) => [o.id, o]));
  cacheRawObservations(traceId, byId);
  const found = byId[obsId];
  if (!found) throw new Error(`未在 Trace 中找到 Observation (${obsId})`);
  return found;
}

async function resolveMedia({ baseUrl, projectId, mediaIds }) {
  const { env, project } = await resolveProjectCredentials({ projectId, baseUrl });
  const effectiveBase = normalizeBaseUrl(baseUrl || env.baseUrl);
  const results = {};
  const missing = [];
  const now = Date.now();

  for (const id of mediaIds || []) {
    if (!id) continue;
    const key = `${project.id}:${id}`;
    const hit = mediaCache.get(key);
    if (hit && now - hit.ts < MEDIA_TTL_MS && hit.data?.url) {
      results[id] = hit.data;
    } else {
      missing.push(id);
    }
  }

  if (missing.length > 0) {
    const fresh = await resolveMediaBatch({
      baseUrl: effectiveBase,
      publicKey: project.publicKey,
      secretKey: project.secretKey,
      mediaIds: missing,
    });
    for (const [id, item] of Object.entries(fresh)) {
      results[id] = item;
      if (item?.url) {
        mediaCache.set(`${project.id}:${id}`, { ts: now, data: item });
      }
    }
  }

  return results;
}

async function resolveMediaMeta({ items }) {
  const cfg = await loadConfig();
  const metaCfg = cfg?.mediaMeta;
  if (!isMediaMetaEnabled(metaCfg) || !Array.isArray(items) || items.length === 0) {
    return {};
  }

  const results = {};
  const missing = [];
  const now = Date.now();

  const taskIdByClean = new Map();
  for (const rawItem of items) {
    const rawUrl = typeof rawItem === 'string' ? rawItem : rawItem?.url;
    const rawTaskId = typeof rawItem === 'object' && rawItem?.taskId ? String(rawItem.taskId).trim() : '';
    const clean = cleanMediaMetaUrl(rawUrl, metaCfg.stripQueryParams !== false);
    if (!clean) continue;
    if (rawTaskId) taskIdByClean.set(clean, rawTaskId);
    const hit = mediaMetaCache.get(clean);
    const bypassMissWithNewTask = Boolean(hit && !hit.data?.hasData && rawTaskId && rawTaskId !== hit.taskId);
    if (hit && now - hit.ts < hit.ttl && !bypassMissWithNewTask) {
      results[clean] = hit.data;
    } else {
      missing.push(rawItem);
    }
  }

  if (missing.length > 0) {
    const fresh = await resolveMediaMetaBatch({ items: missing, config: metaCfg });
    for (const [cleanUrl, data] of Object.entries(fresh)) {
      results[cleanUrl] = data;
      if (!data?.error) {
        if (mediaMetaCache.has(cleanUrl)) mediaMetaCache.delete(cleanUrl);
        mediaMetaCache.set(cleanUrl, {
          ts: now,
          ttl: data.hasData ? MEDIA_META_HIT_TTL_MS : MEDIA_META_MISS_TTL_MS,
          taskId: data.taskId || taskIdByClean.get(cleanUrl) || '',
          data,
        });
        while (mediaMetaCache.size > MEDIA_META_CACHE_MAX) {
          const oldest = mediaMetaCache.keys().next().value;
          mediaMetaCache.delete(oldest);
        }
      }
    }
  }

  return results;
}

async function fetchRecent({ projectId, baseUrl, limit = 15 }) {
  const config = await loadConfig();
  if (!isConfigPopulated(config)) {
    return { configured: false, project: null, traces: [] };
  }
  let env;
  let project;
  if (projectId) {
    const hit = findProjectById(config, projectId, baseUrl);
    if (!hit || !hit.project.publicKey || !hit.project.secretKey) {
      return { configured: false, unconfiguredProjectId: projectId, project: null, traces: [] };
    }
    env = hit.env;
    project = hit.project;
  } else {
    env = getActiveEnv(config);
    project =
      env.projects.find((p) => p.enabled && p.publicKey && p.secretKey) ||
      env.projects.find((p) => p.publicKey && p.secretKey) ||
      env.projects[0];
  }
  if (!project || !env?.baseUrl) return { configured: false, project: null, traces: [] };

  const effectiveBase = normalizeBaseUrl(baseUrl || env.baseUrl);
  const rows = await fetchRecentRootTraces({
    baseUrl: effectiveBase,
    publicKey: project.publicKey,
    secretKey: project.secretKey,
    limit,
  });
  const traces = rows.map((r) => {
    const s = summarizeRootTrace(r);
    s.langfusePeekUrl = buildLangfusePeekUrl(effectiveBase, project.id, s.traceId, {
      rootObsId: s.rootObsId,
      timestamp: s.startTime,
    });
    s.langfuseTraceUrl = buildLangfuseTraceUrl(effectiveBase, project.id, s.traceId, {
      observationId: s.rootObsId,
      timestamp: s.startTime,
    });
    return s;
  });
  return {
    configured: true,
    baseUrl: effectiveBase,
    project: { id: project.id, name: project.name, label: project.label },
    traces,
  };
}

async function openViewer(payload, sender) {
  const config = await loadConfig();
  const mode = payload.mode || config.preferences?.defaultOpenMode || 'tab';
  const query = buildViewerParams({
    baseUrl: payload.baseUrl,
    projectId: payload.projectId,
    sessionId: payload.sessionId,
    traceId: payload.traceId,
    turnId: payload.turnId,
    observationId: payload.observationId,
    mode,
  });

  if (mode === 'sidepanel' && chrome.sidePanel?.open) {
    const targetPayload = { ...payload, ts: Date.now() };
    if (chrome.storage?.session) {
      await chrome.storage.session.set({ [SIDEPANEL_TARGET_KEY]: targetPayload });
    }
    const windowId = sender?.tab?.windowId || (await chrome.windows.getLastFocused())?.id;
    if (windowId != null) {
      await chrome.sidePanel.open({ windowId });
      chrome.runtime.sendMessage({ type: 'SIDEPANEL_LOAD_TARGET', payload: targetPayload }).catch(() => {});
      return { opened: 'sidepanel' };
    }
  }

  const url = chrome.runtime.getURL(`src/viewer/viewer.html?${query}`);
  await chrome.tabs.create({ url });
  return { opened: 'tab', url };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  (async () => {
    switch (message.type) {
      case 'GET_CONFIG': {
        const cfg = await loadConfig();
        return { ...cfg, _configured: isConfigPopulated(cfg) };
      }

      case 'SAVE_CONFIG': {
        sessionCache.clear();
        mediaCache.clear();
        mediaMetaCache.clear();
        rawObsCache.clear();
        const saved = await saveConfig(message.config);
        await syncDynamicContentScripts(saved);
        return { ...saved, _configured: isConfigPopulated(saved) };
      }

      case 'IMPORT_CONFIG_JSON': {
        sessionCache.clear();
        mediaCache.clear();
        mediaMetaCache.clear();
        rawObsCache.clear();
        const parsed = parseConfigJsonText(message.jsonText);
        const saved = await saveConfig(parsed);
        await syncDynamicContentScripts(saved);
        return { ...saved, _configured: isConfigPopulated(saved) };
      }

      case 'LOAD_LOCAL_JSON': {
        const localCfg = await tryLoadLocalConfigFile();
        if (!localCfg) {
          throw new Error('扩展根目录未找到有效的 config.local.json 文件，请先创建或改用上传/粘贴 JSON 导入');
        }
        sessionCache.clear();
        mediaCache.clear();
        mediaMetaCache.clear();
        rawObsCache.clear();
        const saved = await saveConfig(localCfg);
        await syncDynamicContentScripts(saved);
        return { ...saved, _configured: isConfigPopulated(saved) };
      }

      case 'RESET_CONFIG': {
        sessionCache.clear();
        mediaCache.clear();
        mediaMetaCache.clear();
        rawObsCache.clear();
        const reset = await saveConfig(cloneDefaultConfig());
        await syncDynamicContentScripts(reset);
        return { ...reset, _configured: false };
      }

      case 'GET_PRICING': {
        const pricing = await loadPricing();
        return { ...pricing, _populated: isPricingPopulated(pricing) };
      }

      case 'SAVE_PRICING': {
        const saved = await savePricing(message.pricing);
        return { ...saved, _populated: isPricingPopulated(saved) };
      }

      case 'IMPORT_PRICING_JSON': {
        const parsed = parsePricingJsonText(message.jsonText);
        const saved = await savePricing(parsed);
        return { ...saved, _populated: isPricingPopulated(saved) };
      }

      case 'LOAD_LOCAL_PRICING': {
        const localPricing = await tryLoadLocalPricingFile();
        if (!localPricing) {
          throw new Error('扩展根目录未找到有效的 pricing.local.json 文件，请先创建或改用上传/粘贴计费 JSON 导入');
        }
        const saved = await savePricing(localPricing);
        return { ...saved, _populated: isPricingPopulated(saved) };
      }

      case 'RESET_PRICING': {
        const reset = await savePricing(cloneDefaultPricing());
        return { ...reset, _populated: false };
      }

      case 'CHECK_GITHUB_UPDATE': {
        const cfg = await loadConfig();
        const meta = await loadUpdateMeta();
        const manifest = chrome.runtime.getManifest();
        const [result, nativeUpdater] = await Promise.all([
          checkGithubUpdate({
            githubRepo: message.githubRepo || cfg.githubRepo,
            currentVersion: manifest?.version || '1.0.0',
            lastSeenSha: meta.lastSeenSha || '',
          }),
          pingNativeUpdater(),
        ]);
        // Initialize lastSeenSha on very first check so initial state is clean
        if (!meta.lastSeenSha && result.latestCommit?.sha) {
          await saveUpdateMeta({ ...meta, lastSeenSha: result.latestCommit.sha, lastCheckedAt: result.checkedAt });
        } else {
          await saveUpdateMeta({ ...meta, lastCheckedAt: result.checkedAt });
        }
        return { ...result, nativeUpdater };
      }

      case 'PING_NATIVE_UPDATER':
        return await pingNativeUpdater();

      case 'RUN_NATIVE_UPDATE': {
        const cfg = await loadConfig();
        const repo = normalizeGithubRepo(message.githubRepo || cfg.githubRepo);
        const branch = message.branch || 'main';
        const res = await callNativeUpdater({
          action: 'update',
          githubRepo: repo,
          branch,
        });
        if (!res.ok) {
          if (res.notInstalled) {
            throw new Error(
              '尚未注册本地一键更新助手：请打开插件所在文件夹，双击运行 install-updater.bat（macOS 双击 install-updater.command），注册一次后即可在插件内一键更新。',
            );
          }
          throw new Error(res.error || '本地更新失败');
        }
        const meta = await loadUpdateMeta();
        const newSha = res.sha || message.targetSha || meta.lastSeenSha || '';
        await saveUpdateMeta({ ...meta, lastSeenSha: newSha, lastUpdatedAt: new Date().toISOString() });
        if (message.autoReload !== false) {
          setTimeout(() => chrome.runtime.reload(), 650);
        }
        return { ...res, reloading: message.autoReload !== false };
      }

      case 'MARK_UPDATE_SEEN': {
        const meta = await loadUpdateMeta();
        await saveUpdateMeta({ ...meta, lastSeenSha: message.sha || '' });
        return { ok: true };
      }

      case 'RELOAD_EXTENSION': {
        setTimeout(() => chrome.runtime.reload(), 120);
        return { reloading: true };
      }

      case 'TEST_PROJECT':
        return await testProjectConnection({
          baseUrl: message.baseUrl,
          publicKey: message.publicKey,
          secretKey: message.secretKey,
        });

      case 'RESOLVE_SESSION':
        return await resolveSession(message);

      case 'LOAD_SESSION':
        return await loadSession(message);

      case 'LOAD_TRACE':
        return await loadTrace(message);

      case 'GET_OBSERVATION_DETAIL':
        return await getObservationDetail(message);

      case 'RESOLVE_MEDIA':
        return await resolveMedia(message);

      case 'RESOLVE_MEDIA_META':
        return await resolveMediaMeta(message);

      case 'FETCH_RECENT_TRACES':
        return await fetchRecent(message);

      case 'OPEN_URL':
        if (message.url) await chrome.tabs.create({ url: message.url });
        return { ok: true };

      case 'OPEN_VIEWER':
        return await openViewer(message.payload || message, sender);

      case 'OPEN_OPTIONS':
        await chrome.runtime.openOptionsPage();
        return { ok: true };

      default:
        throw new Error(`未知消息类型: ${message.type}`);
    }
  })()
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));

  return true;
});
