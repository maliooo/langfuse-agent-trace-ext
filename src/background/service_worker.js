import { cloneDefaultConfig, cloneDefaultPricing } from '../core/defaults.js';
import {
  loadConfig,
  loadConfigSnapshot,
  loadConfigRevision,
  saveConfigWithRevision,
  loadPricing,
  savePricing,
  loadUpdateMeta,
  saveUpdateMeta,
  getActiveEnv,
  findProjectById,
  findProjectForEntryMode,
  normalizeBaseUrl,
  normalizeOriginUrl,
  extractOriginPattern,
  isConfigPopulated,
  parseConfigJsonText,
  validateRawConfigUrls,
  tryLoadLocalConfigFile,
  tryLoadLocalPricingFile,
} from '../core/storage.js';
import { isPricingPopulated, parsePricingJsonText } from '../core/pricing.js';
import {
  LangfuseApiError,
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
const sessionCacheLatestSeq = new Map();
const mediaCache = new Map();
const mediaMetaCache = new Map(); // cleanUrl -> { ts, ttl, taskId, data }
const rawObsCache = new Map(); // `${baseUrl}|${projectId}|${traceId}` -> { ts, byId }
const resolvedProjectIdCache = new Map(); // `${ver}|${normBase}|${publicKey}` -> { id, name }
const sidepanelStorageQueues = new Map(); // windowId -> Promise queue
const SESSION_TTL_MS = 10_000;
const SESSION_CACHE_MAX = 200;
const MEDIA_TTL_MS = 15 * 60_000;
const MEDIA_CACHE_MAX = 500;
const MEDIA_META_HIT_TTL_MS = 30 * 60_000;
const MEDIA_META_MISS_TTL_MS = 5 * 60_000;
const MEDIA_META_CACHE_MAX = 500;
const RAW_OBS_CACHE_MAX = 15;

let configVersion = null;
let configVersionLoadPromise = null;
let sessionWriteSeq = 0;
let configWriteQueue = Promise.resolve();
let updateMetaWriteQueue = Promise.resolve();
let syncScriptsQueue = Promise.resolve();
let nativeUpdateInFlight = null; // { key, promise }
const updateCheckQueues = new Map(); // repo#branch -> Promise queue

function makeUpdateBaselineKey(repo, branch = 'main') {
  return `${normalizeGithubRepo(repo).toLowerCase()}#${String(branch || 'main').trim() || 'main'}`;
}

function getScopedLastSeenSha(meta, repo, branch = 'main') {
  const key = makeUpdateBaselineKey(repo, branch);
  const map = meta?.lastSeenShaByRepoBranch;
  if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, key)) {
    return String(map[key] || '');
  }
  return '';
}

function updateMetaTransactional(mutator) {
  const run = updateMetaWriteQueue.then(async () => {
    const latest = (await loadUpdateMeta()) || {};
    const next = await mutator(latest);
    if (next === null || next === undefined) return latest;
    return await saveUpdateMeta(next);
  });
  updateMetaWriteQueue = run.catch(() => {});
  return run;
}

/**
 * One-time atomic consumption of legacy v1.9.4 top-level `meta.lastSeenSha`.
 * Because v1.9.4 did not record which repository owned the global SHA, consuming & removing
 * the legacy field without guessing an owner lets each repo establish a clean scoped baseline
 * on its first successful SHA + manifest check (preventing false updates after repo switches).
 */
function ensureUpdateMetaMigrated() {
  return updateMetaTransactional((latest) => {
    if (!latest?.lastSeenSha && latest?.legacyShaMigrated) {
      return null;
    }
    if (!latest?.lastSeenSha) {
      return null;
    }
    const prevMap =
      latest.lastSeenShaByRepoBranch && typeof latest.lastSeenShaByRepoBranch === 'object'
        ? latest.lastSeenShaByRepoBranch
        : {};
    const { lastSeenSha: _consumed, ...rest } = latest;
    return {
      ...rest,
      lastSeenShaByRepoBranch: prevMap,
      legacyShaMigrated: true,
    };
  });
}

async function ensureConfigVersionLoaded() {
  if (configVersion !== null) return configVersion;
  if (!configVersionLoadPromise) {
    configVersionLoadPromise = loadConfigRevision()
      .then((rev) => {
        if (configVersion === null || rev > configVersion) {
          configVersion = rev;
        }
        return configVersion;
      })
      .finally(() => {
        configVersionLoadPromise = null;
      });
  }
  return await configVersionLoadPromise;
}

async function loadAtomicConfig() {
  const snap = await loadConfigSnapshot({ bootstrapLocalIfMissing: true });
  if (configVersion !== null && snap.revision > configVersion) {
    invalidateAllRuntimeCaches(snap.revision);
  } else if (configVersion === null) {
    configVersion = snap.revision;
  }
  return { config: snap.config, revision: snap.revision };
}

function setBoundedCache(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function invalidateAllRuntimeCaches(nextRevision = null) {
  if (Number.isSafeInteger(nextRevision) && nextRevision >= 1) {
    configVersion = Math.max(configVersion || 0, nextRevision);
  } else {
    configVersion = (configVersion || 1) + 1;
  }
  sessionCache.clear();
  sessionCacheLatestSeq.clear();
  mediaCache.clear();
  mediaMetaCache.clear();
  rawObsCache.clear();
  resolvedProjectIdCache.clear();
}

function runSidepanelStorageOp(windowId, fn) {
  const prev = sidepanelStorageQueues.get(windowId) || Promise.resolve();
  const next = prev.then(fn, fn);
  sidepanelStorageQueues.set(windowId, next.catch(() => {}));
  return next;
}

function createConfigChangedError() {
  const err = new Error('配置已变更，请重试');
  err.code = 'CONFIG_CHANGED';
  return err;
}

function assertConfigVersion(reqConfigVer) {
  if (reqConfigVer !== configVersion) {
    throw createConfigChangedError();
  }
}

function findProjectSlotIndex(env, project, explicitSlotIdx = null) {
  const projects = Array.isArray(env?.projects) ? env.projects : [];
  if (
    explicitSlotIdx !== null &&
    explicitSlotIdx !== undefined &&
    Number.isSafeInteger(Number(explicitSlotIdx)) &&
    Number(explicitSlotIdx) >= 0 &&
    Number(explicitSlotIdx) < projects.length
  ) {
    return Number(explicitSlotIdx);
  }
  const byRef = projects.indexOf(project);
  if (byRef >= 0) return byRef;
  return projects.findIndex(
    (p) =>
      p &&
      p.publicKey === project?.publicKey &&
      p.secretKey === project?.secretKey &&
      (!p.id || !project?.id || p.id === project.id),
  );
}

function buildCredentialScopeKey(reqConfigVer, env, project, explicitSlotIdx = null) {
  const slotIdx = findProjectSlotIndex(env, project, explicitSlotIdx);
  return `v${reqConfigVer ?? ''}|env:${env?.id || ''}|slot:${slotIdx}|base:${normalizeBaseUrl(env?.baseUrl || '')}|proj:${project?.id || ''}`;
}

function rawObsCacheKey(credScope, traceId) {
  return `${credScope}|trace:${traceId || ''}`;
}

function cacheRawObservations(credScope, traceId, byId, expectedVersion) {
  if (!traceId || !byId || expectedVersion !== configVersion) return;
  setBoundedCache(rawObsCache, rawObsCacheKey(credScope, traceId), { ts: Date.now(), byId }, RAW_OBS_CACHE_MAX);
}

function isExtensionPageSender(sender) {
  try {
    const extPrefix = chrome.runtime.getURL('');
    return Boolean(sender?.url && sender.url.startsWith(extPrefix));
  } catch {
    return false;
  }
}

function isSafeOpenUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

async function hasHostPermissionForUrl(url) {
  if (!chrome.permissions?.contains) return true;
  const pattern = extractOriginPattern(url);
  if (!pattern) return true;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return true;
  }
}

async function enhanceNetworkError(err, targetUrl = '') {
  const msg = err?.message || String(err || '请求失败');
  const isNetworkFetchFail =
    (err instanceof LangfuseApiError && err.status === 0 && /Failed to fetch|NetworkError|Load failed/i.test(msg)) ||
    /无法连接 Langfuse.*(?:Failed to fetch|NetworkError|Load failed)/i.test(msg) ||
    /无法连接 GitHub/.test(msg);
  if (!isNetworkFetchFail) return err;

  let checkUrl = targetUrl || err?.url || '';
  if (!checkUrl) {
    const urlMatch = msg.match(/https?:\/\/[^\s)）]+/i);
    if (urlMatch) checkUrl = urlMatch[0];
  }
  if (checkUrl) {
    const granted = await hasHostPermissionForUrl(checkUrl);
    if (!granted) {
      return new Error(
        `${msg}（检测到浏览器限制了本扩展对该站点的访问权限，请在 chrome://extensions 中将「网站访问权限」设为「在所有网站上」后重试）`,
      );
    }
  }
  if (/Failed to fetch/i.test(msg) && !/请检查/.test(msg)) {
    return new Error(`${msg}（请检查网络/代理连接或浏览器扩展站点权限后重试）`);
  }
  return err;
}

