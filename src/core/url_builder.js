import { normalizeBaseUrl, normalizeOriginUrl } from './storage.js';

function safeDecode(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return null;
  }
}

function matchChatPathTemplate(path, template) {
  const tpl = String(template || '').trim().replace(/\/+$/, '');
  if (!tpl || !tpl.includes('{chatId}')) return null;
  const paramNames = [];
  const escaped = tpl
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\{([^}]+)\\\}/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });
  const re = new RegExp(`^${escaped.startsWith('/') ? escaped : `/${escaped}`}$`);
  const m = path.match(re);
  if (!m) return null;
  const params = {};
  for (let i = 0; i < paramNames.length; i++) {
    const dec = safeDecode(m[i + 1]);
    if (!dec) return null;
    params[paramNames[i]] = dec;
  }
  return params.chatId ? { chatId: params.chatId, projectId: params.projectId || null } : null;
}

/**
 * Parse chatId / projectId / mode from any configured web chat site URL.
 */
export function parseChatSiteUrl(urlStr, chatSites = []) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const origin = `${u.protocol}//${u.host}`;
    const sites = Array.isArray(chatSites) ? chatSites : [];
    const matchedSite = sites.find((s) => normalizeOriginUrl(s.origin) === origin) || null;
    if (sites.length > 0 && !matchedSite) return null;

    const path = u.pathname.replace(/\/+$/, '') || '/';

    // Built-in routes checked first so their specialized semantics (projectId / regulation hint) are always preserved

    // /chat/project/<projectId>/c/<chatId>
    let m = path.match(/^\/chat\/project\/([^/]+)\/c\/([^/]+)$/);
    if (m) {
      const projectId = safeDecode(m[1]);
      const chatId = safeDecode(m[2]);
      if (!projectId || !chatId) return null;
      return {
        kind: 'chat',
        site: matchedSite,
        projectId,
        chatId,
        entryHint: null,
        url: urlStr,
      };
    }

    // /chat/c/<chatId>
    m = path.match(/^\/chat\/c\/([^/]+)$/);
    if (m) {
      const chatId = safeDecode(m[1]);
      if (!chatId) return null;
      return {
        kind: 'chat',
        site: matchedSite,
        projectId: null,
        chatId,
        entryHint: u.searchParams.get('scene') || null,
        url: urlStr,
      };
    }

    // /spec/qa/<chatId>
    m = path.match(/^\/spec\/qa\/([^/]+)$/);
    if (m) {
      const chatId = safeDecode(m[1]);
      if (!chatId) return null;
      return {
        kind: 'chat',
        site: matchedSite,
        projectId: null,
        chatId,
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
      const projectId = safeDecode(m[1]);
      if (!projectId) return null;
      return {
        kind: 'project',
        site: matchedSite,
        projectId,
        chatId: null,
        entryHint: null,
        url: urlStr,
      };
    }

    // Custom site chatPathTemplate (checked AFTER built-in routes so home/project/spec routes are never shadowed)
    if (matchedSite?.chatPathTemplate) {
      const tplHit = matchChatPathTemplate(path, matchedSite.chatPathTemplate);
      if (tplHit) {
        return {
          kind: 'chat',
          site: matchedSite,
          projectId: tplHit.projectId || null,
          chatId: tplHit.chatId,
          entryHint: u.searchParams.get('scene') || null,
          url: urlStr,
        };
      }
    }

    return { kind: 'other', site: matchedSite, projectId: null, chatId: null, entryHint: null, url: urlStr };
  } catch {
    return null;
  }
}

