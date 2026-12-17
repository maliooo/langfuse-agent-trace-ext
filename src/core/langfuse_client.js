import { normalizeBaseUrl } from './storage.js';

export function encodeBasicAuth(publicKey, secretKey) {
  const raw = `${publicKey}:${secretKey}`;
  if (typeof btoa === 'function') {
    return btoa(unescape(encodeURIComponent(raw)));
  }
  return Buffer.from(raw, 'utf8').toString('base64');
}

export class LangfuseApiError extends Error {
  constructor(message, { status = 0, url = '', body = '' } = {}) {
    super(message);
    this.name = 'LangfuseApiError';
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

export async function langfuseFetchJson(
  { baseUrl, publicKey, secretKey, path, timeoutMs = 25000, networkRetries = 2, fetchImpl = globalThis.fetch },
) {
  const host = normalizeBaseUrl(baseUrl);
  if (!host) throw new LangfuseApiError('Langfuse Base URL 未配置');
  if (!publicKey || !secretKey) throw new LangfuseApiError('Langfuse Public Key / Secret Key 未配置');

  const url = `${host}${path.startsWith('/') ? path : `/${path}`}`;
  const maxAttempts = Math.max(1, 1 + Number(networkRetries || 0));

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const resp = await fetchImpl(url, {
        method: 'GET',
        credentials: 'omit',
        headers: {
          Authorization: `Basic ${encodeBasicAuth(publicKey, secretKey)}`,
          Accept: 'application/json',
        },
        ...(controller ? { signal: controller.signal } : {}),
      });

      const text = await resp.text();
      if (!resp.ok) {
        let detail = text.slice(0, 300);
        try {
          const parsed = JSON.parse(text);
          if (parsed?.message) detail = parsed.message;
        } catch {
          // keep text snippet
        }
        if (resp.status === 401 || resp.status === 403) {
          throw new LangfuseApiError(`Langfuse 鉴权失败 (HTTP ${resp.status})，请检查项目密钥`, {
            status: resp.status,
            url,
            body: detail,
          });
        }
        throw new LangfuseApiError(`Langfuse 接口返回 HTTP ${resp.status}: ${detail}`, {
          status: resp.status,
          url,
          body: detail,
        });
      }

      try {
        return JSON.parse(text);
      } catch {
        throw new LangfuseApiError('Langfuse 返回非 JSON 响应', {
          status: resp.status,
          url,
          body: text.slice(0, 300),
        });
      }
    } catch (err) {
      if (err instanceof LangfuseApiError) throw err;
      if (err?.name === 'AbortError') {
        throw new LangfuseApiError(`请求 Langfuse 超时 (${Math.round(timeoutMs / 1000)}s)`, { url });
      }
      if (attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      throw new LangfuseApiError(`无法连接 Langfuse (${host}): ${err?.message || err}`, { url });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export async function testProjectConnection({ baseUrl, publicKey, secretKey, fetchImpl }) {
  const data = await langfuseFetchJson({
    baseUrl,
    publicKey,
    secretKey,
    path: '/api/public/projects',
    timeoutMs: 12000,
    fetchImpl,
  });
  const first = Array.isArray(data?.data) ? data.data[0] : null;
  if (!first) {
    throw new LangfuseApiError('未获取到 Langfuse 项目信息');
  }
  return {
    id: first.id,
    name: first.name,
    organization: first.organization?.name?.trim() || '',
  };
}

/**
 * Rank competing root observations sharing the same `traceId` in Langfuse v4.
 * Modern agent traces may emit sibling `EVALUATOR` spans (e.g. inline quality gates)
 * alongside the primary `CHAIN` / `AGENT` / `SPAN` root under the same `traceId`.
 * Always prefer the primary execution root over auxiliary `EVALUATOR` / `EVENT` spans.
 */
function getRootObservationRank(row) {
  const type = String(row?.type || '').toUpperCase();
  const isEvalOrEvent = type === 'EVALUATOR' || type === 'EVENT';
  const meta = row?.metadata && typeof row.metadata === 'object' ? row.metadata : null;
  const isLangChainRoot = Boolean(meta?.is_langchain_root);
  const hasInput = row?.input !== null && row?.input !== undefined && row?.input !== '';
  let tier = 0;
  if (!isEvalOrEvent) {
    tier = 20;
    if (isLangChainRoot) tier += 5;
    if (type === 'CHAIN' || type === 'AGENT' || type === 'SPAN') tier += 3;
    if (hasInput) tier += 1;
  } else if (type === 'EVALUATOR') {
    tier = 5;
  } else {
    tier = 1;
  }
  return {
    tier,
    isEvalOrEvent,
    startTime: String(row?.startTime || ''),
    latency: Number(row?.latency || 0) || 0,
  };
}

export function selectPrimaryRootObservation(existing, candidate) {
  if (!existing) return candidate;
  if (!candidate) return existing;
  const a = getRootObservationRank(existing);
  const b = getRootObservationRank(candidate);
  if (b.tier !== a.tier) return b.tier > a.tier ? candidate : existing;
  if (a.isEvalOrEvent) {
    // When only EVALUATOR roots exist, keep the chronologically latest round
    if (b.startTime !== a.startTime) return b.startTime > a.startTime ? candidate : existing;
    return b.latency > a.latency ? candidate : existing;
  }
  // For primary execution roots, prefer the earliest-starting (outermost) span, then longer latency
  if (a.startTime && b.startTime && b.startTime !== a.startTime) {
    return b.startTime < a.startTime ? candidate : existing;
  }
  return b.latency > a.latency ? candidate : existing;
}

function attachSiblingEvaluatorsToRoots(bestByTraceId, evaluatorsByTraceId) {
  const roots = [];
  for (const [traceId, primary] of bestByTraceId.entries()) {
    const evals = evaluatorsByTraceId.get(traceId);
    if (evals && evals.length > 0 && String(primary?.type || '').toUpperCase() !== 'EVALUATOR') {
      const sortedEvals = [...evals].sort((x, y) => {
        const rx = Number(x?.metadata?.verify_round ?? 0) || 0;
        const ry = Number(y?.metadata?.verify_round ?? 0) || 0;
        if (rx !== ry && rx > 0 && ry > 0) return rx - ry;
        return String(x?.startTime || '').localeCompare(String(y?.startTime || ''));
      });
      roots.push({ ...primary, _siblingEvaluators: sortedEvals });
    } else {
      roots.push(primary);
    }
  }
  return roots;
}

/**
 * Fetch all root trace observations belonging to a Langfuse session (chatId).
 * In Langfuse v4 events_only mode, sessionId lives on the root observation of each trace,
 * so ?sessionId=<chatId> returns root spans (including any sibling EVALUATOR spans sharing a traceId).
 * Deduplicates by traceId while always preferring primary execution roots over sibling EVALUATOR spans.
 */
export async function fetchSessionRootTraces({
  baseUrl,
  publicKey,
  secretKey,
  sessionId,
  includeIo = true,
  maxPages = 10,
  fetchImpl,
}) {
  const fields = includeIo
    ? 'core,basic,time,io,metadata,model,usage,metrics'
    : 'core,basic,time,metadata,metrics';

  const filter = JSON.stringify([
    { column: 'isRootObservation', operator: '=', value: true, type: 'boolean' },
  ]);

  const bestByTraceId = new Map();
  const evaluatorsByTraceId = new Map();
  const seenEvalIds = new Set();
  let cursor = null;

  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({
      sessionId,
      filter,
      limit: '100',
      fields,
    });
    if (cursor) params.set('cursor', cursor);

    const res = await langfuseFetchJson({
      baseUrl,
      publicKey,
      secretKey,
      path: `/api/public/v2/observations?${params.toString()}`,
      fetchImpl,
    });

    if (!Array.isArray(res?.data)) {
      throw new LangfuseApiError('Langfuse 会话列表返回格式异常（缺少 data 数组）');
    }
    const rows = res.data;
    for (const row of rows) {
      if (!row?.traceId) continue;
      if (String(row.type || '').toUpperCase() === 'EVALUATOR') {
        const eid = row.id || `${row.traceId}:${row.startTime || ''}`;
        if (!seenEvalIds.has(eid)) {
          seenEvalIds.add(eid);
          if (!evaluatorsByTraceId.has(row.traceId)) evaluatorsByTraceId.set(row.traceId, []);
          evaluatorsByTraceId.get(row.traceId).push(row);
        }
      }
      const prev = bestByTraceId.get(row.traceId) || null;
      const chosen = selectPrimaryRootObservation(prev, row);
      bestByTraceId.set(row.traceId, chosen);
    }

    cursor = res?.meta?.cursor || null;
    if (!cursor || rows.length === 0) break;
  }

  const roots = attachSiblingEvaluatorsToRoots(bestByTraceId, evaluatorsByTraceId);
  roots.sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
  return {
    roots,
    truncated: Boolean(cursor),
  };
}

/**
 * Lightweight probe to check whether a traceId exists in a given Langfuse project
 * (used when a user manually enters a traceId without specifying projectId).
 */
export async function probeTraceExists({ baseUrl, publicKey, secretKey, traceId, fetchImpl }) {
  const params = new URLSearchParams({
    traceId,
    limit: '1',
    fields: 'core',
  });
  const res = await langfuseFetchJson({
    baseUrl,
    publicKey,
    secretKey,
    path: `/api/public/v2/observations?${params.toString()}`,
    timeoutMs: 12000,
    networkRetries: 0,
    fetchImpl,
  });
  if (!Array.isArray(res?.data)) {
    throw new LangfuseApiError('Langfuse Trace 探测返回格式异常（缺少 data 数组）');
  }
  return res.data.length > 0;
}

/**
 * Fetch ALL observations for a single traceId via Langfuse v4 cursor pagination.
 */
export async function fetchTraceObservations({
  baseUrl,
  publicKey,
  secretKey,
  traceId,
  maxPages = 20,
  fetchImpl,
}) {
  const byId = new Map();
  let cursor = null;

  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({
      traceId,
      limit: '100',
      fields: 'core,basic,time,io,metadata,model,usage,metrics',
    });
    if (cursor) params.set('cursor', cursor);

    const res = await langfuseFetchJson({
      baseUrl,
      publicKey,
      secretKey,
      path: `/api/public/v2/observations?${params.toString()}`,
      timeoutMs: 45000,
      fetchImpl,
    });

    if (!Array.isArray(res?.data)) {
      throw new LangfuseApiError('Langfuse Trace 明细返回格式异常（缺少 data 数组）');
    }
    const rows = res.data;
    for (const row of rows) {
      if (row?.id && !byId.has(row.id)) {
        byId.set(row.id, row);
      }
    }

    cursor = res?.meta?.cursor || null;
    if (!cursor || rows.length === 0) break;
  }

  const all = Array.from(byId.values());
  all.sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
  return {
    observations: all,
    truncated: Boolean(cursor),
  };
}

/**
 * Fetch a single observation by ID (used for on-demand JSON / Context inspection
 * when Service Worker LRU cache was evicted after idle).
 */
export async function fetchObservationById({ baseUrl, publicKey, secretKey, observationId, fetchImpl }) {
  return langfuseFetchJson({
    baseUrl,
    publicKey,
    secretKey,
    path: `/api/public/observations/${encodeURIComponent(observationId)}`,
    timeoutMs: 20000,
    fetchImpl,
  });
}

/**
 * Fetch recent root traces in a project (useful for popup / quick browsing).
 * Deduplicates sibling EVALUATOR root observations sharing a traceId so each trace appears once,
 * preferring primary execution roots over auxiliary evaluator spans.
 */
export async function fetchRecentRootTraces({
  baseUrl,
  publicKey,
  secretKey,
  limit = 20,
  fetchImpl,
}) {
  const targetLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const fetchPageLimit = Math.min(100, Math.max(targetLimit * 3, targetLimit + 20));
  const filter = JSON.stringify([
    { column: 'isRootObservation', operator: '=', value: true, type: 'boolean' },
  ]);

  const bestByTraceId = new Map();
  const evaluatorsByTraceId = new Map();
  const seenEvalIds = new Set();
  let cursor = null;

  for (let page = 0; page < 3; page++) {
    const params = new URLSearchParams({
      filter,
      limit: String(fetchPageLimit),
      fields: 'core,basic,time,metadata,metrics',
    });
    if (cursor) params.set('cursor', cursor);
    const res = await langfuseFetchJson({
      baseUrl,
      publicKey,
      secretKey,
      path: `/api/public/v2/observations?${params.toString()}`,
      fetchImpl,
    });
    if (!Array.isArray(res?.data)) {
      throw new LangfuseApiError('Langfuse 最近 Trace 返回格式异常（缺少 data 数组）');
    }
    const rows = res.data;
    for (const row of rows) {
      if (!row?.traceId) continue;
      if (String(row.type || '').toUpperCase() === 'EVALUATOR') {
        const eid = row.id || `${row.traceId}:${row.startTime || ''}`;
        if (!seenEvalIds.has(eid)) {
          seenEvalIds.add(eid);
          if (!evaluatorsByTraceId.has(row.traceId)) evaluatorsByTraceId.set(row.traceId, []);
          evaluatorsByTraceId.get(row.traceId).push(row);
        }
      }
      const prev = bestByTraceId.get(row.traceId) || null;
      bestByTraceId.set(row.traceId, selectPrimaryRootObservation(prev, row));
    }

    cursor = res?.meta?.cursor || null;
    if (!cursor || rows.length === 0) break;
    // Stop early once we have enough unique traces AND none of the top-N are unresolved bare evaluators
    const allSorted = Array.from(bestByTraceId.values()).sort((a, b) =>
      String(b.startTime || '').localeCompare(String(a.startTime || '')),
    );
    const topSlice = allSorted.slice(0, targetLimit);
    const hasUnpairedEvalInTop = topSlice.some((r) => String(r?.type || '').toUpperCase() === 'EVALUATOR');
    if (bestByTraceId.size >= targetLimit && !hasUnpairedEvalInTop) break;
  }

  const roots = attachSiblingEvaluatorsToRoots(bestByTraceId, evaluatorsByTraceId);
  roots.sort((a, b) => String(b.startTime || '').localeCompare(String(a.startTime || '')));
  return roots.slice(0, targetLimit);
}

/**
 * Resolve a Langfuse mediaId into a temporary signed OSS URL.
 */
export async function fetchMediaDetail({ baseUrl, publicKey, secretKey, mediaId, fetchImpl }) {
  return langfuseFetchJson({
    baseUrl,
    publicKey,
    secretKey,
    path: `/api/public/media/${encodeURIComponent(mediaId)}`,
    timeoutMs: 15000,
    networkRetries: 0,
    fetchImpl,
  });
}

function isRetryableMediaError(err) {
  const status = Number(err?.status || 0);
  if (status === 401 || status === 403 || status === 404 || status === 400) return false;
  if (status === 408 || status === 429 || status >= 500) return true;
  // Network/proxy/timeout errors have status === 0
  return status === 0;
}

export async function resolveMediaBatch({
  baseUrl,
  publicKey,
  secretKey,
  mediaIds,
  concurrency = 4,
  maxRetries = 3,
  retryDelaysMs = [400, 1000, 2200],
  fetchImpl,
}) {
  const unique = Array.from(new Set((mediaIds || []).filter(Boolean)));
  const results = Object.create(null);
  if (unique.length === 0) return {};

  let index = 0;
  async function worker() {
    while (index < unique.length) {
      const mediaId = unique[index++];
      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const detail = await fetchMediaDetail({ baseUrl, publicKey, secretKey, mediaId, fetchImpl });
          const rawUrl = String(detail?.url || '').trim();
          let safeMediaUrl = '';
          if (rawUrl) {
            try {
              const parsedUrl = new URL(rawUrl);
              if (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') {
                safeMediaUrl = parsedUrl.toString();
              }
            } catch {
              safeMediaUrl = '';
            }
          }
          if (!safeMediaUrl) {
            throw new LangfuseApiError(rawUrl ? '媒体返回非法协议地址' : '未返回有效媒体地址', { status: 400 });
          }
          results[mediaId] = {
            mediaId,
            url: safeMediaUrl,
            contentType: detail?.contentType || 'image/jpeg',
            contentLength: detail?.contentLength || 0,
            uploadedAt: detail?.uploadedAt || null,
            error: null,
          };
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt >= maxRetries || !isRetryableMediaError(err)) break;
          const baseDelay = Number(retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 400);
          if (baseDelay > 0) {
            const delay = baseDelay >= 50
              ? Math.max(1, Math.round(baseDelay * (0.85 + Math.random() * 0.3)))
              : baseDelay;
            await new Promise((r) => setTimeout(r, delay));
          }
        }
      }
      if (lastErr) {
        results[mediaId] = {
          mediaId,
          url: '',
          contentType: '',
          contentLength: 0,
          uploadedAt: null,
          error: lastErr?.message || '媒体加载失败',
        };
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, unique.length) }, () => worker());
  await Promise.all(workers);
  return Object.fromEntries(Object.entries(results));
}
