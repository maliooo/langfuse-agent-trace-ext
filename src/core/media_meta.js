/**
 * Generic, config-driven external image metadata enricher.
 *
 * All endpoint URLs, host allowlists, headers, and JSON field selectors come strictly
 * from external user configuration (`config.mediaMeta`). When disabled or unconfigured,
 * this module performs zero network requests and stays completely invisible in UI.
 */

export const DEFAULT_MEDIA_META_TAG_KINDS = ['gen', 'deliver', 'output'];

export const DEFAULT_MEDIA_META_FIELDS = {
  workflowName: ['workflow_name', 'workflowName'],
  sceneName: ['scene_name', 'sceneName'],
  checkpoint: ['checkpoint', 'model'],
  taskId: ['task_id', 'taskId'],
  taskItems: ['items'],
  taskItemUrl: ['image_url', 'url'],
  taskItemWorkflow: ['workflow_name', 'workflowName'],
};

function normalizeStringList(arr, { lower = false } = {}) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const x of arr) {
    const raw = String(x || '').trim();
    if (!raw) continue;
    const val = lower ? raw.toLowerCase() : raw;
    if (seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function normalizeHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!key || v == null) continue;
    out[key] = String(v);
  }
  return out;
}

function sanitizeHttpBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password || u.search || u.hash) return '';
    const normPath = u.pathname.replace(/\/+$/, '');
    return `${u.origin}${normPath === '/' ? '' : normPath}`;
  } catch {
    return '';
  }
}

export function normalizeMediaMetaConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const baseUrl = sanitizeHttpBaseUrl(raw.baseUrl);
  const primaryEndpoint = String(raw.primaryEndpoint || '').trim();
  const taskEndpoint = String(raw.taskEndpoint || '').trim();
  const metaEndpoint = String(raw.metaEndpoint || '').trim();

  const rawFields = raw.fields && typeof raw.fields === 'object' ? raw.fields : {};
  const fields = {};
  for (const [key, fallback] of Object.entries(DEFAULT_MEDIA_META_FIELDS)) {
    const custom = normalizeStringList(rawFields[key]);
    fields[key] = custom.length > 0 ? custom : [...fallback];
  }

  const tagKinds = normalizeStringList(raw.tagKinds, { lower: true });
  const concurrencyRaw = Number(raw.concurrency);
  const timeoutRaw = Number(raw.timeoutMs);

  return {
    enabled: raw.enabled === true,
    baseUrl,
    urlHosts: normalizeStringList(raw.urlHosts, { lower: true }),
    excludePathPatterns: normalizeStringList(raw.excludePathPatterns),
    tagKinds: tagKinds.length > 0 ? tagKinds : [...DEFAULT_MEDIA_META_TAG_KINDS],
    stripQueryParams: raw.stripQueryParams !== false,
    strictUrlMatch: raw.strictUrlMatch !== false,
    concurrency: Number.isFinite(concurrencyRaw) ? Math.min(6, Math.max(1, Math.round(concurrencyRaw))) : 2,
    timeoutMs: Number.isFinite(timeoutRaw) ? Math.min(30000, Math.max(2000, Math.round(timeoutRaw))) : 20000,
    headers: normalizeHeaders(raw.headers),
    primaryEndpoint,
    taskEndpoint,
    metaEndpoint,
    fields,
  };
}

export function isMediaMetaEnabled(cfg) {
  return Boolean(cfg && cfg.enabled === true && cfg.baseUrl && cfg.primaryEndpoint);
}

export function cleanMediaMetaUrl(rawUrl, stripQuery = true) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    // Never forward URLs carrying embedded credentials to external metadata endpoints
    if (u.username || u.password) return '';
    if (stripQuery) {
      u.search = '';
      u.hash = '';
    }
    return u.toString();
  } catch {
    return '';
  }
}