function resolveConfiguredEnv(config, baseUrl = undefined, { envId = null } = {}) {
  const explicitEnvId = envId !== undefined && envId !== null && String(envId).trim() !== '' ? String(envId).trim() : '';
  if (explicitEnvId) {
    const matched = (config.environments || []).find((e) => e.id === explicitEnvId);
    if (!matched) {
      throw new Error(`环境 "${explicitEnvId}" 未在插件配置中注册，请先在设置页检查环境配置`);
    }
    const matchedNorm = normalizeBaseUrl(matched.baseUrl);
    if (baseUrl !== undefined && baseUrl !== null) {
      const norm = normalizeBaseUrl(baseUrl);
      if (!norm) {
        throw new Error(`无效的 Langfuse 地址：${baseUrl || '(空)'}`);
      }
      if (matchedNorm !== norm) {
        throw createConfigChangedError();
      }
    } else if (!matchedNorm) {
      throw new Error(`环境「${matched.name}」未配置有效的 Langfuse Base URL`);
    }
    return matched;
  }
  if (baseUrl !== undefined && baseUrl !== null) {
    const norm = normalizeBaseUrl(baseUrl);
    if (!norm) {
      throw new Error(`无效的 Langfuse 地址：${baseUrl || '(空)'}`);
    }
    const active = getActiveEnv(config);
    const matched =
      (active && normalizeBaseUrl(active.baseUrl) === norm ? active : null) ||
      (config.environments || []).find((e) => normalizeBaseUrl(e.baseUrl) === norm);
    if (!matched) {
      throw new Error(`环境地址 ${norm} 未在插件配置中注册，请先在设置页添加对应环境`);
    }
    return matched;
  }
  const active = getActiveEnv(config);
  if (!active?.baseUrl) {
    throw new Error('当前环境未配置 Langfuse Base URL，请导入 JSON 配置');
  }
  return active;
}

function buildPublicPreferencesPayload(cfg, senderUrl = '', ver = configVersion) {
  const senderOrigin = normalizeOriginUrl(senderUrl);
  const matchedSite = senderOrigin
    ? (cfg.chatSites || []).find((s) => normalizeOriginUrl(s.origin) === senderOrigin) || null
    : null;
  return {
    configVersion: ver,
    targetOrigin: senderOrigin || '',
    preferences: cfg.preferences || {},
    langfuseBaseUrls: (cfg.environments || []).map((e) => normalizeBaseUrl(e.baseUrl)).filter(Boolean),
    chatSite: matchedSite
      ? {
          origin: matchedSite.origin,
          chatPathTemplate: matchedSite.chatPathTemplate || '/chat/c/{chatId}',
        }
      : null,
  };
}

function sameStringList(a, b) {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

async function syncSingleDynamicScript(id, matches, js, css) {
  if (!chrome.scripting?.registerContentScripts) return null;
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });

  if (matches.length === 0) {
    if (existing.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: [id] });
    }
    return null;
  }

  const desired = {
    id,
    matches,
    js,
    css,
    runAt: 'document_idle',
    persistAcrossSessions: true,
  };

  if (existing.length > 0) {
    const cur = existing[0];
    if (sameStringList(cur.matches || [], matches) && sameStringList(cur.js || [], js) && sameStringList(cur.css || [], css)) {
      return null;
    }
    if (chrome.scripting.updateContentScripts) {
      await chrome.scripting.updateContentScripts([desired]);
      return null;
    }
    await chrome.scripting.unregisterContentScripts({ ids: [id] });
  }
  await chrome.scripting.registerContentScripts([desired]);
  return null;
}

/**
 * Dynamically register BOTH Langfuse page scripts AND configured web chat site scripts
 * purely from the loaded JSON configuration (zero domains hardcoded in manifest.json!).
 * Serialized to prevent overlap and uses updateContentScripts to avoid injection gaps.
 */
function syncDynamicContentScripts(config, { throwOnError = false } = {}) {
  const task = syncScriptsQueue.then(async () => {
    const cfg = config || (await loadAtomicConfig()).config;
    const lfMatches = Array.from(
      new Set((cfg.environments || []).map((e) => extractOriginPattern(e.baseUrl)).filter(Boolean)),
    );
    const chatMatches = Array.from(
      new Set((cfg.chatSites || []).map((s) => extractOriginPattern(s.origin)).filter(Boolean)),
    );

    const errors = [];
    for (const [id, matches, js, css] of [
      [LANGFUSE_SCRIPT_ID, lfMatches, ['src/content/langfuse.js'], ['src/content/langfuse.css']],
      [CHAT_SITE_SCRIPT_ID, chatMatches, ['src/content/chat_site.js'], ['src/content/chat_site.css']],
    ]) {
      try {
        await syncSingleDynamicScript(id, matches, js, css);
      } catch (err) {
        console.warn(`[lf-ext] Dynamic content script sync failed (${id}):`, err);
        errors.push(`${id}: ${err?.message || err}`);
      }
    }
    if (throwOnError && errors.length > 0) {
      throw new Error(`动态页面脚本注册失败：${errors.join('; ')}`);
    }
    return { lfMatches, chatMatches, errors };
  });
  syncScriptsQueue = task.catch(() => {});
  return task;
}

