import { normalizeBaseUrl } from './storage.js';

/**
 * Parse chatId / projectId / mode from any configured web chat site URL.
 */
export function parseChatSiteUrl(urlStr, chatSites = []) {
  try {
    const u = new URL(urlStr);
    const origin = `${u.protocol}//${u.host}`;
    const sites = Array.isArray(chatSites) ? chatSites : [];
    const matchedSite = sites.find((s) => normalizeBaseUrl(s.origin) === origin) || null;
    if (sites.length > 0 && !matchedSite) return null;

    const path = u.pathname.replace(/\/+$/, '') || '/';

    // /chat/project/<projectId>/c/<chatId>
    let m = path.match(/^\/chat\/project\/([^/]+)\/c\/([^/]+)$/);
    if (m) {
      return {
        kind: 'chat',
        site: matchedSite,
        projectId: decodeURIComponent(m[1]),
        chatId: decodeURIComponent(m[2]),
        entryHint: null,
        url: urlStr,
      };
    }

    // /chat/c/<chatId>
    m = path.match(/^\/chat\/c\/([^/]+)$/);
    if (m) {
      return {
        kind: 'chat',
        site: matchedSite,
        projectId: null,
        chatId: decodeURIComponent(m[1]),
        entryHint: u.searchParams.get('scene') || null,
        url: urlStr,
      };
    }

    // /spec/qa/<chatId>
    m = path.match(/^\/spec\/qa\/([^/]+)$/);
    if (m) {
      return {
        kind: 'chat',
        site: matchedSite,
        projectId: null,
        chatId: decodeURIComponent(m[1]),
        entryHint: 'regulation',
        url: urlStr,
      };
    }

    // Home tabs: /chat/image, /chat/modeling, /chat/report, /chat/regulation, /chat
    m = path.match(/^\/chat(?:\/(image|modeling|report|regulation))?$/);
    if (m) {
      return {
        kind: 'home',
        site: matchedSite,
        projectId: null,
        chatId: null,
        entryHint: m[1] || 'general',
        url: urlStr,
      };
    }

    // /chat/project/<projectId>
    m = path.match(/^\/chat\/project\/([^/]+)$/);
    if (m) {
      return {
        kind: 'project',
        site: matchedSite,
        projectId: decodeURIComponent(m[1]),
        chatId: null,
        entryHint: null,
        url: urlStr,
      };
    }

    return { kind: 'other', site: matchedSite, projectId: null, chatId: null, entryHint: null, url: urlStr };
  } catch {
    return null;
  }
}

export function buildChatPageUrl(chatSites, chatId) {
  if (!chatId || !Array.isArray(chatSites) || chatSites.length === 0) return '';
  const site = chatSites[0];
  const origin = normalizeBaseUrl(site?.origin);
  if (!origin) return '';
  const tpl = site.chatPathTemplate || '/chat/c/{chatId}';
  const path = tpl.replace('{chatId}', encodeURIComponent(chatId));
  return `${origin}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Parse projectId, traceId, sessionId, observationId from a Langfuse v4 URL.
 */
export function parseLangfuseUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const m = u.pathname.match(/^\/project\/([^/]+)\/(traces|sessions|observations)(?:\/([^/]+))?\/?$/);
    if (!m) return null;
    const projectId = decodeURIComponent(m[1]);
    const section = m[2];
    const pathId = m[3] ? decodeURIComponent(m[3]) : null;
    const baseUrl = `${u.protocol}//${u.host}`;

    const peek = u.searchParams.get('peek') || null;
    const obsParam = u.searchParams.get('observation') || null;
    const traceIdParam = u.searchParams.get('traceId') || null;

    let traceId = null;
    let sessionId = null;
    let observationId = obsParam || null;
    let timestamp = u.searchParams.get('timestamp') || null;

    if (section === 'sessions') {
      if (pathId) sessionId = pathId;
      // In Langfuse v4 Session view, peeking a trace puts the traceId in ?peek=
      traceId = traceIdParam || peek || null;
    } else if (section === 'traces') {
      if (pathId) {
        traceId = pathId;
      } else if (traceIdParam) {
        traceId = traceIdParam;
        observationId = obsParam || peek || null;
      } else if (peek && obsParam !== peek) {
        // Classic Traces table Peek puts traceId in ?peek= without traceId=
        traceId = peek;
      }
    } else if (section === 'observations') {
      traceId = traceIdParam || null;
      observationId = obsParam || peek || null;
    }

    return {
      baseUrl,
      projectId,
      section,
      traceId,
      sessionId,
      observationId,
      timestamp,
      url: urlStr,
    };
  } catch {
    return null;
  }
}

export function buildLangfuseSessionUrl(baseUrl, projectId, sessionId) {
  const b = normalizeBaseUrl(baseUrl);
  return `${b}/project/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export function buildLangfuseTraceUrl(baseUrl, projectId, traceId, { observationId, timestamp } = {}) {
  const b = normalizeBaseUrl(baseUrl);
  const url = new URL(`${b}/project/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`);
  if (observationId) url.searchParams.set('observation', observationId);
  if (timestamp) url.searchParams.set('timestamp', timestamp);
  return url.toString();
}

export function buildLangfusePeekUrl(baseUrl, projectId, traceId, { rootObsId, observationId, timestamp, sessionId } = {}) {
  const b = normalizeBaseUrl(baseUrl);
  const url = new URL(`${b}/project/${encodeURIComponent(projectId)}/traces`);
  const filters = ['isRootObservation;boolean;;=;true'];
  if (sessionId) {
    filters.push(`sessionId;string;;=;${sessionId}`);
  }
  url.searchParams.set('filter', filters.join(','));
  const obs = observationId || rootObsId;
  if (rootObsId || obs) url.searchParams.set('peek', rootObsId || obs);
  if (obs) url.searchParams.set('observation', obs);
  if (traceId) url.searchParams.set('traceId', traceId);
  if (timestamp) url.searchParams.set('timestamp', timestamp);
  return url.toString();
}

export function buildLangfuseTracesListUrl(baseUrl, projectId, { sessionId } = {}) {
  const b = normalizeBaseUrl(baseUrl);
  const url = new URL(`${b}/project/${encodeURIComponent(projectId)}/traces`);
  const filters = ['isRootObservation;boolean;;=;true'];
  if (sessionId) {
    filters.push(`sessionId;string;;=;${sessionId}`);
  }
  url.searchParams.set('filter', filters.join(','));
  return url.toString();
}

export function buildViewerParams({ projectId, baseUrl, sessionId, traceId, turnId, observationId, mode } = {}) {
  const p = new URLSearchParams();
  if (mode) p.set('mode', mode);
  if (baseUrl) p.set('baseUrl', normalizeBaseUrl(baseUrl));
  if (projectId) p.set('projectId', projectId);
  if (sessionId) p.set('sessionId', sessionId);
  if (traceId) p.set('traceId', traceId);
  if (turnId) p.set('turnId', turnId);
  if (observationId) p.set('observationId', observationId);
  return p.toString();
}

export function parseSidebarScrollKey(scrollKey) {
  if (!scrollKey || typeof scrollKey !== 'string') return null;
  const m = scrollKey.match(/^task-(?:flat|nested):(.+)$/);
  return m ? m[1] : null;
}

export function isRealChatId(chatId) {
  if (!chatId || typeof chatId !== 'string') return false;
  const s = chatId.trim();
  if (!s || s.length < 6) return false;
  if (/^(temp|tmp|local|new)[-_]/i.test(s)) return false;
  return true;
}