export function isEligibleForMediaMeta(item, cfg) {
  if (!isMediaMetaEnabled(cfg)) return false;
  const rawUrl = typeof item === 'string' ? item : item?.url;
  const clean = cleanMediaMetaUrl(rawUrl, cfg.stripQueryParams !== false);
  if (!clean) return false;

  if (item && typeof item === 'object' && item.tagKind) {
    const allowedKinds = cfg.tagKinds?.length ? cfg.tagKinds : DEFAULT_MEDIA_META_TAG_KINDS;
    if (!allowedKinds.includes(String(item.tagKind).toLowerCase())) {
      return false;
    }
  }

  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return false;
  }

  // Host allowlist check (if configured, require exact host or wildcard '*')
  const hosts = cfg.urlHosts || [];
  if (hosts.length > 0 && !hosts.includes('*')) {
    const host = parsed.hostname.toLowerCase();
    const hostPort = parsed.host.toLowerCase();
    if (!hosts.includes(host) && !hosts.includes(hostPort)) {
      return false;
    }
  }

  // Path exclusion regexes (e.g. skip uploads/ or intermediate stitch previews)
  for (const pat of cfg.excludePathPatterns || []) {
    try {
      if (new RegExp(pat, 'i').test(parsed.pathname)) {
        return false;
      }
    } catch {
      // ignore invalid regex
    }
  }

  return true;
}

/**
 * Safely read a nested dot-path (e.g. "a.b.c") from an object.
 */
