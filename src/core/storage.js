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
  return String(url || '').trim().replace(/\/+$/, '');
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
    const origin = normalizeBaseUrl(obj.origin);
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

  const environments =
    rawEnvs && rawEnvs.length > 0
      ? rawEnvs.map((env, idx) => ({
          id: String(env.id || `env-${idx + 1}`).trim(),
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
                  ? p.entryModes.map((m) => String(m).trim()).filter(Boolean)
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
        }))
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
      env.projects.some((p) => p.enabled !== false && p.publicKey && p.secretKey),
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
  const normalized = normalizeConfig(parsed);
  if (!isConfigPopulated(normalized)) {
    throw new Error('配置中缺少有效的 baseUrl 或已启用项目的 publicKey / secretKey');
  }
  return normalized;
}

export function getActiveEnv(config) {
  const cfg = normalizeConfig(config);
  return cfg.environments.find((e) => e.id === cfg.activeEnvId) || cfg.environments[0];
}

export function findProjectById(config, projectId, baseUrl = null) {
  const cfg = normalizeConfig(config);
  const normBase = baseUrl ? normalizeBaseUrl(baseUrl) : null;
  for (const env of cfg.environments) {
    if (normBase && normalizeBaseUrl(env.baseUrl) !== normBase) continue;
    const hit = env.projects.find((p) => p.id === projectId);
    if (hit) return { env, project: hit };
  }
  for (const env of cfg.environments) {
    const hit = env.projects.find((p) => p.id === projectId);
    if (hit) return { env, project: hit };
  }
  return null;
}

export function findProjectForEntryMode(env, entryMode) {
  if (!env || !Array.isArray(env.projects)) return null;
  const mode = String(entryMode || '').trim().toLowerCase();
  if (mode) {
    const exact = env.projects.find(
      (p) => p.enabled && Array.isArray(p.entryModes) && p.entryModes.includes(mode),
    );
    if (exact) return exact;
  }
  return env.projects.find((p) => p.enabled) || env.projects[0] || null;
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
    const normalized = normalizeConfig(parsed);
    return isConfigPopulated(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

export async function loadConfig() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return cloneDefaultConfig();
  }
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const storedRaw = res?.[STORAGE_KEY];
  if (storedRaw) {
    const stored = normalizeConfig(storedRaw);
    if (isConfigPopulated(stored)) return stored;
  }

  const localCfg = await tryLoadLocalConfigFile();
  if (localCfg) {
    await chrome.storage.local.set({ [STORAGE_KEY]: localCfg });
    return localCfg;
  }

  return storedRaw ? normalizeConfig(storedRaw) : cloneDefaultConfig();
}

export async function saveConfig(config) {
  const normalized = normalizeConfig(config);
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
  }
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
  try {
    const url = chrome.runtime.getURL(LOCAL_PRICING_FILENAME);
    const resp = await fetchImpl(url, { cache: 'no-store' });
    if (!resp.ok) return null;
    const text = await resp.text();
    const parsed = JSON.parse(text);
    const normalized = normalizePricingConfig(parsed);
    return isPricingPopulated(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

export async function loadPricing() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return cloneDefaultPricing();
  }
  const res = await chrome.storage.local.get(PRICING_STORAGE_KEY);
  const storedRaw = res?.[PRICING_STORAGE_KEY];
  if (storedRaw) {
    const stored = normalizePricingConfig(storedRaw);
    if (isPricingPopulated(stored)) return stored;
  }

  const localPricing = await tryLoadLocalPricingFile();
  if (localPricing) {
    await chrome.storage.local.set({ [PRICING_STORAGE_KEY]: localPricing });
    return localPricing;
  }

  return storedRaw ? normalizePricingConfig(storedRaw) : cloneDefaultPricing();
}

export async function savePricing(pricing) {
  const normalized = normalizePricingConfig(pricing);
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [PRICING_STORAGE_KEY]: normalized });
  }
  return normalized;
}