async function notifyOpenTabsConfigChanged(cfg, ver = configVersion) {
  if (!chrome.tabs?.query || !chrome.tabs?.sendMessage) return;
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    const deliveries = [];
    for (const tab of tabs) {
      if (tab.id == null || !tab.url) continue;
      const payload = buildPublicPreferencesPayload(cfg, tab.url, ver);
      deliveries.push(
        chrome.tabs.sendMessage(tab.id, { type: 'LF_EXT_CONFIG_UPDATED', payload }).catch(() => {}),
      );
    }
    if (deliveries.length > 0) {
      await Promise.race([
        Promise.allSettled(deliveries),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
  } catch {
    // non-fatal
  }
}

async function bootstrapConfigAndScripts() {
  // Pass no pre-fetched snapshot so syncScriptsQueue always reads the latest config in order
  await syncDynamicContentScripts();
}

chrome.runtime.onInstalled.addListener(() => {
  void bootstrapConfigAndScripts();
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrapConfigAndScripts();
});

void bootstrapConfigAndScripts().catch(() => {});

async function probeChatEntryMode(config, chatId, siteOrigin) {
  const sites = config.chatSites || [];
  const normOrigin = normalizeOriginUrl(siteOrigin);
  let site = null;
  if (normOrigin) {
    site = sites.find((s) => normalizeOriginUrl(s.origin) === normOrigin) || null;
  } else {
    const withApi = sites.filter((s) => s.apiBaseUrl);
    if (withApi.length === 1) site = withApi[0];
  }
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

async function resolveSession(
  { chatId, baseUrl = undefined, envId = null, siteOrigin = null, includeIo = true, entryHint = null, forceRefresh = false, configVersion: expectedConfigVer = null },
  sender = null,
) {
  if (!chatId) throw new Error('缺少 chatId');
  const { config, revision: reqConfigVer } = await loadAtomicConfig();
  if (expectedConfigVer != null && (Number(expectedConfigVer) !== reqConfigVer || Number(expectedConfigVer) !== configVersion)) {
    throw createConfigChangedError();
  }
  if (!isConfigPopulated(config)) {
    throw new Error('尚未导入 Langfuse JSON 配置，请点击扩展图标或进入设置页导入配置');
  }

  // If called from a content script, bind authorization AND siteOrigin strictly to sender.url
  const fromContentScript = Boolean(sender && !isExtensionPageSender(sender));
  if (fromContentScript) {
    const senderOrigin = normalizeOriginUrl(sender.url);
    const allowed = (config.chatSites || []).some((s) => normalizeOriginUrl(s.origin) === senderOrigin);
    if (!allowed) {
      throw new Error('当前对话站点已从插件配置中移除，已停止查询');
    }
  }

  const env = resolveConfiguredEnv(config, baseUrl, { envId });
  const normSite = fromContentScript
    ? normalizeOriginUrl(sender.url)
    : normalizeOriginUrl(siteOrigin || sender?.url || '');
  const normHint = String(entryHint || '').trim().toLowerCase();
  const normEnvBase = normalizeBaseUrl(env.baseUrl) || env.baseUrl || '';
  const cacheKey = `${env.id}|${normEnvBase}|${chatId}|${includeIo ? 'io' : 'lite'}|${normSite}|${normHint}`;
  const cached = sessionCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.ts < SESSION_TTL_MS) {
    assertConfigVersion(reqConfigVer);
    return cached.data;
  }

  const enabledProjects = env.projects
    .filter((p) => p.enabled && p.publicKey && p.secretKey)
    .sort((a, b) => (a.priority || 99) - (b.priority || 99));

  if (enabledProjects.length === 0) {
    throw new Error('尚未启用任何已配置 API Key 的 Langfuse 项目，请在设置页导入 JSON 配置');
  }

  const myWriteSeq = ++sessionWriteSeq;
  setBoundedCache(sessionCacheLatestSeq, cacheKey, myWriteSeq, SESSION_CACHE_MAX * 2);

  const probeResults = await Promise.all(
    enabledProjects.map(async (project) => {
      try {
        const { roots, truncated } = await fetchSessionRootTraces({
          baseUrl: env.baseUrl,
          publicKey: project.publicKey,
          secretKey: project.secretKey,
          sessionId: chatId,
          includeIo,
        });
        return { project, roots, truncated: Boolean(truncated), error: null };
      } catch (err) {
        return { project, roots: [], truncated: false, error: err?.message || String(err) };
      }
    }),
  );

  const nonEmpty = probeResults.filter((r) => r.roots.length > 0);
  const probeErrors = probeResults.filter((r) => r.error).map((r) => ({
    project: r.project.name,
    error: r.error,
  }));
  nonEmpty.sort((a, b) => {
    const latestA = a.roots[a.roots.length - 1]?.startTime || '';
    const latestB = b.roots[b.roots.length - 1]?.startTime || '';
    if (latestA !== latestB) return latestB.localeCompare(latestA);
    return (a.project.priority || 99) - (b.project.priority || 99);
  });

  const matched = nonEmpty[0] || null;
  if (!matched && probeErrors.length > 0 && probeErrors.length === enabledProjects.length) {
    throw new Error(`Langfuse 查询失败：${probeErrors[0].error}`);
  }

  let entryMode = entryHint || null;
  let fallbackProject = null;

  if (!matched) {
    if (!entryMode) {
      entryMode = await probeChatEntryMode(config, chatId, normSite || null);
    }
    fallbackProject = findProjectForEntryMode({ ...env, projects: enabledProjects }, entryMode) || enabledProjects[0];
  }

  // Resolve real project ID on demand if a configured-key project has an empty ID.
  // Capture the EXACT slot index by reference BEFORE cloning in ensureProjectHasId so duplicate-key slots never swap!
  const rawActiveProject = matched?.project || fallbackProject;
  const rawActiveSlotIdx = rawActiveProject ? findProjectSlotIndex(env, rawActiveProject) : -1;
  let activeProject = rawActiveProject;
  if (activeProject && !activeProject.id) {
    activeProject = await ensureProjectHasId(env, activeProject, {
      required: Boolean(matched),
      reqVer: reqConfigVer,
      slotIdx: rawActiveSlotIdx >= 0 ? rawActiveSlotIdx : null,
    });
  }
  const turns = matched ? groupSessionTracesByTurn(matched.roots) : [];
  const allMatches = await Promise.all(
    nonEmpty.map(async (m) => {
      const mSlotIdx = findProjectSlotIndex(env, m.project);
      const proj = m.project.id
        ? m.project
        : (m.project === matched?.project && activeProject?.id
            ? activeProject
            : await ensureProjectHasId(env, m.project, {
                required: false,
                reqVer: reqConfigVer,
                slotIdx: mSlotIdx >= 0 ? mSlotIdx : null,
              }));
      return {
        projectId: proj.id,
        projectName: proj.name,
        projectLabel: proj.label,
        traceCount: m.roots.length,
        truncated: Boolean(m.truncated),
        turns: groupSessionTracesByTurn(m.roots),
      };
    }),
  );

  const jumpMode = config.preferences?.defaultLangfuseJump || 'peek';
  const sessionUrl = activeProject?.id
    ? buildLangfuseSessionUrl(env.baseUrl, activeProject.id, chatId)
    : '';

  for (const turn of turns) {
    for (const tr of turn.traces) {
      tr.langfuseTraceUrl = activeProject?.id
        ? buildLangfuseTraceUrl(env.baseUrl, activeProject.id, tr.traceId, {
            observationId: tr.rootObsId,
            timestamp: tr.startTime,
          })
        : '';
      tr.langfusePeekUrl = activeProject?.id
        ? buildLangfusePeekUrl(env.baseUrl, activeProject.id, tr.traceId, {
            rootObsId: tr.rootObsId,
            timestamp: tr.startTime,
          })
        : '';
      tr.defaultLangfuseUrl = jumpMode === 'trace' ? tr.langfuseTraceUrl : tr.langfusePeekUrl;
    }
  }

  // Only emit projectSlotIdx when activeProject has a verified/configured id (or matched a live session),
  // avoiding unbound blank-id fallback hints while preserving the exact matched slot (including 0)!
  const activeProjectSlotIdx =
    rawActiveSlotIdx >= 0 && (matched || activeProject?.id) ? rawActiveSlotIdx : null;
  const data = {
    configVersion: reqConfigVer,
    projectSlotIdx: activeProjectSlotIdx,
    chatId,
    envId: env.id,
    envName: env.name,
    baseUrl: env.baseUrl,
    entryMode,
    found: Boolean(matched),
    truncated: Boolean(matched?.truncated),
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
    probeErrors,
  };

  assertConfigVersion(reqConfigVer);
  // Only cache clean results when config hasn't changed, no newer refresh superseded this key, and there were no partial probe errors on a miss
  const latestSeq = sessionCacheLatestSeq.get(cacheKey) || 0;
  const existingEntry = sessionCache.get(cacheKey);
  if (
    myWriteSeq >= latestSeq &&
    (!existingEntry || myWriteSeq > (existingEntry.writeSeq || 0)) &&
    (matched || probeErrors.length === 0)
  ) {
    setBoundedCache(sessionCache, cacheKey, { ts: Date.now(), writeSeq: myWriteSeq, data }, SESSION_CACHE_MAX);
  }
  return data;
}

function isAuthFailureError(err) {
  if (!err || err.code === 'CONFIG_CHANGED') return false;
  if (err.status === 401 || err.status === 403) return true;
  const msg = String(err.message || err);
  return /\b(?:401|403)\b|Unauthorized|Forbidden|鉴权失败|密钥无效|认证失败/i.test(msg);
}

function hasExplicitSlotArg(v) {
  return v !== undefined && v !== null && String(v).trim() !== '';
}

async function ensureProjectHasId(env, project, { required = true, reqVer = configVersion, slotIdx = null } = {}) {
  if (!project || project.id) return project;
  if (!project.publicKey || !project.secretKey) {
    if (required) {
      throw new Error(`项目 ${project.name || project.label || '未命名'} 缺少 API Key，请在设置页补全后重试`);
    }
    return project;
  }
  const normBase = normalizeBaseUrl(env?.baseUrl || '');
  const actualSlotIdx = findProjectSlotIndex(env, project, slotIdx);
  // Scope blank-ID verification cache strictly to (reqVer, envId, slotIdx, normBase) so two slots sharing
  // the same publicKey with different secretKeys can NEVER cross-contaminate verification!
  const cacheKey =
    reqVer != null && normBase && actualSlotIdx >= 0
      ? `v${reqVer}|env:${env?.id || ''}|slot:${actualSlotIdx}|base:${normBase}`
      : '';
  if (cacheKey && resolvedProjectIdCache.has(cacheKey)) {
    const hit = resolvedProjectIdCache.get(cacheKey);
    if (hit?.id) {
      return {
        ...project,
        id: hit.id,
        name: project.name || hit.name || project.label || hit.id,
      };
    }
  }
  try {
    const info = await testProjectConnection({
      baseUrl: env.baseUrl,
      publicKey: project.publicKey,
      secretKey: project.secretKey,
    });
    if (info?.id) {
      if (cacheKey && reqVer === configVersion) {
        setBoundedCache(resolvedProjectIdCache, cacheKey, { id: info.id, name: info.name || '' }, 200);
      }
      return {
        ...project,
        id: info.id,
        name: project.name || info.name || project.label || info.id,
      };
    }
  } catch (err) {
    if (required) {
      throw new Error(
        `项目「${project.label || project.name || '未命名'}」未填写项目 ID，自动获取失败（${err?.message || err}）；请前往设置页点击「测试连接并自动填 ID」`,
      );
    }
    return project;
  }
  if (required) {
    throw new Error(`项目「${project.label || project.name || '未命名'}」缺少项目 ID，请前往设置页点击「测试连接并自动填 ID」`);
  }
  return project;
}

function resolveCandidateEnvsForExplicitProject(config, baseUrl = undefined, { envId = null } = {}) {
  const explicitEnvId = envId !== undefined && envId !== null && String(envId).trim() !== '' ? String(envId).trim() : '';
  const hasExplicitBase = baseUrl !== undefined && baseUrl !== null;

  if (explicitEnvId) {
    const env = resolveConfiguredEnv(config, baseUrl, { envId: explicitEnvId });
    return [env];
  }
  if (hasExplicitBase) {
    const normBase = normalizeBaseUrl(baseUrl);
    if (!normBase) {
      throw new Error(`无效的 Langfuse 地址：${baseUrl || '(空)'}`);
    }
    const active = getActiveEnv(config);
    const matchingEnvs = (config.environments || []).filter((e) => normalizeBaseUrl(e.baseUrl) === normBase);
    if (matchingEnvs.length === 0) {
      throw new Error(`环境地址 ${normBase} 未在插件配置中注册，请先在设置页添加对应环境`);
    }
    // Prefer active environment first when multiple environments share the same baseUrl
    return active && normalizeBaseUrl(active.baseUrl) === normBase
      ? [active, ...matchingEnvs.filter((e) => e.id !== active.id)]
      : matchingEnvs;
  }
  const active = getActiveEnv(config);
  const others = (config.environments || []).filter((e) => e.id !== active?.id && normalizeBaseUrl(e.baseUrl));
  return [active, ...others].filter((e) => e && normalizeBaseUrl(e.baseUrl));
}

function createExplicitProjectCandidateStream(config, projectId, baseUrl = undefined, { envId = null, reqVer = configVersion } = {}) {
  const candidateEnvs = resolveCandidateEnvsForExplicitProject(config, baseUrl, { envId });
  const enabledExact = [];
  const disabledExact = [];
  let firstIncompleteExact = null;
  for (const env of candidateEnvs) {
    const projs = env.projects || [];
    for (let idx = 0; idx < projs.length; idx++) {
      const p = projs[idx];
      if (p.id !== projectId) continue;
      if (p.publicKey && p.secretKey) {
        if (p.enabled) enabledExact.push({ env, project: p, slotIdx: idx });
        else disabledExact.push({ env, project: p, slotIdx: idx });
      } else if (!firstIncompleteExact) {
        firstIncompleteExact = { env, project: p, slotIdx: idx };
      }
    }
  }

  // Lazy 4-tier generator:
  // 1. Enabled exact projectId matches (0 extra network calls)
  // 2. Enabled blank-ID projects verified on demand ONLY if Tier 1 didn't satisfy caller
  // 3. Disabled exact projectId matches (0 extra network calls)
  // 4. Disabled blank-ID projects verified on demand ONLY if Tiers 1-3 didn't satisfy caller
  async function* iterate() {
    for (const c of enabledExact) yield c;
    for (const env of candidateEnvs) {
      const projs = env.projects || [];
      for (let idx = 0; idx < projs.length; idx++) {
        const p = projs[idx];
        if (p.id || !p.enabled || !p.publicKey || !p.secretKey) continue;
        assertConfigVersion(reqVer);
        const resolved = await ensureProjectHasId(env, p, { required: false, reqVer, slotIdx: idx });
        if (resolved?.id === projectId) {
          yield { env, project: resolved, slotIdx: idx };
        }
      }
    }
    for (const c of disabledExact) yield c;
    for (const env of candidateEnvs) {
      const projs = env.projects || [];
      for (let idx = 0; idx < projs.length; idx++) {
        const p = projs[idx];
        if (p.id || p.enabled || !p.publicKey || !p.secretKey) continue;
        assertConfigVersion(reqVer);
        const resolved = await ensureProjectHasId(env, p, { required: false, reqVer, slotIdx: idx });
        if (resolved?.id === projectId) {
          yield { env, project: resolved, slotIdx: idx };
        }
      }
    }
  }

  return { iterate, firstIncompleteExact };
}

async function resolveProjectCredentials({
  projectId,
  baseUrl = undefined,
  envId = null,
  projectSlotIdx = null,
  reqVer = null,
  preloadedConfig = null,
}) {
  let ver = reqVer;
  let config = preloadedConfig;
  if (!config || ver == null) {
    const snap = await loadAtomicConfig();
    config = config || snap.config;
    ver = ver ?? snap.revision;
  }
  if (!isConfigPopulated(config)) {
    throw new Error('尚未导入 Langfuse JSON 配置，请进入扩展设置页导入配置文件');
  }
  // Strict slot pinning: when caller supplies an explicit projectSlotIdx (with OR without projectId),
  // ONLY verify and use THAT exact slot! Never probe or fall back to another credential slot!
  if (hasExplicitSlotArg(projectSlotIdx)) {
    const explicitSlot = Number(projectSlotIdx);
    if (!Number.isSafeInteger(explicitSlot) || explicitSlot < 0 || !envId) {
      throw new Error('指定的凭据槽位无效，请重新打开或刷新页面');
    }
    const slotEnv = (config.environments || []).find((e) => e.id === envId) || null;
    if (!slotEnv || !normalizeBaseUrl(slotEnv.baseUrl)) {
      throw new Error(`未找到指定的环境配置（${envId}），请重新打开或检查插件设置`);
    }
    if (baseUrl !== undefined && baseUrl !== null && normalizeBaseUrl(slotEnv.baseUrl) !== normalizeBaseUrl(baseUrl)) {
      throw new Error(`环境「${slotEnv.name || envId}」地址与请求不一致，请重新打开或检查设置`);
    }
    const slotProj = slotEnv.projects?.[explicitSlot] || null;
    if (!slotProj || !slotProj.publicKey || !slotProj.secretKey) {
      throw new Error(`指定的项目凭据槽位（#${explicitSlot}）不可用或缺少 API Key，请重新打开或检查设置`);
    }
    let resolvedProj = slotProj;
    if (projectId && slotProj.id && slotProj.id !== projectId) {
      throw new Error(`指定的项目凭据槽位与项目 ${projectId} 不匹配，请重新打开或刷新页面`);
    }
    if (!slotProj.id) {
      // required: true ensures a transient verification failure throws a retryable error rather than silently changing slots!
      resolvedProj = await ensureProjectHasId(slotEnv, slotProj, { required: true, reqVer: ver, slotIdx: explicitSlot });
      if (projectId && resolvedProj?.id !== projectId) {
        throw new Error(`指定的项目凭据槽位核验结果与项目 ${projectId} 不一致，请重新打开或检查设置`);
      }
    }
    const single = { env: slotEnv, project: resolvedProj, slotIdx: explicitSlot };
    return { env: slotEnv, project: resolvedProj, config, slotIdx: explicitSlot, iterateCandidates: async function* () { yield single; } };
  }
  if (projectId) {
    const { iterate, firstIncompleteExact } = createExplicitProjectCandidateStream(config, projectId, baseUrl, {
      envId,
      reqVer: ver,
    });
    let firstHit = null;
    const restGen = iterate();
    const firstStep = await restGen.next();
    if (!firstStep.done) firstHit = firstStep.value;
    if (!firstHit) {
      if (firstIncompleteExact) {
        throw new Error(
          `项目 ${firstIncompleteExact.project.name || projectId} 缺少 publicKey / secretKey，请点击「⚙ 检查设置」补全后重试`,
        );
      }
      throw new Error(
        `项目 ${projectId} 尚未在插件配置中添加 API Key，请点击「⚙ 检查设置」为该项目添加 publicKey / secretKey 后重试`,
      );
    }
    async function* iterateCandidates() {
      yield firstHit;
      for await (const nextCand of restGen) {
        yield nextCand;
      }
    }
    return { env: firstHit.env, project: firstHit.project, config, slotIdx: firstHit.slotIdx, iterateCandidates };
  }
  const env = resolveConfiguredEnv(config, baseUrl, { envId });
  let project =
    env.projects.find((p) => p.enabled && p.publicKey && p.secretKey) ||
    env.projects.find((p) => p.publicKey && p.secretKey) ||
    null;
  if (!project) throw new Error('未找到匹配的 Langfuse 项目配置，请检查插件设置');
  const slotIdx = findProjectSlotIndex(env, project);
  project = await ensureProjectHasId(env, project, { required: true, reqVer: ver, slotIdx });
  const single = { env, project, slotIdx };
  return { env, project, config, slotIdx, iterateCandidates: async function* () { yield single; } };
}

async function resolveTraceOwnerProject({ baseUrl, envId = null, preferredProjectId = null, traceId, reqVer = null, preloadedConfig = null }) {
  let ver = reqVer;
  let config = preloadedConfig;
  if (!config || ver == null) {
    const snap = await loadAtomicConfig();
    config = config || snap.config;
    ver = ver ?? snap.revision;
  }
  if (!isConfigPopulated(config)) {
    throw new Error('尚未导入 Langfuse JSON 配置，请进入扩展设置页导入配置文件');
  }
  const explicitEnvId = envId !== undefined && envId !== null && String(envId).trim() !== '' ? String(envId).trim() : '';
  let candidateEnvs;
  if (explicitEnvId) {
    candidateEnvs = [resolveConfiguredEnv(config, baseUrl, { envId: explicitEnvId })];
  } else if (baseUrl !== undefined && baseUrl !== null) {
    const normBase = normalizeBaseUrl(baseUrl);
    if (!normBase) {
      throw new Error(`无效的 Langfuse 地址：${baseUrl || '(空)'}`);
    }
    const matchingEnvs = (config.environments || []).filter((e) => normalizeBaseUrl(e.baseUrl) === normBase);
    if (matchingEnvs.length === 0) {
      throw new Error(`环境地址 ${normBase} 未在插件配置中注册，请先在设置页添加对应环境`);
    }
    const active = getActiveEnv(config);
    candidateEnvs = active && normalizeBaseUrl(active.baseUrl) === normBase
      ? [active, ...matchingEnvs.filter((e) => e.id !== active.id)]
      : matchingEnvs;
  } else {
    candidateEnvs = [resolveConfiguredEnv(config, undefined, { envId: null })];
  }

  const allEntries = [];
  candidateEnvs.forEach((env, envOrder) => {
    for (const project of env.projects || []) {
      if (project.publicKey && project.secretKey) {
        allEntries.push({ env, project, envOrder });
      }
    }
  });

  const sortWithinBatch = (list) =>
    [...list].sort((a, b) => {
      if (preferredProjectId) {
        const aPref = a.project.id === preferredProjectId;
        const bPref = b.project.id === preferredProjectId;
        if (aPref && !bPref) return -1;
        if (bPref && !aPref) return 1;
      }
      if (a.envOrder !== b.envOrder) return a.envOrder - b.envOrder;
      return (a.project.priority || 99) - (b.project.priority || 99);
    });

  // Match isConfigPopulated: include every project with publicKey & secretKey across candidate environments,
  // strictly probing ALL enabled projects first (Batch 1), then remaining configured projects with keys (Batch 2).
  const enabledBatch = sortWithinBatch(allEntries.filter((e) => e.project.enabled));
  const disabledBatch = sortWithinBatch(allEntries.filter((e) => !e.project.enabled));
  const totalCandidates = enabledBatch.length + disabledBatch.length;

  if (totalCandidates === 0) {
    throw new Error('未找到任何已配置 API Key 的 Langfuse 项目，请检查插件设置');
  }
  if (totalCandidates === 1) {
    const only = enabledBatch[0] || disabledBatch[0];
    const resolvedProj = await ensureProjectHasId(only.env, only.project, { required: true, reqVer: ver });
    return { env: only.env, project: resolvedProj, config, effectiveBase: only.env.baseUrl };
  }

  const allErrors = [];
  const probeBatch = async (batch) => {
    if (batch.length === 0) return null;
    // Fast path for preferredProjectId within this batch
    let rest = batch;
    if (preferredProjectId && batch[0].project.id === preferredProjectId) {
      const first = batch[0];
      try {
        const hit = await probeTraceExists({
          baseUrl: first.env.baseUrl,
          publicKey: first.project.publicKey,
          secretKey: first.project.secretKey,
          traceId,
        });
        if (hit) return first;
      } catch (err) {
        allErrors.push({
          project: first.project.name || first.project.label || '未命名项目',
          error: err?.message || String(err),
        });
      }
      rest = batch.slice(1);
    }
    if (rest.length === 0) return null;
    const results = await Promise.all(
      rest.map(async (entry) => {
        try {
          const exists = await probeTraceExists({
            baseUrl: entry.env.baseUrl,
            publicKey: entry.project.publicKey,
            secretKey: entry.project.secretKey,
            traceId,
          });
          return { entry, exists, error: null };
        } catch (err) {
          return { entry, exists: false, error: err?.message || String(err) };
        }
      }),
    );
    const matched = results.find((r) => r.exists);
    if (matched) return matched.entry;
    for (const r of results) {
      if (r.error) {
        allErrors.push({
          project: r.entry.project.name || r.entry.project.label || '未命名项目',
          error: r.error,
        });
      }
    }
    return null;
  };

  // Batch 1: strictly probe enabled projects first
  const hitEnabled = await probeBatch(enabledBatch);
  if (hitEnabled) {
    const slotIdx = findProjectSlotIndex(hitEnabled.env, hitEnabled.project);
    const resolvedProj = await ensureProjectHasId(hitEnabled.env, hitEnabled.project, { required: true, reqVer: ver, slotIdx });
    return { env: hitEnabled.env, project: resolvedProj, config, effectiveBase: hitEnabled.env.baseUrl, slotIdx };
  }

  // Batch 2: only if Batch 1 missed, probe remaining configured projects with keys
  const hitDisabled = await probeBatch(disabledBatch);
  if (hitDisabled) {
    const slotIdx = findProjectSlotIndex(hitDisabled.env, hitDisabled.project);
    const resolvedProj = await ensureProjectHasId(hitDisabled.env, hitDisabled.project, { required: true, reqVer: ver, slotIdx });
    return { env: hitDisabled.env, project: resolvedProj, config, effectiveBase: hitDisabled.env.baseUrl, slotIdx };
  }

  if (allErrors.length > 0) {
    throw new Error(`Langfuse Trace 探测失败（${allErrors[0].project}）：${allErrors[0].error}`);
  }
  throw new Error(`未在已配置的 ${totalCandidates} 个 Langfuse 项目中找到 Trace (${traceId})`);
}

async function loadTrace({ baseUrl, envId = null, projectId, projectSlotIdx = null, preferredProjectId = null, traceId, configVersion: expectedConfigVer = null }) {
  if (!traceId) throw new Error('缺少 traceId');
  const { config: preloadedConfig, revision: reqConfigVer } = await loadAtomicConfig();
  if (expectedConfigVer != null && (Number(expectedConfigVer) !== reqConfigVer || Number(expectedConfigVer) !== configVersion)) {
    throw createConfigChangedError();
  }
  const hasSlot = hasExplicitSlotArg(projectSlotIdx);
  // If caller provided projectSlotIdx (even without projectId), bind strictly to THAT slot — never auto-probe other slots!
  const resolved = (projectId || hasSlot)
    ? await resolveProjectCredentials({ projectId, baseUrl, envId, projectSlotIdx, reqVer: reqConfigVer, preloadedConfig })
    : await resolveTraceOwnerProject({ baseUrl, envId, preferredProjectId, traceId, reqVer: reqConfigVer, preloadedConfig });
  const canTryNextOnAuth = Boolean(projectId && !hasSlot && typeof resolved.iterateCandidates === 'function');
  const candidateStream = canTryNextOnAuth
    ? resolved.iterateCandidates()
    : (async function* () { yield { env: resolved.env, project: resolved.project, slotIdx: resolved.slotIdx }; })();
  let chosen = { env: resolved.env, project: resolved.project, slotIdx: resolved.slotIdx };
  let fetchRes = null;
  let firstAuthErr = null;
  for await (const cand of candidateStream) {
    assertConfigVersion(reqConfigVer);
    try {
      fetchRes = await fetchTraceObservations({
        baseUrl: cand.env.baseUrl,
        publicKey: cand.project.publicKey,
        secretKey: cand.project.secretKey,
        traceId,
      });
      chosen = cand;
      break;
    } catch (err) {
      assertConfigVersion(reqConfigVer);
      if (canTryNextOnAuth && isAuthFailureError(err)) {
        if (!firstAuthErr) firstAuthErr = err;
        continue;
      }
      throw err;
    }
  }
  if (!fetchRes) throw firstAuthErr || new Error(`未在项目 ${chosen.project.name} 中找到 Trace (${traceId})`);
  const { env, project } = chosen;
  const resolvedSlotIdx = findProjectSlotIndex(env, project, chosen.slotIdx);
  const effectiveBase = env.baseUrl;
  const credScope = buildCredentialScopeKey(reqConfigVer, env, project, resolvedSlotIdx);
  const { observations, truncated } = fetchRes;

  const conversation = parseTraceToConversation(observations, { hints: project.hints || null });
  if (!conversation) {
    throw new Error(`未在项目 ${project.name} 中找到 Trace (${traceId})`);
  }

  // Keep raw observationsById in Service Worker memory & serve on-demand via GET_OBSERVATION_DETAIL
  // so huge 50-step / 30K-prompt traces never hit Chrome MV3's 64MiB sendMessage IPC limit!
  assertConfigVersion(reqConfigVer);
  if (conversation.observationsById) {
    cacheRawObservations(credScope, traceId, conversation.observationsById, reqConfigVer);
    conversation.observationsById = null;
    conversation.hasRemoteRawObs = true;
  }

  return {
    configVersion: reqConfigVer,
    projectSlotIdx: resolvedSlotIdx >= 0 ? resolvedSlotIdx : null,
    envId: env.id,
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

async function loadSession({ baseUrl, envId = null, projectId, projectSlotIdx = null, sessionId, forceRefresh = false, configVersion: expectedConfigVer = null }) {
  if (!sessionId) throw new Error('缺少 sessionId');
  const hasSlot = hasExplicitSlotArg(projectSlotIdx);
  // Only fall back to multi-project resolveSession when BOTH projectId AND projectSlotIdx are absent!
  if (!projectId && !hasSlot) {
    return resolveSession({
      chatId: sessionId,
      baseUrl,
      envId,
      includeIo: true,
      forceRefresh,
      configVersion: expectedConfigVer,
    });
  }
  const { config: preloadedConfig, revision: reqConfigVer } = await loadAtomicConfig();
  if (expectedConfigVer != null && (Number(expectedConfigVer) !== reqConfigVer || Number(expectedConfigVer) !== configVersion)) {
    throw createConfigChangedError();
  }
  const resolved = await resolveProjectCredentials({ projectId, baseUrl, envId, projectSlotIdx, reqVer: reqConfigVer, preloadedConfig });
  const { config } = resolved;
  const canTryNextOnAuth = Boolean(projectId && !hasSlot && typeof resolved.iterateCandidates === 'function');
  const candidateStream = canTryNextOnAuth
    ? resolved.iterateCandidates()
    : (async function* () { yield { env: resolved.env, project: resolved.project, slotIdx: resolved.slotIdx }; })();
  let chosen = { env: resolved.env, project: resolved.project, slotIdx: resolved.slotIdx };
  let fetchRes = null;
  let firstAuthErr = null;
  for await (const cand of candidateStream) {
    assertConfigVersion(reqConfigVer);
    try {
      fetchRes = await fetchSessionRootTraces({
        baseUrl: cand.env.baseUrl,
        publicKey: cand.project.publicKey,
        secretKey: cand.project.secretKey,
        sessionId,
        includeIo: true,
      });
      chosen = cand;
      break;
    } catch (err) {
      assertConfigVersion(reqConfigVer);
      if (canTryNextOnAuth && isAuthFailureError(err)) {
        if (!firstAuthErr) firstAuthErr = err;
        continue;
      }
      throw err;
    }
  }
  if (!fetchRes) throw firstAuthErr || new Error(`Session (${sessionId}) 查询失败`);
  const { env, project } = chosen;
  const resolvedSlotIdx = findProjectSlotIndex(env, project, chosen.slotIdx);
  const effectiveBase = env.baseUrl;
  const { roots, truncated } = fetchRes;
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
  assertConfigVersion(reqConfigVer);
  return {
    configVersion: reqConfigVer,
    projectSlotIdx: resolvedSlotIdx >= 0 ? resolvedSlotIdx : null,
    chatId: sessionId,
    envId: env.id,
    baseUrl: effectiveBase,
    found: roots.length > 0,
    truncated: Boolean(truncated),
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

async function getObservationDetail({
  baseUrl,
  envId = null,
  projectId,
  projectSlotIdx = null,
  traceId,
  obsId,
  configVersion: expectedConfigVer = null,
}) {
  if (!obsId) throw new Error('缺少 obsId');
  const { config: preloadedConfig, revision: reqConfigVer } = await loadAtomicConfig();
  if (expectedConfigVer != null && (Number(expectedConfigVer) !== reqConfigVer || Number(expectedConfigVer) !== configVersion)) {
    throw createConfigChangedError();
  }
  const hasSlot = hasExplicitSlotArg(projectSlotIdx);
  const resolved = (projectId || hasSlot)
    ? await resolveProjectCredentials({ projectId, baseUrl, envId, projectSlotIdx, reqVer: reqConfigVer, preloadedConfig })
    : (traceId
        ? await resolveTraceOwnerProject({ baseUrl, envId, traceId, reqVer: reqConfigVer, preloadedConfig })
        : await resolveProjectCredentials({ baseUrl, envId, projectSlotIdx, reqVer: reqConfigVer, preloadedConfig }));
  const { env, project } = resolved;
  const resolvedSlotIdx = findProjectSlotIndex(env, project, resolved.slotIdx);
  const effectiveBase = env.baseUrl;
  const credScope = buildCredentialScopeKey(reqConfigVer, env, project, resolvedSlotIdx);

  const cacheKey = traceId ? rawObsCacheKey(credScope, traceId) : null;
  const cached = cacheKey ? rawObsCache.get(cacheKey)?.byId?.[obsId] : null;
  if (cached) {
    assertConfigVersion(reqConfigVer);
    return cached;
  }

  let single = null;
  try {
    single = await fetchObservationById({
      baseUrl: effectiveBase,
      publicKey: project.publicKey,
      secretKey: project.secretKey,
      observationId: obsId,
    });
  } catch {
    // Fallback: re-fetch trace observations if single-obs endpoint isn't enabled on this Langfuse build
  }
  // Check config version OUTSIDE the try/catch so CONFIG_CHANGED is never swallowed into the fallback!
  assertConfigVersion(reqConfigVer);
  if (single && single.id === obsId && (!traceId || single.traceId === traceId)) {
    return single;
  }
  if (!traceId) throw new Error(`未找到 Observation (${obsId})`);
  const { observations } = await fetchTraceObservations({
    baseUrl: effectiveBase,
    publicKey: project.publicKey,
    secretKey: project.secretKey,
    traceId,
  });
  assertConfigVersion(reqConfigVer);
  const byId = Object.fromEntries(observations.map((o) => [o.id, o]));
  cacheRawObservations(credScope, traceId, byId, reqConfigVer);
  const found = byId[obsId];
  if (!found) throw new Error(`未在 Trace 中找到 Observation (${obsId})`);
  return found;
}

async function resolveMedia({
  baseUrl,
  envId = null,
  projectId,
  projectSlotIdx = null,
  mediaIds,
  forceRefresh = false,
  configVersion: expectedConfigVer = null,
}) {
  const { config: preloadedConfig, revision: reqConfigVer } = await loadAtomicConfig();
  if (expectedConfigVer != null && (Number(expectedConfigVer) !== reqConfigVer || Number(expectedConfigVer) !== configVersion)) {
    throw createConfigChangedError();
  }
  const resolved = await resolveProjectCredentials({ projectId, baseUrl, envId, projectSlotIdx, reqVer: reqConfigVer, preloadedConfig });
  const { env, project } = resolved;
  const resolvedSlotIdx = findProjectSlotIndex(env, project, resolved.slotIdx);
  const effectiveBase = env.baseUrl;
  const credScope = buildCredentialScopeKey(reqConfigVer, env, project, resolvedSlotIdx);
  const results = {};
  const missing = [];
  const now = Date.now();
  const bypassCache = Boolean(forceRefresh);

  for (const id of mediaIds || []) {
    if (!id) continue;
    const key = `${credScope}|media:${id}`;
    if (bypassCache) {
      mediaCache.delete(key);
      missing.push(id);
      continue;
    }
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
    assertConfigVersion(reqConfigVer);
    const cacheTs = Date.now();
    for (const [id, item] of Object.entries(fresh)) {
      results[id] = item;
      const cacheKey = `${credScope}|media:${id}`;
      if (item?.url) {
        setBoundedCache(mediaCache, cacheKey, { ts: cacheTs, data: item }, MEDIA_CACHE_MAX);
      } else {
        mediaCache.delete(cacheKey);
      }
    }
  }

  assertConfigVersion(reqConfigVer);
  return results;
}

async function resolveMediaMeta({ items, configVersion: expectedConfigVer = null }) {
  const { config: cfg, revision: reqConfigVer } = await loadAtomicConfig();
  if (expectedConfigVer != null && (Number(expectedConfigVer) !== reqConfigVer || Number(expectedConfigVer) !== configVersion)) {
    throw createConfigChangedError();
  }
  const metaCfg = cfg?.mediaMeta;
  if (!isMediaMetaEnabled(metaCfg) || !Array.isArray(items) || items.length === 0) {
    assertConfigVersion(reqConfigVer);
    return {};
  }

  const results = {};
  const missingByClean = new Map();
  const missing = [];
  const now = Date.now();

  const taskIdByCacheKey = new Map();
  const cacheKeysByClean = new Map();
  for (const rawItem of items) {
    const rawUrl = typeof rawItem === 'string' ? rawItem : rawItem?.url;
    const rawTaskId = typeof rawItem === 'object' && rawItem?.taskId ? String(rawItem.taskId).trim() : '';
    const rawDigest = typeof rawItem === 'object' && rawItem?.digest ? String(rawItem.digest).trim() : '';
    const clean = cleanMediaMetaUrl(rawUrl, metaCfg.stripQueryParams !== false);
    if (!clean) continue;
    const cacheKey = rawDigest ? `${clean}|h:${rawDigest}` : clean;
    if (rawTaskId) taskIdByCacheKey.set(cacheKey, rawTaskId);
    const hit = mediaMetaCache.get(cacheKey);
    const bypassMissWithNewTask = Boolean(hit && !hit.data?.hasData && rawTaskId && rawTaskId !== hit.taskId);
    if (hit && now - hit.ts < hit.ttl && !bypassMissWithNewTask) {
      results[cacheKey] = hit.data;
      if (!rawDigest) results[clean] = hit.data;
    } else {
      if (!cacheKeysByClean.has(clean)) cacheKeysByClean.set(clean, new Set());
      cacheKeysByClean.get(clean).add(cacheKey);
      if (!missingByClean.has(clean)) {
        missingByClean.set(clean, rawItem);
        missing.push(rawItem);
      }
    }
  }

  if (missing.length > 0) {
    const fresh = await resolveMediaMetaBatch({ items: missing, config: metaCfg });
    assertConfigVersion(reqConfigVer);
    for (const [cleanUrl, data] of Object.entries(fresh)) {
      const targetKeys = cacheKeysByClean.get(cleanUrl) ? Array.from(cacheKeysByClean.get(cleanUrl)) : [cleanUrl];
      for (const ck of targetKeys) {
        results[ck] = data;
        if (!data?.error) {
          setBoundedCache(
            mediaMetaCache,
            ck,
            {
              ts: now,
              ttl: data.hasData ? MEDIA_META_HIT_TTL_MS : MEDIA_META_MISS_TTL_MS,
              taskId: data.taskId || taskIdByCacheKey.get(ck) || '',
              data,
            },
            MEDIA_META_CACHE_MAX,
          );
        }
      }
      if (targetKeys.includes(cleanUrl)) {
        results[cleanUrl] = data;
      }
    }
  }

  assertConfigVersion(reqConfigVer);
  return results;
}

async function fetchRecent({ projectId, baseUrl = undefined, envId = null, entryHint = null, limit = 15, configVersion: expectedConfigVer = null }) {
  const { config, revision: reqConfigVer } = await loadAtomicConfig();
  if (expectedConfigVer != null && (Number(expectedConfigVer) !== reqConfigVer || Number(expectedConfigVer) !== configVersion)) {
    throw createConfigChangedError();
  }
  if (!isConfigPopulated(config)) {
    assertConfigVersion(reqConfigVer);
    return { configVersion: reqConfigVer, configured: false, project: null, traces: [] };
  }
  let candidateStream = null;
  let canTryNextOnAuth = false;
  if (projectId) {
    let streamObj = null;
    try {
      streamObj = createExplicitProjectCandidateStream(config, projectId, baseUrl, { envId, reqVer: reqConfigVer });
    } catch (err) {
      if (baseUrl !== undefined && baseUrl !== null && !normalizeBaseUrl(baseUrl)) {
        throw err;
      }
      // On an unregistered Langfuse tab, report unconfiguredProjectId cleanly (or throw if baseUrl invalid)
      if (/未在插件配置中注册/.test(String(err?.message || ''))) {
        assertConfigVersion(reqConfigVer);
        return { configVersion: reqConfigVer, configured: false, unconfiguredProjectId: projectId, project: null, traces: [] };
      }
      throw err;
    }
    candidateStream = streamObj.iterate();
    canTryNextOnAuth = true;
  } else {
    const env = resolveConfiguredEnv(config, baseUrl, { envId });
    const enabledWithKeys = (env.projects || [])
      .filter((p) => p.enabled && p.publicKey && p.secretKey)
      .sort((a, b) => (a.priority || 99) - (b.priority || 99));
    let project = null;
    if (entryHint) {
      // Chat home page entry match: strictly enabled projects only
      project =
        findProjectForEntryMode({ ...env, projects: enabledWithKeys }, entryHint) ||
        enabledWithKeys[0] ||
        null;
    } else {
      // Normal page recent list: enabled projects first, then fall back to disabled key-bearing projects in this env
      const disabledWithKeys = (env.projects || [])
        .filter((p) => !p.enabled && p.publicKey && p.secretKey)
        .sort((a, b) => (a.priority || 99) - (b.priority || 99));
      project = enabledWithKeys[0] || disabledWithKeys[0] || null;
    }
    if (project && env?.baseUrl) {
      const slotIdx = findProjectSlotIndex(env, project);
      const resolvedProj = project.id
        ? project
        : await ensureProjectHasId(env, project, { required: true, reqVer: reqConfigVer, slotIdx });
      candidateStream = (async function* () { yield { env, project: resolvedProj, slotIdx }; })();
    }
  }
  if (!candidateStream) {
    assertConfigVersion(reqConfigVer);
    return { configVersion: reqConfigVer, configured: false, project: null, traces: [] };
  }

  let chosen = null;
  let rows = null;
  let firstAuthErr = null;
  let yieldedAny = false;
  for await (const cand of candidateStream) {
    yieldedAny = true;
    assertConfigVersion(reqConfigVer);
    try {
      rows = await fetchRecentRootTraces({
        baseUrl: cand.env.baseUrl,
        publicKey: cand.project.publicKey,
        secretKey: cand.project.secretKey,
        limit,
      });
      chosen = cand;
      break;
    } catch (err) {
      assertConfigVersion(reqConfigVer);
      if (canTryNextOnAuth && isAuthFailureError(err)) {
        if (!firstAuthErr) firstAuthErr = err;
        continue;
      }
      throw err;
    }
  }
  if (!yieldedAny) {
    assertConfigVersion(reqConfigVer);
    return {
      configVersion: reqConfigVer,
      configured: false,
      ...(projectId ? { unconfiguredProjectId: projectId } : {}),
      project: null,
      traces: [],
    };
  }
  if (!rows || !chosen) throw firstAuthErr || new Error('获取最近 Trace 失败');
  assertConfigVersion(reqConfigVer);
  const { env, project } = chosen;
  const resolvedSlotIdx = findProjectSlotIndex(env, project, chosen.slotIdx);
  const effectiveBase = env.baseUrl;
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
    configVersion: reqConfigVer,
    projectSlotIdx: resolvedSlotIdx >= 0 ? resolvedSlotIdx : null,
    configured: true,
    envId: env.id,
    baseUrl: effectiveBase,
    project: { id: project.id, name: project.name, label: project.label },
    traces,
  };
}

async function openViewer(payload, sender) {
  const expectedVer = payload?.configVersion != null ? Number(payload.configVersion) : null;
  const assertExpectedVer = () => {
    if (expectedVer != null && expectedVer !== configVersion) {
      throw createConfigChangedError();
    }
  };
  const { config, revision: curVer } = await loadAtomicConfig();
  if (expectedVer != null && (expectedVer !== curVer || expectedVer !== configVersion)) {
    throw createConfigChangedError();
  }
  const mode = payload.mode || config.preferences?.defaultOpenMode || 'tab';
  let normBaseUrl =
    payload.baseUrl != null && String(payload.baseUrl).trim() !== '' ? String(payload.baseUrl).trim() : undefined;
  let normEnvId =
    payload.envId != null && String(payload.envId).trim() !== '' ? String(payload.envId).trim() : undefined;
  // For active-environment-dependent entries (neither envId nor baseUrl was explicitly specified, e.g. chat sidebar task button),
  // pin envId + baseUrl from the exact revision-verified snapshot so switching active env before Viewer boots can never silently jump envs!
  // (Langfuse page entries that pass baseUrl without envId intentionally preserve cross-env same-baseUrl probing.)
  if (!normEnvId && !normBaseUrl) {
    const activeEnv = getActiveEnv(config);
    const activeBase = normalizeBaseUrl(activeEnv?.baseUrl || '');
    if (activeEnv?.id && activeBase) {
      normEnvId = activeEnv.id;
      normBaseUrl = activeBase;
    }
  }
  const targetConfigVer = expectedVer ?? curVer;
  let normProjectSlotIdx = null;
  if (hasExplicitSlotArg(payload.projectSlotIdx)) {
    const parsedSlot = Number(payload.projectSlotIdx);
    if (!Number.isSafeInteger(parsedSlot) || parsedSlot < 0) {
      throw new Error('指定的项目凭据槽位无效，请刷新页面后重试');
    }
    normProjectSlotIdx = parsedSlot;
  }

  if (mode === 'sidepanel' && chrome.sidePanel?.open) {
    const windowId = sender?.tab?.windowId || (await chrome.windows.getLastFocused())?.id;
    assertExpectedVer();
    if (windowId != null) {
      const winKey = `${SIDEPANEL_TARGET_KEY}_${windowId}`;
      const targetNonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const targetPayload = {
        ...payload,
        ...(normEnvId ? { envId: normEnvId } : { envId: undefined }),
        ...(normBaseUrl ? { baseUrl: normBaseUrl } : { baseUrl: undefined }),
        ...(normProjectSlotIdx != null ? { projectSlotIdx: normProjectSlotIdx } : { projectSlotIdx: undefined }),
        configVersion: targetConfigVer,
        allowTraceFallback: Boolean(payload.allowTraceFallback),
        windowId,
        targetNonce,
        ts: Date.now(),
      };
      const clearStaleTargetIfMine = async () => {
        if (!chrome.storage?.session) return;
        await runSidepanelStorageOp(windowId, async () => {
          try {
            const cur = await chrome.storage.session.get(winKey);
            if (cur?.[winKey]?.targetNonce === targetNonce) {
              await chrome.storage.session.remove(winKey);
            }
          } catch {
            // non-fatal
          }
        });
      };
      try {
        assertExpectedVer();
        if (chrome.storage?.session) {
          await runSidepanelStorageOp(windowId, async () => {
            assertExpectedVer();
            await chrome.storage.session.set({ [winKey]: targetPayload });
          });
          if (expectedVer != null && expectedVer !== configVersion) {
            await clearStaleTargetIfMine();
            throw createConfigChangedError();
          }
        }
        assertExpectedVer();
        await chrome.sidePanel.open({ windowId });
        if (expectedVer != null && expectedVer !== configVersion) {
          await clearStaleTargetIfMine();
          throw createConfigChangedError();
        }
        chrome.runtime.sendMessage({ type: 'SIDEPANEL_LOAD_TARGET', windowId, payload: targetPayload }).catch(() => {});
        return { opened: 'sidepanel', windowId };
      } catch (err) {
        if (err?.code === 'CONFIG_CHANGED') {
          await clearStaleTargetIfMine();
          throw err;
        }
        await clearStaleTargetIfMine();
        // Automatic fallback to new tab if Chrome Side Panel user-gesture expired or is unavailable
        console.warn('[lf-ext] sidePanel.open failed, falling back to tab:', err?.message || err);
      }
    }
  }

  assertExpectedVer();
  const tabQuery = buildViewerParams({
    envId: normEnvId,
    baseUrl: normBaseUrl,
    projectId: payload.projectId,
    ...(normProjectSlotIdx != null ? { projectSlotIdx: normProjectSlotIdx } : {}),
    preferredProjectId: payload.preferredProjectId,
    sessionId: payload.sessionId,
    traceId: payload.traceId,
    turnId: payload.turnId,
    observationId: payload.observationId,
    allowTraceFallback: Boolean(payload.allowTraceFallback),
    configVersion: targetConfigVer,
    mode: 'tab',
  });
  const url = chrome.runtime.getURL(`src/viewer/viewer.html?${tabQuery}`);
  assertExpectedVer();
  await chrome.tabs.create({ url });
  return { opened: 'tab', url };
}

function commitConfigChange(saveFn) {
  const run = configWriteQueue.then(async () => {
    const { config: saved, revision: committedVer } = await saveFn();
    // Invalidate runtime caches synchronously AFTER persistence commits so concurrent reads cannot poison caches
    invalidateAllRuntimeCaches(committedVer);
    // Wait for ordered tab notifications (with bounded timeout) before releasing configWriteQueue
    await notifyOpenTabsConfigChanged(saved, committedVer);
    const syncRes = await syncDynamicContentScripts(saved, { throwOnError: false });
    return {
      ...saved,
      _configured: isConfigPopulated(saved),
      _configVersion: committedVer,
      ...(syncRes?.errors?.length ? { scriptSyncErrors: syncRes.errors } : {}),
    };
  });
  configWriteQueue = run.catch(() => {});
  return run;
}

const CONTENT_ALLOWED_MESSAGES = new Set([
  'GET_PREFERENCES',
  'RESOLVE_SESSION',
  'OPEN_URL',
  'OPEN_VIEWER',
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  (async () => {
    const fromExtPage = isExtensionPageSender(sender);
    if (!fromExtPage && !CONTENT_ALLOWED_MESSAGES.has(message.type)) {
      throw new Error(`权限不足：内容脚本不允许调用 ${message.type}`);
    }

    switch (message.type) {
      case 'GET_PREFERENCES': {
        const { config: cfg, revision: ver } = await loadAtomicConfig();
        return buildPublicPreferencesPayload(cfg, sender?.url || '', ver);
      }

      case 'GET_CONFIG': {
        const { config: cfg, revision: ver } = await loadAtomicConfig();
        return { ...cfg, _configured: isConfigPopulated(cfg), _configVersion: ver };
      }

      case 'SAVE_CONFIG':
        validateRawConfigUrls(message.config);
        return await commitConfigChange(() =>
          saveConfigWithRevision(message.config, {
            expectedRevision: message.expectedConfigVersion ?? null,
          }),
        );

      case 'IMPORT_CONFIG_JSON': {
        const parsed = parseConfigJsonText(message.jsonText);
        return await commitConfigChange(() => saveConfigWithRevision(parsed));
      }

      case 'LOAD_LOCAL_JSON': {
        const localCfg = await tryLoadLocalConfigFile();
        if (!localCfg) {
          throw new Error('扩展根目录未找到有效的 config.local.json 文件，请先创建或改用上传/粘贴 JSON 导入');
        }
        return await commitConfigChange(() => saveConfigWithRevision(localCfg));
      }

      case 'RESET_CONFIG':
        return await commitConfigChange(() => saveConfigWithRevision(cloneDefaultConfig()));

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
        const { config: cfg, revision: checkCfgVer } = await loadAtomicConfig();
        const repo = normalizeGithubRepo(message.githubRepo || cfg.githubRepo);
        const branch = String(message.branch || 'main').trim() || 'main';
        const baselineKey = makeUpdateBaselineKey(repo, branch);
        // Serialize read-baseline -> remote check -> write-baseline strictly per repo#branch so concurrent
        // initial checks never compute commitChanged=false against a stale empty baseline after S1 -> S2!
        const prevQueue = updateCheckQueues.get(baselineKey) || Promise.resolve();
        const runCheck = prevQueue.then(async () => {
          const migratedMeta = await ensureUpdateMetaMigrated();
          const initialLastSeen = getScopedLastSeenSha(migratedMeta, repo, branch);
          const manifest = chrome.runtime.getManifest();
          const [result, nativeUpdater] = await Promise.all([
            checkGithubUpdate({
              githubRepo: repo,
              branch,
              currentVersion: manifest?.version || '1.0.0',
              lastSeenSha: initialLastSeen,
            }),
            pingNativeUpdater(),
          ]);
          // Serialize metadata writes & re-read latest storage inside queue so baselines stay scoped per repo#branch;
          // initialize an empty branch baseline as soon as commit SHA + that SHA's manifest are verified.
          await updateMetaTransactional((latest) => {
            const prevMap =
              latest.lastSeenShaByRepoBranch && typeof latest.lastSeenShaByRepoBranch === 'object'
                ? latest.lastSeenShaByRepoBranch
                : {};
            const nextMap = { ...prevMap };
            const curScopedSha = getScopedLastSeenSha(latest, repo, branch);
            if (!curScopedSha && result.latestCommit?.sha && !result.branchVersionUnknown) {
              nextMap[baselineKey] = result.latestCommit.sha;
            }
            const nextCheckedMap = {
              ...(latest.lastCheckedAtByRepoBranch && typeof latest.lastCheckedAtByRepoBranch === 'object'
                ? latest.lastCheckedAtByRepoBranch
                : {}),
              [baselineKey]: result.checkedAt,
            };
            return {
              ...latest,
              lastSeenShaByRepoBranch: nextMap,
              lastCheckedAtByRepoBranch: nextCheckedMap,
              lastCheckedAt: result.checkedAt,
            };
          });
          return { ...result, nativeUpdater, configVersion: checkCfgVer };
        });
        const settled = runCheck.catch(() => {});
        updateCheckQueues.set(baselineKey, settled);
        try {
          return await runCheck;
        } finally {
          if (updateCheckQueues.get(baselineKey) === settled) {
            updateCheckQueues.delete(baselineKey);
          }
        }
      }

      case 'PING_NATIVE_UPDATER':
        return await pingNativeUpdater();

      case 'RUN_NATIVE_UPDATE': {
        const { config: cfg, revision: curVer } = await loadAtomicConfig();
        if (
          message.expectedConfigVersion != null &&
          (Number(message.expectedConfigVersion) !== curVer || Number(message.expectedConfigVersion) !== configVersion)
        ) {
          throw createConfigChangedError();
        }
        if (
          message.expectedConfigRepo &&
          normalizeGithubRepo(message.expectedConfigRepo) !== normalizeGithubRepo(cfg.githubRepo)
        ) {
          throw new Error('当前配置的 GitHub 仓库已变更，请重新检查更新后再同步');
        }
        const repo = normalizeGithubRepo(message.githubRepo || cfg.githubRepo);
        const branch = String(message.branch || 'main').trim() || 'main';
        const autoReload = message.autoReload !== false;
        const reqKey = `${repo}|${branch}|${autoReload ? '1' : '0'}`;
        if (nativeUpdateInFlight) {
          if (nativeUpdateInFlight.key === reqKey) {
            return await nativeUpdateInFlight.promise;
          }
          throw new Error('另一项插件更新正在进行中，请稍候完成后再试');
        }
        const promise = (async () => {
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
          await ensureUpdateMetaMigrated();
          const baselineKey = makeUpdateBaselineKey(repo, branch);
          await updateMetaTransactional((latest) => {
            const prevMap =
              latest.lastSeenShaByRepoBranch && typeof latest.lastSeenShaByRepoBranch === 'object'
                ? latest.lastSeenShaByRepoBranch
                : {};
            const nextMap = { ...prevMap };
            // Only record SHA confirmed by the actual native updater response (never claim an unverified targetSha)
            const newSha = res.sha || getScopedLastSeenSha(latest, repo, branch) || '';
            if (newSha) nextMap[baselineKey] = newSha;
            return {
              ...latest,
              lastSeenShaByRepoBranch: nextMap,
              lastUpdatedAt: new Date().toISOString(),
            };
          });
          if (autoReload) {
            setTimeout(() => chrome.runtime.reload(), 650);
          }
          return { ...res, reloading: autoReload };
        })();
        nativeUpdateInFlight = { key: reqKey, promise };
        try {
          return await promise;
        } finally {
          if (nativeUpdateInFlight?.promise === promise) {
            nativeUpdateInFlight = null;
          }
        }
      }

      case 'MARK_UPDATE_SEEN': {
        const { config: cfg } = await loadAtomicConfig();
        const repo = normalizeGithubRepo(message.githubRepo || cfg.githubRepo);
        const branch = String(message.branch || 'main').trim() || 'main';
        await ensureUpdateMetaMigrated();
        const baselineKey = makeUpdateBaselineKey(repo, branch);
        await updateMetaTransactional((latest) => {
          const prevMap =
            latest.lastSeenShaByRepoBranch && typeof latest.lastSeenShaByRepoBranch === 'object'
              ? latest.lastSeenShaByRepoBranch
              : {};
          return {
            ...latest,
            lastSeenShaByRepoBranch: {
              ...prevMap,
              [baselineKey]: String(message.sha || ''),
            },
          };
        });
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
        return await resolveSession(message, sender);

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
        if (message.configVersion != null) {
          const { revision: curVer } = await loadAtomicConfig();
          if (Number(message.configVersion) !== curVer || Number(message.configVersion) !== configVersion) {
            throw createConfigChangedError();
          }
        }
        if (message.url) {
          if (!isSafeOpenUrl(message.url)) {
            throw new Error('拒绝打开非 HTTP(S) 链接');
          }
          if (message.configVersion != null && Number(message.configVersion) !== configVersion) {
            throw createConfigChangedError();
          }
          await chrome.tabs.create({ url: message.url });
        }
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
    .catch(async (err) => {
      const targetUrl =
        message.type === 'CHECK_GITHUB_UPDATE'
          ? 'https://api.github.com/'
          : err?.url || message.baseUrl || '';
      const enhanced = await enhanceNetworkError(err, targetUrl).catch(() => err);
      sendResponse({
        ok: false,
        error: enhanced?.message || String(enhanced),
        ...(enhanced?.code || err?.code ? { code: enhanced?.code || err?.code } : {}),
      });
    });

  return true;
});