export function buildChatPageUrl(chatSites, chatId, { projectId = null } = {}) {
  if (!chatId || !Array.isArray(chatSites) || chatSites.length === 0) return '';
  const site = chatSites[0];
  const origin = normalizeOriginUrl(site?.origin);
  if (!origin) return '';
  const tpl = site.chatPathTemplate || '/chat/c/{chatId}';
  // Mirror parser contract: a chat URL template MUST contain `{chatId}` so different sessions never collapse to one URL
  if (!/\{chatId\}/.test(tpl)) return '';
  let path = tpl.replace(/\{chatId\}/g, encodeURIComponent(chatId));
  if (projectId) {
    path = path.replace(/\{projectId\}/g, encodeURIComponent(projectId));
  }
  // If any required template placeholder remains unresolved, refuse to build a broken URL
  if (/\{[^}]+\}/.test(path)) return '';
  return `${origin}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Parse projectId, traceId, sessionId, observationId from a Langfuse v4 URL
 * (supporting optional deployment subpath prefixes like /langfuse/project/...).
 */
export function parseLangfuseUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const m = u.pathname.match(/^(.*?)\/project\/([^/]+)\/(traces|sessions|observations)(?:\/([^/]+))?\/?$/);
    if (!m) return null;
    const prefix = m[1].replace(/\/+$/, '');
    const projectId = safeDecode(m[2]);
    if (!projectId) return null;
    const section = m[3];
    const pathId = m[4] ? safeDecode(m[4]) : null;
    if (m[4] && !pathId) return null;
    const baseUrl = `${u.protocol}//${u.host}${prefix}`;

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
      observationId = obsParam || pathId || peek || null;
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
  if (!b) return '';
  return `${b}/project/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export function buildLangfuseTraceUrl(baseUrl, projectId, traceId, { observationId, timestamp } = {}) {
  const b = normalizeBaseUrl(baseUrl);
  if (!b) return '';
  const url = new URL(`${b}/project/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`);
  if (observationId) url.searchParams.set('observation', observationId);
  if (timestamp) url.searchParams.set('timestamp', timestamp);
  return url.toString();
}

export function buildLangfusePeekUrl(baseUrl, projectId, traceId, { rootObsId, observationId, timestamp, sessionId } = {}) {
  const b = normalizeBaseUrl(baseUrl);
  if (!b) return '';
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
  if (!b) return '';
  const url = new URL(`${b}/project/${encodeURIComponent(projectId)}/traces`);
  const filters = ['isRootObservation;boolean;;=;true'];
  if (sessionId) {
    filters.push(`sessionId;string;;=;${sessionId}`);
  }
  url.searchParams.set('filter', filters.join(','));
  return url.toString();
}

export function buildViewerParams({
  envId,
  projectId,
  projectSlotIdx,
  preferredProjectId,
  baseUrl,
  sessionId,
  traceId,
  turnId,
  observationId,
  mode,
  allowTraceFallback,
  configVersion,
} = {}) {
  const p = new URLSearchParams();
  if (mode) p.set('mode', mode);
  if (envId) p.set('envId', envId);
  if (baseUrl !== undefined && baseUrl !== null) {
    const normBase = normalizeBaseUrl(baseUrl);
    if (!normBase) {
      throw new Error(`无效的 Langfuse Base URL：${baseUrl}`);
    }
    p.set('baseUrl', normBase);
  }
  if (projectId) p.set('projectId', projectId);
  if (projectSlotIdx !== undefined && projectSlotIdx !== null && String(projectSlotIdx).trim() !== '') {
    const slotNum = Number(projectSlotIdx);
    if (Number.isSafeInteger(slotNum) && slotNum >= 0) {
      p.set('projectSlotIdx', String(slotNum));
    }
  }
  if (preferredProjectId) p.set('preferredProjectId', preferredProjectId);
  if (sessionId) p.set('sessionId', sessionId);
  if (traceId) p.set('traceId', traceId);
  if (turnId) p.set('turnId', turnId);
  if (observationId) p.set('observationId', observationId);
  if (allowTraceFallback) p.set('allowTraceFallback', '1');
  if (configVersion !== undefined && configVersion !== null && String(configVersion).trim() !== '') {
    p.set('configVersion', String(configVersion));
  }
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