export function getByPath(obj, dotPath) {
  if (!obj || typeof obj !== 'object' || !dotPath) return undefined;
  const parts = String(dotPath).split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

export function pickFirstByPaths(obj, paths) {
  for (const p of paths || []) {
    const val = getByPath(obj, p);
    if (val !== undefined && val !== null && val !== '') {
      return val;
    }
  }
  return null;
}

function buildEndpointUrl(baseUrl, template, vars) {
  const safeBase = sanitizeHttpBaseUrl(baseUrl);
  if (!safeBase || !template) return '';
  let path = String(template).replace(/\{(\w+)\}/g, (_, k) => {
    const v = vars[k];
    return v == null ? '' : encodeURIComponent(String(v));
  });
  // Clean empty query params like `&task_id=` or `?task_id=&`
  path = path
    .replace(/([?&])[^=&]+=(?=&|$)/g, '$1')
    .replace(/\?&/, '?')
    .replace(/[?&]+$/, '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^https?:\/\//i.test(path)) {
    return '';
  }
  if (/^\/\//.test(path)) {
    return '';
  }
  const candidate = /^https?:\/\//i.test(path)
    ? path
    : `${safeBase}${path.startsWith('/') ? path : `/${path}`}`;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password) return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function formatShortWorkflowName(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  return s.replace(/(?:\.api)?\.json$/i, '');
}

async function fetchJsonWithTimeout(url, { headers = {}, timeoutMs = 20000, retries = 1, fetchImpl = globalThis.fetch } = {}) {
  const safeUrl = (() => {
    const s = String(url || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
      return u.toString();
    } catch {
      return '';
    }
  })();
  if (!safeUrl) {
    throw new Error('无效的元数据请求地址');
  }
  const maxAttempts = Math.max(1, 1 + Number(retries || 0));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const resp = await fetchImpl(safeUrl, {
        method: 'GET',
        headers: { Accept: 'application/json', ...headers },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!resp.ok) {
        const retryable = resp.status === 429 || resp.status >= 500;
        if (retryable && attempt + 1 < maxAttempts) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        throw new Error(`HTTP ${resp.status}`);
      }
      return await resp.json();
    } catch (err) {
      const isHttpClientErr = /^HTTP 4\d\d$/.test(String(err?.message || '')) && err.message !== 'HTTP 429';
      if (isHttpClientErr || attempt + 1 >= maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export async function fetchSingleMediaMeta(item, cfg, { fetchImpl = globalThis.fetch, taskPromiseCache = null } = {}) {
  const normCfg = normalizeMediaMetaConfig(cfg);
  if (!isEligibleForMediaMeta(item, normCfg)) return null;

  const rawUrl = typeof item === 'string' ? item : item?.url;
  const traceTaskId = typeof item === 'object' && item?.taskId ? String(item.taskId).trim() : '';
  const cleanUrl = cleanMediaMetaUrl(rawUrl, normCfg.stripQueryParams);
  if (!cleanUrl) return null;

  const fields = normCfg.fields;
  let workflowName = null;
  let sceneName = null;
  let checkpoint = null;
  let taskId = traceTaskId || null;
  let taskItems = null;
  let urlMismatch = false;

  try {
    // Step 1: Primary endpoint (e.g. extract embedded metadata / taskId / sceneName)
    const primaryUrl = buildEndpointUrl(normCfg.baseUrl, normCfg.primaryEndpoint, {
      url: cleanUrl,
      taskId: taskId || '',
    });
    const primaryData = await fetchJsonWithTimeout(primaryUrl, {
      headers: normCfg.headers,
      timeoutMs: normCfg.timeoutMs,
      fetchImpl,
    });

    if (primaryData && typeof primaryData === 'object') {
      const directWf = pickFirstByPaths(primaryData, fields.workflowName);
      if (typeof directWf === 'string' && directWf.trim()) {
        workflowName = directWf.trim();
      }
      const sc = pickFirstByPaths(primaryData, fields.sceneName);
      if (typeof sc === 'string' && sc.trim()) {
        sceneName = sc.trim();
      }
      const ck = pickFirstByPaths(primaryData, fields.checkpoint);
      if (typeof ck === 'string' && ck.trim()) {
        checkpoint = ck.trim();
      }
      const tid = pickFirstByPaths(primaryData, fields.taskId);
      if (tid != null && String(tid).trim()) {
        taskId = String(tid).trim();
      }
      const ti = pickFirstByPaths(primaryData, fields.taskItems);
      if (Array.isArray(ti) && ti.length > 0) {
        taskItems = ti;
      }
    }

    // Step 2: If we have a taskId and a taskEndpoint, resolve task items (deduped per taskId across batch) and match URL
    if (!workflowName && taskId && (!taskItems || taskItems.length === 0) && normCfg.taskEndpoint) {
      try {
        const taskUrl = buildEndpointUrl(normCfg.baseUrl, normCfg.taskEndpoint, {
          url: cleanUrl,
          taskId,
        });
        let taskData;
        if (taskPromiseCache) {
          if (!taskPromiseCache.has(taskUrl)) {
            taskPromiseCache.set(
              taskUrl,
              fetchJsonWithTimeout(taskUrl, {
                headers: normCfg.headers,
                timeoutMs: normCfg.timeoutMs,
                fetchImpl,
              }).catch((err) => {
                taskPromiseCache.delete(taskUrl);
                throw err;
              }),
            );
          }
          taskData = await taskPromiseCache.get(taskUrl);
        } else {
          taskData = await fetchJsonWithTimeout(taskUrl, {
            headers: normCfg.headers,
            timeoutMs: normCfg.timeoutMs,
            fetchImpl,
          });
        }
        const ti = Array.isArray(taskData)
          ? taskData
          : pickFirstByPaths(taskData, fields.taskItems);
        if (Array.isArray(ti) && ti.length > 0) {
          taskItems = ti;
        }
      } catch {
        // non-fatal: keep embedded sceneName / checkpoint from Step 1
      }
    }

    // Match taskItems against cleanUrl (prevents cross-environment taskId collisions!)
    if (!workflowName && Array.isArray(taskItems) && taskItems.length > 0) {
      const exactHit = taskItems.find((it) => {
        if (!it || typeof it !== 'object') return false;
        const u = pickFirstByPaths(it, fields.taskItemUrl);
        return u && cleanMediaMetaUrl(u, normCfg.stripQueryParams) === cleanUrl;
      });
      if (exactHit) {
        const wf = pickFirstByPaths(exactHit, fields.taskItemWorkflow);
        if (typeof wf === 'string' && wf.trim()) {
          workflowName = wf.trim();
        }
      } else if (normCfg.strictUrlMatch) {
        urlMismatch = true;
      } else {
        const firstWf = pickFirstByPaths(taskItems[0], fields.taskItemWorkflow);
        if (typeof firstWf === 'string' && firstWf.trim()) {
          workflowName = firstWf.trim();
        }
      }
    }

    // Step 3: Optional lightweight metaEndpoint fallback (URL-only, no taskId) for checkpoint when workflowName wasn't matched
    if (!workflowName && !checkpoint && normCfg.metaEndpoint) {
      try {
        const metaUrl = buildEndpointUrl(normCfg.baseUrl, normCfg.metaEndpoint, {
          url: cleanUrl,
          taskId: '',
        });
        const metaData = await fetchJsonWithTimeout(metaUrl, {
          headers: normCfg.headers,
          timeoutMs: normCfg.timeoutMs,
          fetchImpl,
        });
        if (metaData && typeof metaData === 'object') {
          const ck = pickFirstByPaths(metaData, fields.checkpoint);
          if (typeof ck === 'string' && ck.trim()) {
            checkpoint = ck.trim();
          }
        }
      } catch {
        // non-fatal
      }
    }

    // Build concise display badge label
    let displayKind = '';
    let displayLabel = '';
    let displayShort = '';
    if (workflowName) {
      displayKind = 'workflow';
      displayLabel = workflowName;
      displayShort = formatShortWorkflowName(workflowName);
    } else if (sceneName && checkpoint) {
      displayKind = 'scene';
      displayLabel = `${sceneName} · ${checkpoint}`;
      displayShort = displayLabel;
    } else if (sceneName) {
      displayKind = 'scene';
      displayLabel = sceneName;
      displayShort = sceneName;
    } else if (checkpoint) {
      displayKind = 'checkpoint';
      displayLabel = checkpoint;
      displayShort = checkpoint;
    }

    return {
      cleanUrl,
      workflowName,
      sceneName,
      checkpoint,
      taskId,
      urlMismatch,
      displayKind,
      displayLabel,
      displayShort,
      hasData: Boolean(displayLabel),
      error: null,
    };
  } catch (err) {
    return {
      cleanUrl,
      workflowName: null,
      sceneName: null,
      checkpoint: null,
      taskId,
      urlMismatch: false,
      displayKind: '',
      displayLabel: '',
      displayShort: '',
      hasData: false,
      error: err?.message || 'metadata lookup failed',
    };
  }
}

export async function resolveMediaMetaBatch({ items, config, fetchImpl = globalThis.fetch }) {
  const normCfg = normalizeMediaMetaConfig(config);
  const results = {};
  if (!isMediaMetaEnabled(normCfg) || !Array.isArray(items) || items.length === 0) {
    return results;
  }

  // Dedupe by cleanUrl while preserving any traceTaskId hint
  const uniqueMap = new Map();
  for (const item of items) {
    if (!isEligibleForMediaMeta(item, normCfg)) continue;
    const rawUrl = typeof item === 'string' ? item : item?.url;
    const clean = cleanMediaMetaUrl(rawUrl, normCfg.stripQueryParams);
    if (!clean) continue;
    const existing = uniqueMap.get(clean);
    const taskId = typeof item === 'object' && item?.taskId ? String(item.taskId).trim() : '';
    const tagKind = typeof item === 'object' && item?.tagKind ? String(item.tagKind).trim() : '';
    if (!existing) {
      uniqueMap.set(clean, { url: clean, taskId, ...(tagKind ? { tagKind } : {}) });
    } else if (!existing.taskId && taskId) {
      existing.taskId = taskId;
    }
  }

  const queue = Array.from(uniqueMap.values());
  if (queue.length === 0) return results;

  let cursor = 0;
  const taskPromiseCache = new Map();
  const workerCount = Math.min(normCfg.concurrency, queue.length);
  async function worker() {
    while (cursor < queue.length) {
      const cur = queue[cursor++];
      const res = await fetchSingleMediaMeta(cur, normCfg, { fetchImpl, taskPromiseCache });
      if (res) {
        results[res.cleanUrl] = res;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
