import {
  STORAGE_KEY,
  PRICING_STORAGE_KEY,
  UPDATE_META_KEY,
  LOCAL_CONFIG_FILENAME,
  LOCAL_PRICING_FILENAME,
  DEFAULT_GITHUB_REPO,
  cloneDefaultConfig,
  cloneDefaultPricing,
} from './defaults.js';
import { normalizeGithubRepo } from './updater.js';
import { normalizePricingConfig, isPricingPopulated } from './pricing.js';
import { normalizeMediaMetaConfig } from './media_meta.js';

export function normalizeBaseUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password || u.search || u.hash) return '';
    const normPath = u.pathname.replace(/\/+$/, '');
    return `${u.origin}${normPath === '/' ? '' : normPath}`;
  } catch {
    return '';
  }
}

export function normalizeOriginUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password) return '';
    // Allow document URLs with paths, query params (e.g. ?scene=image), or hashes and extract canonical origin
    return u.origin;
  } catch {
    return '';
  }
}

export function extractOriginPattern(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl);
  if (!clean) return null;
  try {
    const u = new URL(clean);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}/*`;
  } catch {
    return null;
  }
}

export function normalizeChatSites(rawSites) {
  if (!Array.isArray(rawSites)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawSites) {
    if (!item) continue;
    const obj = typeof item === 'string' ? { origin: item } : item;
    const origin = normalizeOriginUrl(obj.origin);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    out.push({
      origin,
      apiBaseUrl: normalizeBaseUrl(obj.apiBaseUrl || ''),
      turnsApiPathTemplate: String(obj.turnsApiPathTemplate || '/agent/v2/chats/{chatId}/turns?limit=1').trim(),
      chatPathTemplate: String(obj.chatPathTemplate || '/chat/c/{chatId}').trim(),
    });
  }
  return out;
}

export function normalizeConfig(raw) {
  const base = cloneDefaultConfig();
  if (!raw || typeof raw !== 'object') return base;

  const preferences = {
    ...base.preferences,
    ...(raw.preferences && typeof raw.preferences === 'object' ? raw.preferences : {}),
  };

  let rawEnvs = Array.isArray(raw.environments) ? raw.environments : null;
  if (!rawEnvs && (raw.baseUrl || Array.isArray(raw.projects))) {
    rawEnvs = [
      {
        id: raw.id || 'imported-env',
        name: raw.name || '导入环境',
        baseUrl: raw.baseUrl || '',
        projects: Array.isArray(raw.projects) ? raw.projects : [],
      },
    ];
  }

  // Reserve all explicit non-empty environment IDs FIRST so auto-generated `env-N` IDs
  // for blank-id environments can NEVER hijack an explicit ID (e.g. `activeEnvId: "env-1"`).
  const explicitEnvIds = new Set(
    (rawEnvs || []).map((e) => String(e?.id || '').trim()).filter(Boolean),
  );
  const seenEnvIds = new Set();
  const environments =
    rawEnvs && rawEnvs.length > 0
      ? rawEnvs.map((env, idx) => {
          const explicitId = String(env?.id || '').trim();
          let uniqueId;
          if (explicitId) {
            uniqueId = explicitId;
            let dupSeq = 2;
            while (seenEnvIds.has(uniqueId) || (uniqueId !== explicitId && explicitEnvIds.has(uniqueId))) {
              uniqueId = `${explicitId}-${dupSeq++}`;
            }
          } else {
            let autoIdx = idx + 1;
            uniqueId = `env-${autoIdx}`;
            while (seenEnvIds.has(uniqueId) || explicitEnvIds.has(uniqueId)) {
              uniqueId = `env-${++autoIdx}`;
            }
          }
          seenEnvIds.add(uniqueId);
          return {
            id: uniqueId,
            name: String(env.name || `环境 ${idx + 1}`).trim(),
            baseUrl: normalizeBaseUrl(env.baseUrl),
            projects: Array.isArray(env.projects)
              ? env.projects.map((p, pIdx) => ({
                  id: String(p.id || '').trim(),
                  key: String(p.key || `proj-${pIdx + 1}`).trim(),
                  name: String(p.name || p.label || `Project ${pIdx + 1}`).trim(),
                  label: String(p.label || p.name || `Project ${pIdx + 1}`).trim(),
                  shortLabel: String(p.shortLabel || '').trim(),
                  entryModes: Array.isArray(p.entryModes)
                    ? p.entryModes.map((m) => String(m).trim().toLowerCase()).filter(Boolean)
                    : [],
                  publicKey: String(p.publicKey || '').trim(),
                  secretKey: String(p.secretKey || '').trim(),
                  enabled: p.enabled !== false,
                  priority: Number.isFinite(Number(p.priority)) ? Number(p.priority) : pIdx + 1,
                  ...(p.hints && typeof p.hints === 'object'
                    ? {
                        hints: {
                          workspacePrefixes: Array.isArray(p.hints.workspacePrefixes)
                            ? p.hints.workspacePrefixes.map((x) => String(x || '').trim()).filter(Boolean)
                            : [],
                          extraNoisePatterns: Array.isArray(p.hints.extraNoisePatterns)
                            ? p.hints.extraNoisePatterns.map((x) => String(x || '').trim()).filter(Boolean)
                            : [],
                        },
                      }
                    : {}),
                }))
              : [],
          };
        })
      : base.environments;

  const activeEnvId = environments.some((e) => e.id === raw.activeEnvId)
    ? raw.activeEnvId
    : environments[0].id;

  return {
    version: 1,
    activeEnvId,
    githubRepo: normalizeGithubRepo(raw.githubRepo || DEFAULT_GITHUB_REPO),
    chatSites: normalizeChatSites(raw.chatSites),
    mediaMeta: normalizeMediaMetaConfig(raw.mediaMeta),
    preferences,
    environments,
  };
}

export function isConfigPopulated(config) {
  if (!config || !Array.isArray(config.environments)) return false;
  return config.environments.some(
    (env) =>
      Boolean(normalizeBaseUrl(env.baseUrl)) &&
      Array.isArray(env.projects) &&
      env.projects.some((p) => p.publicKey && p.secretKey),
  );
}

export function parseConfigJsonText(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('JSON 内容为空');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`JSON 格式解析失败：${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置 JSON 顶层必须是对象');
  }
  if (Array.isArray(parsed.environments)) {
    const rawIds = new Set();
    for (const env of parsed.environments) {
      const eid = String(env?.id || '').trim();
      if (!eid) continue;
      if (rawIds.has(eid)) {
        throw new Error(`配置中存在重复的环境 ID "${eid}"，请确保每个环境的 id 唯一`);
      }
      rawIds.add(eid);
    }
  }
  validateRawConfigUrls(parsed);
  const normalized = normalizeConfig(parsed);
  if (!isConfigPopulated(normalized)) {
    throw new Error('配置中缺少有效的 baseUrl 或带 publicKey / secretKey 的项目');
  }
  return normalized;
}

export function getActiveEnv(config) {
  const cfg = normalizeConfig(config);
  return cfg.environments.find((e) => e.id === cfg.activeEnvId) || cfg.environments[0];
}

export function validateRawConfigUrls(raw) {
  if (!raw || typeof raw !== 'object') return;
  if (!Array.isArray(raw.environments) && 'baseUrl' in raw) {
    const rawTopBase = String(raw.baseUrl ?? '').trim();
    if (rawTopBase && !normalizeBaseUrl(rawTopBase)) {
      const label = String(raw.name || raw.id || '默认环境').trim();
      throw new Error(`环境「${label}」的 Langfuse 地址格式无效（${rawTopBase}），请填写完整的 http:// 或 https:// 地址，或留空`);
    }
  }
  if (Array.isArray(raw.environments)) {
    for (const env of raw.environments) {
      if (!env || typeof env !== 'object') continue;
      const rawBase = String(env.baseUrl ?? '').trim();
      if (rawBase && !normalizeBaseUrl(rawBase)) {
        const label = String(env.name || env.id || '未命名环境').trim();
        throw new Error(`环境「${label}」的 Langfuse 地址格式无效（${rawBase}），请填写完整的 http:// 或 https:// 地址，或留空`);
      }
    }
  }
  if (Array.isArray(raw.chatSites)) {
    for (const site of raw.chatSites) {
      if (typeof site === 'string') {
        const rawOrigin = site.trim();
        if (rawOrigin && !normalizeOriginUrl(rawOrigin)) {
          throw new Error(`对话站点地址格式无效（${rawOrigin}），请填写完整的 http:// 或 https:// 站点来源，或删除空行`);
        }
        continue;
      }
      if (!site || typeof site !== 'object') continue;
      const rawOrigin = String(site.origin ?? '').trim();
      if (rawOrigin && !normalizeOriginUrl(rawOrigin)) {
        throw new Error(`对话站点地址格式无效（${rawOrigin}），请填写完整的 http:// 或 https:// 站点来源，或删除空行`);
      }
      const rawApiBase = String(site.apiBaseUrl ?? '').trim();
      if (rawApiBase && !normalizeBaseUrl(rawApiBase)) {
        throw new Error(`对话站点后端地址格式无效（${rawApiBase}），请填写完整的 http:// 或 https:// 地址，或留空`);
      }
    }
  }
}

export function findProjectById(config, projectId, baseUrl = undefined) {
  const cfg = normalizeConfig(config);
  let candidateEnvs = cfg.environments;
  if (baseUrl !== null && baseUrl !== undefined) {
    const normBase = normalizeBaseUrl(baseUrl);
    if (!normBase) return null;
    candidateEnvs = cfg.environments.filter((env) => normalizeBaseUrl(env.baseUrl) === normBase);
  }
  if (candidateEnvs.length === 0) return null;
  const orderedEnvs = [
    ...candidateEnvs.filter((e) => e.id === cfg.activeEnvId),
    ...candidateEnvs.filter((e) => e.id !== cfg.activeEnvId),
  ];
  let bestValidEnabled = null;
  let bestValidDisabled = null;
  let bestValidIncomplete = null;
  let bestInvalidBase = null;
  for (const env of orderedEnvs) {
    const hasValidBase = Boolean(normalizeBaseUrl(env.baseUrl));
    for (const hit of env.projects || []) {
      if (hit.id !== projectId) continue;
      const hasKeys = Boolean(hit.publicKey && hit.secretKey);
      if (hasValidBase) {
        if (hasKeys && hit.enabled) {
          if (!bestValidEnabled) bestValidEnabled = { env, project: hit };
        } else if (hasKeys) {
          if (!bestValidDisabled) bestValidDisabled = { env, project: hit };
        } else if (!bestValidIncomplete) {
          bestValidIncomplete = { env, project: hit };
        }
      } else if (!bestInvalidBase) {
        bestInvalidBase = { env, project: hit };
      }
    }
  }
  return bestValidEnabled || bestValidDisabled || bestValidIncomplete || bestInvalidBase || null;
}

export function findProjectForEntryMode(env, entryMode) {
  if (!env || !Array.isArray(env.projects)) return null;
  const usable = env.projects.filter((p) => p && p.enabled && p.publicKey && p.secretKey);
  if (usable.length === 0) return null;
  const mode = String(entryMode || '').trim().toLowerCase();
  if (mode) {
    const exact = usable.find(
      (p) =>
        Array.isArray(p.entryModes) &&
        p.entryModes.some((m) => String(m).trim().toLowerCase() === mode),
    );
    if (exact) return exact;
  }
  return usable[0] || null;
}

export async function tryLoadLocalConfigFile(fetchImpl = globalThis.fetch) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.getURL || typeof fetchImpl !== 'function') {
    return null;
  }
  try {
    const url = chrome.runtime.getURL(LOCAL_CONFIG_FILENAME);
    const resp = await fetchImpl(url, { cache: 'no-store' });
    if (!resp.ok) return null;
    const text = await resp.text();
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed.environments)) {
      const rawIds = new Set();
      for (const env of parsed.environments) {
        const eid = String(env?.id || '').trim();
        if (!eid) continue;
        if (rawIds.has(eid)) {
          throw new Error(`配置中存在重复的环境 ID "${eid}"，请确保每个环境的 id 唯一`);
        }
        rawIds.add(eid);
      }
    }
    validateRawConfigUrls(parsed);
    const normalized = normalizeConfig(parsed);
    return isConfigPopulated(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

export async function loadConfigSnapshot({ bootstrapLocalIfMissing = false } = {}) {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return { config: cloneDefaultConfig(), revision: 1 };
  }
  const res = await chrome.storage.local.get([STORAGE_KEY, CONFIG_REV_STORAGE_KEY]);
  const revRaw = Number(res?.[CONFIG_REV_STORAGE_KEY]);
  const revision = Number.isSafeInteger(revRaw) && revRaw >= 1 ? revRaw : 1;
  const hasStoredKey = Boolean(res && Object.prototype.hasOwnProperty.call(res, STORAGE_KEY));
  if (hasStoredKey) {
    return { config: normalizeConfig(res[STORAGE_KEY]), revision };
  }

  if (bootstrapLocalIfMissing) {
    // Atomically bootstrap bundled config.local.json into chrome.storage.local inside the
    // serialized config write queue (only if STORAGE_KEY is still absent), so subsequent reads
    // and caches remain pinned to a single committed revision until explicit user reload.
    const run = configSaveSerialQueue.then(async () => {
      const latest = await chrome.storage.local.get([STORAGE_KEY, CONFIG_REV_STORAGE_KEY]);
      const latestRevRaw = Number(latest?.[CONFIG_REV_STORAGE_KEY]);
      const latestRev = Number.isSafeInteger(latestRevRaw) && latestRevRaw >= 1 ? latestRevRaw : 1;
      if (latest && Object.prototype.hasOwnProperty.call(latest, STORAGE_KEY)) {
        return { config: normalizeConfig(latest[STORAGE_KEY]), revision: latestRev };
      }
      const localCfg = await tryLoadLocalConfigFile();
      if (!localCfg) {
        return { config: cloneDefaultConfig(), revision: latestRev };
      }
      const nextRev = latestRev + 1;
      await chrome.storage.local.set({
        [STORAGE_KEY]: localCfg,
        [CONFIG_REV_STORAGE_KEY]: nextRev,
      });
      return { config: localCfg, revision: nextRev };
    });
    configSaveSerialQueue = run.catch(() => {});
    return run;
  }

  // Read-only fallback when storage key is absent and bootstrap was not requested.
  const localCfg = await tryLoadLocalConfigFile();
  if (localCfg) return { config: localCfg, revision };

  return { config: cloneDefaultConfig(), revision };
}

export async function loadConfig() {
  const { config } = await loadConfigSnapshot();
  return config;
}

const CONFIG_REV_STORAGE_KEY = 'lf_agent_trace_ext_config_rev_v1';
let configSaveSerialQueue = Promise.resolve();

export async function loadConfigRevision() {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const res = await chrome.storage.local.get(CONFIG_REV_STORAGE_KEY);
    const v = Number(res?.[CONFIG_REV_STORAGE_KEY]);
    return Number.isSafeInteger(v) && v >= 1 ? v : 1;
  }
  return 1;
}

export function saveConfigWithRevision(config, { expectedRevision = null } = {}) {
  const run = configSaveSerialQueue.then(async () => {
    const normalized = normalizeConfig(config);
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const curRev = await loadConfigRevision();
      if (expectedRevision !== null && expectedRevision !== undefined) {
        const exp = Number(expectedRevision);
        if (!Number.isSafeInteger(exp) || exp !== curRev) {
          const err = new Error(
            `配置已被其他页面更新（当前版本 v${curRev}，编辑起点为 v${expectedRevision}），请重新读取最新配置后再保存`,
          );
          err.code = 'CONFIG_CONFLICT';
          err.currentRevision = curRev;
          throw err;
        }
      }
      const nextRev = curRev + 1;
      await chrome.storage.local.set({
        [STORAGE_KEY]: normalized,
        [CONFIG_REV_STORAGE_KEY]: nextRev,
      });
      return { config: normalized, revision: nextRev };
    }
    return { config: normalized, revision: 1 };
  });
  configSaveSerialQueue = run.catch(() => {});
  return run;
}

export async function saveConfig(config) {
  const { config: normalized } = await saveConfigWithRevision(config);
  return normalized;
}

export async function loadUpdateMeta() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return {};
  const res = await chrome.storage.local.get(UPDATE_META_KEY);
  return res?.[UPDATE_META_KEY] || {};
}

export async function saveUpdateMeta(meta) {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [UPDATE_META_KEY]: meta || {} });
  }
  return meta || {};
}

export async function tryLoadLocalPricingFile(fetchImpl = globalThis.fetch) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.getURL || typeof fetchImpl !== 'function') {
    return null;
  }
  const url = chrome.runtime.getURL(LOCAL_PRICING_FILENAME);
  let resp;
  try {
    resp = await fetchImpl(url, { cache: 'no-store' });
  } catch {
    return null;
  }
  if (!resp || !resp.ok) return null;
  const text = await resp.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`本地 ${LOCAL_PRICING_FILENAME} 解析失败：${err.message}`);
  }
  const normalized = normalizePricingConfig(parsed, { strictCurrency: true });
  return isPricingPopulated(normalized) ? normalized : null;
}

export async function loadPricing() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return cloneDefaultPricing();
  }
  const res = await chrome.storage.local.get(PRICING_STORAGE_KEY);
  const hasStoredKey = Boolean(
    res && Object.prototype.hasOwnProperty.call(res, PRICING_STORAGE_KEY),
  );
  if (hasStoredKey) {
    const stored = res[PRICING_STORAGE_KEY];
    return normalizePricingConfig(stored, {
      strictCurrency: true,
      migrateLegacyZeroOptionals: Boolean(stored && typeof stored === 'object' && !Array.isArray(stored) && Number(stored.version || 1) < 2),
    });
  }

  const localPricing = await tryLoadLocalPricingFile();
  if (localPricing) return localPricing;

  return cloneDefaultPricing();
}

export async function savePricing(pricing) {
  const normalized = normalizePricingConfig(pricing, { strictCurrency: true });
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [PRICING_STORAGE_KEY]: normalized });
  }
  return normalized;
}
