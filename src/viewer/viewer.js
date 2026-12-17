import { renderMarkdown, escapeHtml, parseMarkdownDocument } from '../core/markdown.js';
import {
  formatDuration,
  formatLocalDateTime,
  formatNumber,
  formatBytes,
  splitGenerationInput,
  extractTextFromContent,
  pickDefaultComparePair,
  findMatchingMediaForRef,
  formatToolSemanticDetail,
  formatStepOutlineTitle,
  buildRawDisplayTree,
  VERIFIER_STAGE2_LABELS,
} from '../core/trace_parser.js';
import { buildLangfuseTraceUrl, buildLangfusePeekUrl, buildChatPageUrl } from '../core/url_builder.js';
import { exportConversationToMarkdown, exportConversationToHtml } from '../core/exporter.js';
import {
  calculateGenerationCost,
  calculateConversationsCost,
  isPricingPopulated,
  formatCost,
  formatPoints,
  formatCostByMode,
} from '../core/pricing.js';
import {
  cleanMediaMetaUrl,
  isMediaMetaEnabled,
  isEligibleForMediaMeta,
} from '../core/media_meta.js';
import {
  DEFAULT_COMPARE_ASPECT_RATIO,
  clampSliderPos,
  computeSliderPosFromClientX,
  computeCompareStageAspectRatio,
  describeComparePadding,
} from '../core/compare_slider.js';
import {
  IMG_AUTO_RETRY_DELAYS_MS,
  LIGHTBOX_AUTO_RETRY_DELAYS_MS,
  computeRetryDelayMs,
  createPacedRetryQueue,
} from '../core/media_retry.js';

const COST_MODE_STORAGE_KEY = 'lf_ext_cost_display_mode';
const THEME_STORAGE_KEY = 'lf_ext_viewer_theme';

const state = {
  mode: 'tab', // 'tab' | 'sidepanel' | 'drawer'
  myWindowId: null,
  initReady: false,
  pendingLiveTarget: null,
  liveTargetReceived: false,
  loadSeq: 0,
  targetGen: 0,
  metaSeq: 0,
  inspectorSeq: 0,
  autoRefreshGen: 0,
  hasCommittedTarget: false,
  foregroundLoading: false,
  stageStatus: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
  stageLoadingText: '',
  stageError: null,
  lastReqTarget: null,
  envId: '',
  baseUrl: '',
  projectId: '',
  preferredProjectId: '',
  project: null,
  activeConfigVersion: null,
  activeProjectSlotIdx: null,
  auxNavInFlight: null,
  auxNavEpoch: 0,
  auxNavLastConditionSig: '',
  pendingSessionHint: null,
  lightboxOpenSeq: 0,
  lightboxUrlLastHash: new Map(), // directUrl -> last rendered content digest (detects same-URL version change)
  lightboxBlobUrlByKey: new Map(), // `${url}|${digest}` -> verified fresh blob: URL (revoked on close/reset)
  chatSites: [],
  pricing: null,
  costDisplayMode: 'points', // 'points' | 'usd' | 'cny'
  sessionId: '',
  confirmedSessionUuid: false, // true once an auto-mode UUID is confirmed to be a real non-empty Session
  confirmedSessionTarget: null, // { envId, baseUrl, projectId, sessionId } persisted as soon as LOAD_SESSION confirms non-empty turns
  selectedTurnId: '',
  selectedTraceId: '',
  traceSelectionPinned: false, // true only for explicit deep-link/UUID-resolved/user-picked single trace
  turnSelectionPinned: false, // true when user explicitly focused a turn ("仅看本轮" / turnId deep-link / turn combine)
  combineTurnMode: false, // when true, renders all traces of selectedTurnId sequentially
  combineSessionMode: false, // when true, renders ALL turns & traces across the whole session sequentially
  turns: [], // from LOAD_SESSION / RESOLVE_SESSION
  sessionUrl: '',
  loadedTraces: new Map(), // traceId -> { conversation, langfuseTraceUrl, langfusePeekUrl, truncated }
  mediaMap: {}, // mediaId -> { url, contentType, error, versionHash }
  mediaVersionById: new Map(), // mediaId -> latest known content digest (sha256/contentHash/'')
  mediaDirectUrlByVersion: new Map(), // `${mediaId}|${digest}` -> direct HTTP(S) URL for that exact version
  mediaConflictingIds: new Set(), // mediaIds that simultaneously appear with 2+ distinct digests in the active snapshot
  mediaReqSeqById: new Map(), // mediaId -> monotonic request seq (prevents stale retries overwriting newer success)
  mediaInFlightById: new Map(), // mediaId -> seq of currently in-flight request (prevents auto-refresh from cancelling in-flight fetch)
  mediaMetaConfig: null, // optional external image metadata enricher config
  mediaMetaMap: {}, // cleanUrl -> { workflowName, sceneName, checkpoint, taskId, displayLabel, displayShort, displayKind, hasData }
  mediaMetaInFlight: new Set(),
  activeView: 'conversation', // 'conversation' | 'raw' | 'gallery'
  showThinking: true,
  expandAllTools: false,
  onlyIssues: false,
  showRawNoise: false,
  rawCollapsedIds: new Set(),
  outlineCollapsedIds: new Set(),
  toolOutputFmtByKey: new Map(), // `${traceId}|${toolId}` -> 'md' | 'raw'
  searchQuery: '',
  autoRefresh: false,
  autoRefreshTimer: null,
  autoRefreshIntervalSec: 5,
  jumpMode: 'peek',
  inspectorText: '',
  inspectorKind: '',
  inspectorOwnerTraceId: '',
  inspectorOwnerTraceIds: [],
  inspectorSystemSig: '',
  inspectorSystemMode: 'md',
  inspectorSystemTraceId: '',
  inspectorPendingTraceId: '',
  inspectorReturnFocusEl: null,
  inspectorReturnFocusId: '',
  lightboxReturnFocusEl: null,
  lightboxReturnFocusId: '',
  lightboxReturnFocusSelector: '',
  lightboxAutoRetryCount: new Map(),
  lightboxRetryHandles: new Map(),
  compareLeftIdx: 0,
  compareRightIdx: 1,
  compareLeftKey: '',
  compareRightKey: '',
  compareUserTouched: false,
  compareViewMode: 'side', // 'side' | 'slider'
  compareSliderPos: 50,
  lightbox: {
    items: [],
    index: 0,
    scope: 'all', // 'compare' | 'all'
    viewMode: 'single', // 'single' | 'slider'
    sliderPos: 50,
    standaloneKey: '',
    compareItems: null,
    allItems: null,
  },
};

let lightboxCompareSliderCtrl = null;
let inlineCompareSliderCtrl = null;
let inlineCompareSlotLoadErr = [null, null];
let inlineCompareSlotRetrying = [null, null];
let inlineCompareSlotRetryCount = [0, 0];
let inlineCompareSlotRetryHandles = [null, null];
const imgRetryQueue = createPacedRetryQueue({ concurrency: 3 });
const imgContainerRetryHandles = new WeakMap();

function cancelContainerRetryHandle(container) {
  if (!container) return;
  const h = imgContainerRetryHandles.get(container);
  if (h) {
    h.cancel();
    imgContainerRetryHandles.delete(container);
  }
}

function cancelInlineCompareRetries(slotIdx = null) {
  const indices = slotIdx === null || slotIdx === undefined ? [0, 1] : [slotIdx];
  for (const idx of indices) {
    if (inlineCompareSlotRetryHandles[idx]) {
      inlineCompareSlotRetryHandles[idx].cancel();
      inlineCompareSlotRetryHandles[idx] = null;
    }
    inlineCompareSlotRetrying[idx] = null;
  }
}

function cancelLightboxRetries(budgetKey = null) {
  if (budgetKey) {
    const h = state.lightboxRetryHandles.get(budgetKey);
    if (h) {
      h.cancel();
      state.lightboxRetryHandles.delete(budgetKey);
    }
    return;
  }
  for (const h of state.lightboxRetryHandles.values()) {
    try { h.cancel(); } catch {}
  }
  state.lightboxRetryHandles.clear();
}

function parseOptionalSlotIdx(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseOptionalConfigVersion(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

function isPendingSessionHintMatch(hint, { envId = '', baseUrl = '', projectId = '', traceId = '', sessionId = '' } = {}) {
  if (!hint || !traceId || !sessionId) return false;
  if (hint.traceId !== traceId || hint.sessionId !== sessionId) return false;
  if (hint.envId && envId && hint.envId !== envId) return false;
  if (hint.baseUrl && baseUrl && hint.baseUrl !== baseUrl) return false;
  if (hint.projectId && projectId && hint.projectId !== projectId) return false;
  return true;
}

function safeHttpHref(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.toString() : '';
  } catch {
    return '';
  }
}

function hasReliableMediaId(m) {
  return Boolean(m?.mediaId && !String(m.mediaId).startsWith('url:'));
}

function getMutableMediaBaseKey(m, traceScope = '') {
  const urlStr = safeHttpHref(m?.url) || String(m?.url || '');
  const recId = m?.obsId || m?.toolId || m?.recordId || '';
  return `url:${urlStr}|t:${traceScope}|s:${m?.stepIndex ?? ''}|src:${m?.source || ''}|p:${normMediaPath(m?.pathHint || '')}|l:${m?.label || ''}|o:${recId}`;
}

function getMediaStableKey(m, fallbackIdx = 0, traceScope = '', occIdx = null) {
  if (!m) return `idx:${traceScope}:${fallbackIdx}`;
  if (m._stableKey) return m._stableKey;
  const hash = m.sha256 || m.contentHash || '';
  if (hasReliableMediaId(m)) {
    return hash ? `id:${m.mediaId}|h:${hash}` : `id:${m.mediaId}`;
  }
  const urlStr = safeHttpHref(m.url) || String(m.url || '');
  if (urlStr) {
    if (hash) return `url:${urlStr}|h:${hash}`;
    // Mutable URL without reliable mediaId or content digest: distinguish by source Observation & occurrence index
    const occ = occIdx != null ? occIdx : fallbackIdx;
    return `${getMutableMediaBaseKey(m, traceScope)}|i:${occ}`;
  }
  return `ref:${traceScope}:${m.stepIndex ?? ''}:${normMediaPath(m.pathHint || '')}:${hash || m.label || fallbackIdx}`;
}

function extractKeySegment(key, tag) {
  const m = String(key || '').match(new RegExp(`\\|${tag}:([^|]*)`));
  return m ? m[1] : '';
}

function extractKeyHash(key) {
  return extractKeySegment(key, 'h');
}

function extractKeyBaseId(key) {
  const m = String(key || '').match(/^id:([^|]+)/);
  return m ? m[1] : '';
}

function keysHaveConflictingVersion(kA, kB) {
  if (!kA || !kB || kA === kB) return false;
  const hA = extractKeyHash(kA);
  const hB = extractKeyHash(kB);
  if (hA || hB) {
    if (hA !== hB) return true;
  }
  const idA = extractKeyBaseId(kA);
  const idB = extractKeyBaseId(kB);
  if (idA && idB && idA !== idB) return true;
  const sA = extractKeySegment(kA, 's');
  const sB = extractKeySegment(kB, 's');
  if (sA && sB && sA !== sB) return true;
  const oA = extractKeySegment(kA, 'o');
  const oB = extractKeySegment(kB, 'o');
  if (oA && oB && oA !== oB) return true;
  const iA = extractKeySegment(kA, 'i');
  const iB = extractKeySegment(kB, 'i');
  if (iA !== '' && iB !== '' && iA !== iB) {
    const baseA = String(kA).replace(/\|i:[^|]*$/, '');
    const baseB = String(kB).replace(/\|i:[^|]*$/, '');
    if (baseA === baseB) return true;
  }
  return false;
}

function expectedActiveTraceIds() {
  if (state.combineSessionMode) {
    return state.turns.length > 0 ? getAllSessionTraceIds() : [];
  }
  if ((state.combineTurnMode || state.turnSelectionPinned) && state.selectedTurnId) {
    const turn = state.turns.find((t) => t.turnId === state.selectedTurnId);
    // If selected/pinned turn vanished or filtered empty, NEVER silently fall back to an unrelated single cached trace!
    return turn ? (turn.traces || []).map((tr) => tr.traceId).filter(Boolean) : [];
  }
  return state.selectedTraceId ? [state.selectedTraceId] : [];
}

function areExpectedTracesLoaded() {
  const expected = expectedActiveTraceIds();
  return expected.length > 0 && expected.every((id) => state.loadedTraces.has(id));
}

function syncExportButtons(isLoading = false) {
  const disabled = Boolean(isLoading || !areExpectedTracesLoaded());
  const mdBtn = document.getElementById('btn-export-md');
  const htmlBtn = document.getElementById('btn-export-html');
  if (mdBtn) mdBtn.disabled = disabled;
  if (htmlBtn) htmlBtn.disabled = disabled;
}

function sendMsg(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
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
function showToast(text) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

function getAllSessionTraceIds() {
  return state.turns.flatMap((t) => (t.traces || []).map((tr) => tr.traceId)).filter(Boolean);
}

function activeConversations() {
  if (state.combineSessionMode) {
    if (state.turns.length === 0) return [];
    return getAllSessionTraceIds()
      .map((id) => state.loadedTraces.get(id)?.conversation)
      .filter(Boolean);
  }
  if ((state.combineTurnMode || state.turnSelectionPinned) && state.selectedTurnId) {
    const turn = state.turns.find((t) => t.turnId === state.selectedTurnId);
    if (!turn) return [];
    return turn.traces
      .map((tr) => state.loadedTraces.get(tr.traceId)?.conversation)
      .filter(Boolean);
  }
  const single = state.loadedTraces.get(state.selectedTraceId)?.conversation;
  return single ? [single] : [];
}

function normMediaPath(p) {
  return String(p || '')
    .replace(/^\/home\/user\/workspace\//, '')
    .replace(/^\/+/, '')
    .trim();
}

function getAllActiveMedia() {
  const itemByKey = new Map();
  const list = [];
  const multiTurn = state.combineSessionMode && state.turns.length > 1;
  for (const conv of activeConversations()) {
    // Path + step proximity only narrows candidates; deduplicate ONLY when reliable identity (mediaId or hash) confirms a duplicate,
    // so overwriting a file at the same path or mutable URL between steps preserves all versions for Gallery comparison.
    const seenArtifactsByPath = new Map();
    const mutableBaseCounts = new Map();
    const traceScope = conv.traceId || '';
    const turnPrefix = multiTurn && conv.turnNum != null ? `[第${conv.turnNum}轮] ` : '';
    (conv.allMedia || []).forEach((m, idx) => {
      let occIdx = null;
      if (!m?._stableKey && !hasReliableMediaId(m) && !(m?.sha256 || m?.contentHash) && (safeHttpHref(m?.url) || m?.url)) {
        const base = getMutableMediaBaseKey(m, traceScope);
        occIdx = mutableBaseCounts.get(base) || 0;
        mutableBaseCounts.set(base, occIdx + 1);
      }
      const key = getMediaStableKey(m, idx, traceScope, occIdx);
      const existingByKey = itemByKey.get(key);
      if (existingByKey) {
        const nextDirect = safeHttpHref(m.url);
        if (nextDirect && !safeHttpHref(existingByKey.url) && getMediaDigest(existingByKey) === getMediaDigest(m)) {
          existingByKey.url = nextDirect;
        }
        return;
      }
      const normP = m.pathHint ? normMediaPath(m.pathHint) : '';
      const curStep = Number(m.stepIndex || 0);
      const curReliableId = hasReliableMediaId(m) ? m.mediaId : '';
      const curHash = m.sha256 || m.contentHash || '';
      if (m.source !== 'artifact_url' && normP) {
        const prevArts = seenArtifactsByPath.get(normP);
        const dupArt =
          prevArts &&
          (m.source === 'read_file' || m.tagKind === 'look' || m.source === 'visual_evidence' || m.source === 'generation_input')
            ? prevArts.find((prev) => {
                if (!(curStep >= prev.stepIndex && curStep <= prev.stepIndex + 1)) return false;
                const normCurHash = getMediaDigest(m);
                const normPrevHash = String(prev.sha256 || '').trim();
                // Conflicting OR mismatched (empty vs non-empty) digests NEVER deduplicate!
                if (normCurHash !== normPrevHash) return false;
                if (curReliableId && prev.reliableId && curReliableId !== prev.reliableId) return false;
                if (normCurHash && normCurHash === normPrevHash) return true;
                if (curReliableId && prev.reliableId && curReliableId === prev.reliableId) return true;
                return false;
              })
            : null;
        if (dupArt) {
          const nextDirect = safeHttpHref(m.url);
          if (nextDirect && dupArt.item && !safeHttpHref(dupArt.item.url) && getMediaDigest(dupArt.item) === getMediaDigest(m)) {
            dupArt.item.url = nextDirect;
          }
          return;
        }
      }
      const entry = {
        ...m,
        _stableKey: key,
        ...(turnPrefix ? { label: `${turnPrefix}${m.label || m.pathHint || m.mediaId || '图片'}` } : {}),
      };
      if (m.source === 'artifact_url' && normP) {
        if (!seenArtifactsByPath.has(normP)) seenArtifactsByPath.set(normP, []);
        seenArtifactsByPath.get(normP).push({ stepIndex: curStep, reliableId: curReliableId, sha256: curHash, item: entry });
      }
      itemByKey.set(key, entry);
      list.push(entry);
    });
  }
  return list;
}

function getMediaDigest(m) {
  return String(m?.sha256 || m?.contentHash || '').trim();
}

function getDirectMediaUrl(m) {
  if (!m) return '';
  const own = safeHttpHref(m.url);
  if (own) return own;
  const digest = getMediaDigest(m);
  if (hasReliableMediaId(m) && digest) {
    return state.mediaDirectUrlByVersion?.get(`${m.mediaId}|${digest}`) || '';
  }
  return '';
}

function domKeyMatchesVersionHash(keyStr, versionHash) {
  if (versionHash === undefined) return true;
  return extractKeyHash(keyStr || '') === String(versionHash || '');
}

function isResolvedMediaVersionCompatible(m, resolved) {
  if (!resolved) return true;
  if (resolved.versionHash === undefined) return true;
  return resolved.versionHash === getMediaDigest(m);
}

function getMediaUrl(m) {
  if (!m) return '';
  const direct = getDirectMediaUrl(m);
  if (direct) return direct;
  if (m.mediaId && state.mediaConflictingIds?.has(m.mediaId)) return '';
  const resolved = m.mediaId ? state.mediaMap[m.mediaId] : null;
  if (!resolved || !isResolvedMediaVersionCompatible(m, resolved)) return '';
  return safeHttpHref(resolved.url) || '';
}

function getMediaErrorState(m) {
  if (!m) return { error: '无效图片对象', canRetry: false };
  const direct = getDirectMediaUrl(m);
  if (m.url && !safeHttpHref(m.url) && !direct && !m.mediaId) {
    return { error: '非法图片协议地址', canRetry: false };
  }
  if (!direct && m.mediaId && state.mediaConflictingIds?.has(m.mediaId)) {
    return { error: '同一媒体 ID 存在多个内容版本，无法按 ID 唯一解析', canRetry: false };
  }
  const resolved = m.mediaId ? state.mediaMap[m.mediaId] : null;
  if (!direct && resolved?.error && isResolvedMediaVersionCompatible(m, resolved)) {
    return { error: resolved.error, canRetry: Boolean(m.mediaId) };
  }
  if (!m.mediaId && !direct) {
    return { error: '缺少有效图片地址', canRetry: false };
  }
  return { error: null, canRetry: false };
}

function collectMediaFromConversation(conv) {
  const list = [];
  const byKey = new Map();
  if (!conv) return list;
  for (const m of [...(conv.opening?.media || []), ...(conv.allMedia || [])]) {
    if (!m?.mediaId) continue;
    const k = `${m.mediaId}|${getMediaDigest(m)}`;
    const existing = byKey.get(k);
    if (existing) {
      const nextDirect = safeHttpHref(m.url);
      if (nextDirect && !safeHttpHref(existing.url)) {
        existing.url = nextDirect;
      }
      continue;
    }
    const copy = { ...m };
    byKey.set(k, copy);
    list.push(copy);
  }
  return list;
}

function collectVerifiedSessionMedia(primaryConv) {
  const list = collectMediaFromConversation(primaryConv);
  const byKey = new Map(list.map((m) => [`${m.mediaId}|${getMediaDigest(m)}`, m]));
  if (!state.sessionId || !Array.isArray(state.turns) || state.turns.length === 0) {
    return list;
  }
  const sessionTraceIds = getAllSessionTraceIds();
  const sessionTraceIdSet = new Set(sessionTraceIds);
  if (primaryConv?.traceId && !sessionTraceIdSet.has(primaryConv.traceId)) {
    return list;
  }
  for (const tid of sessionTraceIds) {
    if (tid === primaryConv?.traceId) continue;
    const entry = state.loadedTraces.get(tid);
    if (!entry?.conversation) continue;
    if (state.envId && entry.envId && entry.envId !== state.envId) continue;
    if (state.baseUrl && entry.baseUrl && entry.baseUrl !== state.baseUrl) continue;
    if (state.projectId && entry.project?.id && entry.project.id !== state.projectId) continue;
    if (isTraceDriftedFromSession(entry, state.sessionId, state.projectId)) continue;
    for (const m of [...(entry.conversation.opening?.media || []), ...(entry.conversation.allMedia || [])]) {
      if (!m?.mediaId) continue;
      const k = `${m.mediaId}|${getMediaDigest(m)}`;
      const existing = byKey.get(k);
      if (existing) {
        const nextDirect = safeHttpHref(m.url);
        if (nextDirect && !safeHttpHref(existing.url)) {
          existing.url = nextDirect;
        }
        continue;
      }
      const copy = { ...m };
      byKey.set(k, copy);
      list.push(copy);
    }
  }
  return list;
}

function findOpeningMediaForRef(ref, conv) {
  if (!ref) return null;
  // Match strictly within the current Trace first; only borrow across traces within the verified same-project Session.
  const ownHit = findMatchingMediaForRef(ref, collectMediaFromConversation(conv));
  if (ownHit) return ownHit;
  if (!state.sessionId || !Array.isArray(state.turns) || state.turns.length === 0) return null;
  const sessionPool = collectVerifiedSessionMedia(conv);
  return findMatchingMediaForRef(ref, sessionPool);
}

function collectOpeningDisplayMedia(conv) {
  const op = conv?.opening;
  if (!op) return [];
  const list = [];
  const itemByKey = new Map();
  const noHashItemByReliableId = new Map();
  const mutableBaseCounts = new Map();
  const traceScope = conv?.traceId || '';
  const push = (m, idx, { isFallback = false } = {}) => {
    if (!m) return;
    let occIdx = null;
    if (!m._stableKey && !hasReliableMediaId(m) && !(m.sha256 || m.contentHash) && (safeHttpHref(m.url) || m.url)) {
      const base = getMutableMediaBaseKey(m, traceScope);
      occIdx = mutableBaseCounts.get(base) || 0;
      mutableBaseCounts.set(base, occIdx + 1);
    }
    const key = getMediaStableKey(m, idx, traceScope, occIdx);
    if (!key) return;
    const existingByKey = itemByKey.get(key);
    if (existingByKey) {
      const nextDirect = safeHttpHref(m.url);
      if (nextDirect && !safeHttpHref(existingByKey.url) && getMediaDigest(existingByKey) === getMediaDigest(m)) {
        existingByKey.url = nextDirect;
      }
      return;
    }
    if (isFallback && hasReliableMediaId(m) && !(m.sha256 || m.contentHash)) {
      const existingNoHash = noHashItemByReliableId.get(m.mediaId);
      if (existingNoHash) {
        const nextDirect = safeHttpHref(m.url);
        if (nextDirect && !safeHttpHref(existingNoHash.url) && getMediaDigest(existingNoHash) === getMediaDigest(m)) {
          existingNoHash.url = nextDirect;
        }
        return;
      }
    }
    if (!hasReliableMediaId(m) && !safeHttpHref(m.url) && !m.mediaId) return;
    const entry = { ...m, _stableKey: key };
    itemByKey.set(key, entry);
    if (hasReliableMediaId(m) && !(m.sha256 || m.contentHash)) {
      noHashItemByReliableId.set(m.mediaId, entry);
    }
    list.push(entry);
  };
  (op.media || []).forEach((m, idx) => push(m, idx));
  // Cross-trace fallback: if Pass 2 / Retry didn't re-read an uploaded image, borrow from loaded session traces
  (op.uploadedImages || []).forEach((im, imIdx) => {
    const matched = findOpeningMediaForRef(im, conv);
    if (matched) {
      push(
        {
          ...matched,
          stepIndex: 0,
          tag: '输入原图',
          tagKind: 'input',
          label: `[输入原图] 图${im.index}: ${im.name}`,
        },
        imIdx,
        { isFallback: true },
      );
    }
  });
  (op.attachedFiles || []).forEach((f, fIdx) => {
    if (!f?.isImage) return;
    const matched = findOpeningMediaForRef(f, conv);
    if (matched) {
      push(
        {
          ...matched,
          stepIndex: 0,
          tag: '输入原图',
          tagKind: 'input',
          label: `[输入原图] ${f.name}`,
        },
        fIdx,
        { isFallback: true },
      );
    }
  });
  return list;
}

function bindCopyButton(btn) {
  if (!btn || btn.dataset.copyBound === '1') return;
  btn.dataset.copyBound = '1';
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(btn.dataset.copyText || '');
      showToast('已复制到剪贴板');
    } catch {
      showToast('复制失败');
    }
  });
}

function bindLightboxTrigger(el) {
  if (!el || el.dataset.lbBound === '1') return;
  el.dataset.lbBound = '1';
  if (el.tagName !== 'BUTTON' && el.tagName !== 'A') {
    if (!el.hasAttribute('tabindex')) el.tabIndex = 0;
    if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
    el.addEventListener('keydown', (e) => {
      if (e.target !== el) return;
      if (e.key === 'Enter' || e.key === ' ') {
        if (!el.dataset.lightboxUrl) return;
        e.preventDefault();
        e.stopPropagation();
        const group = el.dataset.lightboxGroup || 'all';
        const pos = el.dataset.lightboxPos != null ? Number(el.dataset.lightboxPos) : -1;
        const mediaId = el.dataset.lightboxMediaId || el.dataset.mediaId || '';
        const key = el.dataset.lightboxKey || '';
        openLightbox(el.dataset.lightboxUrl, el.dataset.lightboxCap, { group, pos, mediaId, key, triggerEl: el });
      }
    });
  }
  el.addEventListener('click', (e) => {
    if (e.target.closest('button[data-copy-text], a, [data-img-retry]')) return;
    if (!el.dataset.lightboxUrl) return;
    e.stopPropagation();
    const group = el.dataset.lightboxGroup || 'all';
    const pos = el.dataset.lightboxPos != null ? Number(el.dataset.lightboxPos) : -1;
    const mediaId = el.dataset.lightboxMediaId || el.dataset.mediaId || '';
    const key = el.dataset.lightboxKey || '';
    openLightbox(el.dataset.lightboxUrl, el.dataset.lightboxCap, { group, pos, mediaId, key, triggerEl: el });
  });
}

function bindRetryMediaTrigger(el) {
  if (!el || el.dataset.retryBound === '1') return;
  el.dataset.retryBound = '1';
  el.addEventListener('click', async (e) => {
    const mediaId = el.dataset.retryMedia;
    if (!mediaId) return;
    e.stopPropagation();
    cancelContainerRetryHandle(el);
    delete el.dataset.imgRetryAttempt;
    delete state.mediaMap[mediaId];
    el.removeAttribute('data-retry-media');
    const ph = el.querySelector('.media-placeholder');
    if (ph) {
      ph.textContent = '🖼 重新加载中…';
    } else if (el.hasAttribute('data-media-pill')) {
      el.textContent = `${el.dataset.pillLabel || '图片'} ⏳`;
    }
    await resolveMediaForActive([mediaId], { forceRefresh: true });
  });
}

function replaceMediaContainerImg(imgEl, container, nextUrl, retryAttempt = 0) {
  if (!container || !container.isConnected || !nextUrl) return null;
  cancelContainerRetryHandle(container);
  container.querySelector('.media-img-retry-box')?.remove();
  container.querySelector('.media-img-err-box')?.remove();
  const freshImg = document.createElement('img');
  freshImg.alt = imgEl?.alt || container.dataset.mediaCap || container.dataset.lightboxCap || '';
  freshImg.loading = imgEl?.loading || (container.classList.contains('media-thumb') ? 'lazy' : 'eager');
  freshImg.decoding = 'async';
  const mediaId = imgEl?.dataset?.mediaId || container.dataset.mediaId || '';
  if (mediaId) freshImg.dataset.mediaId = mediaId;
  if (imgEl?.dataset?.lightboxUrl || container.classList.contains('compare-pane')) {
    freshImg.dataset.lightboxUrl = nextUrl;
  }
  if (imgEl?.dataset?.lightboxCap) freshImg.dataset.lightboxCap = imgEl.dataset.lightboxCap;
  if (imgEl?.dataset?.lightboxGroup) freshImg.dataset.lightboxGroup = imgEl.dataset.lightboxGroup;
  if (imgEl?.dataset?.lightboxPos != null) freshImg.dataset.lightboxPos = imgEl.dataset.lightboxPos;
  if (imgEl?.dataset?.lightboxKey) freshImg.dataset.lightboxKey = imgEl.dataset.lightboxKey;
  if (imgEl?.dataset?.lightboxMediaId || (container.classList.contains('compare-pane') && mediaId)) {
    freshImg.dataset.lightboxMediaId = imgEl?.dataset?.lightboxMediaId || mediaId;
  }
  if (retryAttempt > 0) {
    freshImg.dataset.imgRetryAttempt = String(retryAttempt);
    container.dataset.imgRetryAttempt = String(retryAttempt);
  } else {
    delete freshImg.dataset.imgRetryAttempt;
    delete container.dataset.imgRetryAttempt;
  }
  if (container.classList.contains('media-thumb')) {
    container.dataset.lightboxUrl = nextUrl;
  }
  attachImgErrorFallback(freshImg);
  if (container.classList.contains('media-thumb')) {
    bindLightboxTrigger(container);
  } else if (freshImg.dataset.lightboxUrl) {
    bindLightboxTrigger(freshImg);
  }
  if (imgEl && imgEl.parentNode === container) {
    imgEl.replaceWith(freshImg);
  } else {
    const existingImg = container.querySelector('img');
    if (existingImg) existingImg.replaceWith(freshImg);
    else container.insertBefore(freshImg, container.querySelector('.media-thumb-cap, .compare-pane-cap') || null);
  }
  freshImg.src = nextUrl;
  return freshImg;
}

function renderFinalImgErrorBox(imgEl, container, { mediaId = '', src = '', safeSrc = '', message = '图片加载失败' } = {}) {
  if (!container || !container.isConnected) return;
  cancelContainerRetryHandle(container);
  container.querySelector('.media-img-retry-box')?.remove();
  container.querySelector('.media-img-err-box')?.remove();
  if (imgEl) imgEl.style.display = 'none';
  if (container.classList.contains('media-thumb')) {
    delete container.dataset.lightboxUrl;
  }
  const errBox = document.createElement('div');
  errBox.className = 'media-placeholder media-img-err-box';
  errBox.innerHTML = `
    <div>❌ ${escapeHtml(message || '图片加载失败')}</div>
    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
      <button type="button" class="mini-link" data-img-retry="1">↻ 重试</button>
      ${safeSrc ? `<a class="mini-link" href="${escapeHtml(safeSrc)}" target="_blank" rel="noopener">↗ 原图</a>` : ''}
    </div>`;
  errBox.querySelector('[data-img-retry]')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    delete container.dataset.imgRetryAttempt;
    if (mediaId) {
      errBox.textContent = '🖼 重新获取签名地址…';
      delete state.mediaMap[mediaId];
      if (container.classList.contains('media-thumb')) {
        container.dataset.mediaSlot = mediaId;
        container.dataset.mediaId = mediaId;
        container.dataset.mediaCap = imgEl?.alt || container.dataset.lightboxCap || mediaId;
        if (imgEl?.dataset?.lightboxKey || container.dataset.lightboxKey) {
          container.dataset.mediaKey = imgEl?.dataset?.lightboxKey || container.dataset.lightboxKey;
        }
      } else if (container.classList.contains('compare-pane')) {
        container.dataset.compareSlot = mediaId;
        container.dataset.mediaId = mediaId;
        container.dataset.compareCap = imgEl?.dataset?.lightboxCap || mediaId;
        container.dataset.comparePos = imgEl?.dataset?.lightboxPos || '0';
        if (imgEl?.dataset?.lightboxKey) {
          container.dataset.compareKey = imgEl.dataset.lightboxKey;
        }
      }
      imgEl?.remove();
      await resolveMediaForActive([mediaId], { forceRefresh: true });
    } else if (src) {
      replaceMediaContainerImg(imgEl, container, src, 0);
    }
  });
  if (imgEl && imgEl.parentNode === container) {
    imgEl.insertAdjacentElement('afterend', errBox);
  } else {
    container.insertBefore(errBox, container.querySelector('.media-thumb-cap, .compare-pane-cap') || null);
  }
}

function attachImgErrorFallback(imgEl) {
  if (!imgEl || imgEl.dataset.errBound === '1') return;
  imgEl.dataset.errBound = '1';

  imgEl.addEventListener('load', () => {
    const container = imgEl.closest('.media-thumb, .compare-pane');
    if (!container) return;
    cancelContainerRetryHandle(container);
    delete container.dataset.imgRetryAttempt;
    delete imgEl.dataset.imgRetryAttempt;
    container.querySelector('.media-img-retry-box')?.remove();
    container.querySelector('.media-img-err-box')?.remove();
    imgEl.style.display = '';
    const loadedSrc = safeHttpHref(imgEl.getAttribute('src') || '');
    if (loadedSrc && container.classList.contains('media-thumb')) {
      container.dataset.lightboxUrl = loadedSrc;
    }
  });

  const handleImgFailure = () => {
    if (imgEl.dataset.errHandled === '1') return;
    const container = imgEl.closest('.media-thumb, .compare-pane');
    if (!container || !container.isConnected) return;
    if (container.querySelector('img') !== imgEl) return;
    imgEl.dataset.errHandled = '1';

    const src = imgEl.getAttribute('src') || '';
    const safeSrc = safeHttpHref(src);
    const mediaId = imgEl.dataset.mediaId || container.dataset.mediaId || '';
    const prevAttempt = Math.max(
      Number(container.dataset.imgRetryAttempt || 0),
      Number(imgEl.dataset.imgRetryAttempt || 0),
    );
    const maxAuto = IMG_AUTO_RETRY_DELAYS_MS.length;

    if (prevAttempt < maxAuto && (mediaId || safeSrc)) {
      const nextAttempt = prevAttempt + 1;
      const myTargetGen = state.targetGen;
      container.dataset.imgRetryAttempt = String(nextAttempt);
      cancelContainerRetryHandle(container);
      container.querySelector('.media-img-retry-box')?.remove();
      container.querySelector('.media-img-err-box')?.remove();
      imgEl.style.display = 'none';
      if (container.classList.contains('media-thumb')) {
        delete container.dataset.lightboxUrl;
      }

      const retryBox = document.createElement('div');
      retryBox.className = 'media-placeholder media-img-retry-box';
      retryBox.innerHTML = `
        <div class="media-retry-title">⏳ 图片加载重试中 (${nextAttempt}/${maxAuto})…</div>
        <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
          <button type="button" class="mini-link" data-img-retry-now="1">↻ 立即重试</button>
          ${safeSrc ? `<a class="mini-link" href="${escapeHtml(safeSrc)}" target="_blank" rel="noopener">↗ 原图</a>` : ''}
        </div>`;
      imgEl.insertAdjacentElement('afterend', retryBox);

      const delayMs = computeRetryDelayMs(prevAttempt, IMG_AUTO_RETRY_DELAYS_MS);
      const handle = imgRetryQueue.enqueue({
        delayMs,
        isAlive: () => myTargetGen === state.targetGen && container.isConnected && retryBox.isConnected,
        task: async () => {
          if (myTargetGen !== state.targetGen || !container.isConnected || !retryBox.isConnected) return;
          if (mediaId) {
            await resolveMediaForActive([mediaId], { forceRefresh: true });
            if (myTargetGen !== state.targetGen || !container.isConnected) return;
            // If patchMediaInDom already replaced imgEl with a fresh <img> or errBox, nothing left to do
            if (!retryBox.isConnected) return;
            const latest = state.mediaMap[mediaId];
            if (latest?.url) {
              replaceMediaContainerImg(imgEl, container, latest.url, nextAttempt);
            } else {
              renderFinalImgErrorBox(imgEl, container, {
                mediaId,
                src,
                safeSrc,
                message: latest?.error || '图片加载失败',
              });
            }
          } else if (safeSrc) {
            replaceMediaContainerImg(imgEl, container, safeSrc, nextAttempt);
          }
        },
      });
      imgContainerRetryHandles.set(container, handle);
      retryBox.querySelector('[data-img-retry-now]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        handle.runNow();
      });
      return;
    }

    renderFinalImgErrorBox(imgEl, container, { mediaId, src, safeSrc, message: '图片加载失败' });
  };

  imgEl.addEventListener('error', handleImgFailure);
  if (imgEl.complete && imgEl.naturalWidth === 0 && safeHttpHref(imgEl.getAttribute('src') || '')) {
    queueMicrotask(() => {
      if (imgEl.isConnected && imgEl.complete && imgEl.naturalWidth === 0 && !imgEl.dataset.errHandled) {
        handleImgFailure();
      }
    });
  }
}

function renderMediaMetaBadgeIntoContainer(container, url, digest = '') {
  if (!container || !url) return;
  const html = renderMediaMetaBadge(url, digest);
  if (!html) return;
  const existing = container.querySelector('.media-meta-row');
  const tmp = document.createElement('div');
  tmp.innerHTML = html.trim();
  const nextRow = tmp.firstElementChild;
  if (!nextRow) return;
  nextRow.querySelectorAll('[data-copy-text]').forEach(bindCopyButton);
  if (existing) existing.replaceWith(nextRow);
  else container.appendChild(nextRow);
}

function patchMediaMetaInDom(resolvedMetaMap) {
  if (!resolvedMetaMap || Object.keys(resolvedMetaMap).length === 0) return;
  const stage = document.getElementById('stage');
  if (!stage) return;
  const stripQuery = state.mediaMetaConfig?.stripQueryParams !== false;

  stage.querySelectorAll('.media-thumb[data-lightbox-url]').forEach((el) => {
    const url = el.dataset.lightboxUrl;
    const clean = cleanMediaMetaUrl(url, stripQuery);
    const digest = extractKeyHash(el.dataset.lightboxKey || el.dataset.mediaKey || '');
    const metaKey = makeMediaMetaCacheKey(clean, digest);
    if (metaKey && resolvedMetaMap[metaKey]?.hasData) {
      renderMediaMetaBadgeIntoContainer(el, url, digest);
    }
  });
  stage.querySelectorAll('.compare-pane').forEach((pane) => {
    const img = pane.querySelector('img[data-lightbox-url]');
    if (!img) return;
    const url = img.dataset.lightboxUrl;
    const clean = cleanMediaMetaUrl(url, stripQuery);
    const digest = extractKeyHash(img.dataset.lightboxKey || pane.dataset.compareKey || '');
    const metaKey = makeMediaMetaCacheKey(clean, digest);
    if (metaKey && resolvedMetaMap[metaKey]?.hasData) {
      renderMediaMetaBadgeIntoContainer(pane, url, digest);
    }
  });
  stage.querySelectorAll('.compare-slider-footer-side[data-slider-meta-url]').forEach((sideEl) => {
    const url = sideEl.dataset.sliderMetaUrl;
    if (!url) return;
    const clean = cleanMediaMetaUrl(url, stripQuery);
    const digest = extractKeyHash(sideEl.dataset.sliderMetaKey || '');
    const metaKey = makeMediaMetaCacheKey(clean, digest);
    if (metaKey && resolvedMetaMap[metaKey]?.hasData) {
      renderMediaMetaBadgeIntoContainer(sideEl, url, digest);
    }
  });
}

function patchMediaInDom(resolvedMap) {
  if (!resolvedMap || Object.keys(resolvedMap).length === 0) return;
  const stage = document.getElementById('stage');
  if (!stage) return;

  // 1. Patch unresolved .media-thumb placeholders in-place (Conversation + Gallery), verifying version digest!
  stage.querySelectorAll('.media-thumb[data-media-slot]').forEach((el) => {
    const mid = el.dataset.mediaSlot;
    if (!mid || !(mid in resolvedMap)) return;
    const res = resolvedMap[mid];
    if (!domKeyMatchesVersionHash(el.dataset.mediaKey || el.dataset.lightboxKey || '', res?.versionHash)) return;
    const cap = el.dataset.mediaCap || el.dataset.lightboxCap || mid;
    const ph = el.querySelector('.media-placeholder');
    if (res?.url) {
      el.removeAttribute('data-media-slot');
      el.removeAttribute('data-retry-media');
      el.removeAttribute('title');
      el.dataset.mediaId = mid;
      el.dataset.lightboxUrl = res.url;
      el.dataset.lightboxCap = cap;
      el.dataset.lightboxMediaId = mid;
      if (el.dataset.mediaKey) el.dataset.lightboxKey = el.dataset.mediaKey;
      const img = document.createElement('img');
      img.alt = cap;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.dataset.mediaId = mid;
      if (el.dataset.imgRetryAttempt) img.dataset.imgRetryAttempt = el.dataset.imgRetryAttempt;
      attachImgErrorFallback(img);
      if (ph) ph.replaceWith(img);
      else el.insertBefore(img, el.querySelector('.media-thumb-cap') || null);
      img.src = res.url;
      bindLightboxTrigger(el);
      renderMediaMetaBadgeIntoContainer(el, res.url, extractKeyHash(el.dataset.lightboxKey || el.dataset.mediaKey || ''));
    } else if (res?.error) {
      el.dataset.retryMedia = mid;
      el.title = '点击重新加载图片';
      if (ph) {
        ph.innerHTML = `❌ ${escapeHtml(res.error)}<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>`;
      }
      bindRetryMediaTrigger(el);
    }
  });

  // 2. Patch unresolved .compare-pane placeholders in-place (Gallery Compare), verifying version digest!
  stage.querySelectorAll('.compare-pane[data-compare-slot]').forEach((pane) => {
    const mid = pane.dataset.compareSlot;
    if (!mid || !(mid in resolvedMap)) return;
    const res = resolvedMap[mid];
    if (!domKeyMatchesVersionHash(pane.dataset.compareKey || '', res?.versionHash)) return;
    const cap = pane.dataset.compareCap || mid;
    const pos = pane.dataset.comparePos || '0';
    const ph = pane.querySelector('.media-placeholder');
    if (res?.url) {
      pane.removeAttribute('data-compare-slot');
      pane.removeAttribute('data-retry-media');
      pane.removeAttribute('title');
      pane.dataset.mediaId = mid;
      const img = document.createElement('img');
      img.decoding = 'async';
      img.dataset.lightboxUrl = res.url;
      img.dataset.lightboxCap = cap;
      img.dataset.lightboxGroup = 'compare';
      img.dataset.lightboxPos = pos;
      img.dataset.lightboxMediaId = mid;
      if (pane.dataset.compareKey) img.dataset.lightboxKey = pane.dataset.compareKey;
      img.dataset.mediaId = mid;
      if (pane.dataset.imgRetryAttempt) img.dataset.imgRetryAttempt = pane.dataset.imgRetryAttempt;
      attachImgErrorFallback(img);
      bindLightboxTrigger(img);
      if (ph) ph.replaceWith(img);
      else pane.insertBefore(img, pane.firstChild);
      img.src = res.url;
      renderMediaMetaBadgeIntoContainer(pane, res.url, extractKeyHash(pane.dataset.compareKey || ''));
    } else if (res?.error) {
      pane.dataset.retryMedia = mid;
      pane.title = '点击重新加载图片';
      if (ph) {
        ph.innerHTML = `❌ ${escapeHtml(res.error)}<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>`;
      }
      bindRetryMediaTrigger(pane);
    }
  });

  // 3. Patch opening input image pills in-place, verifying version digest!
  stage.querySelectorAll('[data-media-pill]').forEach((pillEl) => {
    const mid = pillEl.dataset.mediaPill;
    if (!mid || !(mid in resolvedMap)) return;
    const res = resolvedMap[mid];
    if (!domKeyMatchesVersionHash(pillEl.dataset.pillKey || pillEl.dataset.lightboxKey || '', res?.versionHash)) return;
    const label = pillEl.dataset.pillLabel || mid;
    const tone = pillEl.dataset.pillTone || 'teal';
    const cap = pillEl.dataset.pillCap || label;
    const pathTip = pillEl.dataset.pillPath || '';
    if (res?.url) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pill pill-${tone} pill-clickable`;
      btn.dataset.lightboxUrl = res.url;
      btn.dataset.lightboxCap = cap;
      btn.dataset.lightboxMediaId = mid;
      if (pillEl.dataset.pillKey) btn.dataset.lightboxKey = pillEl.dataset.pillKey;
      btn.dataset.mediaId = mid;
      btn.title = `点击放大查看输入原图${pathTip ? ` · ${pathTip}` : ''}`;
      btn.textContent = `${label} 🔍`;
      bindLightboxTrigger(btn);
      pillEl.replaceWith(btn);
    } else if (res?.error) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill pill-red pill-clickable';
      btn.dataset.retryMedia = mid;
      btn.dataset.mediaPill = mid;
      btn.dataset.pillLabel = label;
      btn.dataset.pillTone = tone;
      btn.dataset.pillCap = cap;
      if (pillEl.dataset.pillKey) btn.dataset.pillKey = pillEl.dataset.pillKey;
      btn.dataset.pillPath = pathTip;
      btn.title = `${res.error} — 点击重试加载${pathTip ? ` · ${pathTip}` : ''}`;
      btn.textContent = `${label} ↻`;
      bindRetryMediaTrigger(btn);
      pillEl.replaceWith(btn);
    }
  });

  // 4. Renew already-rendered copies sharing a renewed mediaId (thumbs, compare panes, opening pills), verifying version digest!
  stage.querySelectorAll('.media-thumb[data-media-id]:not([data-media-slot])').forEach((el) => {
    const mid = el.dataset.mediaId;
    const res = mid ? resolvedMap[mid] : null;
    if (!res) return;
    if (!domKeyMatchesVersionHash(el.dataset.lightboxKey || el.dataset.mediaKey || '', res.versionHash)) return;
    const img = el.querySelector('img');
    if (res.url) {
      el.dataset.lightboxUrl = res.url;
      el.dataset.lightboxMediaId = mid;
      const needsFreshImg = Boolean(
        !img ||
        img.getAttribute('src') !== res.url ||
        img.style.display === 'none' ||
        el.querySelector('.media-img-retry-box, .media-img-err-box') ||
        (img.complete && img.naturalWidth === 0),
      );
      if (needsFreshImg) {
        replaceMediaContainerImg(img, el, res.url, Number(el.dataset.imgRetryAttempt || 0));
      } else {
        bindLightboxTrigger(el);
      }
      renderMediaMetaBadgeIntoContainer(el, res.url, extractKeyHash(el.dataset.lightboxKey || el.dataset.mediaKey || ''));
    } else if (res.error && el.querySelector('.media-img-retry-box')) {
      renderFinalImgErrorBox(img, el, {
        mediaId: mid,
        src: img?.getAttribute('src') || '',
        safeSrc: safeHttpHref(img?.getAttribute('src') || ''),
        message: res.error,
      });
    }
  });
  stage.querySelectorAll('.compare-pane[data-media-id]:not([data-compare-slot])').forEach((pane) => {
    const mid = pane.dataset.mediaId;
    const res = mid ? resolvedMap[mid] : null;
    if (!res) return;
    const img = pane.querySelector('img');
    const domKey = img?.dataset?.lightboxKey || pane.dataset.compareKey || '';
    if (!domKeyMatchesVersionHash(domKey, res.versionHash)) return;
    if (res.url) {
      const needsFreshImg = Boolean(
        !img ||
        img.getAttribute('src') !== res.url ||
        img.style.display === 'none' ||
        pane.querySelector('.media-img-retry-box, .media-img-err-box') ||
        (img.complete && img.naturalWidth === 0),
      );
      if (needsFreshImg) {
        replaceMediaContainerImg(img, pane, res.url, Number(pane.dataset.imgRetryAttempt || 0));
      } else if (img) {
        img.dataset.lightboxUrl = res.url;
        img.dataset.lightboxMediaId = mid;
        bindLightboxTrigger(img);
      }
      renderMediaMetaBadgeIntoContainer(pane, res.url, extractKeyHash(domKey));
    } else if (res.error && pane.querySelector('.media-img-retry-box')) {
      renderFinalImgErrorBox(img, pane, {
        mediaId: mid,
        src: img?.getAttribute('src') || '',
        safeSrc: safeHttpHref(img?.getAttribute('src') || ''),
        message: res.error,
      });
    }
  });
  stage.querySelectorAll('button[data-lightbox-url][data-media-id]').forEach((btn) => {
    const mid = btn.dataset.mediaId;
    const res = mid ? resolvedMap[mid] : null;
    if (res?.url && domKeyMatchesVersionHash(btn.dataset.lightboxKey || btn.dataset.pillKey || '', res.versionHash)) {
      btn.dataset.lightboxUrl = res.url;
      btn.dataset.lightboxMediaId = mid;
    }
  });

  // 5. Keep inline Gallery Compare Slider synced in-place (preserves drag position without flicker)
  if (state.activeView === 'gallery' && state.compareViewMode === 'slider' && inlineCompareSliderCtrl) {
    syncInlineCompareSlider();
  }

  // 6. Keep open Lightbox synced (rebuild both allItems & compareItems and preserve current slide / slider mode)
  const lb = document.getElementById('lightbox');
  if (lb && !lb.hidden) {
    syncOpenLightboxItems(resolvedMap);
  }
}

function collectActiveSignedMediaItems() {
  const items = [];
  const walkSteps = (c) => {
    if (!c) return;
    for (const st of c.steps || []) {
      for (const m of st.generation?.newMedia || []) {
        if (m) items.push(m);
      }
      for (const tool of st.tools || []) {
        for (const m of tool.media || []) {
          if (m) items.push(m);
        }
        if (tool.subagentConversation) {
          walkSteps(tool.subagentConversation);
        }
      }
    }
  };
  for (const conv of activeConversations()) {
    const op = conv.opening;
    for (const m of [...collectOpeningDisplayMedia(conv), ...(conv.allMedia || [])]) {
      if (m) items.push(m);
    }
    for (const im of op?.uploadedImages || []) {
      const matched = findOpeningMediaForRef(im, conv);
      if (matched || im) items.push(matched || im);
    }
    for (const f of op?.attachedFiles || []) {
      if (!f?.isImage) continue;
      const matched = findOpeningMediaForRef(f, conv);
      if (matched || f) items.push(matched || f);
    }
    walkSteps(conv);
  }
  return items;
}

function syncMediaVersionsForActive() {
  const digestsById = new Map();
  const directByVersion = new Map();
  // Collect digests across ALL active media entries (INCLUDING direct-URL entries!) so a mixed snapshot
  // containing `(M, h1, directUrl)` + `(M, h2, no directUrl)` marks M conflicting instead of mis-signing h2 with h1's URL!
  for (const m of collectActiveSignedMediaItems()) {
    if (!m?.mediaId) continue;
    const digest = getMediaDigest(m);
    let set = digestsById.get(m.mediaId);
    if (!set) {
      set = new Set();
      digestsById.set(m.mediaId, set);
    }
    set.add(digest);
    const safeUrl = safeHttpHref(m.url);
    if (safeUrl && hasReliableMediaId(m) && digest) {
      const vk = `${m.mediaId}|${digest}`;
      if (!directByVersion.has(vk)) directByVersion.set(vk, safeUrl);
    }
  }
  state.mediaDirectUrlByVersion = directByVersion;
  const nextConflicting = new Set();
  for (const [mid, digestSet] of digestsById.entries()) {
    if (digestSet.size > 1) {
      // Backend RESOLVE_MEDIA signs only by bare mediaId; when the SAME active snapshot contains 2+
      // conflicting content digests for the same ID, mark it unresolvable instead of painting one version onto both!
      nextConflicting.add(mid);
      delete state.mediaMap[mid];
      state.mediaReqSeqById.set(mid, (state.mediaReqSeqById.get(mid) || 0) + 1);
      state.mediaInFlightById.delete(mid);
      state.mediaVersionById.delete(mid);
      continue;
    }
    const [digest] = digestSet;
    const prevKnown = state.mediaVersionById.get(mid);
    const cached = state.mediaMap[mid];
    const digestChanged = prevKnown !== undefined && prevKnown !== digest;
    const cacheMismatch = Boolean(cached && cached.versionHash !== undefined && cached.versionHash !== digest);
    if (digestChanged || cacheMismatch) {
      delete state.mediaMap[mid];
      state.mediaReqSeqById.set(mid, (state.mediaReqSeqById.get(mid) || 0) + 1);
      state.mediaInFlightById.delete(mid);
    }
    state.mediaVersionById.set(mid, digest);
  }
  state.mediaConflictingIds = nextConflicting;
}

async function resolveMediaForActive(explicitIds = null, { forceRefresh = false } = {}) {
  const reqTargetGen = state.targetGen;
  const reqEnvId = state.envId;
  const reqBaseUrl = state.baseUrl;
  const reqProjectId = state.projectId;
  const reqConfigVersion = state.activeConfigVersion;
  const reqProjectSlotIdx = state.activeProjectSlotIdx;
  const isExplicitRetry = Array.isArray(explicitIds) && explicitIds.length > 0;
  const shouldForceRefresh = Boolean(forceRefresh || isExplicitRetry);
  syncMediaVersionsForActive();
  const missingSet = new Set();
  if (isExplicitRetry) {
    for (const id of explicitIds) {
      if (id && !state.mediaConflictingIds.has(id)) {
        delete state.mediaMap[id];
        missingSet.add(id);
      }
    }
  } else {
    // Prioritize opening user-input images & pills first, plus allMedia, tool.media, and generation.newMedia;
    // skip conflicting multi-digest IDs, IDs already in-flight, OR IDs already in manual-retry error state for the SAME digest!
    const shouldQueue = (m) => {
      const mid = m?.mediaId;
      if (!mid || getDirectMediaUrl(m) || state.mediaConflictingIds.has(mid)) return false;
      const cached = state.mediaMap[mid];
      const versionOk = isResolvedMediaVersionCompatible(m, cached);
      if (versionOk && (safeHttpHref(cached?.url) || cached?.error)) return false;
      if (state.mediaInFlightById.has(mid)) return false;
      return true;
    };
    for (const m of collectActiveSignedMediaItems()) {
      if (shouldQueue(m)) {
        missingSet.add(m.mediaId);
      }
    }
  }
  const missing = Array.from(missingSet);
  if (missing.length === 0 || !reqProjectId) return;

  // Pre-register per-mediaId generation seq, content digest & generation-tagged in-flight tokens BEFORE awaiting any chunk,
  // so stale Side Panel requests OR older media-digest responses can NEVER overwrite a newer target or newer digest!
  const batchSeqById = new Map();
  const batchTokenById = new Map();
  const batchVersionById = new Map();
  for (const id of missing) {
    const nextSeq = (state.mediaReqSeqById.get(id) || 0) + 1;
    const token = `${reqTargetGen}:${nextSeq}`;
    state.mediaReqSeqById.set(id, nextSeq);
    state.mediaInFlightById.set(id, token);
    batchSeqById.set(id, nextSeq);
    batchTokenById.set(id, token);
    batchVersionById.set(id, state.mediaVersionById.get(id) ?? '');
  }

  // Chunk into batches of 8 so long traces show images progressively instead of blocking until all finish
  const chunkSize = 8;
  try {
    for (let i = 0; i < missing.length; i += chunkSize) {
      if (reqTargetGen !== state.targetGen) return;
      const rawChunk = missing.slice(i, i + chunkSize);
      const chunk = rawChunk.filter((id) => {
        if (state.mediaReqSeqById.get(id) !== batchSeqById.get(id)) return false;
        if ((state.mediaVersionById.get(id) ?? '') !== batchVersionById.get(id)) return false;
        const cached = state.mediaMap[id];
        if (!isExplicitRetry && safeHttpHref(cached?.url) && cached?.versionHash === batchVersionById.get(id)) return false;
        return true;
      });
      if (chunk.length === 0) continue;
      try {
        const res = await sendMsg({
          type: 'RESOLVE_MEDIA',
          envId: reqEnvId || undefined,
          baseUrl: reqBaseUrl,
          projectId: reqProjectId,
          ...(reqProjectSlotIdx != null ? { projectSlotIdx: reqProjectSlotIdx } : {}),
          ...(reqConfigVersion != null ? { configVersion: reqConfigVersion } : {}),
          ...(shouldForceRefresh ? { forceRefresh: true } : {}),
          mediaIds: chunk,
        });
        if (reqTargetGen !== state.targetGen) return;
        const chunkMap = {};
        for (const id of chunk) {
          if (state.mediaReqSeqById.get(id) !== batchSeqById.get(id)) continue;
          const verHash = batchVersionById.get(id) ?? '';
          if ((state.mediaVersionById.get(id) ?? '') !== verHash) continue;
          const rawEntry = res?.[id];
          const safeUrl = safeHttpHref(rawEntry?.url);
          if (safeUrl) {
            chunkMap[id] = { ...rawEntry, mediaId: id, url: safeUrl, error: null, versionHash: verHash };
          } else if (rawEntry?.url) {
            chunkMap[id] = { mediaId: id, url: '', error: '媒体返回非法协议地址', versionHash: verHash };
          } else {
            chunkMap[id] = { mediaId: id, url: '', error: rawEntry?.error || '未返回媒体地址', versionHash: verHash };
          }
        }
        if (Object.keys(chunkMap).length === 0) continue;
        Object.assign(state.mediaMap, chunkMap);
        patchMediaInDom(chunkMap);
        if (Object.values(chunkMap).some((v) => v?.url)) {
          void resolveMediaMetaForActive();
        }
      } catch (err) {
        if (reqTargetGen !== state.targetGen) return;
        const errMsg = err?.message || '媒体请求失败';
        const errMap = {};
        for (const id of chunk) {
          if (state.mediaReqSeqById.get(id) !== batchSeqById.get(id)) continue;
          const verHash = batchVersionById.get(id) ?? '';
          if ((state.mediaVersionById.get(id) ?? '') !== verHash) continue;
          errMap[id] = { mediaId: id, url: '', error: errMsg, versionHash: verHash };
        }
        if (Object.keys(errMap).length === 0) continue;
        Object.assign(state.mediaMap, errMap);
        patchMediaInDom(errMap);
      } finally {
        if (reqTargetGen === state.targetGen) {
          for (const id of rawChunk) {
            if (state.mediaInFlightById.get(id) === batchTokenById.get(id)) {
              state.mediaInFlightById.delete(id);
            }
          }
        }
      }
    }
  } finally {
    if (reqTargetGen === state.targetGen) {
      for (const [id, myToken] of batchTokenById.entries()) {
        if (state.mediaInFlightById.get(id) === myToken) {
          state.mediaInFlightById.delete(id);
        }
      }
    }
  }
}

function makeMediaMetaCacheKey(cleanUrl, digest = '') {
  if (!cleanUrl) return '';
  const d = String(digest || '').trim();
  return d ? `${cleanUrl}|h:${d}` : cleanUrl;
}

function getMediaMetaForUrl(url, digest = '') {
  if (!url || !isMediaMetaEnabled(state.mediaMetaConfig)) return null;
  const clean = cleanMediaMetaUrl(url, state.mediaMetaConfig.stripQueryParams !== false);
  if (!clean) return null;
  const metaKey = makeMediaMetaCacheKey(clean, digest);
  const meta = state.mediaMetaMap[metaKey];
  return meta && meta.hasData ? meta : null;
}

function buildMediaMetaTooltip(meta) {
  if (!meta?.hasData) return '';
  const parts = [];
  if (meta.workflowName) parts.push(`工作流: ${meta.workflowName}`);
  if (meta.sceneName) parts.push(`场景: ${meta.sceneName}`);
  if (meta.checkpoint) parts.push(`底模: ${meta.checkpoint}`);
  if (meta.taskId) parts.push(`Task ID: ${meta.taskId}`);
  if (meta.urlMismatch) parts.push('注: 仅展示图片内嵌信息（任务 ID 与线上图未精确匹配）');
  parts.push('点击复制');
  return parts.join('\n');
}

function renderMediaMetaBadge(url, digest = '') {
  const meta = getMediaMetaForUrl(url, digest);
  if (!meta) return '';
  const icon = meta.displayKind === 'workflow' ? '⚙' : '🧩';
  const cls = meta.displayKind === 'workflow' ? 'is-workflow' : 'is-scene';
  const copyVal = meta.workflowName || meta.displayLabel || '';
  const tip = buildMediaMetaTooltip(meta);
  return `
    <div class="media-meta-row">
      <button type="button" class="media-meta-badge ${cls}" data-copy-text="${escapeHtml(copyVal)}" title="${escapeHtml(tip)}">${icon} ${escapeHtml(meta.displayShort || meta.displayLabel)}</button>
    </div>`;
}

function extractTaskIdHintFromTool(tool) {
  if (!tool) return '';
  if (tool.args?.task_id) return String(tool.args.task_id).trim();
  const txt = String(tool.outputText || '');
  if (!txt) return '';
  const m = txt.match(/["']?task_id["']?\s*[:=]\s*["']?(\d{4,15})["']?/i);
  return m ? m[1] : '';
}

async function resolveMediaMetaForActive() {
  const cfg = state.mediaMetaConfig;
  if (!isMediaMetaEnabled(cfg)) return;
  const reqTargetGen = state.targetGen;
  const reqConfigVersion = state.activeConfigVersion;
  const metaSeq = state.metaSeq;
  const inFlight = state.mediaMetaInFlight;

  const candidates = new Map();
  for (const conv of activeConversations()) {
    // 1. Walk tool-level media so we can attach any task_id hint from tool output
    for (const step of conv.steps || []) {
      for (const tool of step.tools || []) {
        const taskHint = extractTaskIdHintFromTool(tool);
        for (const m of tool.media || []) {
          const url = getMediaUrl(m);
          if (!url || !isEligibleForMediaMeta({ url, tagKind: m.tagKind }, cfg)) continue;
          const clean = cleanMediaMetaUrl(url, cfg.stripQueryParams !== false);
          const digest = getMediaDigest(m);
          const metaKey = makeMediaMetaCacheKey(clean, digest);
          if (!metaKey || state.mediaMetaMap[metaKey] || inFlight.has(metaKey)) continue;
          if (!candidates.has(metaKey)) {
            candidates.set(metaKey, { metaKey, url: clean, digest, tagKind: m.tagKind, taskId: taskHint });
          } else if (!candidates.get(metaKey).taskId && taskHint) {
            candidates.get(metaKey).taskId = taskHint;
          }
        }
      }
    }
    // 2. Also sweep conv.allMedia in case a generated/delivered image lived outside step.tools
    for (const m of conv.allMedia || []) {
      const url = getMediaUrl(m);
      if (!url || !isEligibleForMediaMeta({ url, tagKind: m.tagKind }, cfg)) continue;
      const clean = cleanMediaMetaUrl(url, cfg.stripQueryParams !== false);
      const digest = getMediaDigest(m);
      const metaKey = makeMediaMetaCacheKey(clean, digest);
      if (!metaKey || state.mediaMetaMap[metaKey] || inFlight.has(metaKey)) continue;
      if (!candidates.has(metaKey)) {
        candidates.set(metaKey, { metaKey, url: clean, digest, tagKind: m.tagKind, taskId: '' });
      }
    }
  }

  const items = Array.from(candidates.values());
  if (items.length === 0) return;

  for (const it of items) inFlight.add(it.metaKey);
  const chunkSize = Math.max(2, Number(cfg.concurrency) || 2);
  // Partition into chunks where no two items in the same chunk share an identical clean URL
  // so versioned digests at the same URL never collide inside a single batch!
  const chunks = [];
  for (const it of items) {
    let placed = false;
    for (const c of chunks) {
      if (c.length < chunkSize && !c.some((x) => x.url === it.url)) {
        c.push(it);
        placed = true;
        break;
      }
    }
    if (!placed) chunks.push([it]);
  }
  try {
    for (const chunk of chunks) {
      if (reqTargetGen !== state.targetGen || metaSeq !== state.metaSeq) return;
      const res = await sendMsg({
        type: 'RESOLVE_MEDIA_META',
        items: chunk.map(({ url, digest, tagKind, taskId }) => ({
          url,
          ...(digest ? { digest } : {}),
          tagKind,
          taskId,
        })),
        ...(reqConfigVersion != null ? { configVersion: reqConfigVersion } : {}),
      });
      if (reqTargetGen !== state.targetGen || metaSeq !== state.metaSeq) return;
      const hits = {};
      for (const it of chunk) {
        const data = res?.[it.metaKey] ?? res?.[it.url];
        if (!data) continue;
        if (!data.error) {
          state.mediaMetaMap[it.metaKey] = data;
        }
        if (data.hasData) hits[it.metaKey] = data;
      }
      if (Object.keys(hits).length > 0) {
        patchMediaMetaInDom(hits);
        const lb = document.getElementById('lightbox');
        if (lb && !lb.hidden) {
          renderLightboxCurrent();
        }
      }
    }
  } catch {
    // non-fatal
  } finally {
    for (const it of items) inFlight.delete(it.metaKey);
  }
}

async function ensureTraceLoaded(
  traceId,
  forceRefresh = false,
  {
    seq = state.loadSeq,
    envId = state.envId,
    baseUrl = state.baseUrl,
    projectId = state.projectId,
    projectSlotIdx = state.activeProjectSlotIdx,
    preferredProjectId = state.preferredProjectId,
    configVersion = null,
    stagedTraces = null,
  } = {},
) {
  if (!traceId || seq !== state.loadSeq) return null;
  if (stagedTraces?.has(traceId)) {
    return stagedTraces.get(traceId);
  }
  if (!forceRefresh && state.loadedTraces.has(traceId)) {
    return state.loadedTraces.get(traceId);
  }
  const res = await sendMsg({
    type: 'LOAD_TRACE',
    envId: envId || undefined,
    baseUrl: baseUrl || undefined,
    projectId: projectId || undefined,
    ...(projectSlotIdx != null ? { projectSlotIdx } : {}),
    preferredProjectId: !projectId && preferredProjectId ? preferredProjectId : undefined,
    ...(configVersion != null ? { configVersion } : {}),
    traceId,
  });
  if (seq !== state.loadSeq) return null;
  if (stagedTraces) {
    stagedTraces.set(traceId, res);
    return res;
  }
  if (res.envId) state.envId = res.envId;
  state.baseUrl = res.baseUrl || state.baseUrl;
  state.projectId = res.project?.id || state.projectId;
  state.project = res.project || state.project;
  if (res.configVersion != null) state.activeConfigVersion = res.configVersion;
  if (res.projectSlotIdx !== undefined) state.activeProjectSlotIdx = res.projectSlotIdx;
  state.loadedTraces.set(traceId, res);
  return res;
}

async function loadTracesBatched(
  traceIds,
  forceRefresh = false,
  {
    seq = state.loadSeq,
    envId = state.envId,
    baseUrl = state.baseUrl,
    projectId = state.projectId,
    projectSlotIdx = state.activeProjectSlotIdx,
    preferredProjectId = state.preferredProjectId,
    configVersion = null,
    stagedTraces = null,
    onProgress = null,
    concurrency = 4,
  } = {},
) {
  const unique = Array.from(new Set(traceIds.filter(Boolean)));
  const total = unique.length;
  let done = 0;
  for (let i = 0; i < unique.length; i += concurrency) {
    if (seq !== state.loadSeq) return;
    const batch = unique.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (id) => {
        if (seq !== state.loadSeq) return;
        await ensureTraceLoaded(id, forceRefresh, {
          seq,
          envId,
          baseUrl,
          projectId,
          projectSlotIdx,
          preferredProjectId,
          configVersion,
          stagedTraces,
        });
        if (seq !== state.loadSeq) return;
        done++;
        if (onProgress) onProgress(done, total);
      }),
    );
  }
}

function detailsSnapshotKey(d) {
  if (d.dataset?.detailsKey) return d.dataset.detailsKey;
  const scopeEl = d.closest('[data-obs-id], [id]');
  const scopeKey = scopeEl?.getAttribute('data-obs-id') || scopeEl?.id || 'root';
  const cls = (d.className || 'plain').trim();
  const sumKind = (d.querySelector('summary')?.textContent || '').trim().replace(/\d+/g, '#').slice(0, 28);
  return `${scopeKey}|${cls}|${sumKind}`;
}

function captureSilentUiSnapshot(stage) {
  if (!stage) return null;
  const toolOpenState = new Map();
  stage.querySelectorAll('.tool-body[id]').forEach((el) => {
    toolOpenState.set(el.id, !el.hidden);
  });
  const expandedUserTexts = new Set();
  stage.querySelectorAll('.user-text[id]').forEach((el) => {
    if (!el.classList.contains('is-clamped')) expandedUserTexts.add(el.id);
  });
  const rubricFilterChecked = new Map();
  stage.querySelectorAll('[data-rubric-only-defects]').forEach((chk) => {
    rubricFilterChecked.set(chk.dataset.rubricOnlyDefects, Boolean(chk.checked));
  });
  const detailsOpenByKey = new Map();
  const keyCounts = new Map();
  stage.querySelectorAll('details').forEach((d) => {
    const baseKey = detailsSnapshotKey(d);
    const n = keyCounts.get(baseKey) || 0;
    keyCounts.set(baseKey, n + 1);
    detailsOpenByKey.set(`${baseKey}#${n}`, d.open);
  });
  return {
    scrollTop: stage.scrollTop,
    toolOpenState,
    expandedUserTexts,
    rubricFilterChecked,
    detailsOpenByKey,
  };
}

function restoreSilentUiSnapshot(stage, snap) {
  if (!stage || !snap) return;
  for (const [id, isOpen] of snap.toolOpenState.entries()) {
    const el = document.getElementById(id);
    if (el && el.classList.contains('tool-body')) {
      el.hidden = !isOpen;
    }
  }
  for (const id of snap.expandedUserTexts) {
    const el = document.getElementById(id);
    if (el && el.classList.contains('is-clamped')) {
      el.classList.remove('is-clamped');
      const btn = stage.querySelector(`[data-expand-user-text="${CSS.escape(id)}"]`);
      if (btn) btn.textContent = '收起用户输入';
    }
  }
  for (const [tblId, checked] of (snap.rubricFilterChecked || new Map()).entries()) {
    if (!checked) continue;
    const chk = stage.querySelector(`[data-rubric-only-defects="${CSS.escape(tblId)}"]`);
    if (chk) {
      chk.checked = true;
      chk.dispatchEvent(new Event('change'));
    }
  }
  const keyCounts = new Map();
  stage.querySelectorAll('details').forEach((d) => {
    const baseKey = detailsSnapshotKey(d);
    const n = keyCounts.get(baseKey) || 0;
    keyCounts.set(baseKey, n + 1);
    const key = `${baseKey}#${n}`;
    if (snap.detailsOpenByKey.has(key)) {
      d.open = snap.detailsOpenByKey.get(key);
    }
  });
  if (snap.scrollTop > 0) {
    stage.scrollTop = snap.scrollTop;
  }
}

function resolveExplicitTraceOwnership(loadedRes, currentSessionId = '') {
  const convObj = loadedRes?.conversation;
  const hasSessionField = Boolean(convObj && Object.prototype.hasOwnProperty.call(convObj, 'sessionId'));
  const declaredSid = hasSessionField ? String(convObj.sessionId || '').trim() : '';
  const discoveredPid = loadedRes?.project?.id || '';
  const resolvedSessionId = hasSessionField ? declaredSid : String(currentSessionId || '').trim();
  const explicitlyNoSession = Boolean(hasSessionField && !declaredSid);
  return { hasSessionField, declaredSid, discoveredPid, resolvedSessionId, explicitlyNoSession };
}

function isTraceDriftedFromSession(loadedRes, expectedSid, expectedPid = '') {
  if (!loadedRes || !expectedSid) return false;
  const { hasSessionField, declaredSid, discoveredPid } = resolveExplicitTraceOwnership(loadedRes, expectedSid);
  if (hasSessionField && declaredSid !== expectedSid) return true;
  if (expectedPid && discoveredPid && discoveredPid !== expectedPid) return true;
  return false;
}

function excludeTraceFromTurnsList(turnsList, excludedId) {
  return (turnsList || [])
    .map((t) => {
      const kept = (t.traces || []).filter((tr) => tr.traceId !== excludedId);
      if (kept.length === (t.traces || []).length) return t;
      return {
        ...t,
        traces: kept,
        totalLatency: kept.reduce((acc, tr) => acc + (Number(tr.latency) || 0), 0),
      };
    })
    .filter((t) => t.traces.length > 0);
}

function filterTurnsByCachedOwnership(
  turnsList,
  expectedSid,
  expectedPid = '',
  expectedEnvId = '',
  expectedBaseUrl = '',
  stagedTraces = null,
) {
  if (!expectedSid || !Array.isArray(turnsList) || turnsList.length === 0) return turnsList || [];
  let filtered = turnsList;
  for (const turn of turnsList) {
    for (const tr of turn.traces || []) {
      const cached = stagedTraces?.get(tr.traceId) || state.loadedTraces.get(tr.traceId);
      if (!cached) continue;
      if (expectedEnvId && cached.envId && cached.envId !== expectedEnvId) continue;
      if (expectedBaseUrl && cached.baseUrl && cached.baseUrl !== expectedBaseUrl) continue;
      if (expectedPid && cached.project?.id && cached.project.id !== expectedPid) continue;
      if (isTraceDriftedFromSession(cached, expectedSid, expectedPid)) {
        filtered = excludeTraceFromTurnsList(filtered, tr.traceId);
      }
    }
  }
  return filtered;
}

/**
 * Non-blocking auxiliary Session navigation hydration for explicit single-trace views:
 * - Deduplicates identical in-flight requests so silent refreshes of the SAME trace don't discard valid nav responses.
 * - Re-checks the trace's CURRENT committed body before mutating ownership so a late verifyMembership response can never
 *   revoke a newer body's explicit `sessionId`.
 * - Excludes any trace whose fresh cached body already explicitly denied membership in this Session.
 * - When Session membership changes, re-renders opening media/buttons/thumbnails, syncs any open Lightbox, and resolves newly eligible media.
 */
async function hydrateAuxSessionNavigation({
  targetGen,
  envId,
  baseUrl,
  projectId,
  projectSlotIdx = null,
  configVersion = null,
  sessionId,
  activeTraceId,
  turnIdHint = '',
  verifyMembership = false,
  forceRefresh = false,
}) {
  if (!sessionId) return;
  const condSig = `${targetGen}|${envId || ''}|${baseUrl || ''}|${projectId || ''}|${sessionId}|${activeTraceId}|${verifyMembership ? 'v' : 'n'}`;
  if (condSig !== state.auxNavLastConditionSig) {
    state.auxNavEpoch++;
    state.auxNavLastConditionSig = condSig;
  }
  const myEpoch = state.auxNavEpoch;
  const navKey = `${myEpoch}|${condSig}`;
  if (state.auxNavInFlight && state.auxNavInFlight.key === navKey) {
    return state.auxNavInFlight.promise;
  }
  const promise = (async () => {
    try {
      const sessRes = await sendMsg({
        type: 'LOAD_SESSION',
        envId: envId || undefined,
        baseUrl: baseUrl || undefined,
        projectId: projectId || undefined,
        ...(projectSlotIdx != null ? { projectSlotIdx } : {}),
        ...(configVersion != null ? { configVersion } : {}),
        sessionId,
        forceRefresh,
      });
      if (targetGen !== state.targetGen || myEpoch !== state.auxNavEpoch) return;
      if (
        state.selectedTraceId !== activeTraceId ||
        state.combineSessionMode ||
        state.combineTurnMode ||
        (envId && state.envId && state.envId !== envId) ||
        (projectId && state.projectId && state.projectId !== projectId)
      ) {
        return;
      }
      const liveTraceEntry = state.loadedTraces.get(activeTraceId);
      const liveOwn = resolveExplicitTraceOwnership(liveTraceEntry, '');
      if (verifyMembership) {
        // Stale verifyMembership response must NEVER override a newer committed trace body that now explicitly declares sessionId!
        if (!liveTraceEntry || liveOwn.hasSessionField) return;
        const hintStillPending = isPendingSessionHintMatch(state.pendingSessionHint, {
          envId: envId || state.envId,
          baseUrl: baseUrl || state.baseUrl,
          projectId: projectId || state.projectId,
          traceId: activeTraceId,
          sessionId,
        });
        if (!hintStillPending && state.sessionId !== sessionId) return;
        if (state.sessionId && state.sessionId !== sessionId) return;
      } else {
        if (state.sessionId !== sessionId) return;
        if (liveTraceEntry && (!liveOwn.hasSessionField || liveOwn.declaredSid !== sessionId)) return;
      }
      const sessPid = sessRes.project?.id || projectId || state.projectId || '';
      const filteredTurns = filterTurnsByCachedOwnership(
        sessRes.turns || [],
        sessionId,
        sessPid,
        sessRes.envId || envId || state.envId,
        sessRes.baseUrl || baseUrl || state.baseUrl,
      );
      const ownerTurn =
        (turnIdHint && filteredTurns.find((x) => x.turnId === turnIdHint && (x.traces || []).some((tr) => tr.traceId === activeTraceId))) ||
        filteredTurns.find((t) => (t.traces || []).some((tr) => tr.traceId === activeTraceId)) ||
        null;
      const prevSid = state.sessionId;
      const prevTurnIdsSig = getAllSessionTraceIds().join(',');
      if (verifyMembership) {
        const sameProject = !state.projectId || !sessPid || sessPid === state.projectId;
        if (!sameProject || !ownerTurn) {
          // Trace body omitted sessionId and this Session's list does NOT contain it: do NOT adopt unverified Session!
          state.pendingSessionHint = null;
          if (state.sessionId === sessionId || state.turns.length > 0) {
            const stage = document.getElementById('stage');
            const snap = state.stageStatus === 'ready' ? captureSilentUiSnapshot(stage) : null;
            state.sessionId = '';
            state.sessionUrl = '';
            state.turns = [];
            state.selectedTurnId = '';
            syncMediaVersionsForActive();
            renderSidebar();
            renderCompactNav();
            renderHeaderAndMetrics();
            if (state.stageStatus === 'ready') {
              renderActiveView();
              restoreSilentUiSnapshot(stage, snap);
            }
            const lbEl = document.getElementById('lightbox');
            if (lbEl && !lbEl.hidden) {
              syncOpenLightboxItems();
            }
            void resolveMediaForActive();
            void resolveMediaMetaForActive();
          }
          return;
        }
        state.sessionId = sessionId;
        state.pendingSessionHint = null;
      }
      if (sessRes.envId && !state.envId) state.envId = sessRes.envId;
      state.sessionUrl = sessRes.sessionUrl || state.sessionUrl;
      state.turns = filteredTurns;
      state.selectedTurnId = ownerTurn ? ownerTurn.turnId : '';
      const nextTurnIdsSig = getAllSessionTraceIds().join(',');
      const membershipChanged = prevSid !== state.sessionId || prevTurnIdsSig !== nextTurnIdsSig;
      if (membershipChanged) {
        const stage = document.getElementById('stage');
        const snap = state.stageStatus === 'ready' ? captureSilentUiSnapshot(stage) : null;
        syncMediaVersionsForActive();
        renderSidebar();
        renderCompactNav();
        renderHeaderAndMetrics();
        if (state.stageStatus === 'ready') {
          renderActiveView();
          restoreSilentUiSnapshot(stage, snap);
        }
        const lbEl = document.getElementById('lightbox');
        if (lbEl && !lbEl.hidden) {
          syncOpenLightboxItems();
        }
        void resolveMediaForActive();
        void resolveMediaMetaForActive();
      } else {
        renderSidebar();
        renderCompactNav();
        renderHeaderAndMetrics();
      }
    } catch {
      // Non-fatal: single-trace view & exports remain intact and pendingSessionHint is preserved for retry/refresh
    }
  })();
  state.auxNavInFlight = { key: navKey, promise, targetGen };
  try {
    return await promise;
  } finally {
    if (state.auxNavInFlight?.promise === promise) {
      state.auxNavInFlight = null;
    }
  }
}

function notifyDrawerLoadedState() {
  if (state.mode !== 'drawer' || window.parent === window) return;
  try {
    window.parent.postMessage(
      {
        type: 'ZLF_DRAWER_STATE',
        envId: state.envId || '',
        projectId: state.projectId || '',
        projectSlotIdx: state.activeProjectSlotIdx,
        configVersion: state.activeConfigVersion,
      },
      '*',
    );
  } catch {
    // non-fatal
  }
}

async function reloadTargetWithLatestConfig(baseTarget, { combineSessionMode = false } = {}) {
  const freshTarget = {
    ...baseTarget,
    ...(combineSessionMode ? { combineSessionMode: true, traceId: '', turnId: '' } : {}),
    configVersion: null,
    projectSlotIdx: null,
    forceRefresh: true,
  };
  resetTargetStateForReplacement();
  try {
    const cfg = await sendMsg({ type: 'GET_CONFIG' });
    if (cfg) {
      state.chatSites = Array.isArray(cfg.chatSites) ? cfg.chatSites : [];
      state.mediaMetaConfig = cfg.mediaMeta || null;
      if (cfg.preferences) {
        state.jumpMode = cfg.preferences.defaultLangfuseJump || state.jumpMode;
        state.autoRefreshIntervalSec = cfg.preferences.autoRefreshIntervalSec || state.autoRefreshIntervalSec;
      }
    }
  } catch {
    // Non-fatal: still load with latest SW credentials
  }
  await loadTarget(freshTarget);
}

async function loadTarget({
  envId,
  baseUrl,
  projectId,
  projectSlotIdx = null,
  preferredProjectId,
  sessionId,
  traceId,
  turnId,
  observationId,
  combineSessionMode = undefined,
  allowTraceFallback = false,
  configVersion = null,
  forceRefresh = false,
  silent = false,
}) {
  const initialConfigVer = parseOptionalConfigVersion(configVersion);
  const initialProjectSlotIdx = parseOptionalSlotIdx(projectSlotIdx);
  const requestedCombineSession =
    combineSessionMode !== undefined ? Boolean(combineSessionMode) : Boolean(state.combineSessionMode);
  const reqTarget = {
    envId,
    baseUrl,
    projectId,
    projectSlotIdx: initialProjectSlotIdx,
    preferredProjectId,
    sessionId,
    traceId,
    turnId,
    observationId,
    combineSessionMode: requestedCombineSession,
    allowTraceFallback: Boolean(allowTraceFallback),
    configVersion: initialConfigVer,
  };
  const seq = ++state.loadSeq;
  if (!silent) {
    state.foregroundLoading = true;
    state.stageStatus = 'loading';
    state.stageLoadingText = '正在从 Langfuse 加载 Trace 数据…';
    state.stageError = null;
    state.targetGen++;
    state.metaSeq++;
    state.mediaInFlightById.clear();
    state.mediaMetaInFlight = new Set();
    if (allowTraceFallback && sessionId && sessionId !== state.sessionId) {
      state.confirmedSessionUuid = false;
      state.confirmedSessionTarget = null;
    }
    state.lastReqTarget = { ...reqTarget };
    syncExportButtons(true);
  }
  const stage = document.getElementById('stage');
  if (!silent) {
    renderStageLoadingBox(state.stageLoadingText);
  }

  let nextEnvId = envId || state.envId;
  let nextBaseUrl = baseUrl || state.baseUrl;
  let nextProjectId = projectId || state.projectId;
  let nextPreferredProjectId = preferredProjectId || state.preferredProjectId;
  let nextProject = state.project;
  let nextConfigVersion = initialConfigVer ?? state.activeConfigVersion;
  let nextProjectSlotIdx = initialProjectSlotIdx ?? state.activeProjectSlotIdx;
  let nextSessionId = sessionId || state.sessionId;
  let nextPendingSessionHint = null;
  let nextConfirmedSessionUuid = state.confirmedSessionUuid;
  let nextClearConfirmedSessionTarget = false;
  let nextInvalidateAuxNav = false;
  let nextSessionUrl = state.sessionUrl;
  let nextTurns = state.turns;
  let nextSelectedTurnId = state.selectedTurnId;
  let nextSelectedTraceId = state.selectedTraceId;
  let nextTraceSelectionPinned = state.traceSelectionPinned;
  let nextTurnSelectionPinned = state.turnSelectionPinned;
  let nextCombineSessionMode = requestedCombineSession;
  let nextCombineTurnMode = state.combineTurnMode;
  let effectiveTraceId = traceId || '';
  const hasExplicitProjectId = Boolean(projectId);
  if (effectiveTraceId) {
    nextTraceSelectionPinned = true;
    nextTurnSelectionPinned = false;
  }

  // Always stage fetched traces into a temporary Map so partial batch failures (manual OR silent)
  // never overwrite or tear the previously committed snapshot used by MD/HTML export!
  const stagedTraces = new Map();
  const attemptedSessionNavKeys = new Set();
  const makeNavKey = (pid, sid) => `${pid || ''}|${sid || ''}`;
  const isUuidLike = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
  const isDriftedFromSession = isTraceDriftedFromSession;
  let pendingAuxNav = null;

  try {
    let sessionConfirmedProjectId = '';

    // 1. Explicit Trace entry: load the Trace body FIRST, apply authoritative ownership immediately,
    //    commit single-trace view & exports without blocking on auxiliary Session navigation, and hydrate
    //    Session navigation asynchronously afterwards!
    if (effectiveTraceId) {
      const trRes = await ensureTraceLoaded(effectiveTraceId, forceRefresh, {
        seq,
        envId: nextEnvId,
        baseUrl: nextBaseUrl,
        projectId: nextProjectId,
        projectSlotIdx: initialProjectSlotIdx,
        preferredProjectId: nextPreferredProjectId,
        configVersion: initialConfigVer,
        stagedTraces,
      });
      if (seq !== state.loadSeq) return;
      const { hasSessionField, declaredSid, discoveredPid, explicitlyNoSession } = resolveExplicitTraceOwnership(
        trRes,
        nextSessionId,
      );
      const prevCommittedPid = state.projectId || '';
      const prevCommittedSid = state.sessionId || '';
      if (trRes?.envId) nextEnvId = trRes.envId;
      nextBaseUrl = trRes?.baseUrl || nextBaseUrl;
      if (trRes?.project) {
        nextProject = trRes.project;
        nextProjectId = discoveredPid || nextProjectId;
      }
      if (trRes?.configVersion != null) nextConfigVersion = trRes.configVersion;
      if (trRes?.projectSlotIdx !== undefined) nextProjectSlotIdx = trRes.projectSlotIdx;
      nextCombineSessionMode = false;
      nextCombineTurnMode = false;
      nextSelectedTraceId = effectiveTraceId;
      nextTraceSelectionPinned = true;
      nextTurnSelectionPinned = false;
      if (explicitlyNoSession) {
        nextSessionId = '';
        nextPendingSessionHint = null;
        nextClearConfirmedSessionTarget = true;
        nextInvalidateAuxNav = true;
        nextSessionUrl = '';
        nextTurns = [];
        nextSelectedTurnId = '';
      } else if (hasSessionField && declaredSid) {
        const ownerChanged =
          !state.hasCommittedTarget ||
          (nextProjectId && prevCommittedPid && nextProjectId !== prevCommittedPid) ||
          declaredSid !== prevCommittedSid;
        nextSessionId = declaredSid;
        nextPendingSessionHint = null;
        if (ownerChanged) {
          nextClearConfirmedSessionTarget = true;
          nextTurns = [];
          nextSelectedTurnId = '';
          nextSessionUrl = trRes?.langfuseSessionUrl || '';
        } else {
          // Read LIVE committed turns/sessionUrl after await so an aux-nav membership update committed
          // while ensureTraceLoaded was in-flight is NEVER overwritten by a pre-await snapshot!
          const liveTurns = state.turns;
          nextTurns = liveTurns;
          nextSessionUrl = trRes?.langfuseSessionUrl || state.sessionUrl;
          const existingOwnerTurn =
            (turnId && liveTurns.find((x) => x.turnId === turnId && (x.traces || []).some((tr) => tr.traceId === effectiveTraceId))) ||
            liveTurns.find((t) => (t.traces || []).some((tr) => tr.traceId === effectiveTraceId)) ||
            null;
          nextSelectedTurnId = existingOwnerTurn ? existingOwnerTurn.turnId : '';
        }
        pendingAuxNav = {
          envId: nextEnvId,
          baseUrl: nextBaseUrl,
          projectId: nextProjectId,
          projectSlotIdx: nextProjectSlotIdx,
          configVersion: nextConfigVersion,
          sessionId: declaredSid,
          activeTraceId: effectiveTraceId,
          turnIdHint: turnId || '',
          verifyMembership: false,
          forceRefresh,
        };
      } else {
        // Trace body OMITTED sessionId: treat deep-link sessionId strictly as an UNVERIFIED hint until
        // same-project LOAD_SESSION confirms this Trace is actually a member of that Session!
        const sessionHint = String(nextSessionId || '').trim();
        const liveTurns = state.turns;
        const alreadyVerifiedInTurns = Boolean(
          state.hasCommittedTarget &&
          sessionHint &&
          prevCommittedSid === sessionHint &&
          (!nextProjectId || !prevCommittedPid || nextProjectId === prevCommittedPid) &&
          liveTurns.some((t) => (t.traces || []).some((tr) => tr.traceId === effectiveTraceId)),
        );
        if (alreadyVerifiedInTurns) {
          nextSessionId = sessionHint;
          nextTurns = liveTurns;
          nextSessionUrl = trRes?.langfuseSessionUrl || state.sessionUrl;
          const existingOwnerTurn =
            (turnId && liveTurns.find((x) => x.turnId === turnId && (x.traces || []).some((tr) => tr.traceId === effectiveTraceId))) ||
            liveTurns.find((t) => (t.traces || []).some((tr) => tr.traceId === effectiveTraceId)) ||
            null;
          nextSelectedTurnId = existingOwnerTurn ? existingOwnerTurn.turnId : '';
        } else {
          nextSessionId = '';
          nextSessionUrl = '';
          nextTurns = [];
          nextSelectedTurnId = '';
        }
        if (sessionHint) {
          nextPendingSessionHint = {
            envId: nextEnvId || '',
            baseUrl: nextBaseUrl || '',
            projectId: nextProjectId || '',
            traceId: effectiveTraceId,
            sessionId: sessionHint,
            turnId: turnId || '',
          };
          pendingAuxNav = {
            envId: nextEnvId,
            baseUrl: nextBaseUrl,
            projectId: nextProjectId,
            projectSlotIdx: nextProjectSlotIdx,
            configVersion: nextConfigVersion,
            sessionId: sessionHint,
            activeTraceId: effectiveTraceId,
            turnIdHint: turnId || '',
            verifyMembership: true,
            forceRefresh,
          };
        } else {
          nextPendingSessionHint = null;
        }
      }
    } else if (nextSessionId) {
      // 2. Session / Turn / auto-UUID entry
      let sessRes = null;
      let initialAutoSessionErr = null;
      const canTryAutoUuidTraceFallback = Boolean(
        allowTraceFallback && !nextConfirmedSessionUuid && isUuidLike(nextSessionId),
      );
      attemptedSessionNavKeys.add(makeNavKey(nextProjectId, nextSessionId));
      if (canTryAutoUuidTraceFallback) {
        try {
          sessRes = await sendMsg({
            type: 'LOAD_SESSION',
            envId: nextEnvId || undefined,
            baseUrl: nextBaseUrl || undefined,
            projectId: nextProjectId || undefined,
            ...(initialProjectSlotIdx != null ? { projectSlotIdx: initialProjectSlotIdx } : {}),
            sessionId: nextSessionId,
            ...(initialConfigVer != null ? { configVersion: initialConfigVer } : {}),
            forceRefresh,
          });
        } catch (sessErr) {
          if (seq !== state.loadSeq) return;
          if (sessErr?.code === 'CONFIG_CHANGED') throw sessErr;
          initialAutoSessionErr = sessErr;
          nextTurns = [];
          nextSelectedTurnId = '';
        }
      } else {
        sessRes = await sendMsg({
          type: 'LOAD_SESSION',
          envId: nextEnvId || undefined,
          baseUrl: nextBaseUrl || undefined,
          projectId: nextProjectId || undefined,
          ...(initialProjectSlotIdx != null ? { projectSlotIdx: initialProjectSlotIdx } : {}),
          sessionId: nextSessionId,
          ...(initialConfigVer != null ? { configVersion: initialConfigVer } : {}),
          forceRefresh,
        });
      }
      if (seq !== state.loadSeq) return;
      let sessSuggestedProjectId = '';
      if (sessRes) {
        if (sessRes.envId) nextEnvId = sessRes.envId;
        nextBaseUrl = sessRes.baseUrl || nextBaseUrl;
        nextProject = sessRes.project || nextProject;
        if (sessRes.configVersion != null) nextConfigVersion = sessRes.configVersion;
        if (sessRes.projectSlotIdx !== undefined) nextProjectSlotIdx = sessRes.projectSlotIdx;
        nextSessionUrl = sessRes.sessionUrl || '';
        sessSuggestedProjectId = sessRes.project?.id || '';
        // On forced Session refresh, preserve the raw server member list so previously cached-drifted traces
        // that have since migrated BACK into this Session are re-fetched fresh before final filtering!
        nextTurns = forceRefresh
          ? (sessRes.turns || [])
          : filterTurnsByCachedOwnership(
              sessRes.turns || [],
              nextSessionId,
              sessSuggestedProjectId || nextProjectId,
              nextEnvId,
              nextBaseUrl,
            );
        if (sessSuggestedProjectId) {
          attemptedSessionNavKeys.add(makeNavKey(sessSuggestedProjectId, nextSessionId));
        }
        if (nextTurns.length > 0) {
          // Immediately confirm UUID as a real Session `(envId, baseUrl, P, U)` as soon as LOAD_SESSION returns non-empty turns
          // so topbar Refresh, Auto-Refresh, AND Error Retry ALL stay pinned to `(P, U)` even before body commits!
          nextConfirmedSessionUuid = true;
          state.confirmedSessionUuid = true;
          state.confirmedSessionTarget = {
            envId: nextEnvId || '',
            baseUrl: nextBaseUrl || '',
            projectId: sessSuggestedProjectId || nextProjectId || '',
            projectSlotIdx: nextProjectSlotIdx,
            configVersion: nextConfigVersion,
            sessionId: nextSessionId,
          };
          reqTarget.allowTraceFallback = false;
          if (sessRes.envId) reqTarget.envId = sessRes.envId;
          if (sessRes.baseUrl) reqTarget.baseUrl = sessRes.baseUrl;
          if (sessSuggestedProjectId && !reqTarget.projectId) {
            reqTarget.projectId = sessSuggestedProjectId;
          }
          if (reqTarget.projectSlotIdx == null && nextProjectSlotIdx != null) {
            reqTarget.projectSlotIdx = nextProjectSlotIdx;
          }
          if (reqTarget.configVersion == null && nextConfigVersion != null) {
            reqTarget.configVersion = nextConfigVersion;
          }
          if (state.lastReqTarget && (!state.lastReqTarget.sessionId || state.lastReqTarget.sessionId === nextSessionId)) {
            state.lastReqTarget = {
              ...state.lastReqTarget,
              allowTraceFallback: false,
              ...(sessRes.envId ? { envId: sessRes.envId } : {}),
              ...(sessRes.baseUrl ? { baseUrl: sessRes.baseUrl } : {}),
              ...(sessSuggestedProjectId && !state.lastReqTarget.projectId ? { projectId: sessSuggestedProjectId } : {}),
              ...(state.lastReqTarget.projectSlotIdx == null && nextProjectSlotIdx != null ? { projectSlotIdx: nextProjectSlotIdx } : {}),
              ...(state.lastReqTarget.configVersion == null && nextConfigVersion != null ? { configVersion: nextConfigVersion } : {}),
            };
          }
        }
        // Do NOT upgrade an unconfirmed session's suggested project P into a hard projectId constraint
        // when caller did not specify projectId AND ambiguous UUID fallback returned 0 turns.
        const shouldKeepProjectUnconstrained =
          !hasExplicitProjectId && !nextProjectId && allowTraceFallback && nextTurns.length === 0;
        if (shouldKeepProjectUnconstrained) {
          if (sessSuggestedProjectId) {
            nextPreferredProjectId = sessSuggestedProjectId;
          }
        } else {
          nextProjectId = sessSuggestedProjectId || nextProjectId;
          sessionConfirmedProjectId = sessSuggestedProjectId || '';
        }
      }

      // Auto-mode UUID fallback: try LOAD_TRACE(U) when Session was empty OR initial auto-mode LOAD_SESSION(U) threw
      if (canTryAutoUuidTraceFallback && !nextConfirmedSessionUuid && (nextTurns.length === 0 || initialAutoSessionErr)) {
        try {
          const explicitProjectId = projectId || '';
          const fallbackTr = await ensureTraceLoaded(nextSessionId, forceRefresh, {
            seq,
            envId: nextEnvId,
            baseUrl: nextBaseUrl,
            projectId: explicitProjectId,
            projectSlotIdx: explicitProjectId ? initialProjectSlotIdx : null,
            preferredProjectId: explicitProjectId ? '' : (nextPreferredProjectId || sessSuggestedProjectId || nextProjectId),
            configVersion: initialConfigVer,
            stagedTraces,
          });
          if (seq !== state.loadSeq) return;
          if (fallbackTr) {
            effectiveTraceId = nextSessionId;
            nextTraceSelectionPinned = true;
            nextTurnSelectionPinned = false;
            nextCombineSessionMode = false;
            nextCombineTurnMode = false;
            if (fallbackTr.envId) nextEnvId = fallbackTr.envId;
            nextBaseUrl = fallbackTr.baseUrl || nextBaseUrl;
            nextProject = fallbackTr.project || nextProject;
            nextProjectId = fallbackTr.project?.id || nextProjectId;
            if (fallbackTr.configVersion != null) nextConfigVersion = fallbackTr.configVersion;
            if (fallbackTr.projectSlotIdx !== undefined) nextProjectSlotIdx = fallbackTr.projectSlotIdx;
            sessionConfirmedProjectId = nextProjectId;
            nextSelectedTraceId = effectiveTraceId;
            const { resolvedSessionId, explicitlyNoSession } = resolveExplicitTraceOwnership(fallbackTr, '');
            nextSessionId = explicitlyNoSession ? '' : resolvedSessionId;
            nextSessionUrl = nextSessionId ? (fallbackTr.langfuseSessionUrl || '') : '';
            nextTurns = [];
            nextSelectedTurnId = '';
            // Only hydrate auxiliary Session navigation if this exact (projectId, realSessionId) was NOT already attempted!
            if (nextSessionId && !attemptedSessionNavKeys.has(makeNavKey(nextProjectId, nextSessionId))) {
              attemptedSessionNavKeys.add(makeNavKey(nextProjectId, nextSessionId));
              pendingAuxNav = {
                envId: nextEnvId,
                baseUrl: nextBaseUrl,
                projectId: nextProjectId,
                projectSlotIdx: nextProjectSlotIdx,
                configVersion: nextConfigVersion,
                sessionId: nextSessionId,
                activeTraceId: effectiveTraceId,
                turnIdHint: '',
                verifyMembership: false,
                forceRefresh,
              };
            }
          }
        } catch (fbErr) {
          if (fbErr?.code === 'CONFIG_CHANGED') throw fbErr;
          if (initialAutoSessionErr) {
            const isTraceNotFound = /未在.*找到\s*Trace|\b404\b/i.test(String(fbErr?.message || ''));
            if (isTraceNotFound) {
              throw initialAutoSessionErr;
            }
            throw new Error(
              `Session 查询失败（${initialAutoSessionErr.message}）；按 Trace 探测也失败（${fbErr.message}）`,
            );
          }
          const isDefiniteNotFound = /未在.*找到\s*Trace|\b404\b/i.test(String(fbErr?.message || ''));
          if (!isDefiniteNotFound) {
            throw fbErr;
          }
        }
      }

      if (!effectiveTraceId) {
        if (turnId) {
          const t = nextTurns.find((x) => x.turnId === turnId);
          nextSelectedTurnId = turnId;
          nextCombineSessionMode = false;
          nextTraceSelectionPinned = false;
          nextTurnSelectionPinned = true;
          if (t && t.traces.length > 0) {
            nextCombineTurnMode = t.traces.length > 1;
            nextSelectedTraceId = t.traces[0].traceId;
          } else {
            // Preserve the explicitly pinned turnId as empty rather than silently exporting a different turn!
            nextCombineTurnMode = false;
            nextSelectedTraceId = '';
          }
        }

        if (nextCombineSessionMode) {
          if (nextTurns.length === 0) {
            nextSelectedTurnId = '';
            nextSelectedTraceId = '';
            nextCombineTurnMode = false;
            nextTraceSelectionPinned = false;
            nextTurnSelectionPinned = false;
          }
        } else {
          if (nextTurnSelectionPinned && nextSelectedTurnId) {
            const pinnedTurn = nextTurns.find((t) => t.turnId === nextSelectedTurnId);
            if (pinnedTurn && pinnedTurn.traces.length > 0) {
              nextCombineTurnMode = pinnedTurn.traces.length > 1;
              nextSelectedTraceId = pinnedTurn.traces[0].traceId;
            } else {
              nextCombineTurnMode = false;
              nextSelectedTraceId = '';
            }
          } else if (nextCombineTurnMode && nextSelectedTurnId && !nextTurns.some((t) => t.turnId === nextSelectedTurnId)) {
            nextSelectedTurnId = '';
            nextCombineTurnMode = false;
            nextSelectedTraceId = '';
            nextTraceSelectionPinned = false;
          }
          if (
            !nextCombineTurnMode &&
            !nextTurnSelectionPinned &&
            nextSelectedTraceId &&
            !nextTraceSelectionPinned &&
            (nextTurns.length === 0 || !nextTurns.some((t) => t.traces.some((tr) => tr.traceId === nextSelectedTraceId)))
          ) {
            nextSelectedTraceId = '';
            nextSelectedTurnId = '';
          }

          if (!nextSelectedTraceId && !nextTurnSelectionPinned && nextTurns.length > 0) {
            const latest = nextTurns[nextTurns.length - 1];
            nextSelectedTurnId = latest.turnId;
            nextCombineTurnMode = latest.traces.length > 1 && latest.traces.length <= 8;
            nextSelectedTraceId = latest.traces[latest.traces.length - 1].traceId;
            nextTraceSelectionPinned = false;
            nextTurnSelectionPinned = false;
          }
          if (nextTurns.length === 0 && !nextSelectedTraceId && !nextTurnSelectionPinned) {
            nextSelectedTurnId = '';
            nextCombineTurnMode = false;
          }
        }

        // 3. Load required Session/Turn trace(s) into stagedTraces atomically.
        //    Keep fresh trace bodies in stagedTraces even when excluding drifted traces from this Session's turns
        //    so stale cached bodies are always overwritten with authoritative ownership!
        const loadCtx = {
          seq,
          envId: nextEnvId,
          baseUrl: nextBaseUrl,
          projectId: nextProjectId,
          projectSlotIdx: nextProjectSlotIdx,
          preferredProjectId: nextPreferredProjectId,
          configVersion: nextConfigVersion ?? initialConfigVer,
          stagedTraces,
        };
        if (nextCombineSessionMode && nextTurns.length > 0) {
          const allIds = nextTurns.flatMap((t) => (t.traces || []).map((tr) => tr.traceId)).filter(Boolean);
          await loadTracesBatched(allIds, forceRefresh, {
            ...loadCtx,
            onProgress: !silent
              ? (done, total) => {
                  if (seq !== state.loadSeq) return;
                  const prog = document.getElementById('loading-progress-text');
                  if (prog) prog.textContent = `正在加载整场多轮 Session（${done} / ${total} 条 Trace）…`;
                }
              : null,
          });
          if (seq !== state.loadSeq) return;
          for (const tid of allIds) {
            const loaded = stagedTraces.get(tid) || state.loadedTraces.get(tid);
            if (loaded && isDriftedFromSession(loaded, nextSessionId, sessionConfirmedProjectId)) {
              nextTurns = excludeTraceFromTurnsList(nextTurns, tid);
            }
          }
        } else {
          const triedDrifted = new Set();
          while (nextSelectedTraceId || (nextCombineTurnMode && nextSelectedTurnId)) {
            if (nextCombineTurnMode && nextSelectedTurnId) {
              const turn = nextTurns.find((t) => t.turnId === nextSelectedTurnId);
              if (!turn || turn.traces.length === 0) {
                if (!nextTurnSelectionPinned) nextSelectedTurnId = '';
                nextSelectedTraceId = '';
                nextCombineTurnMode = false;
                break;
              }
              const turnIds = turn.traces.map((tr) => tr.traceId);
              await loadTracesBatched(turnIds, forceRefresh, loadCtx);
              if (seq !== state.loadSeq) return;
              for (const tid of turnIds) {
                const loaded = stagedTraces.get(tid) || state.loadedTraces.get(tid);
                if (loaded && isDriftedFromSession(loaded, nextSessionId, sessionConfirmedProjectId)) {
                  triedDrifted.add(tid);
                  nextTurns = excludeTraceFromTurnsList(nextTurns, tid);
                }
              }
              const updatedTurn = nextTurns.find((t) => t.turnId === nextSelectedTurnId);
              if (updatedTurn && updatedTurn.traces.length > 0) {
                nextCombineTurnMode = updatedTurn.traces.length > 1;
                nextSelectedTraceId = updatedTurn.traces[0].traceId;
                break;
              }
              if (nextTurnSelectionPinned) {
                // Keep pinned turnId as empty rather than switching to another turn
                nextSelectedTraceId = '';
                nextCombineTurnMode = false;
                break;
              }
              if (nextTurns.length > 0) {
                const latest = nextTurns[nextTurns.length - 1];
                nextSelectedTurnId = latest.turnId;
                nextCombineTurnMode = latest.traces.length > 1 && latest.traces.length <= 8;
                nextSelectedTraceId = latest.traces[latest.traces.length - 1].traceId;
                continue;
              }
              nextSelectedTurnId = '';
              nextSelectedTraceId = '';
              nextCombineTurnMode = false;
              break;
            } else if (nextSelectedTraceId) {
              const singleRes = await ensureTraceLoaded(nextSelectedTraceId, forceRefresh, loadCtx);
              if (seq !== state.loadSeq) return;
              if (!isDriftedFromSession(singleRes, nextSessionId, sessionConfirmedProjectId)) {
                if (singleRes?.envId && !nextEnvId) nextEnvId = singleRes.envId;
                if (singleRes?.baseUrl && !nextBaseUrl) nextBaseUrl = singleRes.baseUrl;
                if (singleRes?.project && !nextProject) {
                  nextProject = singleRes.project;
                  nextProjectId = singleRes.project.id || nextProjectId;
                }
                if (singleRes?.configVersion != null) nextConfigVersion = singleRes.configVersion;
                if (singleRes?.projectSlotIdx !== undefined) nextProjectSlotIdx = singleRes.projectSlotIdx;
                break;
              }
              const driftedId = nextSelectedTraceId;
              triedDrifted.add(driftedId);
              nextTurns = excludeTraceFromTurnsList(nextTurns, driftedId);
              if (nextTurnSelectionPinned && nextSelectedTurnId) {
                const pinnedTurn = nextTurns.find((t) => t.turnId === nextSelectedTurnId);
                const nextCand = pinnedTurn?.traces.find((tr) => !triedDrifted.has(tr.traceId));
                if (nextCand) {
                  nextSelectedTraceId = nextCand.traceId;
                  nextCombineTurnMode = pinnedTurn.traces.length > 1;
                } else {
                  nextSelectedTraceId = '';
                  nextCombineTurnMode = false;
                  break;
                }
              } else if (nextTurns.length > 0) {
                const latest = nextTurns[nextTurns.length - 1];
                const nextCand = [...latest.traces].reverse().find((tr) => !triedDrifted.has(tr.traceId));
                if (nextCand) {
                  nextSelectedTurnId = latest.turnId;
                  nextCombineTurnMode = latest.traces.length > 1 && latest.traces.length <= 8;
                  nextSelectedTraceId = nextCand.traceId;
                } else {
                  nextSelectedTurnId = '';
                  nextSelectedTraceId = '';
                  nextCombineTurnMode = false;
                  break;
                }
              } else {
                nextSelectedTurnId = '';
                nextSelectedTraceId = '';
                nextCombineTurnMode = false;
                break;
              }
            }
          }
        }
        if (forceRefresh && nextSessionId && nextTurns.length > 0) {
          nextTurns = filterTurnsByCachedOwnership(
            nextTurns,
            nextSessionId,
            sessionConfirmedProjectId || nextProjectId,
            nextEnvId,
            nextBaseUrl,
            stagedTraces,
          );
        }
      }
    }
    if (seq !== state.loadSeq) return;

    // Atomic commit after entire batch succeeded
    for (const [tid, entry] of stagedTraces.entries()) {
      state.loadedTraces.set(tid, entry);
    }
    state.envId = nextEnvId;
    state.baseUrl = nextBaseUrl;
    state.projectId = nextProjectId;
    state.preferredProjectId = nextPreferredProjectId;
    state.project = nextProject;
    state.activeConfigVersion = nextConfigVersion;
    state.activeProjectSlotIdx = nextProjectSlotIdx;
    state.sessionId = nextSessionId;
    state.pendingSessionHint = nextPendingSessionHint;
    if (nextClearConfirmedSessionTarget) {
      state.confirmedSessionTarget = null;
      nextConfirmedSessionUuid = false;
    }
    if (nextInvalidateAuxNav) {
      state.auxNavEpoch++;
      state.auxNavLastConditionSig = '';
    }
    state.confirmedSessionUuid = nextConfirmedSessionUuid;
    if (nextConfirmedSessionUuid && state.lastReqTarget) {
      state.lastReqTarget = { ...state.lastReqTarget, allowTraceFallback: false };
    }
    state.sessionUrl = nextSessionUrl;
    state.turns = nextTurns;
    state.selectedTurnId = nextSelectedTurnId;
    state.selectedTraceId = nextSelectedTraceId;
    state.traceSelectionPinned = nextTraceSelectionPinned;
    state.turnSelectionPinned = nextTurnSelectionPinned;
    state.combineSessionMode = nextCombineSessionMode;
    state.combineTurnMode = nextCombineTurnMode;
    state.hasCommittedTarget = true;
    state.stageStatus = 'ready';
    state.stageError = null;
    if (!silent) state.foregroundLoading = false;

    // If active trace selection changed away from an in-flight or open trace-scoped/cost/system Inspector,
    // invalidate/refresh that Inspector while preserving same-target silent refreshes!
    {
      const nextActiveList = expectedActiveTraceIds();
      const nextActiveIds = new Set(nextActiveList);
      if (state.inspectorPendingTraceId && !nextActiveIds.has(state.inspectorPendingTraceId)) {
        state.inspectorSeq++;
        state.inspectorPendingTraceId = '';
      }
      const ins = document.getElementById('inspector-backdrop');
      if (ins && !ins.hidden) {
        if (state.inspectorOwnerTraceId && !nextActiveIds.has(state.inspectorOwnerTraceId)) {
          closeInspector();
        } else if (state.inspectorKind === 'cost') {
          if (areExpectedTracesLoaded()) {
            openCostBreakdownInspector(calculateConversationsCost(activeConversations(), state.pricing));
          } else {
            closeInspector();
          }
        } else if (state.inspectorKind === 'system') {
          const convsNow = activeConversations();
          if (!areExpectedTracesLoaded() || convsNow.length === 0) {
            closeInspector();
          } else {
            const nextSig = buildSystemInspectorSignature(convsNow);
            if (nextSig !== state.inspectorSystemSig) {
              openSystemPromptInspector(convsNow, {
                preserveMode: true,
                preserveTraceId: state.inspectorSystemTraceId,
              });
            }
          }
        }
      }
    }

    syncMediaVersionsForActive();
    const sysBtn = document.getElementById('btn-sys-prompt');
    const refBtn = document.getElementById('btn-refresh');
    if (sysBtn) sysBtn.disabled = false;
    if (refBtn) refBtn.disabled = false;

    const silentSnap = silent ? captureSilentUiSnapshot(stage) : null;
    renderSidebar();
    renderCompactNav();
    renderHeaderAndMetrics();
    renderActiveView();
    syncExportButtons(false);
    if (silent && silentSnap) {
      restoreSilentUiSnapshot(stage, silentSnap);
    }
    void resolveMediaForActive();
    void resolveMediaMetaForActive();
    notifyDrawerLoadedState();
    if (pendingAuxNav) {
      void hydrateAuxSessionNavigation({
        ...pendingAuxNav,
        targetGen: state.targetGen,
      });
    }

    // Scroll to specific observationId if requested
    if (observationId) {
      setTimeout(() => {
        if (seq !== state.loadSeq) return;
        const el = document.querySelector(`[data-obs-id="${CSS.escape(observationId)}"]`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 150);
    }
  } catch (err) {
    if (seq !== state.loadSeq) return;
    if (!silent) state.foregroundLoading = false;
    const refBtn = document.getElementById('btn-refresh');
    if (refBtn) refBtn.disabled = false;
    // P2-F: Judge silent failure preservation from committed snapshot state (works even on an empty Gallery tab!)
    const hasCommittedSnapshot = Boolean(state.hasCommittedTarget && state.stageStatus === 'ready' && areExpectedTracesLoaded());
    if (silent && hasCommittedSnapshot) {
      showToast(`自动刷新失败：${err.message}`);
      syncExportButtons(false);
      return;
    }
    syncExportButtons(false);
    state.stageStatus = 'error';
    state.stageError = {
      title: '加载失败',
      message: err.message,
      showOptions: true,
      retry: () => loadTarget({ ...reqTarget, forceRefresh: true }),
      reloadLatestConfig:
        err?.code === 'CONFIG_CHANGED'
          ? () => {
              const preservedCombineSession = Boolean(reqTarget.combineSessionMode || state.combineSessionMode);
              void reloadTargetWithLatestConfig(reqTarget, { combineSessionMode: preservedCombineSession });
            }
          : null,
    };
    renderStageErrorBox();
  }
}

function resolveTurnStartTime(turn) {
  if (!turn) return '';
  let bestIso = '';
  let bestMs = Infinity;
  const consider = (raw) => {
    if (!raw) return;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      if (ms < bestMs) {
        bestMs = ms;
        bestIso = raw;
      }
    } else if (!bestIso) {
      bestIso = raw;
    }
  };
  consider(turn.startTime);
  for (const tr of turn.traces || []) {
    consider(tr.startTime);
    const conv = tr.traceId ? state.loadedTraces.get(tr.traceId)?.conversation : null;
    consider(conv?.startTime);
  }
  return bestIso;
}

function renderSidebar() {
  document.getElementById('project-subtitle').textContent = state.project
    ? `${state.project.label || state.project.name} · ${state.project.name}`
    : state.baseUrl || 'Langfuse v4';

  const sessBox = document.getElementById('session-box');
  if (state.sessionId) {
    sessBox.hidden = false;
    document.getElementById('session-id-text').textContent = state.sessionId;
    const chatLink = document.getElementById('link-open-chat');
    const chatUrl = safeHttpHref(buildChatPageUrl(state.chatSites, state.sessionId));
    if (chatUrl) {
      chatLink.href = chatUrl;
      chatLink.hidden = false;
    } else {
      chatLink.removeAttribute('href');
      chatLink.hidden = true;
    }
    const lfSess = document.getElementById('link-open-lf-session');
    const safeSessUrl = safeHttpHref(state.sessionUrl);
    if (safeSessUrl) {
      lfSess.href = safeSessUrl;
      lfSess.hidden = false;
    } else {
      lfSess.removeAttribute('href');
      lfSess.hidden = true;
    }
  } else {
    sessBox.hidden = true;
  }

  const nav = document.getElementById('turns-nav');
  nav.innerHTML = '';
  const selectedListedInTurns = Boolean(
    state.selectedTraceId && state.turns.some((t) => (t.traces || []).some((tr) => tr.traceId === state.selectedTraceId)),
  );

  if (state.turns.length === 0 && state.selectedTraceId) {
    const conv = state.loadedTraces.get(state.selectedTraceId)?.conversation;
    const singleStartTxt = formatLocalDateTime(conv?.startTime);
    nav.innerHTML = `<div class="turn-nav-group">
      <div class="turn-nav-head">
        <div class="turn-nav-meta">
          <div class="turn-nav-title">单条 Trace</div>
          ${singleStartTxt ? `<div class="turn-nav-time" title="开始时间：${escapeHtml(singleStartTxt)}">${escapeHtml(singleStartTxt)}</div>` : ''}
        </div>
        <span>${formatDuration(conv?.metrics?.totalLatency)}</span>
      </div>
      <button class="trace-nav-item active">
        <div class="trace-nav-top"><span>${escapeHtml(conv?.opening?.roleLabel || 'Trace')}</span></div>
        <div class="trace-nav-preview">${escapeHtml(state.selectedTraceId)}</div>
      </button>
    </div>`;
  } else {
    if (!state.combineSessionMode && !state.combineTurnMode && state.selectedTraceId && !selectedListedInTurns) {
      const conv = state.loadedTraces.get(state.selectedTraceId)?.conversation;
      const singleStartTxt = formatLocalDateTime(conv?.startTime);
      const curGrp = document.createElement('div');
      curGrp.className = 'turn-nav-group';
      curGrp.innerHTML = `
        <div class="turn-nav-head">
          <div class="turn-nav-meta">
            <div class="turn-nav-title">单条 Trace</div>
            ${singleStartTxt ? `<div class="turn-nav-time" title="开始时间：${escapeHtml(singleStartTxt)}">${escapeHtml(singleStartTxt)}</div>` : ''}
          </div>
          <span>${formatDuration(conv?.metrics?.totalLatency)}</span>
        </div>
        <button class="trace-nav-item active" type="button">
          <div class="trace-nav-top"><span>${escapeHtml(conv?.opening?.roleLabel || 'Trace')}</span></div>
          <div class="trace-nav-preview">${escapeHtml(state.selectedTraceId)}</div>
        </button>`;
      nav.appendChild(curGrp);
    }
    if (state.turns.length >= 1) {
      const totalTraces = state.turns.reduce((acc, t) => acc + t.traces.length, 0);
      const totalSessLat = state.turns.reduce((acc, t) => acc + (t.totalLatency || 0), 0);
      const allBtn = document.createElement('button');
      allBtn.id = 'btn-combine-session';
      allBtn.className = `session-combine-btn${state.combineSessionMode ? ' active' : ''}`;
      allBtn.title = '按时间顺序串联当前 Session 的全部轮次，汇总整场总点数/费用、跨轮图片对比与整场导出';
      allBtn.innerHTML = `
        <span>📚 串联全部 ${state.turns.length} 轮 (${totalTraces} 条)</span>
        <span class="session-combine-lat">${formatDuration(totalSessLat)}</span>
      `;
      allBtn.onclick = async () => {
        state.combineSessionMode = true;
        state.combineTurnMode = false;
        state.selectedTurnId = '';
        state.selectedTraceId = '';
        state.traceSelectionPinned = false;
        state.turnSelectionPinned = false;
        await selectAndRenderTraces(getAllSessionTraceIds(), { sessionWide: true });
      };
      nav.appendChild(allBtn);
    }

    for (let i = state.turns.length - 1; i >= 0; i--) {
      const turn = state.turns[i];
      const grp = document.createElement('div');
      grp.className = 'turn-nav-group';

      const head = document.createElement('div');
      head.className = 'turn-nav-head';
      const turnStartTxt = formatLocalDateTime(resolveTurnStartTime(turn));
      head.innerHTML = `
        <div class="turn-nav-meta">
          <div class="turn-nav-title">第 ${turn.turnNum ?? '?'} 轮 · ${formatDuration(turn.totalLatency)}</div>
          ${turnStartTxt ? `<div class="turn-nav-time" title="本轮开始时间：${escapeHtml(turnStartTxt)}">${escapeHtml(turnStartTxt)}</div>` : ''}
        </div>`;

      if (turn.traces.length >= 1) {
        const combBtn = document.createElement('button');
        combBtn.className = `turn-combine-btn${!state.combineSessionMode && (state.combineTurnMode || state.turnSelectionPinned) && state.selectedTurnId === turn.turnId ? ' active' : ''}`;
        combBtn.textContent = turn.traces.length > 1 ? `串联 ${turn.traces.length} 条` : '本轮视图';
        combBtn.title = '将本轮主控 / Verifier / 重试按时间串联为一个完整对话流';
        combBtn.onclick = async () => {
          state.selectedTurnId = turn.turnId;
          state.combineSessionMode = false;
          state.combineTurnMode = turn.traces.length > 1;
          state.selectedTraceId = turn.traces[0].traceId;
          state.traceSelectionPinned = false;
          state.turnSelectionPinned = true;
          await selectAndRenderTraces(turn.traces.map((t) => t.traceId));
        };
        head.appendChild(combBtn);
      }
      grp.appendChild(head);

      for (const tr of turn.traces) {
        const item = document.createElement('button');
        const isActive =
          !state.combineSessionMode &&
          !state.combineTurnMode &&
          !state.turnSelectionPinned &&
          state.selectedTraceId === tr.traceId;
        item.className = `trace-nav-item${isActive ? ' active' : ''}`;
        const pillCls =
          tr.role === 'verifier'
            ? 'pill-purple'
            : (tr.role === 'retry' || tr.role === 'resume')
              ? 'pill-amber'
              : 'pill-green';
        const inlineEvals = Array.isArray(tr.inlineVerdicts) ? tr.inlineVerdicts : [];
        const latestEval = inlineEvals.length > 0 ? inlineEvals[inlineEvals.length - 1] : null;
        const evalBadgeHtml = latestEval
          ? (() => {
              const isPass = latestEval.pass === true || /PASS|ACCEPT|OK/i.test(String(latestEval.decision || ''));
              const tone = isPass ? 'pill-green' : 'pill-amber';
              const rndTxt = inlineEvals.length > 1 ? `×${inlineEvals.length} ` : '';
              const scTxt = latestEval.score != null
                ? `${latestEval.grade ? `${latestEval.grade}·` : ''}${latestEval.score}`
                : (latestEval.decision || `${inlineEvals.length}轮`);
              return `<span class="pill ${tone}" title="含 ${inlineEvals.length} 轮质量验收（最新：${escapeHtml(latestEval.decision || '')}）">⚖️ ${escapeHtml(rndTxt + scTxt)}</span>`;
            })()
          : '';
        item.innerHTML = `
          <div class="trace-nav-top">
            <span style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">
              <span class="pill ${pillCls}">${escapeHtml(tr.passLabel || tr.roleLabel)}</span>
              ${evalBadgeHtml}
            </span>
            <span style="font-family:ui-monospace,monospace;font-size:11px;color:var(--muted)">${formatDuration(tr.latency)}</span>
          </div>
          <div class="trace-nav-preview" title="${escapeHtml(tr.preview)}">${escapeHtml(tr.preview || tr.traceId)}</div>
        `;
        item.onclick = async () => {
          state.selectedTurnId = turn.turnId;
          state.combineSessionMode = false;
          state.combineTurnMode = false;
          state.selectedTraceId = tr.traceId;
          state.traceSelectionPinned = true;
          state.turnSelectionPinned = false;
          await selectAndRenderTraces([tr.traceId]);
        };
        grp.appendChild(item);
      }
      nav.appendChild(grp);
    }
  }

  renderStepsOutline();
}

function flashJumpTarget(el) {
  if (!el) return;
  el.classList.remove('is-jump-flash');
  void el.offsetWidth;
  el.classList.add('is-jump-flash');
}

function jumpToOutlineTarget({ traceId = '', stepIndex = null, obsId = '' } = {}) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  if (state.activeView === 'raw' && obsId) {
    const sel = traceId
      ? `[data-inspect-obs="${CSS.escape(obsId)}"][data-trace-id="${CSS.escape(traceId)}"]`
      : `[data-inspect-obs="${CSS.escape(obsId)}"]`;
    const row = stage.querySelector(sel);
    if (row) {
      let ancestor = row.closest('.raw-tree-item')?.parentElement?.closest('.raw-tree-item');
      while (ancestor) {
        if (ancestor.classList.contains('is-collapsed')) {
          ancestor.classList.remove('is-collapsed');
          const key = ancestor.dataset.rawNodeKey;
          if (key) state.rawCollapsedIds.delete(key);
          const btn = ancestor.querySelector(':scope > .raw-node-row > .raw-tree-toggle');
          if (btn) btn.setAttribute('aria-expanded', 'true');
        }
        ancestor = ancestor.parentElement?.closest('.raw-tree-item');
      }
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      flashJumpTarget(row);
      return;
    }
  }

  if (state.activeView !== 'conversation') switchView('conversation');
  const stepEl = stepIndex != null ? document.getElementById(`step-${traceId}-${stepIndex}`) : null;
  if (obsId) {
    const scope = stepEl || stage;
    const toolCard = scope.querySelector(`.tool-card[data-obs-id="${CSS.escape(obsId)}"]`);
    if (toolCard) {
      toolCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      flashJumpTarget(toolCard);
      return;
    }
  }
  if (stepEl) {
    stepEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    flashJumpTarget(stepEl);
  }
}

function renderStepsOutline() {
  const wrap = document.getElementById('steps-outline-wrap');
  const box = document.getElementById('steps-outline');
  if (state.stageStatus !== 'ready' || !areExpectedTracesLoaded()) {
    if (wrap) wrap.hidden = true;
    return;
  }
  const convs = activeConversations();
  if (convs.length === 0) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  box.innerHTML = '';

  const isSessionWide = state.combineSessionMode && state.turns.length > 1;
  let lastTurnKey = null;

  convs.forEach((conv, cIdx) => {
    if (isSessionWide) {
      const turnKey = conv.turnId || `turn-${conv.turnNum ?? cIdx}`;
      if (turnKey !== lastTurnKey) {
        lastTurnKey = turnKey;
        const turnIdx = state.turns.findIndex((t) => t.turnId === conv.turnId || t.traces.some((tr) => tr.traceId === conv.traceId));
        const turnObj = turnIdx >= 0 ? state.turns[turnIdx] : null;
        const tHeader = document.createElement('button');
        tHeader.className = 'step-outline-turn';
        const tLabel = `第 ${turnObj?.turnNum ?? conv.turnNum ?? (turnIdx + 1)} 轮`;
        tHeader.innerHTML = `<span>${escapeHtml(tLabel)}</span><span>${turnObj ? formatDuration(turnObj.totalLatency) : ''}</span>`;
        tHeader.onclick = () => {
          if (state.activeView !== 'conversation') switchView('conversation');
          const target = document.getElementById(`turn-section-${turnIdx >= 0 ? turnIdx : cIdx}`);
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        };
        box.appendChild(tHeader);
      }
    }

    const prefixTxt = isSessionWide
      ? (conv.opening?.role === 'verifier' ? 'V·' : conv.opening?.role === 'retry' ? 'R·' : '')
      : (convs.length > 1 ? `T${cIdx + 1}·` : '');

    for (const step of conv.steps) {
      if (!stepMatchesFilter(step)) continue;
      const tools = Array.isArray(step.tools) ? step.tools : [];
      const hasTools = tools.length > 0;
      const hasErr = tools.some((t) => t.status === 'error') || step.generation?.level === 'ERROR';
      const stepKey = `${conv.traceId || ''}|step-${step.stepIndex}`;
      const isCollapsed = hasTools && state.outlineCollapsedIds.has(stepKey);
      const stepTitle = formatStepOutlineTitle(step);
      const totalStepLat = (step.generation?.latency || 0) + tools.reduce((a, t) => a + (t.latency || 0), 0);

      const groupEl = document.createElement('div');
      groupEl.className = `step-outline-group${isCollapsed ? ' is-collapsed' : ''}`;

      const rowEl = document.createElement('div');
      rowEl.className = `step-outline-row${hasErr ? ' has-err' : ''}`;

      if (hasTools) {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'step-outline-toggle';
        toggleBtn.textContent = '▾';
        toggleBtn.title = '折叠/展开本步工具';
        toggleBtn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
        toggleBtn.onclick = (e) => {
          e.stopPropagation();
          const nowCollapsed = groupEl.classList.toggle('is-collapsed');
          toggleBtn.setAttribute('aria-expanded', nowCollapsed ? 'false' : 'true');
          if (nowCollapsed) state.outlineCollapsedIds.add(stepKey);
          else state.outlineCollapsedIds.delete(stepKey);
        };
        rowEl.appendChild(toggleBtn);
      } else {
        const leaf = document.createElement('span');
        leaf.className = 'step-outline-leaf';
        leaf.setAttribute('aria-hidden', 'true');
        leaf.textContent = '•';
        rowEl.appendChild(leaf);
      }

      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'step-outline-jump';
      jumpBtn.title = `${prefixTxt}#${step.stepIndex} ${stepTitle}`;
      jumpBtn.innerHTML = `
        <span class="step-outline-label">${escapeHtml(prefixTxt)}#${step.stepIndex} ${escapeHtml(stepTitle)}${hasErr ? ' ❌' : ''}</span>
        <span class="step-outline-lat">${formatDuration(totalStepLat)}</span>
      `;
      jumpBtn.onclick = () => {
        jumpToOutlineTarget({
          traceId: conv.traceId,
          stepIndex: step.stepIndex,
          obsId: step.generation?.id || '',
        });
      };
      rowEl.appendChild(jumpBtn);
      groupEl.appendChild(rowEl);

      if (hasTools) {
        const listEl = document.createElement('ul');
        listEl.className = 'step-outline-children';
        for (const t of tools) {
          const li = document.createElement('li');
          li.className = 'step-outline-child';
          const tBtn = document.createElement('button');
          tBtn.type = 'button';
          const tErr = t.status === 'error';
          tBtn.className = `step-outline-tool${tErr ? ' has-err' : ''}`;
          const detail = formatToolSemanticDetail(t, { maxLen: 64 });
          const subTag = t.subagentConversation?.steps?.length ? ` · 🤖${t.subagentConversation.steps.length}步` : '';
          const displayLabel = `${detail || t.name || 'tool'}${subTag}${tErr ? ' ❌' : ''}`;
          tBtn.title = `${t.name || ''}${detail ? ` · ${detail}` : ''}`;
          tBtn.innerHTML = `
            <span class="step-outline-tool-text">${escapeHtml(displayLabel)}</span>
            <span class="step-outline-lat">${formatDuration(t.latency)}</span>
          `;
          tBtn.onclick = () => {
            jumpToOutlineTarget({
              traceId: conv.traceId,
              stepIndex: step.stepIndex,
              obsId: t.id || '',
            });
          };
          li.appendChild(tBtn);
          listEl.appendChild(li);
        }
        groupEl.appendChild(listEl);
      }

      box.appendChild(groupEl);
    }

    const verdictList = Array.isArray(conv.verdicts) && conv.verdicts.length > 0
      ? conv.verdicts
      : (conv.verdict ? [conv.verdict] : []);
    verdictList.forEach((v, vIdx) => {
      const vBtn = document.createElement('button');
      const isPass = v.pass === true || /PASS|ACCEPT|OK/i.test(String(v.decision || ''));
      vBtn.className = `step-outline-item is-verdict${v.decision && !isPass ? ' has-err' : ''}`;
      const badge = v.score != null
        ? `${v.score}${v.grade ? `·${v.grade}` : ''}`
        : (v.decision || '');
      const roundLabel = v.verifyRound
        ? `第${v.verifyRound}轮验收`
        : (verdictList.length > 1 ? `验收 #${vIdx + 1}` : '裁决与打分表');
      const verdictDomId = verdictList.length > 1 ? `verdict-${conv.traceId}-${vIdx}` : `verdict-${conv.traceId}`;
      vBtn.innerHTML = `
        <span class="step-outline-label">${prefixTxt}⚖️ ${escapeHtml(roundLabel)}</span>
        <span class="step-outline-lat">${escapeHtml(badge)}</span>
      `;
      vBtn.onclick = () => {
        if (state.activeView !== 'conversation') switchView('conversation');
        const target = document.getElementById(verdictDomId) || document.getElementById(`verdict-${conv.traceId}`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      box.appendChild(vBtn);
    });
  });
}

function renderCompactNav() {
  const sel = document.getElementById('compact-trace-select');
  sel.innerHTML = '';
  const selectedListedInTurns = Boolean(
    state.selectedTraceId && state.turns.some((t) => (t.traces || []).some((tr) => tr.traceId === state.selectedTraceId)),
  );
  if (state.turns.length === 0 && state.selectedTraceId) {
    const conv = state.loadedTraces.get(state.selectedTraceId)?.conversation;
    const opt = document.createElement('option');
    opt.value = `trace||${state.selectedTraceId}`;
    opt.textContent = `单条 Trace · ${conv?.opening?.roleLabel || state.selectedTraceId.slice(0, 14)}`;
    opt.selected = true;
    sel.appendChild(opt);
    return;
  }
  if (!state.combineSessionMode && !state.combineTurnMode && state.selectedTraceId && !selectedListedInTurns) {
    const conv = state.loadedTraces.get(state.selectedTraceId)?.conversation;
    const optCur = document.createElement('option');
    optCur.value = `trace||${state.selectedTraceId}`;
    optCur.textContent = `单条 Trace · ${conv?.opening?.roleLabel || state.selectedTraceId.slice(0, 14)}`;
    optCur.selected = true;
    sel.appendChild(optCur);
  }
  const pinnedTurnMissing = Boolean(
    !state.combineSessionMode &&
    state.turnSelectionPinned &&
    state.selectedTurnId &&
    !state.turns.some((t) => t.turnId === state.selectedTurnId),
  );
  if (pinnedTurnMissing) {
    const optMissing = document.createElement('option');
    optMissing.value = `missing-turn:${state.selectedTurnId}`;
    optMissing.textContent = `指定轮次 ${state.selectedTurnId} · 暂无有效 Trace`;
    optMissing.selected = true;
    optMissing.disabled = true;
    sel.appendChild(optMissing);
  }
  if (state.turns.length >= 1) {
    const totalTraces = state.turns.reduce((acc, t) => acc + t.traces.length, 0);
    const totalLat = state.turns.reduce((acc, t) => acc + (t.totalLatency || 0), 0);
    const optSess = document.createElement('option');
    optSess.value = 'combine-session';
    optSess.textContent = `📚 串联全部 ${state.turns.length} 轮 · 整场 Session (共 ${totalTraces} 条 · ${formatDuration(totalLat)})`;
    optSess.selected = state.combineSessionMode;
    sel.appendChild(optSess);
  }
  for (let i = state.turns.length - 1; i >= 0; i--) {
    const turn = state.turns[i];
    if (turn.traces.length >= 1) {
      const optAll = document.createElement('option');
      const turnStartShort = formatLocalDateTime(resolveTurnStartTime(turn), { withYear: false });
      const timeSeg = turnStartShort ? ` · ${turnStartShort}` : '';
      optAll.value = `combine:${turn.turnId}`;
      optAll.textContent = turn.traces.length > 1
        ? `第 ${turn.turnNum ?? '?'} 轮${timeSeg} · 串联全部 ${turn.traces.length} 条 Trace (${formatDuration(turn.totalLatency)})`
        : `第 ${turn.turnNum ?? '?'} 轮${timeSeg} · 本轮视图 (1 条 · ${formatDuration(turn.totalLatency)})`;
      optAll.selected =
        !state.combineSessionMode &&
        (state.combineTurnMode || state.turnSelectionPinned) &&
        state.selectedTurnId === turn.turnId;
      sel.appendChild(optAll);
    }
    for (const tr of turn.traces) {
      const opt = document.createElement('option');
      opt.value = `trace|${turn.turnId}|${tr.traceId}`;
      opt.textContent = `第 ${turn.turnNum ?? '?'} 轮 · ${tr.passLabel || tr.roleLabel} (${formatDuration(tr.latency)})`;
      opt.selected =
        !state.combineSessionMode &&
        !state.combineTurnMode &&
        !state.turnSelectionPinned &&
        state.selectedTraceId === tr.traceId;
      sel.appendChild(opt);
    }
  }
}

function clearActiveTraceChrome() {
  const strip = document.getElementById('metrics-strip');
  if (strip) {
    strip.innerHTML = '';
    strip.hidden = true;
  }
  const filterBar = document.getElementById('filter-bar');
  if (filterBar) filterBar.hidden = true;
  const mediaPill = document.getElementById('media-count-pill');
  if (mediaPill) mediaPill.hidden = true;
  const openLfBtn = document.getElementById('btn-open-lf');
  if (openLfBtn) {
    openLfBtn.removeAttribute('href');
    openLfBtn.hidden = true;
  }
  const sysBtn = document.getElementById('btn-sys-prompt');
  if (sysBtn) sysBtn.disabled = true;
  const stepsWrap = document.getElementById('steps-outline-wrap');
  if (stepsWrap) stepsWrap.hidden = true;
}

async function selectAndRenderTraces(traceIds, { sessionWide = false } = {}) {
  const seq = ++state.loadSeq;
  state.foregroundLoading = true;
  state.targetGen++;
  state.metaSeq++;
  state.mediaInFlightById.clear();
  state.mediaMetaInFlight = new Set();
  state.compareUserTouched = false;
  state.compareLeftKey = '';
  state.compareRightKey = '';
  {
    const nextActiveIds = new Set(expectedActiveTraceIds());
    const ins = document.getElementById('inspector-backdrop');
    if (
      ins &&
      !ins.hidden &&
      (state.inspectorKind === 'cost' ||
        state.inspectorKind === 'system' ||
        (state.inspectorOwnerTraceId && !nextActiveIds.has(state.inspectorOwnerTraceId)))
    ) {
      closeInspector();
    }
  }
  // Synchronize lastReqTarget with the newly picked trace/turn/session so manual Refresh never reverts to the previous target!
  state.pendingSessionHint = null;
  state.auxNavEpoch++;
  state.auxNavLastConditionSig = '';
  state.lastReqTarget = {
    envId: state.envId,
    baseUrl: state.baseUrl,
    projectId: state.projectId,
    projectSlotIdx: state.activeProjectSlotIdx,
    preferredProjectId: state.preferredProjectId,
    sessionId: state.sessionId,
    traceId: (!state.combineSessionMode && !state.combineTurnMode && !state.turnSelectionPinned && state.traceSelectionPinned) ? state.selectedTraceId : '',
    turnId: (!state.combineSessionMode && state.turnSelectionPinned) ? state.selectedTurnId : '',
    observationId: '',
    combineSessionMode: Boolean(sessionWide || state.combineSessionMode),
    allowTraceFallback: false,
    configVersion: state.activeConfigVersion,
  };
  const refBtn = document.getElementById('btn-refresh');
  if (refBtn) refBtn.disabled = true;
  syncExportButtons(true);
  const missing = traceIds.filter((id) => !state.loadedTraces.has(id));
  if (missing.length > 0) {
    state.stageStatus = 'loading';
    state.stageError = null;
    state.stageLoadingText = sessionWide
      ? `正在加载整场多轮 Session（0 / ${traceIds.length} 条 Trace）…`
      : `正在加载 Trace…`;
    // Clear stale metrics, external Langfuse link, and System button immediately while keeping turns-nav intact
    clearActiveTraceChrome();
    renderSidebar();
    renderCompactNav();
    renderStageLoadingBox(state.stageLoadingText);
  }
  try {
    await loadTracesBatched(traceIds, false, {
      seq,
      envId: state.envId,
      baseUrl: state.baseUrl,
      projectId: state.projectId,
      projectSlotIdx: state.activeProjectSlotIdx,
      preferredProjectId: state.preferredProjectId,
      configVersion: state.activeConfigVersion,
      onProgress: sessionWide
        ? (done, total) => {
            if (seq !== state.loadSeq) return;
            state.stageLoadingText = `正在加载整场多轮 Session（${done} / ${total} 条 Trace）…`;
            const el = document.getElementById('loading-progress-text');
            if (el) el.textContent = state.stageLoadingText;
          }
        : null,
    });
    if (seq !== state.loadSeq) return;

    // Unified ownership reconciliation for sidebar / compact-nav selections:
    // - Explicit single-trace click: uses the exact same `resolveExplicitTraceOwnership` as deep-link loads;
    //   commits single-trace view immediately and hydrates owner Session navigation asynchronously (never overwriting newer targets!).
    // - Session/Turn combine click: keeps the user's Session intact, excludes drifted traces, and recomputes turn latency!
    const isExplicitSinglePick = Boolean(
      traceIds.length === 1 && state.traceSelectionPinned && !state.combineSessionMode && !state.combineTurnMode,
    );
    let pendingPickAuxNav = null;
    if (isExplicitSinglePick) {
      const pickedId = traceIds[0];
      const pickedRes = state.loadedTraces.get(pickedId);
      const { hasSessionField, discoveredPid, resolvedSessionId, explicitlyNoSession } = resolveExplicitTraceOwnership(
        pickedRes,
        state.sessionId,
      );
      const projectChanged = Boolean(discoveredPid && state.projectId && discoveredPid !== state.projectId);
      const sessionChanged = Boolean(hasSessionField && resolvedSessionId !== state.sessionId);
      if (projectChanged || sessionChanged || explicitlyNoSession) {
        if (pickedRes?.envId) state.envId = pickedRes.envId;
        state.baseUrl = pickedRes?.baseUrl || state.baseUrl;
        if (pickedRes?.project) {
          state.project = pickedRes.project;
          state.projectId = discoveredPid || state.projectId;
        }
        if (pickedRes?.configVersion != null) state.activeConfigVersion = pickedRes.configVersion;
        if (pickedRes?.projectSlotIdx !== undefined) state.activeProjectSlotIdx = pickedRes.projectSlotIdx;
        const prevSidBeforeSwitch = state.sessionId;
        state.confirmedSessionTarget = null;
        state.turns = [];
        state.selectedTurnId = '';
        if (explicitlyNoSession) {
          state.sessionId = '';
          state.pendingSessionHint = null;
          state.sessionUrl = '';
        } else if (hasSessionField && resolvedSessionId) {
          state.sessionId = resolvedSessionId;
          state.pendingSessionHint = null;
          state.sessionUrl = pickedRes?.langfuseSessionUrl || '';
          pendingPickAuxNav = {
            envId: state.envId,
            baseUrl: state.baseUrl,
            projectId: state.projectId,
            projectSlotIdx: state.activeProjectSlotIdx,
            configVersion: state.activeConfigVersion,
            sessionId: state.sessionId,
            activeTraceId: pickedId,
            turnIdHint: '',
            verifyMembership: false,
            forceRefresh: false,
          };
        } else {
          // Project changed and trace body omitted sessionId: verify membership before adopting prior project's Session!
          const hintSid = String(prevSidBeforeSwitch || '').trim();
          state.sessionId = '';
          state.sessionUrl = '';
          state.pendingSessionHint = hintSid
            ? {
                envId: state.envId || '',
                baseUrl: state.baseUrl || '',
                projectId: state.projectId || '',
                traceId: pickedId,
                sessionId: hintSid,
                turnId: '',
              }
            : null;
          if (hintSid) {
            pendingPickAuxNav = {
              envId: state.envId,
              baseUrl: state.baseUrl,
              projectId: state.projectId,
              projectSlotIdx: state.activeProjectSlotIdx,
              configVersion: state.activeConfigVersion,
              sessionId: hintSid,
              activeTraceId: pickedId,
              turnIdHint: '',
              verifyMembership: true,
              forceRefresh: false,
            };
          }
        }
        state.lastReqTarget = {
          envId: state.envId,
          baseUrl: state.baseUrl,
          projectId: state.projectId,
          projectSlotIdx: state.activeProjectSlotIdx,
          preferredProjectId: state.preferredProjectId,
          sessionId: state.sessionId || state.pendingSessionHint?.sessionId || '',
          traceId: pickedId,
          turnId: '',
          observationId: '',
          allowTraceFallback: false,
          configVersion: state.activeConfigVersion,
        };
      }
    } else if (state.sessionId) {
      let anyDrifted = false;
      for (const tid of traceIds) {
        const loaded = state.loadedTraces.get(tid);
        const { hasSessionField, declaredSid, discoveredPid } = resolveExplicitTraceOwnership(loaded, state.sessionId);
        const drifted =
          (hasSessionField && declaredSid !== state.sessionId) ||
          Boolean(state.projectId && discoveredPid && discoveredPid !== state.projectId);
        if (drifted) {
          anyDrifted = true;
          state.turns = excludeTraceFromTurnsList(state.turns, tid);
        }
      }
      if (anyDrifted && (state.combineTurnMode || state.turnSelectionPinned) && state.selectedTurnId) {
        const updatedTurn = state.turns.find((t) => t.turnId === state.selectedTurnId);
        if (!updatedTurn) {
          if (!state.turnSelectionPinned) state.selectedTurnId = '';
          state.selectedTraceId = '';
          state.combineTurnMode = false;
        } else {
          state.combineTurnMode = updatedTurn.traces.length > 1;
          state.selectedTraceId = updatedTurn.traces[0].traceId;
        }
      }
    }

    if (seq !== state.loadSeq) return;
    syncMediaVersionsForActive();
    state.foregroundLoading = false;
    state.stageStatus = 'ready';
    state.stageError = null;
    if (refBtn) refBtn.disabled = false;
    const sysBtn = document.getElementById('btn-sys-prompt');
    if (sysBtn) sysBtn.disabled = false;
    renderSidebar();
    renderCompactNav();
    renderHeaderAndMetrics();
    renderActiveView();
    syncExportButtons(false);
    void resolveMediaForActive();
    void resolveMediaMetaForActive();
    notifyDrawerLoadedState();
    if (pendingPickAuxNav) {
      void hydrateAuxSessionNavigation({
        ...pendingPickAuxNav,
        targetGen: state.targetGen,
      });
    }
  } catch (err) {
    if (seq !== state.loadSeq) return;
    state.foregroundLoading = false;
    if (refBtn) refBtn.disabled = false;
    clearActiveTraceChrome();
    renderSidebar();
    renderCompactNav();
    syncExportButtons(false);
    state.stageStatus = 'error';
    state.stageError = {
      title: '切换 Trace 失败',
      message: err.message,
      showOptions: false,
      retry: () => selectAndRenderTraces(traceIds, { sessionWide }),
      reloadLatestConfig:
        err?.code === 'CONFIG_CHANGED' && state.lastReqTarget
          ? () => {
              const preservedCombineSession = Boolean(sessionWide || state.lastReqTarget.combineSessionMode || state.combineSessionMode);
              void reloadTargetWithLatestConfig(state.lastReqTarget, { combineSessionMode: preservedCombineSession });
            }
          : null,
    };
    renderStageErrorBox();
  }
}

function renderHeaderAndMetrics() {
  if (state.stageStatus !== 'ready' || !areExpectedTracesLoaded()) {
    clearActiveTraceChrome();
    return;
  }
  const convs = activeConversations();
  const strip = document.getElementById('metrics-strip');
  const filterBar = document.getElementById('filter-bar');
  const openLfBtn = document.getElementById('btn-open-lf');
  const mediaPill = document.getElementById('media-count-pill');

  if (convs.length === 0) {
    clearActiveTraceChrome();
    return;
  }

  // Update Langfuse jump link
  const firstEntry = state.loadedTraces.get(convs[0].traceId);
  const rawJumpHref =
    (state.combineSessionMode || state.combineTurnMode) && state.sessionUrl
      ? state.sessionUrl
      : firstEntry
        ? (state.jumpMode === 'trace' ? firstEntry.langfuseTraceUrl : firstEntry.langfusePeekUrl)
        : '';
  const safeJumpHref = safeHttpHref(rawJumpHref);
  if (safeJumpHref) {
    openLfBtn.href = safeJumpHref;
    openLfBtn.hidden = false;
    openLfBtn.textContent = (state.combineSessionMode || state.combineTurnMode) && state.sessionUrl
      ? '↗ Langfuse Session'
      : '↗ 在 Langfuse 打开';
  } else {
    openLfBtn.removeAttribute('href');
    openLfBtn.hidden = true;
  }

  // Aggregate metrics across active conversations
  let totalLat = 0;
  let llmLat = 0;
  let execLat = 0;
  let otherToolLat = 0;
  let evalLat = 0;
  let evalCount = 0;
  let overheadLat = 0;
  let gens = 0;
  let tools = 0;
  let noise = 0;
  let errors = 0;
  const tok = { input: 0, output: 0, cacheRead: 0, reasoning: 0, total: 0 };

  for (const c of convs) {
    const m = c.metrics;
    totalLat += m.totalLatency;
    llmLat += m.llmLatency;
    execLat += m.executeLatency;
    otherToolLat += m.otherToolLatency;
    evalLat += Number(m.evaluatorLatency || 0);
    evalCount += Number(m.evaluatorCount || 0);
    overheadLat += m.overheadLatency;
    gens += m.generationCount;
    tools += m.toolCount;
    noise += m.noiseCount;
    errors += m.errorCount;
    tok.input += m.tokens.input;
    tok.output += m.tokens.output;
    tok.cacheRead += m.tokens.cacheRead;
    tok.reasoning += m.tokens.reasoning;
    tok.total += m.tokens.total;
  }

  const promptSum = tok.input + tok.cacheRead;
  const cachePct = promptSum > 0 ? Math.round((tok.cacheRead / promptSum) * 100) : 0;
  const sumParts = llmLat + execLat + otherToolLat + evalLat + overheadLat;
  const denom = Math.max(sumParts, totalLat, 0.001);
  const parallelOverlap = llmLat + execLat + otherToolLat + evalLat > totalLat * 1.05;
  const costSummary = calculateConversationsCost(convs, state.pricing);
  const cMode = state.costDisplayMode || 'points';
  const ptsLbl = costSummary.pointsLabel || '点数';

  let costChipHtml = '';
  if (costSummary.hasCost) {
    const mainCostStr = formatCostByMode(costSummary, cMode, { isTotal: true, pointsLabel: ptsLbl });
    let savedHint = '';
    if (cMode === 'points' && costSummary.savedByCachePoints >= 1) {
      savedHint = ` · 缓存省 ${escapeHtml(formatPoints(costSummary.savedByCachePoints, ptsLbl, { ceil: true }))}`;
    } else if (cMode === 'usd' && costSummary.savedByCacheUsd >= 0.0001) {
      savedHint = ` · 缓存省 ${escapeHtml(formatCost(costSummary.savedByCacheUsd, '$'))}`;
    } else if (cMode === 'cny' && costSummary.savedByCacheCny >= 0.0005) {
      savedHint = ` · 缓存省 ${escapeHtml(formatCost(costSummary.savedByCacheCny, '¥'))}`;
    }
    const warnTag = costSummary.unmatchedModels.length > 0
      ? ' · 含未匹配模型'
      : (costSummary.usedDefaultFallback ? ' · 含兜底价' : '');
    const allUnitsTip = `${formatPoints(costSummary.totalPointsRaw, ptsLbl, { ceil: true })} · ${formatCost(costSummary.totalCostUsd, '$')} USD · ${formatCost(costSummary.totalCostCny, '¥')} CNY（点击查看明细）`;
    costChipHtml = `
      <span class="cost-group">
        <button type="button" class="metric-chip cost" id="btn-cost-breakdown" title="${escapeHtml(allUnitsTip)}">💰 费用 <strong>${escapeHtml(mainCostStr)}</strong>${savedHint}${warnTag}</button>
        <span class="cost-mode-switch" role="group" aria-label="切换费用单位">
          <button type="button" class="cost-mode-btn${cMode === 'points' ? ' active' : ''}" data-cost-mode="points" title="按业务${escapeHtml(ptsLbl)}显示">${escapeHtml(ptsLbl)}</button>
          <button type="button" class="cost-mode-btn${cMode === 'usd' ? ' active' : ''}" data-cost-mode="usd" title="按美元上游成本显示">$</button>
          <button type="button" class="cost-mode-btn${cMode === 'cny' ? ' active' : ''}" data-cost-mode="cny" title="按人民币上游成本显示">¥</button>
        </span>
      </span>`;
  } else if (isPricingPopulated(state.pricing)) {
    const zeroTip = tok.total === 0
      ? '本条 Trace 未产生 LLM Token 消耗（0 费用）'
      : '未能匹配模型单价，点击查看计费明细';
    costChipHtml = `<button type="button" class="metric-chip cost-muted" id="btn-cost-breakdown" title="${escapeHtml(zeroTip)}">💰 费用 <strong>0 ${escapeHtml(ptsLbl)}</strong>${tok.total === 0 ? ' · 无 Token' : ''}</button>`;
  } else {
    costChipHtml = `<button type="button" class="metric-chip cost-muted" id="btn-cost-breakdown" title="点击导入 pricing.local.json 即可实时核算点数 / 美元 / 人民币费用">💰 费用 <strong>未配置单价</strong></button>`;
  }

  const allMedia = getAllActiveMedia();
  if (allMedia.length > 0) {
    mediaPill.textContent = String(allMedia.length);
    mediaPill.hidden = false;
  } else {
    mediaPill.hidden = true;
  }

  strip.hidden = false;
  filterBar.hidden = state.activeView !== 'conversation';

  const firstMeta = convs[0]?.traceMeta || null;
  const hasSyntheticRoot = convs.some((c) => c.isSyntheticRoot);
  const runtimeChips = [];
  if (hasSyntheticRoot) {
    runtimeChips.push(`<span class="metric-chip" style="border-color:rgba(217,119,6,0.45);color:var(--amber)" title="该 Trace 仍在执行中或根 Span 未落库，已自动按孤儿子节点重建完整调用树">⏳ <strong>运行中 / 无根Span重建</strong></span>`);
  }
  if (firstMeta?.appVersion) {
    runtimeChips.push(`<span class="metric-chip" title="客户端/应用版本">🖥 <strong>v${escapeHtml(firstMeta.appVersion.replace(/^v/i, ''))}</strong></span>`);
  }
  if (firstMeta?.permissionMode) {
    runtimeChips.push(`<span class="metric-chip" title="桌面端起跑权限档位">🔐 <strong>${escapeHtml(firstMeta.permissionMode)}</strong></span>`);
  }
  if (firstMeta?.thinkingTag && firstMeta.thinkingTag !== 'none' && firstMeta.thinkingTag !== 'off') {
    runtimeChips.push(`<span class="metric-chip" title="思考档位">💭 <strong>${escapeHtml(firstMeta.thinkingTag)}</strong></span>`);
  }

  strip.innerHTML = `
    <div class="metrics-row">
      ${state.combineSessionMode && state.turns.length > 1 ? `<span class="metric-chip session-scope">📚 整场 <strong>${state.turns.length}</strong> 轮 (${convs.length} 条)</span>` : ''}
      ${runtimeChips.join('')}
      <span class="metric-chip">⏱ 总耗时 <strong>${formatDuration(totalLat)}</strong></span>
      <span class="metric-chip">🧠 LLM <strong>${gens}</strong> 步</span>
      <span class="metric-chip">🔧 工具 <strong>${tools}</strong> 次</span>
      ${evalCount > 0 ? `<span class="metric-chip" style="border-color:rgba(139,92,246,0.4);color:var(--purple)">⚖️ 验收 <strong>${evalCount}</strong> 轮 (${formatDuration(evalLat)})</span>` : ''}
      <span class="metric-chip">🧹 已折叠噪音 <strong>${noise}</strong> 个</span>
      <span class="metric-chip">📊 Tokens <strong>${formatNumber(tok.total)}</strong> (Cache <strong>${cachePct}%</strong>${tok.reasoning ? ` · 思考 ${formatNumber(tok.reasoning)}` : ''})</span>
      ${costChipHtml}
      ${errors > 0 ? `<span class="metric-chip err" id="btn-jump-err">❌ <strong>${errors}</strong> 个报错 (点击筛选)</span>` : `<span class="metric-chip ok">✅ 无工具报错</span>`}
    </div>
    <div class="waterfall-wrap">
      <div class="waterfall-bar">
        <div class="wf-llm" style="width:${((llmLat / denom) * 100).toFixed(1)}%" title="LLM 推理: ${formatDuration(llmLat)}"></div>
        <div class="wf-exec" style="width:${((execLat / denom) * 100).toFixed(1)}%" title="execute / 生图 / MCP: ${formatDuration(execLat)}"></div>
        <div class="wf-tool" style="width:${((otherToolLat / denom) * 100).toFixed(1)}%" title="其他工具: ${formatDuration(otherToolLat)}"></div>
        ${evalLat > 0 ? `<div class="wf-eval" style="width:${((evalLat / denom) * 100).toFixed(1)}%" title="质量验收 (Evaluator): ${formatDuration(evalLat)}"></div>` : ''}
        <div class="wf-other" style="width:${((overheadLat / denom) * 100).toFixed(1)}%" title="框架调度: ${formatDuration(overheadLat)}"></div>
      </div>
      <div class="waterfall-legend">
        <span><i class="wf-dot wf-llm"></i>LLM 推理 ${formatDuration(llmLat)}</span>
        <span><i class="wf-dot wf-exec"></i>execute / 生图 / MCP ${formatDuration(execLat)}</span>
        <span><i class="wf-dot wf-tool"></i>文件与其他工具 ${formatDuration(otherToolLat)}</span>
        ${evalLat > 0 ? `<span><i class="wf-dot wf-eval"></i>质量验收 ${formatDuration(evalLat)}</span>` : ''}
        ${overheadLat > 0.2 ? `<span><i class="wf-dot wf-other"></i>调度/中间件 ${formatDuration(overheadLat)}</span>` : ''}
        ${parallelOverlap ? `<span>(含并行工具调用累计耗时)</span>` : ''}
      </div>
    </div>
  `;

  document.getElementById('btn-cost-breakdown')?.addEventListener('click', () => {
    openCostBreakdownInspector(costSummary);
  });

  strip.querySelectorAll('[data-cost-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.costMode;
      if (!next || next === state.costDisplayMode) return;
      state.costDisplayMode = next;
      try { localStorage.setItem(COST_MODE_STORAGE_KEY, next); } catch {}
      renderHeaderAndMetrics();
      renderActiveView();
    });
  });

  document.getElementById('btn-jump-err')?.addEventListener('click', () => {
    state.onlyIssues = !state.onlyIssues;
    document.getElementById('chk-only-issues').checked = state.onlyIssues;
    renderStepsOutline();
    if (state.activeView !== 'conversation') switchView('conversation');
    else renderActiveView();
  });
}

function langfuseObsDeepLink(conv, obsId) {
  if (!state.baseUrl || !state.projectId) return '';
  const raw = state.jumpMode === 'trace'
    ? buildLangfuseTraceUrl(state.baseUrl, state.projectId, conv.traceId, {
        observationId: obsId,
        timestamp: conv.startTime,
      })
    : buildLangfusePeekUrl(state.baseUrl, state.projectId, conv.traceId, {
        rootObsId: conv.rootObsId,
        observationId: obsId,
        timestamp: conv.startTime,
      });
  return safeHttpHref(raw);
}

function renderObsLinkHtml(conv, obsId, text, extraAttrs = '') {
  const href = langfuseObsDeepLink(conv, obsId);
  if (!href) return '';
  return `<a class="mini-link"${extraAttrs ? ` ${extraAttrs}` : ''} href="${escapeHtml(href)}" target="_blank" rel="noopener">${text}</a>`;
}

function renderMediaStrip(mediaList, traceScope = '') {
  if (!mediaList || mediaList.length === 0) return '';
  const mutableBaseCounts = new Map();
  const items = mediaList.map((m, idx) => {
    const url = getMediaUrl(m);
    const errState = getMediaErrorState(m);
    const cap = m.label || m.pathHint || m.mediaId;
    let occIdx = null;
    if (!m?._stableKey && !hasReliableMediaId(m) && !(m?.sha256 || m?.contentHash) && (safeHttpHref(m?.url) || m?.url)) {
      const base = getMutableMediaBaseKey(m, traceScope);
      occIdx = mutableBaseCounts.get(base) || 0;
      mutableBaseCounts.set(base, occIdx + 1);
    }
    const itemKey = getMediaStableKey(m, idx, traceScope, occIdx);
    const tagBadge = m.tag
      ? `<span class="media-tag media-tag-${escapeHtml(m.tagKind || 'artifact')}">${escapeHtml(m.tag)}</span>`
      : '';
    if (url) {
      const signedMid = m.mediaId && !getDirectMediaUrl(m) ? m.mediaId : '';
      const signedMidAttr = signedMid ? ` data-media-id="${escapeHtml(signedMid)}" data-lightbox-media-id="${escapeHtml(signedMid)}"` : '';
      return `
        <div class="media-thumb" data-lightbox-url="${escapeHtml(url)}" data-lightbox-cap="${escapeHtml(cap)}" data-lightbox-key="${escapeHtml(itemKey)}"${signedMidAttr}>
          ${tagBadge}
          <img src="${escapeHtml(url)}" alt="${escapeHtml(cap)}" loading="lazy" decoding="async"${signedMid ? ` data-media-id="${escapeHtml(signedMid)}"` : ''} />
          <div class="media-thumb-cap" title="${escapeHtml(cap)}">${escapeHtml(cap)}</div>
          ${renderMediaMetaBadge(url, getMediaDigest(m))}
        </div>`;
    }
    const placeholderHtml = errState.error
      ? `❌ ${escapeHtml(errState.error)}${errState.canRetry ? '<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>' : ''}`
      : '🖼 加载图片中…';
    return `
      <div class="media-thumb"${m.mediaId ? ` data-media-slot="${escapeHtml(m.mediaId)}" data-media-id="${escapeHtml(m.mediaId)}" data-media-cap="${escapeHtml(cap)}" data-media-key="${escapeHtml(itemKey)}"` : ''}${errState.canRetry && m.mediaId ? ` data-retry-media="${escapeHtml(m.mediaId)}" title="点击重新加载图片"` : ''}>
        ${tagBadge}
        <div class="media-placeholder">${placeholderHtml}</div>
        <div class="media-thumb-cap">${escapeHtml(cap)}</div>
      </div>`;
  });
  return `<div class="media-strip">${items.join('')}</div>`;
}

function renderStructuredToolView(sv, { hasInlineVerdict = false } = {}) {
  if (!sv || typeof sv !== 'object') return '';

  if (sv.kind === 'deliverables' && Array.isArray(sv.items) && sv.items.length > 0) {
    const iconOf = (k) => (k === 'image' ? '🖼' : k === 'model' ? '🧊' : k === 'document' ? '📄' : k === 'archive' ? '🗜' : '📎');
    const rows = sv.items.map((it) => {
      const sizeStr = it.size ? formatBytes(it.size) : '';
      const safeUrl = safeHttpHref(it.url);
      const linkHtml = safeUrl
        ? `<a class="mini-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener">↗ 打开</a>`
        : '';
      return `
        <div class="deliver-item">
          <span class="deliver-icon">${iconOf(it.kind)}</span>
          <div class="deliver-meta">
            <div class="deliver-title" title="${escapeHtml(it.path)}">${escapeHtml(it.title)}</div>
            <div class="deliver-sub">${escapeHtml(it.shortPath)}${sizeStr ? ` · ${escapeHtml(sizeStr)}` : ''}${it.kind ? ` · ${escapeHtml(it.kind)}` : ''}</div>
          </div>
          ${linkHtml}
        </div>`;
    });
    return `
      <div class="structured-box deliver-list">
        <div class="structured-head">📦 交付成品清单 (${sv.items.length} 项)${sv.groupTitle ? ` · ${escapeHtml(sv.groupTitle)}` : ''}</div>
        ${rows.join('')}
      </div>`;
  }

  if (sv.kind === 'todos' && Array.isArray(sv.items) && sv.items.length > 0) {
    const iconOf = (st) => (st === 'completed' || st === 'done' ? '✅' : st === 'in_progress' ? '🔄' : '⬜');
    const rows = sv.items.map((it) => `
      <div class="todo-row status-${escapeHtml(it.status)}">
        <span class="todo-icon">${iconOf(it.status)}</span>
        <span class="todo-text">${escapeHtml(it.content)}</span>
      </div>`);
    return `
      <div class="structured-box todo-checklist">
        <div class="structured-head">📋 任务执行计划 (${sv.items.length} 步)</div>
        ${rows.join('')}
      </div>`;
  }

  if (sv.kind === 'ask_user' && Array.isArray(sv.questions) && sv.questions.length > 0) {
    const rows = sv.questions.map((q, idx) => {
      const opts = Array.isArray(q.options) ? q.options : [];
      const optChips = opts
        .map((o) => `<span class="pill pill-gray">${escapeHtml(typeof o === 'string' ? o : (o?.label || o?.title || JSON.stringify(o)))}</span>`)
        .join('');
      return `
        <div class="ask-q-item">
          <div class="ask-q-title">${idx + 1}. ${escapeHtml(q.question || q.title || JSON.stringify(q))}</div>
          ${optChips ? `<div class="ask-q-opts">${optChips}</div>` : ''}
        </div>`;
    });
    return `
      <div class="structured-box ask-user-box">
        <div class="structured-head">❓ 向用户发起需求澄清 (${sv.questions.length} 题)</div>
        ${rows.join('')}
      </div>`;
  }

  if (sv.kind === 'draw_param_draft') {
    const entries = Object.entries(sv.params || {});
    const kvRows = entries.map(([k, v]) => {
      const valStr = typeof v === 'string' ? v : JSON.stringify(v);
      return `<tr><td class="draft-k">${escapeHtml(k)}</td><td class="draft-v">${escapeHtml(valStr)}</td></tr>`;
    }).join('');
    const errHtml = sv.errors?.length
      ? `<div class="draft-errors">${sv.errors.map((e) => `<div>⚠ ${escapeHtml(typeof e === 'string' ? e : JSON.stringify(e))}</div>`).join('')}</div>`
      : '';
    const notesHtml = sv.reviewNotes?.length
      ? `<div class="draft-notes">${sv.reviewNotes.map((n) => `<div>💡 ${escapeHtml(String(n))}</div>`).join('')}</div>`
      : '';
    return `
      <div class="structured-box draft-card${sv.failed ? ' is-failed' : ''}">
        <div class="structured-head">
          <span>🎛 参数草稿${sv.primaryId ? ` · ${escapeHtml(sv.primaryId)}` : ''}</span>
          <span style="display:flex;gap:5px;align-items:center">
            ${sv.modelCode ? `<span class="pill pill-indigo">${escapeHtml(sv.modelCode)}</span>` : ''}
            ${sv.schemaVersion ? `<span class="pill pill-gray">v${escapeHtml(sv.schemaVersion)}</span>` : ''}
          </span>
        </div>
        ${errHtml}
        ${kvRows ? `<table class="draft-table"><tbody>${kvRows}</tbody></table>` : ''}
        ${notesHtml}
      </div>`;
  }

  if (sv.kind === 'deliver_deferred') {
    const itemsHtml = (sv.items || []).length > 0
      ? `<div class="deliver-deferred-meta">${sv.items.map((it) => `<span class="pill pill-gray" title="${escapeHtml(it.path)}">📄 ${escapeHtml(it.title || it.shortPath)}</span>`).join('')}${sv.remainingQuota ? `<span class="pill pill-teal">剩余配额 ${escapeHtml(sv.remainingQuota)}</span>` : ''}</div>`
      : (sv.remainingQuota ? `<div class="deliver-deferred-meta"><span class="pill pill-teal">剩余配额 ${escapeHtml(sv.remainingQuota)}</span></div>` : '');
    if (hasInlineVerdict) {
      return itemsHtml ? `<div class="structured-box deliver-deferred-box" style="padding:8px 10px">${itemsHtml}</div>` : '';
    }
    const pills = [
      sv.decision ? `<span class="pill pill-amber">${escapeHtml(sv.decision)}</span>` : '',
      sv.grade ? `<span class="pill pill-purple">档位 ${escapeHtml(sv.grade)}</span>` : '',
      sv.score != null ? `<span class="pill pill-blue">综合分 ${escapeHtml(String(sv.score))}</span>` : '',
      sv.stage1Score != null ? `<span class="pill pill-gray">S1=${escapeHtml(String(sv.stage1Score))}</span>` : '',
      sv.stage2Score != null ? `<span class="pill pill-gray">S2=${escapeHtml(String(sv.stage2Score))}</span>` : '',
    ].filter(Boolean).join('');
    return `
      <div class="structured-box deliver-deferred-box">
        <div class="structured-head">
          <span>🔁 交付已被验收门禁退回${sv.round ? `（第 ${escapeHtml(String(sv.round))} 轮）` : ''}</span>
          <span style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">${pills}</span>
        </div>
        ${sv.summary ? `<div class="deliver-deferred-summary">${escapeHtml(sv.summary)}</div>` : ''}
        ${itemsHtml}
      </div>`;
  }

  if (sv.kind === 'goal_plan') {
    const doList = (sv.doItems || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('');
    const keepList = (sv.keepItems || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('');
    return `
      <div class="structured-box goal-plan-box">
        <div class="structured-head">🎯 任务目标规划 (goal.json)</div>
        ${sv.deliverable ? `<div class="goal-plan-deliverable">交付目标：${escapeHtml(sv.deliverable)}</div>` : ''}
        <div class="goal-plan-cols">
          ${doList ? `<div><div class="goal-plan-col-title">✅ 执行重点 (do)</div><ul class="goal-plan-list">${doList}</ul></div>` : ''}
          ${keepList ? `<div><div class="goal-plan-col-title">🔒 保持不变 (keep)</div><ul class="goal-plan-list">${keepList}</ul></div>` : ''}
        </div>
      </div>`;
  }

  if (sv.kind === 'structure_check') {
    const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '-');
    const hintsHtml = (sv.hints || []).length > 0
      ? `<div style="margin-top:6px;font-size:12px;color:var(--amber)">⚠ ${sv.hints.map((h) => escapeHtml(h)).join('；')}</div>`
      : '';
    return `
      <div class="structured-box struct-check-box">
        <div class="structured-head">📐 结构对齐检测</div>
        <div class="struct-check-metrics">
          <span class="pill ${sv.alignedRecall >= 0.8 ? 'pill-green' : 'pill-amber'}">Aligned Recall ${escapeHtml(pct(sv.alignedRecall))}</span>
          <span class="pill pill-blue">Recall ${escapeHtml(pct(sv.recall))}</span>
          <span class="pill pill-indigo">Precision ${escapeHtml(pct(sv.precision))}</span>
          ${sv.scale != null ? `<span class="pill pill-gray">Scale ${escapeHtml(String(sv.scale))}</span>` : ''}
          ${sv.dx != null || sv.dy != null ? `<span class="pill pill-gray">Δ(${escapeHtml(String(sv.dx ?? 0))}, ${escapeHtml(String(sv.dy ?? 0))})</span>` : ''}
        </div>
        ${hintsHtml}
      </div>`;
  }

  return '';
}

function isMarkdownToolOutput(tool) {
  if (!tool || !tool.outputText || tool.status === 'error') return false;
  if (tool.name === 'read_rewrite_doc') return true;
  if (/技能文档/.test(String(tool.badge?.text || ''))) return true;
  if (tool.semanticKind === 'file_read' || tool.name === 'read_file' || tool.name === 'get_file_content') {
    const fp = String(tool.args?.file_path || tool.args?.path || tool.pathHint || tool.summary || '');
    if (/\.(md|markdown)(\b|$)/i.test(fp)) return true;
  }
  return false;
}

function renderMarkdownToolBody(rawText) {
  const MAX_MD_LEN = 24000;
  const truncated = rawText.length > MAX_MD_LEN;
  const src = truncated ? rawText.slice(0, MAX_MD_LEN) : rawText;
  const parsed = parseMarkdownDocument(src);
  const fmHtml = parsed.frontmatter.length > 0
    ? `<div class="md-frontmatter">${parsed.frontmatter
        .map(
          (f) => `<div class="md-fm-row"><span class="md-fm-k">${escapeHtml(f.key)}</span><span class="md-fm-v">${escapeHtml(f.value)}</span></div>`,
        )
        .join('')}</div>`
    : '';
  const bodyHtml = parsed.body ? renderMarkdown(parsed.body) : '';
  const truncHint = truncated
    ? `<p class="md-p" style="color:var(--muted);font-size:12px">…（共 ${formatNumber(rawText.length)} 字符，已展示前 ${formatNumber(MAX_MD_LEN)} 字符，可点「复制输出」或「JSON」查看完整原文）</p>`
    : '';
  return {
    lineRange: parsed.lineRange,
    html: `${fmHtml}${bodyHtml}${truncHint}` || `<p class="md-p" style="color:var(--muted)">(空文档)</p>`,
  };
}

function renderToolCard(tool, conv, stepKey, stepIndexHint = 0, renderDepth = 0) {
  const latCls = tool.latency >= 30 ? 'very-slow' : tool.latency >= 15 ? 'slow' : '';
  const badgeTone = tool.badge?.tone || 'gray';
  const hasRichView = Boolean(tool.structuredView);
  const expanded =
    state.expandAllTools ||
    tool.status === 'error' ||
    tool.status === 'deferred' ||
    tool.media.length > 0 ||
    tool.semanticKind === 'subagent' ||
    tool.semanticKind === 'deliver' ||
    tool.semanticKind === 'deliver_deferred' ||
    tool.semanticKind === 'todos' ||
    tool.semanticKind === 'draw_draft' ||
    tool.semanticKind === 'ask_user';
  const cardId = `tool-${stepKey}-${tool.id}`;

  let bodyHtml = '';

  // Inline Evaluator Verifier strip when an EVALUATOR span ran inside this tool step
  if (tool.evaluatorVerdict) {
    const ev = tool.evaluatorVerdict;
    const isPass = ev.pass === true || /PASS|ACCEPT|OK/i.test(String(ev.decision || ''));
    const multiVerdicts = Array.isArray(conv.verdicts) && conv.verdicts.length > 1;
    const targetDomId = multiVerdicts
      ? `verdict-${conv.traceId}-${ev.verdictIndex ?? 0}`
      : `verdict-${conv.traceId}`;
    const roundLbl = ev.verifyRound ? `第 ${ev.verifyRound} 轮质量验收` : '质量验收';
    const subCountTxt = ev.stage1?.scoredItems?.length ? ` · ${ev.stage1.scoredItems.length} 项缺陷` : '';
    bodyHtml += `
      <div class="inline-verdict-strip ${isPass ? 'is-pass' : 'is-fail'}">
        <div class="inline-verdict-left">
          <strong>⚖️ ${escapeHtml(roundLbl)}</strong>
          ${ev.decision ? `<span class="pill ${isPass ? 'pill-green' : 'pill-amber'}">${escapeHtml(ev.decision)}</span>` : ''}
          ${ev.grade ? `<span class="pill pill-purple">档位 ${escapeHtml(ev.grade)}</span>` : ''}
          ${ev.score != null ? `<span class="pill pill-blue">${escapeHtml(String(ev.score))} 分</span>` : ''}
          ${ev.stage1Score != null && ev.stage2Score != null ? `<span class="pill pill-gray">S1=${escapeHtml(String(ev.stage1Score))} · S2=${escapeHtml(String(ev.stage2Score))}</span>` : ''}
          ${ev.latency ? `<span class="pill pill-gray">⏱ ${formatDuration(ev.latency)}</span>` : ''}
          ${subCountTxt ? `<span class="pill pill-red">${escapeHtml(subCountTxt.trim())}</span>` : ''}
        </div>
        <div style="display:flex;gap:6px;align-items:center">
          <button type="button" class="mini-link" data-jump-verdict="${escapeHtml(targetDomId)}">↓ 完整打分表</button>
          ${ev.obsId ? `<button type="button" class="mini-link" data-inspect-obs="${escapeHtml(ev.obsId)}" data-trace-id="${escapeHtml(conv.traceId)}">验收 JSON</button>` : ''}
        </div>
        ${ev.summary ? `<div class="inline-verdict-summary">${escapeHtml(ev.summary)}</div>` : ''}
      </div>`;
  }

  // VisualEvidence / Tool artifact images (annotations, grids, generated outputs, deliverables, viewports)
  if (tool.media.length > 0) {
    bodyHtml += renderMediaStrip(tool.media.map((m) => ({
      ...m,
      obsId: m.obsId || tool.id || '',
      stepIndex: m.stepIndex ?? stepIndexHint,
      pathHint: m.pathHint || m.path || tool.pathHint,
      label: m.label || (tool.pathHint ? `${tool.name} · ${tool.pathHint}` : tool.summary),
    })), conv.traceId || '');
  }

  // Rich plugin structured views (deliver v2, deliver_deferred, goal_plan, structure_check, write_todos, ask_user, fill_draft)
  if (hasRichView) {
    bodyHtml += renderStructuredToolView(tool.structuredView, { hasInlineVerdict: Boolean(tool.evaluatorVerdict) });
  }

  // Execute command box
  if (tool.name === 'execute' && tool.args?.command) {
    bodyHtml += `
      <div class="code-block-wrap">
        <div class="code-block-head">
          <span>$ command</span>
          <button class="mini-link" data-copy-text="${escapeHtml(tool.args.command)}">复制命令</button>
        </div>
        <pre class="code-block">${escapeHtml(tool.args.command)}</pre>
      </div>`;
  }

  // Plugin code / prompt preview (MCP Blender/SketchUp/3dsMax scripts or generate_image prompt)
  if (tool.codePreview?.code) {
    bodyHtml += `
      <div class="code-block-wrap">
        <div class="code-block-head">
          <span>${tool.codePreview.lang === 'text' ? '📝' : '💻'} ${escapeHtml(tool.codePreview.label || '代码')} (${tool.codePreview.code.length} 字符)</span>
          <button class="mini-link" data-copy-text="${escapeHtml(tool.codePreview.code)}">复制</button>
        </div>
        <pre class="code-block${tool.codePreview.lang === 'text' ? ' light-pre' : ''}">${escapeHtml(tool.codePreview.code)}</pre>
      </div>`;
  }

  // write_file / edit_file content preview
  if (tool.detailPreview) {
    const isJson = tool.detailPreview.trim().startsWith('{') || tool.detailPreview.trim().startsWith('[');
    let formatted = tool.detailPreview;
    if (isJson) {
      try { formatted = JSON.stringify(JSON.parse(tool.detailPreview), null, 2); } catch { /* keep */ }
    }
    bodyHtml += `
      <div class="code-block-wrap">
        <div class="code-block-head">
          <span>📄 ${escapeHtml(tool.args?.file_path || '文件内容')} (${formatted.length} 字符)</span>
          <button class="mini-link" data-copy-text="${escapeHtml(formatted)}">复制内容</button>
        </div>
        <pre class="code-block light-pre">${escapeHtml(formatted)}</pre>
      </div>`;
  }

  // Structured soft/hard tool error highlight
  if (tool.primaryJson && tool.primaryJson.ok === false) {
    bodyHtml += `
      <div class="tool-err-banner">
        <strong>报错摘要：</strong>${escapeHtml(tool.primaryJson.error || JSON.stringify(tool.primaryJson))}
        ${tool.primaryJson.hint ? `<div style="margin-top:4px;opacity:0.9">💡 ${escapeHtml(tool.primaryJson.hint)}</div>` : ''}
      </div>`;
  } else if (tool.status === 'error' && tool.errorReason) {
    bodyHtml += `
      <div class="tool-err-banner">
        <strong>报错摘要：</strong>${escapeHtml(tool.errorReason)}
      </div>`;
  }

  // Output text (collapse under a toggle when structuredView already presents the main content)
  const hideRawByDefault =
    hasRichView &&
    (tool.semanticKind === 'todos' ||
      tool.semanticKind === 'draw_draft' ||
      tool.semanticKind === 'deliver' ||
      tool.semanticKind === 'deliver_deferred' ||
      tool.structuredView?.kind === 'goal_plan');
  const supportsMdView = !hideRawByDefault && isMarkdownToolOutput(tool);
  const toolFmtKey = `${conv.traceId || ''}|${tool.id || ''}`;
  const activeToolFmt = supportsMdView
    ? (state.toolOutputFmtByKey.get(toolFmtKey) === 'raw' ? 'raw' : 'md')
    : 'raw';
  if (tool.outputText) {
    const clipped = tool.outputText.length > 4000
      ? `${tool.outputText.slice(0, 4000)}\n\n… (共 ${tool.outputText.length} 字符，点右上角「JSON」查看完整原文)`
      : tool.outputText;
    if (hideRawByDefault) {
      bodyHtml += `
        <details class="raw-out-collapse" data-details-key="tool-raw:${escapeHtml(conv.traceId)}:${escapeHtml(tool.id)}">
          <summary>查看原始工具返回 (${tool.outputText.length} 字符)</summary>
          <pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(clipped)}</pre>
        </details>`;
    } else if (supportsMdView) {
      const mdDoc = renderMarkdownToolBody(tool.outputText);
      const rangeBadge = mdDoc.lineRange ? ` · ${escapeHtml(mdDoc.lineRange)}` : '';
      bodyHtml += `
        <div class="code-block-wrap">
          <div class="code-block-head">
            <span>📖 文档内容${rangeBadge} (${tool.outputText.length} 字符)</span>
            <button class="mini-link" data-copy-text="${escapeHtml(tool.outputText)}">复制输出</button>
          </div>
          <div class="tool-md-body" data-tool-fmt-pane="md"${activeToolFmt === 'md' ? '' : ' hidden'}>${mdDoc.html}</div>
          <pre class="code-block light-pre" data-tool-fmt-pane="raw"${activeToolFmt === 'raw' ? '' : ' hidden'}>${escapeHtml(clipped)}</pre>
        </div>`;
    } else {
      bodyHtml += `
        <div class="code-block-wrap">
          <div class="code-block-head">
            <span>输出返回 (${tool.outputText.length} 字符)</span>
            <button class="mini-link" data-copy-text="${escapeHtml(tool.outputText)}">复制输出</button>
          </div>
          <pre class="code-block light-pre">${escapeHtml(clipped)}</pre>
        </div>`;
    }
  }

  // Nested Subagent conversation (for `task` tool); cap visual recursion depth in UI while keeping full tree for pricing/export
  if (tool.subagentConversation) {
    const sub = tool.subagentConversation;
    const nestedHtml = renderDepth < 32
      ? sub.steps.map((st) => renderStepCard(st, conv, `${stepKey}-sub-${tool.id}`, renderDepth + 1)).join('')
      : `<div style="font-size:12px;color:var(--muted)">嵌套层数超过 32 层，已在界面折叠（完整费用与全部 Span 树已计入统计，可切至「原始 Span 树」查看）</div>`;
    bodyHtml += `
      <details class="subagent-box" data-details-key="tool-subagent:${escapeHtml(conv.traceId)}:${escapeHtml(tool.id)}" open>
        <summary>🤖 子代理执行流 (${sub.steps.length} 步 · ${formatDuration(sub.metrics.totalLatency)})</summary>
        <div style="margin-top:10px;display:flex;flex-direction:column;gap:10px">
          ${nestedHtml}
        </div>
      </details>`;
  }

  return `
    <div class="tool-card status-${tool.status}" data-obs-id="${escapeHtml(tool.id)}">
      <div class="tool-head" data-toggle-target="${escapeHtml(cardId)}">
        <div class="tool-head-left">
          <span class="tool-name">${escapeHtml(tool.name)}</span>
          <span class="tool-summary">${escapeHtml(tool.summary)}</span>
          ${tool.badge ? `<span class="pill pill-${badgeTone}">${escapeHtml(tool.badge.text)}</span>` : ''}
        </div>
        <div class="tool-head-right">
          ${supportsMdView ? `
          <div class="seg-switch seg-switch-xs" role="tablist" aria-label="文档显示格式" data-tool-fmt-switch="${escapeHtml(cardId)}" data-tool-fmt-key="${escapeHtml(toolFmtKey)}">
            <button type="button" class="seg-btn${activeToolFmt === 'md' ? ' active' : ''}" data-tool-fmt="md" role="tab" aria-selected="${activeToolFmt === 'md' ? 'true' : 'false'}" title="Markdown 渲染视图">MD</button>
            <button type="button" class="seg-btn${activeToolFmt === 'raw' ? ' active' : ''}" data-tool-fmt="raw" role="tab" aria-selected="${activeToolFmt === 'raw' ? 'true' : 'false'}" title="原始纯文本视图">原文</button>
          </div>` : ''}
          <span class="lat-badge ${latCls}">${formatDuration(tool.latency)}</span>
          <button class="mini-link" data-inspect-obs="${escapeHtml(tool.id)}" data-trace-id="${escapeHtml(conv.traceId)}">JSON</button>
          ${renderObsLinkHtml(conv, tool.id, '↗', 'title="定位到 Langfuse 原 Span"')}
        </div>
      </div>
      <div id="${escapeHtml(cardId)}" class="tool-body" ${expanded ? '' : 'hidden'}>
        ${bodyHtml || '<div style="color:var(--muted);font-size:12px">(无额外输出)</div>'}
      </div>
    </div>`;
}

function stepMatchesFilter(step) {
  if (state.onlyIssues) {
    const hasErr =
      step.tools.some((t) => t.status === 'error' || t.status === 'deferred' || (t.evaluatorVerdict && !t.evaluatorVerdict.pass)) ||
      step.generation?.level === 'ERROR';
    const isSlow =
      (step.generation?.latency || 0) >= 15 ||
      step.tools.some((t) => (t.latency || 0) >= 15 || (t.evaluatorVerdict?.latency || 0) >= 15);
    if (!hasErr && !isSlow) return false;
  }
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    step.generation?.text || '',
    ...(step.generation?.thinking || []),
    ...step.tools.map((t) => `${t.name} ${t.summary} ${t.args?.command || ''} ${t.detailPreview || ''} ${t.outputText || ''} ${t.evaluatorVerdict?.decision || ''} ${t.evaluatorVerdict?.summary || ''}`),
  ]
    .join('\n')
    .toLowerCase();
  return hay.includes(q);
}

function renderStepCard(step, conv, prefix = '', renderDepth = 0) {
  if (!stepMatchesFilter(step)) return '';
  const g = step.generation;
  const hasErr = step.tools.some((t) => t.status === 'error') || g?.level === 'ERROR';
  const stepDomId = prefix ? `step-${prefix}-${step.stepIndex}` : `step-${conv.traceId}-${step.stepIndex}`;

  const tokStr = g
    ? `in ${formatNumber(g.usage.input)}${g.usage.cacheRead ? ` + cache ${formatNumber(g.usage.cacheRead)}` : ''}${g.usage.cacheWrite ? ` + cw ${formatNumber(g.usage.cacheWrite)}` : ''} → out ${formatNumber(g.usage.output)}${g.usage.reasoning ? ` (think ${formatNumber(g.usage.reasoning)})` : ''}`
    : '';
  const stepCost = g ? calculateGenerationCost(g, state.pricing, { defaultProvider: conv.traceMeta?.providerHint || '' }) : null;
  let stepCostHtml = '';
  if (stepCost?.hasCost) {
    const cMode = state.costDisplayMode || 'points';
    const ptsLbl = stepCost.pointsLabel || '点数';
    const badgeLabel = formatCostByMode(stepCost, cMode, { isTotal: false, pointsLabel: ptsLbl });
    const tipParts = [
      `三口径: ${formatPoints(stepCost.points, ptsLbl)} / ${formatCost(stepCost.costUsd, '$')} / ${formatCost(stepCost.costCny, '¥')}`,
    ];
    if (stepCost.source === 'local_pricing') {
      const b = cMode === 'points' ? stepCost.breakdownPoints : (cMode === 'usd' ? stepCost.breakdownUsd : stepCost.breakdownCny);
      const fmtPart = (v) => (cMode === 'points' ? formatPoints(v, ptsLbl) : formatCost(v, cMode === 'usd' ? '$' : '¥'));
      if (b.input > 0) tipParts.push(`输入 ${fmtPart(b.input)}`);
      if (b.cacheRead > 0) tipParts.push(`缓存读 ${fmtPart(b.cacheRead)}`);
      if (b.cacheWrite > 0) tipParts.push(`缓存写 ${fmtPart(b.cacheWrite)}`);
      if (b.output > 0) tipParts.push(`输出 ${fmtPart(b.output)}`);
      if (b.reasoning > 0) tipParts.push(`思考 ${fmtPart(b.reasoning)}`);
      const savedVal = cMode === 'points' ? stepCost.savedByCachePoints : (cMode === 'usd' ? stepCost.savedByCacheUsd : stepCost.savedByCacheCny);
      if (savedVal >= (cMode === 'points' ? 0.05 : 0.0001)) tipParts.push(`缓存省 ${fmtPart(savedVal)}`);
      const ruleTag = stepCost.rule
        ? `${stepCost.rule.provider ? `${stepCost.rule.provider}/` : ''}${stepCost.rule.model}`
        : '';
      if (ruleTag) tipParts.push(`规则: ${ruleTag} (${stepCost.matchedBy})`);
    } else {
      tipParts.push('来源: Langfuse 原生费用');
    }
    stepCostHtml = `<span class="cost-badge${stepCost.matchedBy === 'default' ? ' is-fallback' : ''}" title="${escapeHtml(tipParts.join(' · '))}">${escapeHtml(badgeLabel)}${stepCost.matchedBy === 'default' ? ' 兜底' : ''}</span>`;
  }

  let body = '';

  // Newly injected visual media in GENERATION input (collapse when >4 images or >3 historical images on first LLM step, incl. Step 2 after resumed tool)
  if (g?.newMedia?.length) {
    if (g.newMedia.length > 4 || (step.stepIndex <= 2 && g.newMedia.length > 3)) {
      body += `
        <details data-details-key="step-media:${escapeHtml(conv.traceId)}:${escapeHtml(g.id || stepDomId)}" style="border:1px solid var(--border);border-radius:9px;padding:7px 11px;background:var(--surface-2)">
          <summary style="cursor:pointer;font-size:12px;font-weight:700;color:var(--teal)">
            📚 多轮上下文历史 / 批量视觉图片 (${g.newMedia.length} 张，点击展开预览 · 也可在「图片对比」标签查看)
          </summary>
          <div style="margin-top:8px">${renderMediaStrip(g.newMedia, conv.traceId || '')}</div>
        </details>`;
    } else {
      body += `
        <div>
          <div style="font-size:11.5px;font-weight:700;color:var(--teal);margin-bottom:4px">👁 本步新进入模型视野的图片 (${g.newMedia.length})</div>
          ${renderMediaStrip(g.newMedia, conv.traceId || '')}
        </div>`;
    }
  }

  // Thinking blocks
  if (state.showThinking && g?.thinking?.length) {
    const thinkText = g.thinking.join('\n\n');
    body += `
      <details class="thinking-box" data-details-key="step-thinking:${escapeHtml(conv.traceId)}:${escapeHtml(g.id || stepDomId)}" open>
        <summary>
          <span>💭 Thinking 深度思考</span>
          <span style="font-weight:500;opacity:0.8">${thinkText.length} 字符${g.usage.reasoning ? ` · ${formatNumber(g.usage.reasoning)} tokens` : ''}</span>
        </summary>
        <div class="thinking-content">${renderMarkdown(thinkText)}</div>
      </details>`;
  }

  // Model error status banner (when generation itself failed with level === 'ERROR')
  if (g?.level === 'ERROR' && g?.statusMessage) {
    body += `
      <div class="gen-error-banner">
        <strong>❌ 模型调用报错：</strong>${escapeHtml(g.statusMessage)}
      </div>`;
  }

  // Model prose output
  if (g?.text) {
    body += `<div class="assistant-text">${renderMarkdown(g.text)}</div>`;
  }

  // Tool calls paired in this step
  if (step.tools.length > 0) {
    body += step.tools.map((t) => renderToolCard(t, conv, stepDomId, step.stepIndex, renderDepth)).join('');
  } else if (g?.toolCalls?.length) {
    // Fallback if tool observations weren't flushed yet (e.g. still running!)
    body += g.toolCalls
      .map(
        (tc) => `
        <div class="tool-card status-running">
          <div class="tool-head">
            <div class="tool-head-left">
              <span class="tool-name">${escapeHtml(tc.name)}</span>
              <span class="pill pill-amber">⏳ 执行中或尚未上报工具返回</span>
            </div>
          </div>
          <div class="tool-body"><pre class="code-block light-pre">${escapeHtml(JSON.stringify(tc.args, null, 2))}</pre></div>
        </div>`,
      )
      .join('');
  }

  return `
    <article id="${escapeHtml(stepDomId)}" class="step-card${hasErr ? ' has-error' : ''}" data-obs-id="${escapeHtml(g?.id || '')}">
      <div class="step-head">
        <div class="step-head-left">
          <span class="step-num">Step ${step.stepIndex}</span>
          ${g?.model ? `<span class="pill pill-indigo">${escapeHtml(g.model)}</span>` : ''}
          ${g ? `<span class="lat-badge ${g.latency >= 30 ? 'very-slow' : g.latency >= 15 ? 'slow' : ''}">${g.latency == null ? '未知' : formatDuration(g.latency)}</span>` : ''}
          ${g?.ttft ? `<span class="step-meta">TTFT ${formatDuration(g.ttft)}</span>` : ''}
          ${tokStr ? `<span class="step-meta">${tokStr}</span>` : ''}
          ${stepCostHtml}
        </div>
        <div class="step-head-actions">
          ${g ? `<button class="mini-link" data-inspect-context="${escapeHtml(g.id)}" data-trace-id="${escapeHtml(conv.traceId)}">🔍 完整上下文 (${g.totalInputMessages}条)</button>` : ''}
          ${g ? renderObsLinkHtml(conv, g.id, '↗ 原 Span') : ''}
        </div>
      </div>
      <div class="step-body">${body || `<div style="color:var(--muted);font-size:12px">(模型返回空内容${g?.usage?.output ? ` · output ${g.usage.output} tokens` : ''})</div>`}</div>
    </article>`;
}

function renderSingleConversation(conv, idx, total) {
  const op = conv.opening;
  const parts = [];

  if (total > 1 || op.role !== 'main') {
    const cls = op.role === 'verifier' ? 'verifier' : op.role === 'retry' ? 'retry' : '';
    const icon = op.role === 'verifier' ? '🔍' : op.role === 'retry' ? '🔁' : '🚀';
    const traceCost = calculateConversationsCost([conv], state.pricing);
    const traceCostTxt = traceCost.hasCost
      ? ` · ${formatCostByMode(traceCost, state.costDisplayMode || 'points', { isTotal: true })}`
      : '';
    parts.push(`
      <div class="trace-banner ${cls}">
        <span>${icon} 阶段 ${idx + 1}/${total} · ${escapeHtml(op.roleLabel)}</span>
        <div style="display:flex;align-items:center;gap:8px;font-weight:500">
          <span>${formatDuration(conv.metrics.totalLatency)} · ${conv.steps.length} 步${escapeHtml(traceCostTxt)}</span>
          ${renderObsLinkHtml(conv, conv.rootObsId, '↗ Langfuse 原 Trace')}
        </div>
      </div>`);
  }

  // Opening / User Bubble
  const cardCls =
    op.role === 'retry'
      ? 'retry-card'
      : op.role === 'verifier'
        ? 'verifier-card'
        : op.role === 'resume'
          ? 'resume-card'
          : '';
  const kickerTitle =
    op.role === 'verifier'
      ? '🔍 Verifier 独立验收任务'
      : op.role === 'retry'
        ? '🔁 Verifier 退回意见（触发重试）'
        : op.role === 'resume'
          ? '▶ 中断续跑（用户确认 / 澄清作答）'
          : '👤 用户输入';

  const pillItems = [];
  if (op.scene) {
    if (op.scene.tool) pillItems.push(`<span class="pill pill-indigo">场景：${escapeHtml(op.scene.tool)}</span>`);
    if (op.scene.drawMode) pillItems.push(`<span class="pill pill-purple">模式：${escapeHtml(op.scene.drawMode.toUpperCase())}</span>`);
    if (op.scene.entry) pillItems.push(`<span class="pill pill-gray">入口：${escapeHtml(op.scene.entry)}</span>`);
  }
  if (op.verifierFeedback) {
    const vf = op.verifierFeedback;
    if (vf.decision) pillItems.push(`<span class="pill pill-red">决策：${escapeHtml(vf.decision)}</span>`);
    if (vf.grade) pillItems.push(`<span class="pill pill-amber">档位：${escapeHtml(vf.grade)}</span>`);
    if (vf.score != null) pillItems.push(`<span class="pill pill-blue">分数：${escapeHtml(String(vf.score))}</span>`);
  }
  if (op.uploadedImages?.length) {
    op.uploadedImages.forEach((im, imIdx) => {
      const matched = findOpeningMediaForRef(im, conv);
      const refObj = matched || im;
      const url = getMediaUrl(refObj);
      const cap = `[输入原图] 图${im.index}: ${im.name}`;
      const signedMid = !getDirectMediaUrl(refObj) && refObj?.mediaId ? refObj.mediaId : '';
      const itemKey = getMediaStableKey(refObj, imIdx, conv.traceId || '');
      if (url) {
        pillItems.push(
          `<button type="button" class="pill pill-teal pill-clickable" data-lightbox-url="${escapeHtml(url)}" data-lightbox-cap="${escapeHtml(cap)}" data-lightbox-key="${escapeHtml(itemKey)}"${signedMid ? ` data-media-id="${escapeHtml(signedMid)}" data-lightbox-media-id="${escapeHtml(signedMid)}"` : ''} title="点击放大查看输入原图 · ${escapeHtml(im.path)}">🖼 图${escapeHtml(String(im.index))}: ${escapeHtml(im.name)} 🔍</button>`,
        );
      } else if (matched?.mediaId || im.mediaId) {
        const mid = matched?.mediaId || im.mediaId;
        const errState = getMediaErrorState(refObj);
        const pLabel = `🖼 图${im.index}: ${im.name}`;
        if (errState.error && errState.canRetry) {
          pillItems.push(
            `<button type="button" class="pill pill-red pill-clickable" data-retry-media="${escapeHtml(mid)}" data-media-pill="${escapeHtml(mid)}" data-pill-label="${escapeHtml(pLabel)}" data-pill-tone="teal" data-pill-cap="${escapeHtml(cap)}" data-pill-key="${escapeHtml(itemKey)}" data-pill-path="${escapeHtml(im.path || '')}" title="${escapeHtml(errState.error)} — 点击重试加载 · ${escapeHtml(im.path)}">${escapeHtml(pLabel)} ↻</button>`,
          );
        } else if (errState.error) {
          pillItems.push(
            `<span class="pill pill-red" title="${escapeHtml(errState.error)} · ${escapeHtml(im.path)}">${escapeHtml(pLabel)} ⚠</span>`,
          );
        } else {
          pillItems.push(
            `<span class="pill pill-teal" data-media-pill="${escapeHtml(mid)}" data-pill-label="${escapeHtml(pLabel)}" data-pill-tone="teal" data-pill-cap="${escapeHtml(cap)}" data-pill-key="${escapeHtml(itemKey)}" data-pill-path="${escapeHtml(im.path || '')}" title="正在加载输入原图… · ${escapeHtml(im.path)}">${escapeHtml(pLabel)} ⏳</span>`,
          );
        }
      } else {
        pillItems.push(
          `<span class="pill pill-teal" title="${escapeHtml(im.path)}（当前 Trace 中未捕获此图二进制或 URL）">🖼 图${escapeHtml(String(im.index))}: ${escapeHtml(im.name)}</span>`,
        );
      }
    });
  }
  if (op.attachedFiles?.length) {
    op.attachedFiles.forEach((f, fIdx) => {
      const ico = f.isImage ? '🖼' : '📄';
      if (f.isImage) {
        const matched = findOpeningMediaForRef(f, conv);
        const refObj = matched || f;
        const url = getMediaUrl(refObj);
        const cap = `[输入原图] ${f.name}`;
        const signedMid = !getDirectMediaUrl(refObj) && refObj?.mediaId ? refObj.mediaId : '';
        const itemKey = getMediaStableKey(refObj, fIdx, conv.traceId || '');
        if (url) {
          pillItems.push(
            `<button type="button" class="pill pill-blue pill-clickable" data-lightbox-url="${escapeHtml(url)}" data-lightbox-cap="${escapeHtml(cap)}" data-lightbox-key="${escapeHtml(itemKey)}"${signedMid ? ` data-media-id="${escapeHtml(signedMid)}" data-lightbox-media-id="${escapeHtml(signedMid)}"` : ''} title="点击放大查看输入原图 · ${escapeHtml(f.path)}">${ico} ${escapeHtml(f.name)} 🔍</button>`,
          );
          return;
        } else if (matched?.mediaId || f.mediaId) {
          const mid = matched?.mediaId || f.mediaId;
          const errState = getMediaErrorState(refObj);
          const pLabel = `${ico} ${f.name}`;
          if (errState.error && errState.canRetry) {
            pillItems.push(
              `<button type="button" class="pill pill-red pill-clickable" data-retry-media="${escapeHtml(mid)}" data-media-pill="${escapeHtml(mid)}" data-pill-label="${escapeHtml(pLabel)}" data-pill-tone="blue" data-pill-cap="${escapeHtml(cap)}" data-pill-key="${escapeHtml(itemKey)}" data-pill-path="${escapeHtml(f.path || '')}" title="${escapeHtml(errState.error)} — 点击重试加载 · ${escapeHtml(f.path)}">${escapeHtml(pLabel)} ↻</button>`,
            );
          } else if (errState.error) {
            pillItems.push(
              `<span class="pill pill-red" title="${escapeHtml(errState.error)} · ${escapeHtml(f.path)}">${escapeHtml(pLabel)} ⚠</span>`,
            );
          } else {
            pillItems.push(
              `<span class="pill pill-blue" data-media-pill="${escapeHtml(mid)}" data-pill-label="${escapeHtml(pLabel)}" data-pill-tone="blue" data-pill-cap="${escapeHtml(cap)}" data-pill-key="${escapeHtml(itemKey)}" data-pill-path="${escapeHtml(f.path || '')}" title="正在加载输入原图… · ${escapeHtml(f.path)}">${escapeHtml(pLabel)} ⏳</span>`,
            );
          }
          return;
        }
      }
      pillItems.push(
        `<span class="pill pill-blue" title="${escapeHtml(f.path)}${f.isImage ? '（当前 Trace 中未捕获此图二进制或 URL）' : ''}">${ico} ${escapeHtml(f.name)}</span>`,
      );
    });
  }
  if (op.dateText) {
    pillItems.push(`<span class="pill pill-gray">📅 ${escapeHtml(op.dateText)}</span>`);
  }
  const extraPills = pillItems.length ? `<div class="scene-row">${pillItems.join('')}</div>` : '';
  const openingMediaList = collectOpeningDisplayMedia(conv);

  const ctxKindCount = new Map();
  const ctxBlocksHtml = (op.contextBlocks || [])
    .map((blk) => {
      const baseTag = blk.id || `${blk.kind || ''}:${blk.title || ''}`;
      const occ = (ctxKindCount.get(baseTag) || 0) + 1;
      ctxKindCount.set(baseTag, occ);
      const blkKey = blk.id
        ? `opening-ctx:${conv.traceId || idx}:id:${blk.id}`
        : `opening-ctx:${conv.traceId || idx}:${baseTag}:${occ}`;
      return `
      <details class="opening-ctx-box" data-details-key="${escapeHtml(blkKey)}">
        <summary>${escapeHtml(blk.title)} (${blk.content.length} 字符)</summary>
        <pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(blk.content)}</pre>
      </details>`;
    })
    .join('');

  const rawDisp = op.displayText || '';
  const lineCount = rawDisp.split(/\r?\n/).length;
  const shouldClampUserText = rawDisp.length > 900 || lineCount > 16;
  const userTextId = `user-txt-${escapeHtml(conv.traceId || idx)}`;
  const userTextHtml = shouldClampUserText
    ? `<div class="user-text-wrap">
        <div id="${userTextId}" class="user-text is-clamped">${escapeHtml(rawDisp)}</div>
        <button type="button" class="user-text-toggle" data-expand-user-text="${userTextId}" data-char-count="${rawDisp.length}">展开全部用户输入 (${formatNumber(rawDisp.length)} 字符)</button>
      </div>`
    : `<div class="user-text">${escapeHtml(rawDisp)}</div>`;

  parts.push(`
    <section class="user-card ${cardCls}">
      <div class="card-kicker">
        <span>${kickerTitle}</span>
        <span style="font-family:ui-monospace,monospace;font-weight:400">${conv.turnId ? escapeHtml(conv.turnId) : escapeHtml(conv.traceId.slice(0, 14))}</span>
      </div>
      ${userTextHtml}
      ${extraPills}
      ${openingMediaList.length ? renderMediaStrip(openingMediaList, conv.traceId || '') : ''}
      ${ctxBlocksHtml}
      ${op.systemNotes ? `<details class="opening-ctx-box" data-details-key="opening-notes:${escapeHtml(conv.traceId || idx)}"><summary>查看系统注入的输入图片路径与指令</summary><pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(op.systemNotes)}</pre></details>` : ''}
    </section>`);

  // ReAct Steps (strict chronological order matching the Agent's execution flow)
  const renderedSteps = conv.steps.map((st) => renderStepCard(st, conv)).filter(Boolean);
  if (renderedSteps.length === 0 && (state.searchQuery || state.onlyIssues)) {
    parts.push(`<div class="state-box" style="margin:20px auto">当前筛选条件下没有匹配的步骤</div>`);
  } else {
    parts.push(...renderedSteps);
  }

  // Trace-level / root / wrapper error banner (e.g. user_stopped or crash before Step 1)
  if (conv.traceError) {
    const te = conv.traceError;
    const alreadyShownInGen = conv.steps.some(
      (s) => s.generation?.level === 'ERROR' && s.generation?.statusMessage && te.statusMessage && s.generation.statusMessage.slice(0, 60) === te.statusMessage.slice(0, 60),
    );
    if (!alreadyShownInGen || conv.steps.length === 0) {
      const isUserStop = /user_stopped|用户停止|AbortError/i.test(te.statusMessage || '');
      parts.push(`
        <section class="trace-error-card${isUserStop ? ' is-stopped' : ''}">
          <div class="trace-error-head">
            <span>${isUserStop ? '⏹ Trace 已主动停止' : '❌ Trace 执行异常中断'} <span class="pill ${isUserStop ? 'pill-amber' : 'pill-red'}">${escapeHtml(te.obsType)} · ${escapeHtml(te.obsName)}</span></span>
            <div style="display:flex;gap:6px;align-items:center">
              <button type="button" class="mini-link" data-inspect-obs="${escapeHtml(te.obsId)}" data-trace-id="${escapeHtml(conv.traceId)}">JSON</button>
              ${renderObsLinkHtml(conv, te.obsId, '↗ 原 Span')}
            </div>
          </div>
          <div class="trace-error-msg">${escapeHtml(te.statusMessage || '未知错误')}</div>
        </section>`);
    }
  }

  // Verifier Verdict + Stage 1 / Stage 2 visual scoring card(s) at the end of the trace
  const verdictList = Array.isArray(conv.verdicts) && conv.verdicts.length > 0
    ? conv.verdicts
    : (conv.verdict ? [conv.verdict] : []);
  verdictList.forEach((v, vIdx) => {
    parts.push(renderVerdictCard(v, conv.traceId, vIdx, verdictList.length));
  });

  // Final Answer Card (if not already the lone text of the last step without tools)
  const lastStep = conv.steps[conv.steps.length - 1];
  const alreadyShownAsLast = lastStep && lastStep.tools.length === 0 && lastStep.generation?.text === conv.finalAnswer;
  if (conv.finalAnswer && !alreadyShownAsLast && op.role !== 'verifier') {
    parts.push(`
      <section class="final-card">
        <div class="card-kicker">
          <span style="color:var(--green)">✅ 最终回复</span>
        </div>
        <div class="assistant-text">${renderMarkdown(conv.finalAnswer)}</div>
      </section>`);
  }

  return parts.join('\n');
}

function renderVerdictCard(v, traceId, verdictIdx = 0, totalVerdicts = 1) {
  const isPass = v.pass === true || /PASS|ACCEPT|OK/i.test(String(v.decision || ''));
  const s1 = v.stage1;
  const s2 = v.stage2;
  const tel = v.telemetry;
  const cardDomId = totalVerdicts > 1 ? `verdict-${traceId || 'v'}-${verdictIdx}` : `verdict-${traceId || 'v'}`;
  const keySuffix = totalVerdicts > 1 ? `${traceId}:${verdictIdx}` : `${traceId}`;

  const styleLabel = (mode) => {
    if (mode === 'photorealistic') return '写实摄影 (photorealistic)';
    if (mode === 'non_photorealistic') return '非写实 / 图纸 (non_photorealistic)';
    return mode || '-';
  };

  let stage1Html = '';
  if (s1) {
    const guardrailBlocked = s1.guardrailPass === false || s1.passed === false;
    const scoreTierTone = s1.passed ? 'pill-green' : 'pill-amber';
    const guardrailTone = s1.guardrailPass === false ? 'pill-red' : (s1.passed ? 'pill-green' : 'pill-amber');
    const guardrailText = s1.guardrailPass === false
      ? '方案 3 护栏：触发拦截'
      : (s1.passed ? '方案 3 护栏：通过' : '方案 3 护栏：总分未达标');

    const metaChips = [];
    if (s1.autoClasses?.length) {
      metaChips.push(`<span class="v-chip v-chip-blue">类别：${escapeHtml(s1.autoClasses.map((c) => c.label).join(' + '))}</span>`);
    }
    if (s1.styleMode) {
      metaChips.push(`<span class="v-chip">风格模式：${escapeHtml(styleLabel(s1.styleMode))}</span>`);
    }
    if (s1.lightingIntent) {
      metaChips.push(`<span class="v-chip">光照意图：${escapeHtml(s1.lightingIntent)}</span>`);
    }
    if (s1.anchorSceneHint) {
      metaChips.push(`<span class="v-chip">标杆槽位线索：${escapeHtml(s1.anchorSceneHint)}</span>`);
    }
    if (s1.pluginsActivated?.length) {
      metaChips.push(`<span class="v-chip v-chip-purple">插件：${escapeHtml(s1.pluginsActivated.map((p) => p.label).join(' · '))}</span>`);
    }
    if (s1.unloadedDims?.length) {
      metaChips.push(`<span class="v-chip">卸载至 Stage 2：${escapeHtml(s1.unloadedDims.join(', '))}</span>`);
    }

    const failBanner = s1.failReasons?.length
      ? `<div class="v-fail-banner"><strong>门禁未通过明细：</strong>${escapeHtml(s1.failReasons.join(' · '))}</div>`
      : '';

    let tableHtml = '';
    if (s1.scoredItems?.length > 0) {
      const defectCount = s1.scoredItems.filter((it) => it.sc != null && it.sc < 2).length;
      const tblId = `rubric-tbl-${escapeHtml(traceId || 'v')}-${verdictIdx}`;
      const rows = s1.scoredItems.map((it) => {
        const scCls = it.sc === 0 ? 'sc-0' : it.sc === 1 ? 'sc-1' : 'sc-2';
        const rowCls = it.sc === 0 ? 'row-sc-0' : it.sc === 1 ? 'row-sc-1' : 'row-sc-2';
        const weightBadge = it.role === 'req'
          ? `<span class="v-weight v-weight-req">必要 ×2${it.strict2 ? ' ★' : ''}</span>`
          : `<span class="v-weight v-weight-imp">重要 ×1</span>`;
        const isDefect = it.sc != null && it.sc < 2;
        return `
          <tr class="${rowCls}" data-defect="${isDefect ? '1' : '0'}">
            <td class="v-col-dim"><strong>${escapeHtml(it.d)}</strong> ${escapeHtml(it.name)}</td>
            <td class="v-col-weight">${weightBadge}</td>
            <td class="v-col-sc"><span class="v-sc-dot ${scCls}">${it.sc != null ? escapeHtml(String(it.sc)) : '-'}</span></td>
            <td class="v-col-fact">${escapeHtml(it.fact || '-')}</td>
            <td class="v-col-loc">${escapeHtml(it.loc || '-')}</td>
            <td class="v-col-fix">${escapeHtml(it.fix || '-')}</td>
          </tr>`;
      }).join('');

      const tblLead = s1.isIssuesOnly
        ? `共检出 <strong>${s1.scoredItems.length}</strong> 项扣分缺陷（必要 ${s1.scoredItems.filter((x) => x.role === 'req').length} · 重要 ${s1.scoredItems.filter((x) => x.role === 'imp').length}）`
        : `共评审 <strong>${s1.scoredItems.length}</strong> 个维度（必要 ${s1.scoredItems.filter((x) => x.role === 'req').length} · 重要 ${s1.scoredItems.filter((x) => x.role === 'imp').length} · 扣分项 ${defectCount}）`;

      tableHtml = `
        <div class="v-table-toolbar">
          <span class="v-table-meta">${tblLead}</span>
          ${!s1.isIssuesOnly && defectCount > 0 ? `<label class="chip-toggle"><input type="checkbox" data-rubric-only-defects="${tblId}" /> 仅看扣分项 (${defectCount})</label>` : ''}
        </div>
        <div class="v-table-wrap">
          <table id="${tblId}" class="v-rubric-table">
            <thead>
              <tr>
                <th>维度</th>
                <th>权重</th>
                <th>原子分</th>
                <th>画面客观事实 (fact)</th>
                <th>定位 (loc)</th>
                <th>整改建议 (fix)</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`;
    } else if (s1.isSummaryOnly) {
      tableHtml = `<div class="v-s1-pass-note">✅ Stage 1 保真与指令核验通过（得分 ${escapeHtml(String(s1.score ?? 100))}，未发现扣分缺陷）</div>`;
    } else {
      const reqList = s1.resolvedDims?.req?.length ? `必要维度：${s1.resolvedDims.req.join(', ')}` : '';
      const impList = s1.resolvedDims?.imp?.length ? `重要维度：${s1.resolvedDims.imp.join(', ')}` : '';
      const issuesHtml = v.issues?.length
        ? `<ul class="v-issues-list">${v.issues.map((it) => `<li><strong>[${escapeHtml(it.dim || it.d || '?')}]</strong> ${it.location || it.loc ? `(${escapeHtml(it.location || it.loc)}) ` : ''}${escapeHtml(it.fact || '')}${it.fix ? ` → <em>${escapeHtml(it.fix)}</em>` : ''}</li>`).join('')}</ul>`
        : '';
      tableHtml = `
        <div class="v-legacy-note">
          <div>当前 Trace 的 <code>response.json</code> 未包含逐维 <code>scored_items</code> 明细（旧版校验器格式；v1.1+ 新 Trace 会自动渲染完整逐维得分表）。</div>
          ${reqList ? `<div style="margin-top:4px">${escapeHtml(reqList)}</div>` : ''}
          ${impList ? `<div style="margin-top:2px">${escapeHtml(impList)}</div>` : ''}
          ${issuesHtml}
        </div>`;
    }

    stage1Html = `
      <div class="v-stage-box${guardrailBlocked ? ' is-blocked' : ''}">
        <div class="v-stage-head">
          <div class="v-stage-title">
            <span class="v-step-badge">STEP 2</span>
            <strong>Stage 1 保真与指令专审 (${escapeHtml(s1.imageId)})</strong>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            ${s1.score != null ? `<span class="pill ${scoreTierTone}">得分 ${escapeHtml(String(s1.score))}${s1.tier ? ` · Tier ${escapeHtml(s1.tier)}` : ''}</span>` : ''}
            <span class="pill ${guardrailTone}">${guardrailText}</span>
          </div>
        </div>
        ${metaChips.length ? `<div class="v-chips-row">${metaChips.join('')}</div>` : ''}
        ${failBanner}
        ${tableHtml}
      </div>`;
  }

  let stage2Html = '';
  if (s2 && s2.triggered) {
    const s2MetaChips = [];
    if (s2.anchorSlot) s2MetaChips.push(`<span class="v-chip v-chip-purple">标杆槽位：${escapeHtml(s2.anchorSlot)}</span>`);
    if (s2.vsPro95) s2MetaChips.push(`<span class="v-chip v-chip-blue">对标 95 分标杆：${escapeHtml(s2.vsPro95)}</span>`);
    if (s2.decision) s2MetaChips.push(`<span class="v-chip">Stage 2 决策：${escapeHtml(s2.decision)}</span>`);

    const s2Rows = s2.subscores
      ? Object.entries(s2.subscores).map(([k, val]) => {
          const isMissing = val === null || val === undefined || (typeof val === 'string' && val.trim() === '');
          const parsedNum = isMissing ? NaN : Number(val);
          if (!Number.isFinite(parsedNum)) {
            const rawLbl = isMissing ? '未评分' : String(val);
            return `
              <tr>
                <td class="v-col-dim"><strong>${escapeHtml(VERIFIER_STAGE2_LABELS[k] || k)}</strong></td>
                <td class="v-col-sc"><span style="color:var(--muted)">${escapeHtml(rawLbl)}</span></td>
                <td style="min-width:180px;vertical-align:middle"><span style="color:var(--muted);font-size:11.5px">—</span></td>
                <td class="v-col-weight"><span class="pill pill-gray">未评分</span></td>
              </tr>`;
          }
          const num = parsedNum;
          const pct = Math.max(0, Math.min(100, Math.round((num / 25) * 100)));
          const barCls = num <= 10 ? 'v-bar-red' : num < 17 ? 'v-bar-amber' : 'v-bar-green';
          const statusPill = num <= 10
            ? `<span class="pill pill-red">硬伤 (≤10)</span>`
            : num < 17
              ? `<span class="pill pill-amber">偏弱</span>`
              : num >= 22
                ? `<span class="pill pill-green">优秀</span>`
                : `<span class="pill pill-blue">良好</span>`;
          return `
            <tr class="${num <= 10 ? 'row-sc-0' : num < 17 ? 'row-sc-1' : 'row-sc-2'}">
              <td class="v-col-dim"><strong>${escapeHtml(VERIFIER_STAGE2_LABELS[k] || k)}</strong></td>
              <td class="v-col-sc"><strong>${escapeHtml(String(num))}</strong> <span style="color:var(--muted);font-weight:400">/ 25</span></td>
              <td style="min-width:180px;vertical-align:middle">
                <div class="v-s2-bar"><div class="${barCls}" style="width:${pct}%"></div></div>
              </td>
              <td class="v-col-weight">${statusPill}</td>
            </tr>`;
        }).join('')
      : '';

    const s2Hints = (s2.rewriteHints?.length ? s2.rewriteHints : v.rewriteHints) || [];
    const s2HintsHtml = s2Hints.length
      ? `<div style="margin-top:8px;font-size:12px"><strong>审美 / 改图建议：</strong><ul class="v-issues-list">${s2Hints.map((h) => `<li>${escapeHtml(h)}</li>`).join('')}</ul></div>`
      : '';

    stage2Html = `
      <div class="v-stage-box${s2.hardDefect ? ' is-blocked' : ''}">
        <div class="v-stage-head">
          <div class="v-stage-title">
            <span class="v-step-badge v-step-badge-s2">STEP 3</span>
            <strong>Stage 2 写实审美专审 (${escapeHtml(s2.imageId)})</strong>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            ${s2.score != null ? `<span class="pill ${Number(s2.score) >= 70 ? 'pill-green' : Number(s2.score) >= 60 ? 'pill-amber' : 'pill-red'}">得分 ${escapeHtml(String(s2.score))} / 100${s2.tier ? ` · Tier ${escapeHtml(s2.tier)}` : ''}</span>` : ''}
            ${s2.decision ? `<span class="pill ${s2.decision === 'PASS' ? 'pill-green' : 'pill-amber'}">${escapeHtml(s2.decision)}</span>` : ''}
          </div>
        </div>
        ${s2MetaChips.length ? `<div class="v-chips-row">${s2MetaChips.join('')}</div>` : ''}
        ${s2.hardDefect ? `<div class="v-fail-banner"><strong>审美硬伤触发：</strong>${escapeHtml(s2.hardDefect)}</div>` : ''}
        ${s2Rows ? `
          <div class="v-table-wrap">
            <table class="v-rubric-table">
              <thead>
                <tr>
                  <th>审美维度</th>
                  <th>得分</th>
                  <th>分值进度</th>
                  <th>评级</th>
                </tr>
              </thead>
              <tbody>${s2Rows}</tbody>
            </table>
          </div>` : ''}
        ${s2.critique ? `<div style="font-size:12.5px;margin-top:8px;color:var(--text-2)"><strong>审美评语：</strong>${escapeHtml(s2.critique)}</div>` : ''}
        ${s2HintsHtml}
      </div>`;
  } else if (s2 && !s2.triggered && s2.skipReason) {
    stage2Html = `<div style="font-size:11.5px;color:var(--muted);margin-top:8px">ℹ Stage 2 写实审美专审未触发（<code>${escapeHtml(s2.skipReason)}</code>）</div>`;
  }

  const telParts = [];
  if (tel?.stage1_model) {
    telParts.push(`${tel.stage1_model}${tel.stage1_thinking ? ` · ${tel.stage1_thinking}` : ''}`);
  }
  if (tel?.stage2_model && tel.stage2_model !== tel.stage1_model) {
    telParts.push(`S2: ${tel.stage2_model}`);
  }
  if (tel?.total_ms) {
    telParts.push(`${(tel.total_ms / 1000).toFixed(1)}s`);
  } else if (v.latency > 0) {
    telParts.push(formatDuration(v.latency));
  }
  const telMeta = telParts.length > 0
    ? `<span class="pill pill-gray">${escapeHtml(telParts.join(' · '))}</span>`
    : '';

  const timingChips = [];
  if (tel?.l0_ms != null) timingChips.push(`L0 ${(tel.l0_ms / 1000).toFixed(2)}s`);
  if (tel?.stage1_ms != null && tel.stage1_ms > 0) timingChips.push(`S1 ${(tel.stage1_ms / 1000).toFixed(1)}s`);
  if (tel?.stage2_ms != null && tel.stage2_ms > 0) timingChips.push(`S2 ${(tel.stage2_ms / 1000).toFixed(1)}s`);
  const diagRowHtml =
    timingChips.length > 0 || tel?.escalated_to_flagship || v.degraded || v.errorCode
      ? `<div class="v-chips-row" style="margin-bottom:8px">
          ${timingChips.map((c) => `<span class="v-chip">${escapeHtml(c)}</span>`).join('')}
          ${tel?.escalated_to_flagship ? `<span class="v-chip v-chip-purple">⬆ 升级旗舰复核</span>` : ''}
          ${v.degraded ? `<span class="v-chip" style="border-color:rgba(217,119,6,0.4);color:var(--amber)">⚠ 降级放行</span>` : ''}
          ${v.errorCode ? `<span class="v-chip" style="border-color:rgba(220,38,38,0.4);color:var(--red)">error_code: ${escapeHtml(v.errorCode)}</span>` : ''}
        </div>`
      : '';

  // Show rewriteHints even when Stage 2 was NOT triggered (e.g. Stage 1 RETRY_DEFECT)
  const standaloneHintsHtml =
    (!s2 || !s2.triggered) && Array.isArray(v.rewriteHints) && v.rewriteHints.length > 0
      ? `<div style="margin-top:8px;font-size:12px"><strong>整改建议 (rewrite_hints)：</strong><ul class="v-issues-list">${v.rewriteHints.map((h) => `<li>${escapeHtml(h)}</li>`).join('')}</ul></div>`
      : '';

  const roundHeading = v.verifyRound
    ? `⚖️ Verifier 质量验收 · 第 ${v.verifyRound} 轮`
    : (totalVerdicts > 1 ? `⚖️ Verifier 质量验收 #${verdictIdx + 1}` : '⚖️ Verifier 最终裁决');
  const linkedStepBadge = v.linkedStepIndex
    ? `<span class="pill pill-gray">Step #${escapeHtml(String(v.linkedStepIndex))}</span>`
    : '';

  return `
    <section id="${escapeHtml(cardDomId)}" class="verdict-card">
      <div class="card-kicker">
        <span>${roundHeading} (${escapeHtml(v.source)})</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          ${linkedStepBadge}
          ${v.decision ? `<span class="pill ${isPass ? 'pill-green' : 'pill-red'}">${escapeHtml(v.decision)}</span>` : ''}
          ${v.grade ? `<span class="pill pill-purple">档位 ${escapeHtml(v.grade)}</span>` : ''}
          ${v.score != null ? `<span class="pill pill-blue">综合分 ${escapeHtml(String(v.score))}</span>` : ''}
          ${v.stage1Score != null && v.stage2Score != null ? `<span class="pill pill-gray">S1=${escapeHtml(String(v.stage1Score))} · S2=${escapeHtml(String(v.stage2Score))}</span>` : ''}
          ${telMeta}
          ${v.obsId ? `<button type="button" class="mini-link" data-inspect-obs="${escapeHtml(v.obsId)}" data-trace-id="${escapeHtml(traceId || '')}">Span JSON</button>` : ''}
        </div>
      </div>
      ${v.summary ? `<div style="font-weight:600;margin-bottom:10px;font-size:13.5px">${escapeHtml(v.summary)}</div>` : ''}
      ${diagRowHtml}
      ${stage1Html}
      ${stage2Html}
      ${standaloneHintsHtml}
      <div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:10px">
        <details data-details-key="verdict-raw:${escapeHtml(keySuffix)}" style="flex:1;min-width:240px">
          <summary style="cursor:pointer;font-size:12px;color:var(--muted)">展开完整 verdict.json</summary>
          <pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(JSON.stringify(v.raw || v, null, 2))}</pre>
        </details>
        ${v.responseRaw ? `
        <details data-details-key="verdict-resp:${escapeHtml(keySuffix)}" style="flex:1;min-width:240px">
          <summary style="cursor:pointer;font-size:12px;color:var(--muted)">展开原始 response.json${v.responseTruncated ? '（已从截断文本自动恢复 Stage 1 / Stage 2 结构）' : ''}</summary>
          <pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(JSON.stringify(v.responseRaw, null, 2))}</pre>
        </details>` : ''}
      </div>
    </section>`;
}

function renderConversationView() {
  const convs = activeConversations();
  const stage = document.getElementById('stage');
  if (convs.length === 0) {
    const emptyMsg =
      state.turnSelectionPinned && state.selectedTurnId
        ? `指定轮次（${escapeHtml(state.selectedTurnId)}）在当前 Session 中暂无有效 Trace（可能已归属其他会话或尚未完成），可从左侧选择其他轮次或点击刷新。`
        : '当前会话在 Langfuse 中暂无 Trace 数据，请稍候点击刷新。';
    stage.innerHTML = `<div class="state-box"><div>${emptyMsg}</div></div>`;
    return;
  }

  let innerHtml = '';
  if (state.combineSessionMode && state.turns.length >= 1) {
    const blocks = [];
    state.turns.forEach((turn, tIdx) => {
      const turnConvs = turn.traces
        .map((tr) => state.loadedTraces.get(tr.traceId)?.conversation)
        .filter(Boolean);
      if (turnConvs.length === 0) return;

      const turnLat = turnConvs.reduce((a, c) => a + (c.metrics?.totalLatency || 0), 0);
      const turnCost = calculateConversationsCost(turnConvs, state.pricing);
      const turnCostTxt = turnCost.hasCost
        ? ` · ${formatCostByMode(turnCost, state.costDisplayMode || 'points', { isTotal: true })}`
        : '';
      const firstPreview = turn.traces[0]?.preview || turnConvs[0]?.opening?.displayText || '';
      const shortPreview = firstPreview.length > 60 ? `${firstPreview.slice(0, 60)}…` : firstPreview;
      const turnStartTxt = formatLocalDateTime(resolveTurnStartTime(turn));

      blocks.push(`
        <div id="turn-section-${tIdx}" class="turn-section-divider">
          <div class="turn-section-left">
            <span class="turn-section-badge">第 ${turn.turnNum ?? tIdx + 1} 轮</span>
            ${turnStartTxt ? `<span class="turn-section-time" title="本轮开始时间：${escapeHtml(turnStartTxt)}">🕒 ${escapeHtml(turnStartTxt)}</span>` : ''}
            ${shortPreview ? `<span class="turn-section-preview" title="${escapeHtml(firstPreview)}">${escapeHtml(shortPreview)}</span>` : ''}
          </div>
          <div class="turn-section-right">
            <span>${turnConvs.length} 条 Trace · ${formatDuration(turnLat)}${escapeHtml(turnCostTxt)}</span>
            <button type="button" class="mini-link" data-focus-turn="${escapeHtml(turn.turnId)}">仅看本轮</button>
          </div>
        </div>`);

      turnConvs.forEach((c, idx) => {
        blocks.push(renderSingleConversation(c, idx, turnConvs.length));
      });
    });
    innerHtml = blocks.join('\n');
  } else {
    innerHtml = convs.map((c, idx) => renderSingleConversation(c, idx, convs.length)).join('\n');
  }

  stage.innerHTML = `<div class="conv-container">${innerHtml}</div>`;
  stage.querySelectorAll('[data-focus-turn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.focusTurn;
      const turn = state.turns.find((t) => t.turnId === tid);
      if (!turn) return;
      state.selectedTurnId = turn.turnId;
      state.combineSessionMode = false;
      state.combineTurnMode = turn.traces.length > 1;
      state.selectedTraceId = turn.traces[0].traceId;
      state.traceSelectionPinned = false;
      state.turnSelectionPinned = true;
      await selectAndRenderTraces(turn.traces.map((t) => t.traceId));
    });
  });
  bindStageEvents();
}

function renderRawTreeNode(node, conv) {
  if (!node) return '';
  const children = Array.isArray(node.children) ? node.children : [];
  const hasChildren = children.length > 0;
  const collapseKey = `${conv.traceId || ''}|${node.id || ''}`;
  const isCollapsed = hasChildren && state.rawCollapsedIds.has(collapseKey);
  const toolChildCount = node.type === 'GENERATION'
    ? children.filter((ch) => ch?.type === 'TOOL').length
    : 0;
  const countBadgeHtml = hasChildren
    ? `<span class="raw-tree-count">${toolChildCount > 0 && toolChildCount === children.length ? `${toolChildCount} 个工具` : `${children.length} 子项`}</span>`
    : '';
  const toggleHtml = hasChildren
    ? `<button type="button" class="raw-tree-toggle" data-raw-toggle="${escapeHtml(collapseKey)}" aria-expanded="${isCollapsed ? 'false' : 'true'}" title="折叠/展开子节点">▾</button>`
    : '<span class="raw-tree-leaf" aria-hidden="true">•</span>';
  const rowCls = [
    'raw-node-row',
    node.isNoise ? 'is-noise' : '',
    node.level === 'ERROR' ? 'is-error' : '',
  ].filter(Boolean).join(' ');

  return `
    <li class="raw-tree-item${isCollapsed ? ' is-collapsed' : ''}" data-raw-node-key="${escapeHtml(collapseKey)}">
      <div class="${rowCls}" data-inspect-obs="${escapeHtml(node.id)}" data-trace-id="${escapeHtml(conv.traceId)}">
        ${toggleHtml}
        <span class="raw-type raw-type-${escapeHtml(node.type)}">${escapeHtml(node.type)}</span>
        <strong class="raw-node-name">${escapeHtml(node.name)}</strong>
        ${node.detail ? `<span class="raw-node-detail" title="${escapeHtml(node.detail)}">${escapeHtml(node.detail)}</span>` : ''}
        ${node.badge?.text ? `<span class="pill pill-${escapeHtml(node.badge.tone || 'gray')} raw-node-badge" title="${escapeHtml(node.badge.text)}">${escapeHtml(node.badge.text)}</span>` : ''}
        ${node.model ? `<span class="pill pill-indigo">${escapeHtml(node.model)}</span>` : ''}
        ${countBadgeHtml}
        ${node.omittedMessages > 0 ? `<span class="pill pill-gray" title="上报瘦身已省略前置历史消息条数">✂ 略过 ${node.omittedMessages} 条</span>` : ''}
        <span class="lat-badge ${node.latency >= 15 ? 'slow' : ''}">${formatDuration(node.latency)}</span>
        ${node.usage?.total ? `<span class="step-meta">Σ ${formatNumber(node.usage.total)}</span>` : ''}
        ${renderObsLinkHtml(conv, node.id, '↗', 'style="margin-left:auto"')}
      </div>
      ${hasChildren ? `<ul class="raw-tree-children">${children.map((ch) => renderRawTreeNode(ch, conv)).join('')}</ul>` : ''}
    </li>`;
}

function renderRawTreeView() {
  const convs = activeConversations();
  const stage = document.getElementById('stage');
  if (convs.length === 0) {
    stage.innerHTML = `<div class="state-box"><div>当前暂无 Span 树数据。</div></div>`;
    return;
  }

  const allExpandableKeys = [];
  const collectExpandable = (nodes, traceId) => {
    for (const n of nodes || []) {
      if (n?.children?.length > 0) {
        allExpandableKeys.push(`${traceId || ''}|${n.id || ''}`);
        collectExpandable(n.children, traceId);
      }
    }
  };

  const renderedConvs = convs.map((c) => {
    const roots = buildRawDisplayTree(c.rawTree, { showNoise: state.showRawNoise, conv: c });
    collectExpandable(roots, c.traceId);
    const startTxt = formatLocalDateTime(c.startTime);
    return `
      <div style="margin-bottom:14px">
        <div style="font-size:12px;font-weight:700;color:var(--muted);margin-bottom:6px">${escapeHtml(c.opening.roleLabel)}${startTxt ? ` · ${escapeHtml(startTxt)}` : ''} · trace=${escapeHtml(c.traceId)}</div>
        <ul class="raw-tree-list is-root">${roots.map((r) => renderRawTreeNode(r, c)).join('')}</ul>
      </div>`;
  });

  stage.innerHTML = `
    <div class="raw-tree-wrap">
      <div class="raw-tree-toolbar">
        <strong>原始 LangGraph Span 树 (${convs.reduce((a, c) => a + c.totalObservationCount, 0)} 个节点)</strong>
        <div class="raw-tree-toolbar-right">
          ${allExpandableKeys.length > 0 ? `
            <button type="button" id="btn-raw-expand-all" class="mini-link" title="展开所有分支">⊞ 全部展开</button>
            <button type="button" id="btn-raw-collapse-tools" class="mini-link" title="折叠所有可展开分支（保留根节点）">⊟ 折叠子分支</button>
          ` : ''}
          <label class="chip-toggle">
            <input id="chk-raw-noise" type="checkbox" ${state.showRawNoise ? 'checked' : ''} />
            显示 0ms 中间件噪音节点 (before_model / model / model_request / tools / RunnableLambda)
          </label>
        </div>
      </div>
      ${renderedConvs.join('')}
    </div>`;

  stage.querySelectorAll('[data-raw-toggle]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const key = btn.dataset.rawToggle;
      const item = btn.closest('.raw-tree-item');
      if (!key || !item) return;
      const collapsedNow = item.classList.toggle('is-collapsed');
      btn.setAttribute('aria-expanded', collapsedNow ? 'false' : 'true');
      if (collapsedNow) state.rawCollapsedIds.add(key);
      else state.rawCollapsedIds.delete(key);
    });
  });

  document.getElementById('btn-raw-expand-all')?.addEventListener('click', () => {
    state.rawCollapsedIds.clear();
    stage.querySelectorAll('.raw-tree-item.is-collapsed').forEach((item) => {
      item.classList.remove('is-collapsed');
      const btn = item.querySelector(':scope > .raw-node-row > .raw-tree-toggle');
      if (btn) btn.setAttribute('aria-expanded', 'true');
    });
  });

  document.getElementById('btn-raw-collapse-tools')?.addEventListener('click', () => {
    // Collapse all expandable nodes below root level so users see top-level steps cleanly
    stage.querySelectorAll('.raw-tree-children .raw-tree-item').forEach((item) => {
      const btn = item.querySelector(':scope > .raw-node-row > .raw-tree-toggle');
      const key = btn?.dataset.rawToggle;
      if (!btn || !key) return;
      item.classList.add('is-collapsed');
      btn.setAttribute('aria-expanded', 'false');
      state.rawCollapsedIds.add(key);
    });
  });

  document.getElementById('chk-raw-noise')?.addEventListener('change', (e) => {
    state.showRawNoise = e.target.checked;
    renderRawTreeView();
  });
  bindStageEvents();
}

function resolveCurrentCompareIndices(media, mediaKeys = null) {
  if (!media || media.length === 0) return { leftIdx: 0, rightIdx: 0 };
  if (media.length === 1) return { leftIdx: 0, rightIdx: 0 };
  const keys = mediaKeys || media.map((m, i) => getMediaStableKey(m, i));
  const def = pickDefaultComparePair(media);
  let leftIdx = def.leftIdx;
  let rightIdx = def.rightIdx;
  if (state.compareUserTouched) {
    const foundLeft = state.compareLeftKey ? keys.indexOf(state.compareLeftKey) : -1;
    const foundRight = state.compareRightKey ? keys.indexOf(state.compareRightKey) : -1;
    leftIdx = foundLeft >= 0 ? foundLeft : Math.min(Math.max(0, state.compareLeftIdx), media.length - 1);
    rightIdx = foundRight >= 0 ? foundRight : Math.min(Math.max(0, state.compareRightIdx), media.length - 1);
  }
  return { leftIdx, rightIdx };
}

function swapComparePair() {
  const media = getAllActiveMedia();
  if (media.length < 2) return;
  const mediaKeys = media.map((m, i) => getMediaStableKey(m, i));
  const { leftIdx, rightIdx } = resolveCurrentCompareIndices(media, mediaKeys);
  state.compareUserTouched = true;
  state.compareLeftIdx = rightIdx;
  state.compareRightIdx = leftIdx;
  state.compareLeftKey = mediaKeys[rightIdx] || '';
  state.compareRightKey = mediaKeys[leftIdx] || '';
  inlineCompareSlotLoadErr = [null, null];
  if (state.activeView === 'gallery') {
    renderGalleryView();
  }
  const lb = document.getElementById('lightbox');
  if (lb && !lb.hidden) {
    syncOpenLightboxItems();
  }
}

function createCompareSliderController(
  containerEl,
  {
    initialPos = 50,
    onPosChange = null,
    onImgLoad = null,
    onImgError = null,
    onRetrySlot = null,
    onDimsChange = null,
  } = {},
) {
  if (!containerEl) return null;
  containerEl.textContent = '';

  const stageEl = document.createElement('div');
  stageEl.className = 'cmp-stage';
  stageEl.tabIndex = 0;
  stageEl.setAttribute('role', 'slider');
  stageEl.setAttribute('aria-label', '双图左右滑动对比');
  stageEl.setAttribute('aria-valuemin', '0');
  stageEl.setAttribute('aria-valuemax', '100');
  stageEl.style.setProperty('--ar', String(DEFAULT_COMPARE_ASPECT_RATIO));

  const buildLayer = (side) => {
    const layerEl = document.createElement('div');
    layerEl.className = `cmp-layer cmp-layer-${side}`;
    const imgEl = document.createElement('img');
    imgEl.className = `cmp-img cmp-img-${side}`;
    imgEl.alt = '';
    imgEl.draggable = false;
    imgEl.hidden = true;
    const stateEl = document.createElement('div');
    stateEl.className = `cmp-slot-state cmp-slot-state-${side}`;
    stateEl.hidden = true;
    layerEl.append(imgEl, stateEl);
    return { layerEl, imgEl, stateEl };
  };

  const buildTag = (sideClass) => {
    const tagEl = document.createElement('span');
    tagEl.className = `cmp-tag ${sideClass}`;
    tagEl.hidden = true;
    const textEl = document.createElement('span');
    textEl.className = 'cmp-tag-text';
    const dimsEl = document.createElement('span');
    dimsEl.className = 'cmp-tag-dims';
    dimsEl.hidden = true;
    tagEl.append(textEl, dimsEl);
    return { tagEl, textEl, dimsEl };
  };

  const rightLayer = buildLayer('right');
  const leftLayer = buildLayer('left');
  const leftTag = buildTag('cmp-tag-l');
  const rightTag = buildTag('cmp-tag-r');

  const alignBadgeEl = document.createElement('div');
  alignBadgeEl.className = 'cmp-align-badge';
  alignBadgeEl.hidden = true;

  const dividerEl = document.createElement('div');
  dividerEl.className = 'cmp-divider';
  const handleEl = document.createElement('div');
  handleEl.className = 'cmp-handle';
  handleEl.textContent = '⇄';
  handleEl.title = '左右拖动对比（双击居中 50%）';
  dividerEl.appendChild(handleEl);

  stageEl.append(
    rightLayer.layerEl,
    leftLayer.layerEl,
    leftTag.tagEl,
    rightTag.tagEl,
    alignBadgeEl,
    dividerEl,
  );
  containerEl.appendChild(stageEl);

  let pos = clampSliderPos(initialPos);
  let dragging = false;
  const slots = {
    left: {
      side: 'left',
      slotIdx: 0,
      layerEl: leftLayer.layerEl,
      imgEl: leftLayer.imgEl,
      stateEl: leftLayer.stateEl,
      tag: leftTag,
      dims: null,
    },
    right: {
      side: 'right',
      slotIdx: 1,
      layerEl: rightLayer.layerEl,
      imgEl: rightLayer.imgEl,
      stateEl: rightLayer.stateEl,
      tag: rightTag,
      dims: null,
    },
  };

  const applyPos = (nextPos, { notify = true } = {}) => {
    pos = clampSliderPos(nextPos);
    stageEl.style.setProperty('--pos', `${pos}%`);
    stageEl.setAttribute('aria-valuenow', String(Math.round(pos)));
    if (notify && typeof onPosChange === 'function') {
      onPosChange(pos);
    }
  };
  applyPos(pos, { notify: false });

  const updateAspectAndBadges = () => {
    const ar = computeCompareStageAspectRatio(slots.left.dims, slots.right.dims);
    stageEl.style.setProperty('--ar', String(ar));
    const pad = describeComparePadding(slots.left.dims, slots.right.dims);
    leftTag.dimsEl.textContent = pad.leftText;
    leftTag.dimsEl.hidden = !pad.leftText;
    rightTag.dimsEl.textContent = pad.rightText;
    rightTag.dimsEl.hidden = !pad.rightText;
    if (pad.ready && pad.padAxis !== 'none') {
      alignBadgeEl.textContent = pad.summary;
      alignBadgeEl.hidden = false;
    } else {
      alignBadgeEl.textContent = '';
      alignBadgeEl.hidden = true;
    }
    if (typeof onDimsChange === 'function') {
      onDimsChange(pad);
    }
  };

  const bindImgListeners = (imgEl, side) => {
    const slot = slots[side];
    imgEl.addEventListener('load', () => {
      if (imgEl !== slot.imgEl) return;
      if (imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
        slot.dims = { width: imgEl.naturalWidth, height: imgEl.naturalHeight };
        updateAspectAndBadges();
      }
      if (typeof onImgLoad === 'function') {
        onImgLoad(slot.slotIdx, imgEl);
      }
    });
    imgEl.addEventListener('error', () => {
      if (imgEl !== slot.imgEl) return;
      slot.dims = null;
      updateAspectAndBadges();
      if (typeof onImgError === 'function') {
        onImgError(slot.slotIdx, imgEl);
      }
    });
  };
  bindImgListeners(slots.left.imgEl, 'left');
  bindImgListeners(slots.right.imgEl, 'right');

  const replaceSlotImg = (side) => {
    const slot = slots[side];
    const freshImg = document.createElement('img');
    freshImg.className = `cmp-img cmp-img-${side}`;
    freshImg.alt = slot.imgEl.alt || '';
    freshImg.draggable = false;
    bindImgListeners(freshImg, side);
    slot.imgEl.replaceWith(freshImg);
    slot.imgEl = freshImg;
    return freshImg;
  };

  const updateFromPointer = (clientX) => {
    applyPos(computeSliderPosFromClientX(clientX, stageEl.getBoundingClientRect()));
  };

  stageEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, a')) return;
    dragging = true;
    stageEl.classList.add('is-dragging');
    try { stageEl.setPointerCapture(e.pointerId); } catch {}
    updateFromPointer(e.clientX);
  });
  stageEl.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    updateFromPointer(e.clientX);
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    stageEl.classList.remove('is-dragging');
    try { stageEl.releasePointerCapture(e.pointerId); } catch {}
  };
  stageEl.addEventListener('pointerup', endDrag);
  stageEl.addEventListener('pointercancel', endDrag);
  stageEl.addEventListener('lostpointercapture', () => {
    dragging = false;
    stageEl.classList.remove('is-dragging');
  });
  stageEl.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, a')) return;
    applyPos(50);
  });
  stageEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      applyPos(pos - (e.shiftKey ? 1 : 5));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      applyPos(pos + (e.shiftKey ? 1 : 5));
    } else if (e.key === 'Home') {
      e.preventDefault();
      applyPos(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      applyPos(100);
    }
  });

  const syncSlot = (
    side,
    {
      label = '',
      key = '',
      src = '',
      canShow = false,
      forceReload = false,
      statusText = '',
      canRetry = false,
    } = {},
  ) => {
    const slot = slots[side];
    if (!slot) return;
    slot.tag.textEl.textContent = label || '';
    slot.tag.tagEl.title = label || '';
    slot.tag.tagEl.hidden = !label;

    if (canShow && src) {
      const prevSrc = slot.imgEl.getAttribute('src') || '';
      const prevKey = slot.imgEl.dataset.renderedKey || '';
      const needReload = forceReload || prevSrc !== src || prevKey !== key;
      if (needReload) {
        slot.dims = null;
        if (prevSrc === src) {
          replaceSlotImg(side);
        }
        slot.imgEl.alt = label || '';
        slot.imgEl.dataset.renderedKey = key;
        slot.imgEl.src = src;
        if (slot.imgEl.complete && slot.imgEl.naturalWidth > 0 && slot.imgEl.naturalHeight > 0) {
          slot.dims = { width: slot.imgEl.naturalWidth, height: slot.imgEl.naturalHeight };
        }
        updateAspectAndBadges();
      }
      slot.imgEl.hidden = false;
    } else {
      slot.imgEl.removeAttribute('src');
      delete slot.imgEl.dataset.renderedKey;
      slot.imgEl.hidden = true;
      if (slot.dims !== null) {
        slot.dims = null;
        updateAspectAndBadges();
      }
    }

    slot.stateEl.textContent = '';
    if (statusText) {
      const txt = document.createElement('span');
      txt.textContent = statusText;
      slot.stateEl.appendChild(txt);
      if (canRetry && typeof onRetrySlot === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cmp-slot-retry';
        btn.textContent = '↻ 重试';
        btn.addEventListener('pointerdown', (e) => e.stopPropagation());
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          onRetrySlot(slot.slotIdx);
        });
        slot.stateEl.appendChild(btn);
      }
      slot.stateEl.hidden = false;
    } else {
      slot.stateEl.hidden = true;
    }
  };

  const clear = () => {
    for (const side of ['left', 'right']) {
      const slot = slots[side];
      slot.imgEl.removeAttribute('src');
      delete slot.imgEl.dataset.renderedKey;
      slot.imgEl.hidden = true;
      slot.dims = null;
      slot.stateEl.textContent = '';
      slot.stateEl.hidden = true;
      slot.tag.textEl.textContent = '';
      slot.tag.dimsEl.textContent = '';
      slot.tag.dimsEl.hidden = true;
      slot.tag.tagEl.hidden = true;
    }
    alignBadgeEl.textContent = '';
    alignBadgeEl.hidden = true;
    stageEl.style.setProperty('--ar', String(DEFAULT_COMPARE_ASPECT_RATIO));
  };

  return {
    stageEl,
    syncSlot,
    setPos: applyPos,
    nudgePos: (delta) => applyPos(pos + delta),
    getPos: () => pos,
    clear,
  };
}

function syncInlineCompareSlider({ forceReloadSlot = null } = {}) {
  if (!inlineCompareSliderCtrl || !inlineCompareSliderCtrl.stageEl?.isConnected || state.activeView !== 'gallery' || state.compareViewMode !== 'slider') return;
  const media = getAllActiveMedia();
  if (media.length < 2) return;
  const mediaKeys = media.map((m, i) => getMediaStableKey(m, i));
  const { leftIdx, rightIdx } = resolveCurrentCompareIndices(media, mediaKeys);
  const pair = [
    { side: 'left', idx: leftIdx, m: media[leftIdx], sideLabel: '左图' },
    { side: 'right', idx: rightIdx, m: media[rightIdx], sideLabel: '右图' },
  ];
  for (let slotIdx = 0; slotIdx < pair.length; slotIdx++) {
    const { side, idx, m, sideLabel } = pair[slotIdx];
    const key = mediaKeys[idx] || '';
    const url = getMediaUrl(m);
    const errState = getMediaErrorState(m);
    const signedMid = m?.mediaId && !getDirectMediaUrl(m) ? m.mediaId : '';
    const loadErr = inlineCompareSlotLoadErr[slotIdx];
    const retrying = inlineCompareSlotRetrying[slotIdx];
    const isRetrying = Boolean(retrying && retrying.key === key && retrying.url === url);
    const hasLoadErr = Boolean(!isRetrying && loadErr && loadErr.key === key && loadErr.url === url);
    const label = `${sideLabel} · #${idx + 1} · ${m?.label || m?.mediaId || '图片'}`;
    let statusText = '';
    let canRetry = false;
    if (isRetrying) {
      statusText = `⏳ 图片加载重试中 (${retrying.attempt}/${retrying.maxAttempts})…`;
      canRetry = true;
    } else if (hasLoadErr) {
      statusText = `❌ ${loadErr.message || '图片加载失败'}`;
      canRetry = Boolean(signedMid || url);
    } else if (!url) {
      statusText = errState.error ? `❌ ${errState.error}` : '⏳ 加载中…';
      canRetry = Boolean(errState.canRetry && m?.mediaId);
    }
    inlineCompareSliderCtrl.syncSlot(side, {
      label,
      key,
      src: url,
      canShow: Boolean(url && !hasLoadErr && !isRetrying),
      forceReload: forceReloadSlot === slotIdx,
      statusText,
      canRetry,
    });
  }
}

function renderGalleryView() {
  const stage = document.getElementById('stage');
  cancelInlineCompareRetries();
  inlineCompareSliderCtrl = null;
  inlineCompareSlotLoadErr = [null, null];
  inlineCompareSlotRetryCount = [0, 0];
  const media = getAllActiveMedia();
  if (media.length === 0) {
    stage.innerHTML = `<div class="state-box"><div>当前 Trace 未检测到内联媒体图片或工具产物图片。</div></div>`;
    return;
  }

  const mediaKeys = media.map((m, i) => getMediaStableKey(m, i));
  const { leftIdx, rightIdx } = resolveCurrentCompareIndices(media, mediaKeys);
  state.compareLeftIdx = leftIdx;
  state.compareRightIdx = rightIdx;
  state.compareLeftKey = mediaKeys[leftIdx] || '';
  state.compareRightKey = mediaKeys[rightIdx] || '';
  const leftM = media[leftIdx];
  const rightM = media[rightIdx];
  const leftUrl = getMediaUrl(leftM);
  const rightUrl = getMediaUrl(rightM);

  const optionsHtml = (selectedIdx) =>
    media
      .map(
        (m, i) =>
          `<option value="${i}" ${i === selectedIdx ? 'selected' : ''}>#${i + 1} · Step ${m.stepIndex} · ${escapeHtml(m.label || m.mediaId || '图片')}</option>`,
      )
      .join('');

  const leftErrState = getMediaErrorState(leftM);
  const rightErrState = getMediaErrorState(rightM);
  const leftCap = `左图 · #${leftIdx + 1} · Step ${leftM.stepIndex} · ${leftM.label || leftM.mediaId || '图片'}`;
  const rightCap = `右图 · #${rightIdx + 1} · Step ${rightM.stepIndex} · ${rightM.label || rightM.mediaId || '图片'}`;
  const leftSignedMid = leftM?.mediaId && !getDirectMediaUrl(leftM) ? leftM.mediaId : '';
  const rightSignedMid = rightM?.mediaId && !getDirectMediaUrl(rightM) ? rightM.mediaId : '';
  const leftPlaceholder = leftErrState.error
    ? `❌ ${escapeHtml(leftErrState.error)}${leftErrState.canRetry ? '<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>' : ''}`
    : '🖼 加载中…';
  const rightPlaceholder = rightErrState.error
    ? `❌ ${escapeHtml(rightErrState.error)}${rightErrState.canRetry ? '<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>' : ''}`
    : '🖼 加载中…';
  const cmpMode = state.compareViewMode === 'slider' ? 'slider' : 'side';

  const compareBodyHtml = cmpMode === 'slider'
    ? `
      <div class="compare-slider-panel">
        <div id="inline-compare-slider" class="cmp-wrap cmp-wrap-inline"></div>
        <div class="compare-slider-footer">
          <div class="compare-slider-footer-side"${leftUrl ? ` data-slider-meta-url="${escapeHtml(leftUrl)}" data-slider-meta-key="${escapeHtml(mediaKeys[leftIdx] || '')}"` : ''}>
            <div class="compare-slider-footer-cap" title="${escapeHtml(leftCap)}">${escapeHtml(leftCap)}</div>
            ${leftUrl ? renderMediaMetaBadge(leftUrl, getMediaDigest(leftM)) : ''}
          </div>
          <div id="inline-cmp-align-info" class="compare-slider-footer-mid">拖动滑块对比 · 双击居中</div>
          <div class="compare-slider-footer-side is-right"${rightUrl ? ` data-slider-meta-url="${escapeHtml(rightUrl)}" data-slider-meta-key="${escapeHtml(mediaKeys[rightIdx] || '')}"` : ''}>
            <div class="compare-slider-footer-cap" title="${escapeHtml(rightCap)}">${escapeHtml(rightCap)}</div>
            ${rightUrl ? renderMediaMetaBadge(rightUrl, getMediaDigest(rightM)) : ''}
          </div>
        </div>
      </div>`
    : `
      <div class="compare-grid">
        <div class="compare-pane" data-compare-key="${escapeHtml(mediaKeys[leftIdx] || '')}"${leftSignedMid ? ` data-media-id="${escapeHtml(leftSignedMid)}"` : ''}${!leftUrl && leftM?.mediaId ? ` data-compare-slot="${escapeHtml(leftM.mediaId)}" data-compare-cap="${escapeHtml(leftCap)}" data-compare-pos="0"` : ''}${!leftUrl && leftErrState.canRetry && leftM?.mediaId ? ` data-retry-media="${escapeHtml(leftM.mediaId)}" title="点击重新加载图片"` : ''}>
          ${leftUrl ? `<img src="${escapeHtml(leftUrl)}" data-lightbox-url="${escapeHtml(leftUrl)}" data-lightbox-cap="${escapeHtml(leftCap)}" data-lightbox-key="${escapeHtml(mediaKeys[leftIdx] || '')}" data-lightbox-group="compare" data-lightbox-pos="0"${leftSignedMid ? ` data-media-id="${escapeHtml(leftSignedMid)}" data-lightbox-media-id="${escapeHtml(leftSignedMid)}"` : ''} />` : `<div class="media-placeholder">${leftPlaceholder}</div>`}
          <div class="compare-pane-cap">${escapeHtml(leftCap)}</div>
          ${leftUrl ? renderMediaMetaBadge(leftUrl, getMediaDigest(leftM)) : ''}
        </div>
        <div class="compare-pane" data-compare-key="${escapeHtml(mediaKeys[rightIdx] || '')}"${rightSignedMid ? ` data-media-id="${escapeHtml(rightSignedMid)}"` : ''}${!rightUrl && rightM?.mediaId ? ` data-compare-slot="${escapeHtml(rightM.mediaId)}" data-compare-cap="${escapeHtml(rightCap)}" data-compare-pos="1"` : ''}${!rightUrl && rightErrState.canRetry && rightM?.mediaId ? ` data-retry-media="${escapeHtml(rightM.mediaId)}" title="点击重新加载图片"` : ''}>
          ${rightUrl ? `<img src="${escapeHtml(rightUrl)}" data-lightbox-url="${escapeHtml(rightUrl)}" data-lightbox-cap="${escapeHtml(rightCap)}" data-lightbox-key="${escapeHtml(mediaKeys[rightIdx] || '')}" data-lightbox-group="compare" data-lightbox-pos="1"${rightSignedMid ? ` data-media-id="${escapeHtml(rightSignedMid)}" data-lightbox-media-id="${escapeHtml(rightSignedMid)}"` : ''} />` : `<div class="media-placeholder">${rightPlaceholder}</div>`}
          <div class="compare-pane-cap">${escapeHtml(rightCap)}</div>
          ${rightUrl ? renderMediaMetaBadge(rightUrl, getMediaDigest(rightM)) : ''}
        </div>
      </div>`;

  stage.innerHTML = `
    <div class="gallery-wrap">
      ${media.length >= 2 ? `
      <div class="compare-box">
        <div class="compare-controls">
          <strong>⚖️ 双图对比</strong>
          <div class="seg-switch" role="tablist" aria-label="双图对比显示模式">
            <button type="button" class="seg-btn${cmpMode === 'side' ? ' active' : ''}" data-cmp-mode="side" role="tab" aria-selected="${cmpMode === 'side' ? 'true' : 'false'}">⊞ 并排</button>
            <button type="button" class="seg-btn${cmpMode === 'slider' ? ' active' : ''}" data-cmp-mode="slider" role="tab" aria-selected="${cmpMode === 'slider' ? 'true' : 'false'}">⇄ 滑动</button>
          </div>
          <label>左图：<select id="sel-cmp-left">${optionsHtml(leftIdx)}</select></label>
          <label>右图：<select id="sel-cmp-right">${optionsHtml(rightIdx)}</select></label>
          <button type="button" id="btn-cmp-swap" class="mini-link" title="互换左右图（左图为画布比例基准）">⇄ 互换</button>
          <button type="button" id="btn-cmp-reset" class="mini-link" title="重置为首图与最终交付图">↺ 首图 / 交付图</button>
          <button type="button" id="btn-cmp-open-slider" class="mini-link" title="在大图弹窗中左右拖动滑动对比">⛶ 大图滑动对比</button>
        </div>
        ${compareBodyHtml}
      </div>` : ''}

      <div>
        <h3 style="margin:0 0 10px;font-size:14px">全部视觉与产物图片 (${media.length} 张 · 点击大图支持 ← / → 左右切换)</h3>
        <div class="gallery-grid">
          ${media
            .map((m, i) => {
              const url = getMediaUrl(m);
              const errState = getMediaErrorState(m);
              const cap = `#${i + 1} · Step ${m.stepIndex} · ${m.label || m.mediaId || '图片'}`;
              const itemKey = mediaKeys[i] || '';
              const tagBadge = m.tag
                ? `<span class="media-tag media-tag-${escapeHtml(m.tagKind || 'artifact')}">${escapeHtml(m.tag)}</span>`
                : '';
              const signedMid = m.mediaId && !getDirectMediaUrl(m) ? m.mediaId : '';
              const placeholderHtml = errState.error
                ? `❌ ${escapeHtml(errState.error)}${errState.canRetry ? '<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>' : ''}`
                : '🖼 加载中…';
              return `
                <div class="media-thumb"${signedMid ? ` data-media-id="${escapeHtml(signedMid)}"` : ''} ${url ? `data-lightbox-url="${escapeHtml(url)}" data-lightbox-cap="${escapeHtml(cap)}" data-lightbox-key="${escapeHtml(itemKey)}"${signedMid ? ` data-lightbox-media-id="${escapeHtml(signedMid)}"` : ''}` : `${m.mediaId ? `data-media-slot="${escapeHtml(m.mediaId)}" data-media-cap="${escapeHtml(cap)}" data-media-key="${escapeHtml(itemKey)}"` : ''}${errState.canRetry && m.mediaId ? ` data-retry-media="${escapeHtml(m.mediaId)}" title="点击重新加载图片"` : ''}`}>
                  ${tagBadge}
                  ${url ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(cap)}" loading="lazy" decoding="async"${signedMid ? ` data-media-id="${escapeHtml(signedMid)}"` : ''} />` : `<div class="media-placeholder">${placeholderHtml}</div>`}
                  <div class="media-thumb-cap" title="${escapeHtml(cap)}">${escapeHtml(cap)}</div>
                  ${url ? renderMediaMetaBadge(url, getMediaDigest(m)) : ''}
                </div>`;
            })
            .join('')}
        </div>
      </div>
    </div>`;

  if (media.length >= 2 && cmpMode === 'slider') {
    const inlineSliderHost = document.getElementById('inline-compare-slider');
    inlineCompareSliderCtrl = createCompareSliderController(inlineSliderHost, {
      initialPos: state.compareSliderPos,
      onPosChange: (nextPos) => {
        state.compareSliderPos = nextPos;
      },
      onDimsChange: (pad) => {
        const infoEl = document.getElementById('inline-cmp-align-info');
        if (infoEl) {
          infoEl.textContent = pad?.summary || '拖动滑块对比 · 双击居中';
        }
      },
      onImgLoad: (slotIdx) => {
        cancelInlineCompareRetries(slotIdx);
        inlineCompareSlotRetryCount[slotIdx] = 0;
        inlineCompareSlotLoadErr[slotIdx] = null;
      },
      onImgError: (slotIdx, imgEl) => {
        const curMedia = getAllActiveMedia();
        const curKeys = curMedia.map((m, i) => getMediaStableKey(m, i));
        const curPair = resolveCurrentCompareIndices(curMedia, curKeys);
        const targetIdx = slotIdx === 0 ? curPair.leftIdx : curPair.rightIdx;
        const targetM = curMedia[targetIdx];
        const targetKey = curKeys[targetIdx] || '';
        const failedSrc = imgEl.getAttribute('src') || '';
        const signedMid = targetM?.mediaId && !getDirectMediaUrl(targetM) ? targetM.mediaId : '';
        const prevAttempts = inlineCompareSlotRetryCount[slotIdx] || 0;
        const maxAuto = IMG_AUTO_RETRY_DELAYS_MS.length;
        if (prevAttempts < maxAuto && (signedMid || failedSrc)) {
          const nextAttempt = prevAttempts + 1;
          const myTargetGen = state.targetGen;
          cancelInlineCompareRetries(slotIdx);
          inlineCompareSlotRetryCount[slotIdx] = nextAttempt;
          inlineCompareSlotLoadErr[slotIdx] = null;
          inlineCompareSlotRetrying[slotIdx] = {
            key: targetKey,
            url: failedSrc,
            attempt: nextAttempt,
            maxAttempts: maxAuto,
          };
          syncInlineCompareSlider();
          const delayMs = computeRetryDelayMs(prevAttempts, IMG_AUTO_RETRY_DELAYS_MS);
          inlineCompareSlotRetryHandles[slotIdx] = imgRetryQueue.enqueue({
            delayMs,
            isAlive: () =>
              myTargetGen === state.targetGen &&
              Boolean(inlineCompareSliderCtrl?.stageEl?.isConnected) &&
              state.activeView === 'gallery' &&
              state.compareViewMode === 'slider',
            task: async () => {
              inlineCompareSlotRetryHandles[slotIdx] = null;
              inlineCompareSlotRetrying[slotIdx] = null;
              if (signedMid) {
                delete state.mediaMap[signedMid];
                await resolveMediaForActive([signedMid], { forceRefresh: true });
              }
              if (myTargetGen !== state.targetGen || !inlineCompareSliderCtrl?.stageEl?.isConnected) return;
              syncInlineCompareSlider({ forceReloadSlot: slotIdx });
            },
          });
          return;
        }
        cancelInlineCompareRetries(slotIdx);
        inlineCompareSlotLoadErr[slotIdx] = {
          key: targetKey,
          url: failedSrc,
          message: signedMid ? '图片加载失败（签名可能已过期）' : '图片加载失败',
        };
        syncInlineCompareSlider();
      },
      onRetrySlot: async (slotIdx) => {
        const curMedia = getAllActiveMedia();
        const curKeys = curMedia.map((m, i) => getMediaStableKey(m, i));
        const curPair = resolveCurrentCompareIndices(curMedia, curKeys);
        const targetIdx = slotIdx === 0 ? curPair.leftIdx : curPair.rightIdx;
        const targetM = curMedia[targetIdx];
        cancelInlineCompareRetries(slotIdx);
        inlineCompareSlotRetryCount[slotIdx] = 0;
        inlineCompareSlotLoadErr[slotIdx] = null;
        const signedMid = targetM?.mediaId && !getDirectMediaUrl(targetM) ? targetM.mediaId : '';
        if (signedMid) {
          delete state.mediaMap[signedMid];
          syncInlineCompareSlider();
          await resolveMediaForActive([signedMid], { forceRefresh: true });
          syncInlineCompareSlider({ forceReloadSlot: slotIdx });
        } else {
          syncInlineCompareSlider({ forceReloadSlot: slotIdx });
        }
      },
    });
    syncInlineCompareSlider();
  }

  stage.querySelectorAll('[data-cmp-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.cmpMode === 'slider' ? 'slider' : 'side';
      if (state.compareViewMode === next) return;
      state.compareViewMode = next;
      renderGalleryView();
    });
  });
  document.getElementById('sel-cmp-left')?.addEventListener('change', (e) => {
    const nextIdx = Number(e.target.value);
    state.compareUserTouched = true;
    state.compareLeftIdx = nextIdx;
    state.compareLeftKey = mediaKeys[nextIdx] || '';
    renderGalleryView();
  });
  document.getElementById('sel-cmp-right')?.addEventListener('change', (e) => {
    const nextIdx = Number(e.target.value);
    state.compareUserTouched = true;
    state.compareRightIdx = nextIdx;
    state.compareRightKey = mediaKeys[nextIdx] || '';
    renderGalleryView();
  });
  document.getElementById('btn-cmp-swap')?.addEventListener('click', () => {
    swapComparePair();
  });
  document.getElementById('btn-cmp-reset')?.addEventListener('click', () => {
    state.compareUserTouched = false;
    state.compareLeftKey = '';
    state.compareRightKey = '';
    renderGalleryView();
  });
  document.getElementById('btn-cmp-open-slider')?.addEventListener('click', (e) => {
    openCompareSliderLightbox(e.currentTarget);
  });
  bindStageEvents();
}

function renderStageLoadingBox(text) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  stage.innerHTML = `<div class="state-box"><div class="spinner"></div><div id="loading-progress-text">${escapeHtml(text || '正在加载 Trace 数据…')}</div></div>`;
}

function renderStageErrorBox() {
  const stage = document.getElementById('stage');
  const err = state.stageError;
  if (!stage || !err) return;
  stage.innerHTML = `
    <div class="state-box error">
      <strong>${escapeHtml(err.title || '加载失败')}</strong>
      <div>${escapeHtml(err.message || '未知错误')}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
        ${err.reloadLatestConfig ? `<button class="tool-btn accent" id="btn-reload-latest-cfg">🔄 使用最新配置重新加载</button>` : ''}
        <button class="tool-btn" id="btn-retry-stage">↻ 重试</button>
        ${err.showOptions ? `<button class="tool-btn" id="btn-err-options">⚙ 检查设置</button>` : ''}
      </div>
    </div>`;
  document.getElementById('btn-reload-latest-cfg')?.addEventListener('click', () => {
    if (typeof err.reloadLatestConfig === 'function') err.reloadLatestConfig();
  });
  document.getElementById('btn-retry-stage')?.addEventListener('click', () => {
    if (typeof err.retry === 'function') err.retry();
  });
  document.getElementById('btn-err-options')?.addEventListener('click', () =>
    sendMsg({ type: 'OPEN_OPTIONS' }).catch(() => {}),
  );
}

function renderActiveView() {
  if (state.stageStatus === 'loading') {
    document.getElementById('filter-bar').hidden = true;
    renderStageLoadingBox(state.stageLoadingText);
    return;
  }
  if (state.stageStatus === 'error' && state.stageError) {
    document.getElementById('filter-bar').hidden = true;
    renderStageErrorBox();
    return;
  }
  if (state.stageStatus === 'idle') {
    document.getElementById('filter-bar').hidden = true;
    return;
  }
  document.getElementById('filter-bar').hidden = state.activeView !== 'conversation';
  if (state.activeView === 'conversation') renderConversationView();
  else if (state.activeView === 'raw') renderRawTreeView();
  else renderGalleryView();
  const lb = document.getElementById('lightbox');
  if (lb && !lb.hidden) {
    syncOpenLightboxItems();
  }
}

function bindFormatSwitch(rootEl, defaultMode = 'md') {
  if (!rootEl) return;
  const applyMode = (mode) => {
    rootEl.querySelectorAll('[data-fmt-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.fmtMode === mode);
    });
    rootEl.querySelectorAll('[data-fmt-pane]').forEach((pane) => {
      pane.hidden = pane.dataset.fmtPane !== mode;
    });
  };
  rootEl.querySelectorAll('[data-fmt-mode]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      applyMode(btn.dataset.fmtMode);
    });
  });
  applyMode(defaultMode);
}

function buildSystemInspectorSignature(convs) {
  return (convs || [])
    .map((c) => `${c?.traceId || ''}|${c?.systemPrompt || ''}|${(c?.toolSchemaNames || []).join(',')}`)
    .join('\n---\n');
}

function openSystemPromptInspector(convs, { preserveMode = false, preserveTraceId = '' } = {}) {
  if (!convs || convs.length === 0) return;
  state.inspectorSeq++;
  let activeIdx = 0;
  if (preserveTraceId) {
    const matchedIdx = convs.findIndex((c) => c?.traceId === preserveTraceId);
    if (matchedIdx >= 0) activeIdx = matchedIdx;
  }
  let activeMode = preserveMode && (state.inspectorSystemMode === 'md' || state.inspectorSystemMode === 'raw')
    ? state.inspectorSystemMode
    : 'md';
  state.inspectorSystemSig = buildSystemInspectorSignature(convs);

  const renderPanel = () => {
    const conv = convs[activeIdx] || convs[0];
    state.inspectorSystemMode = activeMode;
    state.inspectorSystemTraceId = conv?.traceId || '';
    const hasPrompt = Boolean(conv?.systemPrompt);
    const text = conv?.systemPrompt || '(当前 Trace 未捕获到 System Prompt)';
    const lineCount = text.split(/\r?\n/).length;
    const tools = conv?.toolSchemaNames || [];

    const distinctTurns = new Set(convs.map((c) => c.turnNum).filter((n) => n != null));
    const showTurnTag = distinctTurns.size > 1;
    const traceSwitcher = convs.length > 1
      ? `<div class="seg-switch" role="tablist" aria-label="切换 Trace" style="flex-wrap:wrap">
          ${convs
            .map((c, i) => {
              const icon = c.opening?.role === 'verifier' ? '🔍' : c.opening?.role === 'retry' ? '🔁' : '🚀';
              const rPrefix = showTurnTag && c.turnNum != null ? `R${c.turnNum}·` : '';
              const lbl = c.opening?.roleLabel || `Trace ${i + 1}`;
              return `<button type="button" class="seg-btn${i === activeIdx ? ' active' : ''}" data-sys-trace-idx="${i}">${icon} ${escapeHtml(rPrefix + lbl)}</button>`;
            })
            .join('')}
        </div>`
      : '';

    const toolsHtml = tools.length
      ? `<details class="sys-prompt-tools">
          <summary>可用工具 (${tools.length})</summary>
          <div class="sys-prompt-tools-chips">
            ${tools.map((n) => `<span class="pill pill-gray">${escapeHtml(n)}</span>`).join('')}
          </div>
        </details>`
      : '';

    const bodyHtml = `
      <div id="sys-prompt-viewer">
        <div class="prompt-toolbar">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <div class="seg-switch" role="tablist" aria-label="显示格式">
              <button type="button" class="seg-btn${activeMode === 'md' ? ' active' : ''}" data-fmt-mode="md">📝 Markdown</button>
              <button type="button" class="seg-btn${activeMode === 'raw' ? ' active' : ''}" data-fmt-mode="raw">📄 原始文本</button>
            </div>
            ${traceSwitcher}
          </div>
          <span class="prompt-meta">${formatNumber(text.length)} 字符 · ${formatNumber(lineCount)} 行</span>
        </div>
        ${toolsHtml}
        <div class="sys-prompt-md" data-fmt-pane="md"${activeMode === 'md' ? '' : ' hidden'}>${hasPrompt ? renderMarkdown(text) : `<p class="md-p" style="color:var(--muted)">${escapeHtml(text)}</p>`}</div>
        <pre class="code-block light-pre sys-prompt-raw" data-fmt-pane="raw"${activeMode === 'raw' ? '' : ' hidden'}>${escapeHtml(text)}</pre>
      </div>`;

    const subtitle = convs.length > 1
      ? `${conv.opening?.roleLabel || ''} · 工具 ${tools.length} 个`
      : (tools.length ? `工具 ${tools.length} 个` : '');

    openInspector('System Prompt 与可用工具', subtitle, bodyHtml, text, {
      kind: 'system',
      ownerTraceIds: convs.map((c) => c?.traceId).filter(Boolean),
    });

    const root = document.getElementById('sys-prompt-viewer');
    root?.querySelectorAll('[data-fmt-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeMode = btn.dataset.fmtMode;
        state.inspectorSystemMode = activeMode;
        root.querySelectorAll('[data-fmt-mode]').forEach((b) => b.classList.toggle('active', b.dataset.fmtMode === activeMode));
        root.querySelectorAll('[data-fmt-pane]').forEach((p) => { p.hidden = p.dataset.fmtPane !== activeMode; });
      });
    });
    root?.querySelectorAll('[data-sys-trace-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeIdx = Number(btn.dataset.sysTraceIdx) || 0;
        renderPanel();
      });
    });
  };

  renderPanel();
}

function openCostBreakdownInspector(summary) {
  state.inspectorSeq++;
  const ptsLbl = summary.pointsLabel || '点数';
  const matchLabel = (m) => {
    const map = {
      exact: '精确匹配 (渠道+模型)',
      provider_bare: '渠道+去前缀匹配',
      model: '按模型名匹配',
      bare_model: '去前缀模型匹配',
      pattern: '正则匹配',
      default: '兜底默认单价',
      langfuse: 'Langfuse 原生费用',
      unmatched: '未匹配单价',
    };
    return map[m] || m;
  };

  const renderDrawer = () => {
    const mode = state.costDisplayMode || 'points';
    const fmtVal = (v, { ceil = false } = {}) =>
      mode === 'points'
        ? formatPoints(v, ptsLbl, { ceil })
        : formatCost(v, mode === 'usd' ? '$' : '¥');
    const b = mode === 'points' ? summary.breakdownPoints : (mode === 'usd' ? summary.breakdownUsd : summary.breakdownCny);
    const savedDisplay = mode === 'points'
      ? formatPoints(summary.savedByCachePoints, ptsLbl, { ceil: true })
      : formatCost(mode === 'usd' ? summary.savedByCacheUsd : summary.savedByCacheCny, mode === 'usd' ? '$' : '¥');

    const secondaryLine = mode === 'points'
      ? `上游成本 ${formatCost(summary.totalCostUsd, '$')} · ${formatCost(summary.totalCostCny, '¥')}`
      : mode === 'usd'
        ? `${formatPoints(summary.totalPointsRaw, ptsLbl, { ceil: true })} · ${formatCost(summary.totalCostCny, '¥')}`
        : `${formatPoints(summary.totalPointsRaw, ptsLbl, { ceil: true })} · ${formatCost(summary.totalCostUsd, '$')}`;

    const modelRows = summary.byModel
      .map((m) => {
        const ruleTxt = m.rule
          ? `${m.rule.provider ? `${m.rule.provider}/` : ''}${m.rule.model} (in ${m.rule.inputPer1k ?? '-'} / out ${m.rule.outputPer1k ?? '-'} · ×${m.profitMultiplier})`
          : matchLabel(m.matchedBy);
        const primary = m.source !== 'none'
          ? formatCostByMode(m, mode, { isTotal: true, pointsLabel: ptsLbl })
          : '-';
        const altSub = m.source !== 'none'
          ? (mode === 'points'
              ? `${formatCost(m.costUsd, '$')} / ${formatCost(m.costCny, '¥')}`
              : `${formatPoints(m.points, ptsLbl, { ceil: true })}`)
          : '';
        return `
          <tr>
            <td><code>${escapeHtml(m.model)}</code>${m.provider ? `<div style="font-size:11px;color:var(--muted)">${escapeHtml(m.provider)}</div>` : ''}</td>
            <td style="text-align:center">${m.calls}</td>
            <td class="cost-num">${formatNumber(m.tokens.input)}</td>
            <td class="cost-num">${formatNumber(m.tokens.cacheRead)}${m.tokens.cacheWrite ? ` / +${formatNumber(m.tokens.cacheWrite)}` : ''}</td>
            <td class="cost-num">${formatNumber(m.tokens.output + m.tokens.reasoning)}${m.tokens.reasoning ? `<div style="font-size:10.5px;color:var(--muted)">含思考 ${formatNumber(m.tokens.reasoning)}</div>` : ''}</td>
            <td class="cost-num"><strong>${escapeHtml(primary)}</strong>${altSub ? `<div style="font-size:10.5px;color:var(--muted)">${escapeHtml(altSub)}</div>` : ''}</td>
            <td style="font-size:11.5px;color:var(--muted)" title="${escapeHtml(ruleTxt)}">${escapeHtml(matchLabel(m.matchedBy))}</td>
          </tr>`;
      })
      .join('');

    const stepRows = summary.perStep
      .map(
        (s) => `
        <tr>
          <td>${escapeHtml(s.traceLabel)} · #${s.stepIndex}</td>
          <td><code>${escapeHtml(s.model || '-')}</code></td>
          <td class="cost-num">${formatNumber(s.tokens.input)} / ${formatNumber(s.tokens.cacheRead)} / ${formatNumber(s.tokens.output + s.tokens.reasoning)}</td>
          <td class="cost-num"><strong>${s.hasCost ? escapeHtml(formatCostByMode(s, mode, { isTotal: false, pointsLabel: ptsLbl })) : '-'}</strong></td>
        </tr>`,
      )
      .join('');

    const ptsRatioUsd = summary.pointsConfig?.unitPriceCny > 0
      ? ((summary.usdToCny * summary.pointsConfig.defaultMultiplier) / summary.pointsConfig.unitPriceCny).toFixed(1)
      : '-';

    const html = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="seg-switch" role="tablist" aria-label="切换显示单位">
            <button type="button" class="seg-btn${mode === 'points' ? ' active' : ''}" data-drawer-cost-mode="points">✦ ${escapeHtml(ptsLbl)}</button>
            <button type="button" class="seg-btn${mode === 'usd' ? ' active' : ''}" data-drawer-cost-mode="usd">$ 美元 USD</button>
            <button type="button" class="seg-btn${mode === 'cny' ? ' active' : ''}" data-drawer-cost-mode="cny">¥ 人民币 CNY</button>
          </div>
          <span style="font-size:11.5px;color:var(--muted)">
            ${summary.pricingLoaded
              ? `已加载 ${summary.pricingModelCount} 条单价 · $1 ≈ ${ptsRatioUsd} ${escapeHtml(ptsLbl)} (×${summary.pointsConfig?.defaultMultiplier})`
              : '尚未导入 pricing.local.json'}
          </span>
        </div>
        <button type="button" class="tool-btn" id="btn-cost-open-options">⚙ 管理计费 JSON</button>
      </div>

      ${summary.hasCost ? `
        <div class="cost-summary-grid">
          <div class="cost-tile">
            <div class="cost-tile-label">总费用估算</div>
            <div class="cost-tile-val">${escapeHtml(formatCostByMode(summary, mode, { isTotal: true, pointsLabel: ptsLbl }))}</div>
            <div class="cost-tile-sub">${escapeHtml(secondaryLine)}</div>
          </div>
          <div class="cost-tile">
            <div class="cost-tile-label">输入 + 缓存读/写</div>
            <div class="cost-tile-val">${escapeHtml(fmtVal(b.input + b.cacheRead + b.cacheWrite))}</div>
            <div class="cost-tile-sub">输入 ${escapeHtml(fmtVal(b.input))} · 缓存 ${escapeHtml(fmtVal(b.cacheRead + b.cacheWrite))}</div>
          </div>
          <div class="cost-tile">
            <div class="cost-tile-label">输出（含思考）</div>
            <div class="cost-tile-val">${escapeHtml(fmtVal(b.output + b.reasoning))}</div>
            <div class="cost-tile-sub">正文 ${escapeHtml(fmtVal(b.output))} · 思考 ${escapeHtml(fmtVal(b.reasoning))}</div>
          </div>
          <div class="cost-tile is-saved">
            <div class="cost-tile-label">Prompt Cache 节省</div>
            <div class="cost-tile-val">${escapeHtml(savedDisplay)}</div>
            <div class="cost-tile-sub">缓存命中 ${formatNumber(summary.tokens.cacheRead)} tokens</div>
          </div>
        </div>` : `
        <div class="v-legacy-note" style="margin-bottom:12px">
          当前未匹配到本地模型单价且 Langfuse 原生费用为 0。请点击右上角 <strong>⚙ 管理计费 JSON</strong>，导入或读取扩展根目录的 <code>pricing.local.json</code> 即可对所有历史与实时 Trace 实时算价。
        </div>`}

      ${summary.unmatchedModels.length > 0 ? `<div class="v-fail-banner" style="margin-bottom:10px"><strong>未匹配单价的模型：</strong>${escapeHtml(summary.unmatchedModels.join(', '))}</div>` : ''}

      <h4 style="margin:12px 0 6px;font-size:13px">按模型费用汇总</h4>
      <div class="v-table-wrap">
        <table class="v-rubric-table">
          <thead>
            <tr>
              <th>模型 / 渠道</th>
              <th style="text-align:center">次数</th>
              <th style="text-align:right">Input</th>
              <th style="text-align:right">Cache R/W</th>
              <th style="text-align:right">Output+思考</th>
              <th style="text-align:right">费用</th>
              <th>匹配方式</th>
            </tr>
          </thead>
          <tbody>${modelRows}</tbody>
        </table>
      </div>

      <details style="margin-top:12px">
        <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text-2)">展开逐步骤费用明细 (${summary.perStep.length} 步)</summary>
        <div class="v-table-wrap" style="margin-top:8px">
          <table class="v-rubric-table">
            <thead>
              <tr>
                <th>步骤</th>
                <th>模型</th>
                <th style="text-align:right">In / Cache / Out</th>
                <th style="text-align:right">费用</th>
              </tr>
            </thead>
            <tbody>${stepRows}</tbody>
          </table>
        </div>
      </details>

      <div style="margin-top:10px;font-size:11.5px;color:var(--muted)">
        换算口径：${escapeHtml(ptsLbl)} = ceil(CNY成本 × 倍率 ÷ ¥${summary.pointsConfig?.unitPriceCny ?? 0.027})；美元 = CNY ÷ ${summary.usdToCny}。此处仅统计上报到 Langfuse 的 LLM 推理 Token，不含沙箱内独立生图扣点。
      </div>
    `;

    openInspector(
      '💰 Token 费用明细拆解',
      summary.hasCost
        ? `${formatPoints(summary.totalPointsRaw, ptsLbl, { ceil: true })} · ${formatCost(summary.totalCostUsd, '$')} · ${formatCost(summary.totalCostCny, '¥')}`
        : '未配置单价',
      html,
      JSON.stringify(summary, null, 2),
      { kind: 'cost' },
    );
    document.getElementById('btn-cost-open-options')?.addEventListener('click', () => {
      sendMsg({ type: 'OPEN_OPTIONS' });
    });
    document.querySelectorAll('[data-drawer-cost-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.drawerCostMode;
        if (!next || next === state.costDisplayMode) return;
        state.costDisplayMode = next;
        try { localStorage.setItem(COST_MODE_STORAGE_KEY, next); } catch {}
        renderHeaderAndMetrics();
        renderActiveView();
        renderDrawer();
      });
    });
  };

  renderDrawer();
}

function syncModalInert() {
  const app = document.getElementById('app');
  const ins = document.getElementById('inspector-backdrop');
  const lb = document.getElementById('lightbox');
  const insOpen = Boolean(ins && !ins.hidden);
  const lbOpen = Boolean(lb && !lb.hidden);
  if (app) app.inert = insOpen || lbOpen;
  if (ins) ins.inert = lbOpen;
}

function openInspector(title, subtitle, bodyHtml, copyText, { kind = '', ownerTraceId = '', ownerTraceIds = [] } = {}) {
  const ins = document.getElementById('inspector-backdrop');
  const wasHidden = ins ? ins.hidden : true;
  if (wasHidden) {
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    state.inspectorReturnFocusEl = activeEl;
    state.inspectorReturnFocusId = activeEl?.id || '';
  }
  state.inspectorKind = kind || '';
  state.inspectorOwnerTraceId = ownerTraceId || '';
  state.inspectorOwnerTraceIds = Array.isArray(ownerTraceIds) ? ownerTraceIds : [];
  state.inspectorText = copyText || '';
  document.getElementById('inspector-title').textContent = title;
  document.getElementById('inspector-subtitle').textContent = subtitle || '';
  document.getElementById('inspector-body').innerHTML = bodyHtml;
  if (ins) ins.hidden = false;
  syncModalInert();
  if (wasHidden) {
    document.getElementById('btn-close-inspector')?.focus({ preventScroll: true });
  }
}

function closeInspector() {
  state.inspectorSeq++;
  state.inspectorKind = '';
  state.inspectorOwnerTraceId = '';
  state.inspectorOwnerTraceIds = [];
  state.inspectorSystemSig = '';
  state.inspectorSystemTraceId = '';
  state.inspectorPendingTraceId = '';
  const ins = document.getElementById('inspector-backdrop');
  if (!ins || ins.hidden) return;
  ins.hidden = true;
  syncModalInert();
  const lbOpen = Boolean(document.getElementById('lightbox') && !document.getElementById('lightbox').hidden);
  const ret = state.inspectorReturnFocusEl;
  const retId = state.inspectorReturnFocusId;
  state.inspectorReturnFocusEl = null;
  state.inspectorReturnFocusId = '';
  if (!lbOpen) {
    const targetEl = (ret && ret.isConnected) ? ret : (retId ? document.getElementById(retId) : null);
    if (targetEl && targetEl.isConnected) {
      try { targetEl.focus({ preventScroll: true }); } catch {}
    }
  }
}

function lightboxItemIdentityKey(it) {
  if (!it) return '';
  if (it.key) return it.key;
  if (it.mediaId) return `id:${it.mediaId}`;
  const safe = safeHttpHref(it.url);
  return safe ? `url:${safe}` : '';
}

function buildResolvedAllLightboxItems({ keepKey = '', keepMediaId = '' } = {}) {
  const media = getAllActiveMedia();
  const out = [];
  media.forEach((m, i) => {
    const itemKey = getMediaStableKey(m, i);
    const directSafe = getDirectMediaUrl(m);
    const signedMid = m.mediaId && !directSafe ? m.mediaId : '';
    const url = getMediaUrl(m);
    const isKeptCurrent = Boolean(
      (keepKey && itemKey === keepKey) ||
      (!keepKey && keepMediaId && signedMid && signedMid === keepMediaId),
    );
    if (!url && !isKeptCurrent) return;
    const errState = !url ? getMediaErrorState(m) : { error: null };
    out.push({
      key: itemKey,
      url: url || '',
      mediaId: signedMid,
      caption: `#${i + 1} · Step ${m.stepIndex} · ${m.label || m.mediaId || '图片'}`,
      ...(!url ? { pending: !errState.error, error: errState.error || '' } : {}),
    });
  });
  return out;
}

function buildCompareLightboxSlots() {
  const media = getAllActiveMedia();
  if (media.length < 2) return null;
  const mediaKeys = media.map((m, i) => getMediaStableKey(m, i));
  const { leftIdx, rightIdx } = resolveCurrentCompareIndices(media, mediaKeys);
  const makeSlot = (m, idx, sideLabel) => {
    const directSafe = getDirectMediaUrl(m);
    const url = getMediaUrl(m);
    const errState = getMediaErrorState(m);
    const shortName = m.label || m.mediaId || '图片';
    return {
      key: mediaKeys[idx] || getMediaStableKey(m, idx),
      url: url || '',
      mediaId: m.mediaId && !directSafe ? m.mediaId : '',
      caption: `${sideLabel} · #${idx + 1} · Step ${m.stepIndex} · ${shortName}`,
      shortLabel: `${sideLabel} · #${idx + 1} · ${shortName}`,
      pending: !url && !errState.error,
      error: errState.error || '',
    };
  };
  return [makeSlot(media[leftIdx], leftIdx, '左图'), makeSlot(media[rightIdx], rightIdx, '右图')];
}

function findUniqueIndex(list, pred) {
  let found = -1;
  for (let i = 0; i < list.length; i++) {
    if (pred(list[i], i)) {
      if (found >= 0) return -1;
      found = i;
    }
  }
  return found;
}

function findCurrentOpeningStandaloneItem(standaloneKey, resolvedMap = {}) {
  if (!standaloneKey) return null;
  for (const conv of activeConversations()) {
    const op = conv.opening;
    const traceScope = conv.traceId || '';
    const candidates = [];
    // 1. Opening display media strip (includes multi-version op.media items!)
    const openingMediaList = collectOpeningDisplayMedia(conv);
    openingMediaList.forEach((m, mIdx) => {
      candidates.push({
        refObj: m,
        itemKey: getMediaStableKey(m, mIdx, traceScope),
        cap: m.label || m.pathHint || m.mediaId || '图片',
      });
    });
    // 2. Uploaded image pills
    (op?.uploadedImages || []).forEach((im, imIdx) => {
      const matched = findOpeningMediaForRef(im, conv);
      const refObj = matched || im;
      candidates.push({
        refObj,
        itemKey: getMediaStableKey(refObj, imIdx, traceScope),
        cap: `[输入原图] 图${im.index}: ${im.name}`,
      });
    });
    // 3. Attached image file pills
    (op?.attachedFiles || []).forEach((f, fIdx) => {
      if (!f?.isImage) return;
      const matched = findOpeningMediaForRef(f, conv);
      const refObj = matched || f;
      candidates.push({
        refObj,
        itemKey: getMediaStableKey(refObj, fIdx, traceScope),
        cap: `[输入原图] ${f.name}`,
      });
    });
    // 4. Step generation.newMedia & tool.media thumbnails (including nested subagent conversations)
    //    using the EXACT same outer `mediaScope` (`conv.traceId || ''`) passed by renderStepCard / renderToolCard!
    const walkStepMedia = (c, mediaScope) => {
      if (!c) return;
      const cScope = mediaScope;
      for (const st of c.steps || []) {
        const genNewMedia = st.generation?.newMedia || [];
        if (genNewMedia.length > 0) {
          const genMbCounts = new Map();
          genNewMedia.forEach((m, mIdx) => {
            let occIdx = null;
            if (!m?._stableKey && !hasReliableMediaId(m) && !(m?.sha256 || m?.contentHash) && (safeHttpHref(m?.url) || m?.url)) {
              const base = getMutableMediaBaseKey(m, cScope);
              occIdx = genMbCounts.get(base) || 0;
              genMbCounts.set(base, occIdx + 1);
            }
            candidates.push({
              refObj: m,
              itemKey: getMediaStableKey(m, mIdx, cScope, occIdx),
              cap: m.label || m.pathHint || m.mediaId || '图片',
            });
          });
        }
        for (const tool of st.tools || []) {
          const tMedia = (tool.media || []).map((m) => ({
            ...m,
            obsId: m.obsId || tool.id || '',
            stepIndex: m.stepIndex ?? st.stepIndex,
            pathHint: m.pathHint || m.path || tool.pathHint,
            label: m.label || (tool.pathHint ? `${tool.name} · ${tool.pathHint}` : tool.summary),
          }));
          const mbCounts = new Map();
          tMedia.forEach((m, mIdx) => {
            let occIdx = null;
            if (!m._stableKey && !hasReliableMediaId(m) && !(m.sha256 || m.contentHash) && (safeHttpHref(m.url) || m.url)) {
              const base = getMutableMediaBaseKey(m, cScope);
              occIdx = mbCounts.get(base) || 0;
              mbCounts.set(base, occIdx + 1);
            }
            candidates.push({
              refObj: m,
              itemKey: getMediaStableKey(m, mIdx, cScope, occIdx),
              cap: m.label || m.pathHint || m.mediaId || '图片',
            });
          });
          if (tool.subagentConversation) {
            walkStepMedia(tool.subagentConversation, mediaScope);
          }
        }
      }
    };
    walkStepMedia(conv, traceScope);

    for (const { refObj, itemKey, cap } of candidates) {
      if (keysHaveConflictingVersion(standaloneKey, itemKey)) continue;
      const signedMid = !getDirectMediaUrl(refObj) && refObj?.mediaId ? refObj.mediaId : '';
      const resolvedEntry = signedMid ? resolvedMap?.[signedMid] : null;
      const liveUrl =
        (resolvedEntry && domKeyMatchesVersionHash(itemKey, resolvedEntry.versionHash) && safeHttpHref(resolvedEntry.url)) ||
        getMediaUrl(refObj);
      const matchesKey =
        itemKey === standaloneKey ||
        (signedMid && `id:${signedMid}` === standaloneKey) ||
        (liveUrl && `url:${liveUrl}` === standaloneKey);
      if (!matchesKey) continue;
      if (liveUrl) {
        return { key: itemKey, url: liveUrl, mediaId: signedMid, caption: cap };
      }
      if (signedMid) {
        const errState = getMediaErrorState(refObj);
        return {
          key: itemKey,
          url: '',
          mediaId: signedMid,
          caption: cap,
          pending: !errState.error,
          error: errState.error || '',
        };
      }
    }
  }
  return null;
}

function carryOverLightboxTransientState(prevItem, target) {
  if (!prevItem || !target) return;
  if (lightboxItemIdentityKey(prevItem) !== lightboxItemIdentityKey(target)) return;
  const sameSignedBinding =
    Boolean(prevItem.mediaId) === Boolean(target.mediaId) && (prevItem.mediaId || '') === (target.mediaId || '');
  if (sameSignedBinding && prevItem.renewing && !target.url && !target.error && prevItem.mediaId) {
    target.renewing = true;
  }
  if (sameSignedBinding && prevItem.retrying && target.url === prevItem.url) {
    target.retrying = prevItem.retrying;
  }
  if (sameSignedBinding && prevItem.loadError && prevItem.loadErrorUrl && target.url === prevItem.loadErrorUrl) {
    target.loadError = prevItem.loadError;
    target.loadErrorUrl = prevItem.loadErrorUrl;
  }
  if (prevItem.verifyingVersion && target.url === prevItem.url) {
    target.verifyingVersion = true;
  }
  if (prevItem.versionUnconfirmed && target.url === prevItem.url) {
    target.versionUnconfirmed = prevItem.versionUnconfirmed;
  }
}

function getLiveLightboxSlotItem(slotIndex = null) {
  const lb = state.lightbox;
  if (slotIndex !== null && slotIndex !== undefined) {
    if (lb.scope === 'compare' && lb.items?.[slotIndex]) return lb.items[slotIndex];
    return lb.compareItems?.[slotIndex] || null;
  }
  return lb.items?.[lb.index] || null;
}

function syncOpenLightboxItems(resolvedMap = {}) {
  const lb = state.lightbox;
  const prevIdx = lb.index;
  const prevItem = lb.items?.[prevIdx] || null;
  const prevCompareItems = lb.scope === 'compare' ? lb.items : lb.compareItems;
  const prevViewMode = lb.viewMode === 'slider' ? 'slider' : 'single';
  const prevSliderPos = clampSliderPos(lb.sliderPos ?? state.compareSliderPos ?? 50);
  const allItems = buildResolvedAllLightboxItems({
    keepKey: lb.scope !== 'compare' ? (prevItem?.key || '') : '',
    keepMediaId: lb.scope !== 'compare' ? (prevItem?.mediaId || '') : '',
  });
  const compareItems = buildCompareLightboxSlots();
  if (compareItems?.length >= 2 && Array.isArray(prevCompareItems)) {
    for (let i = 0; i < 2; i++) {
      carryOverLightboxTransientState(prevCompareItems[i], compareItems[i]);
    }
  }
  lb.allItems = allItems;
  lb.compareItems = compareItems;

  let nextScope = lb.scope;
  let nextViewMode = prevViewMode;
  let nextItems;
  if ((nextScope === 'compare' || nextViewMode === 'slider') && compareItems?.length >= 2) {
    nextScope = 'compare';
    nextItems = [...compareItems];
  } else {
    nextScope = 'all';
    nextViewMode = 'single';
    nextItems = [...allItems];
  }

  let nextIdx = -1;
  if (prevItem) {
    const prevResolved = prevItem.mediaId ? resolvedMap?.[prevItem.mediaId] : null;
    const renewedUrl =
      (prevResolved && domKeyMatchesVersionHash(prevItem.key, prevResolved.versionHash) && safeHttpHref(prevResolved.url)) ||
      safeHttpHref(prevItem.url);
    if (nextScope === 'compare') {
      // P2-H: Compare mode ALWAYS syncs strictly by selected side (0 = left, 1 = right);
      // never jump across compare slots by mediaId when one side is replaced!
      nextIdx = prevIdx === 0 || prevIdx === 1 ? prevIdx : 0;
    } else {
      // 1. Match by exact versioned stable key FIRST so same-URL versions never collapse onto item #1!
      if (prevItem.key) {
        nextIdx = nextItems.findIndex((it) => it.key === prevItem.key);
      }
      // 2. BEFORE bare mediaId/URL fallback: verify whether an active standalone opening item still exists in the fresh snapshot!
      const prevKey = lightboxItemIdentityKey(prevItem);
      if (nextIdx < 0 && lb.standaloneKey && prevKey === lb.standaloneKey) {
        const liveStandalone = findCurrentOpeningStandaloneItem(lb.standaloneKey, resolvedMap);
        if (liveStandalone) {
          nextItems.push(liveStandalone);
          nextIdx = nextItems.length - 1;
        } else {
          lb.standaloneKey = '';
        }
      }
      // 3. Fallback by bare mediaId or URL ONLY when match is unambiguous (single non-conflicting candidate)!
      if (nextIdx < 0 && prevItem.mediaId) {
        nextIdx = findUniqueIndex(
          nextItems,
          (it) => it.mediaId === prevItem.mediaId && !keysHaveConflictingVersion(prevItem.key, it.key),
        );
      }
      if (nextIdx < 0 && renewedUrl) {
        nextIdx = findUniqueIndex(
          nextItems,
          (it) => (it.url === renewedUrl || it.url === prevItem.url) && !keysHaveConflictingVersion(prevItem.key, it.key),
        );
      }
    }
    if (nextIdx >= 0 && nextItems[nextIdx] && nextScope !== 'compare') {
      carryOverLightboxTransientState(prevItem, nextItems[nextIdx]);
    }
  }

  if (nextItems.length === 0) {
    closeLightbox();
    return;
  }

  lb.scope = nextScope;
  lb.viewMode = nextViewMode;
  lb.sliderPos = prevSliderPos;
  lb.items = nextItems;
  lb.index = nextIdx >= 0 ? nextIdx : Math.min(Math.max(0, prevIdx), nextItems.length - 1);
  renderLightboxCurrent();
}

async function retryLightboxCurrentImage(slotIndex = null) {
  const cur = getLiveLightboxSlotItem(slotIndex);
  if (!cur) return;
  const myOpenSeq = state.lightboxOpenSeq;
  const budgetKey = lightboxItemIdentityKey(cur) || cur.mediaId;
  const expectedKey = lightboxItemIdentityKey(cur);
  const targetMid = cur.mediaId;
  if (budgetKey) cancelLightboxRetries(budgetKey);
  cur.retrying = null;
  cur.loadError = '';
  cur.loadErrorUrl = '';
  if (targetMid) {
    // Keep auto-retry budget marked as spent during explicit manual retry so a second broken URL never loops!
    if (budgetKey) state.lightboxAutoRetryCount.set(budgetKey, LIGHTBOX_AUTO_RETRY_DELAYS_MS.length);
    cur.renewing = true;
    cur.error = '';
    renderLightboxCurrent();
    await resolveMediaForActive([targetMid], { forceRefresh: true });
    const lbEl = document.getElementById('lightbox');
    const liveCur = getLiveLightboxSlotItem(slotIndex);
    if (myOpenSeq !== state.lightboxOpenSeq || !lbEl || lbEl.hidden || !liveCur) return;
    if (lightboxItemIdentityKey(liveCur) !== expectedKey) return;
    // Guard against signed->direct URL transitions during in-flight renewal: only mutate if still bound to this signed mediaId
    if (!liveCur.mediaId || liveCur.mediaId !== targetMid) return;
    liveCur.renewing = false;
    const rawLatest = state.mediaMap[targetMid];
    const latest = rawLatest && domKeyMatchesVersionHash(liveCur.key || '', rawLatest.versionHash) ? rawLatest : null;
    if (latest?.url) {
      liveCur.url = latest.url;
      liveCur.error = '';
    } else if (latest?.error) {
      liveCur.url = '';
      liveCur.error = latest.error;
    } else if (state.mediaConflictingIds?.has(targetMid) && !safeHttpHref(liveCur.url)) {
      liveCur.url = '';
      liveCur.error = '同一媒体 ID 存在多个内容版本，无法按 ID 唯一解析';
    }
    if (slotIndex !== null && slotIndex !== undefined) {
      renderLightboxCurrent({ forceReloadSlot: slotIndex });
    } else {
      renderLightboxCurrent({ forceReload: true });
    }
    return;
  }
  const safeRawUrl = safeHttpHref(cur.url);
  if (safeRawUrl) {
    if (budgetKey) state.lightboxAutoRetryCount.set(budgetKey, LIGHTBOX_AUTO_RETRY_DELAYS_MS.length);
    cur.versionUnconfirmed = '';
    const curDigest = extractKeyHash(lightboxItemIdentityKey(cur));
    const blobCacheKey = curDigest ? `${safeRawUrl}|${curDigest}` : '';
    if (blobCacheKey && state.lightboxBlobUrlByKey.has(blobCacheKey)) {
      try { URL.revokeObjectURL(state.lightboxBlobUrlByKey.get(blobCacheKey)); } catch {}
      state.lightboxBlobUrlByKey.delete(blobCacheKey);
    }
    if (slotIndex !== null && slotIndex !== undefined) {
      renderLightboxCurrent({ forceReloadSlot: slotIndex });
    } else {
      renderLightboxCurrent({ forceReload: true });
    }
  }
}

function revokeAllLightboxBlobUrls() {
  for (const blobUrl of state.lightboxBlobUrlByKey.values()) {
    try { URL.revokeObjectURL(blobUrl); } catch {}
  }
  state.lightboxBlobUrlByKey.clear();
}

async function computeBlobSha256Forms(blob) {
  if (!blob || !crypto?.subtle?.digest) return null;
  try {
    const buf = await blob.arrayBuffer();
    const hashBuf = await crypto.subtle.digest('SHA-256', buf);
    const bytes = new Uint8Array(hashBuf);
    let hex = '';
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
      bin += String.fromCharCode(bytes[i]);
    }
    return { hex, b64: btoa(bin) };
  } catch {
    return null;
  }
}

function isStandardSha256Digest(d) {
  if (!d) return false;
  return /^[0-9a-f]{64}$/i.test(d) || /^[A-Za-z0-9+/]{43}=$/.test(d);
}

function fetchFreshVersionedLightboxImage(cur, safeRawUrl, curRenderKey, curDigest, slotIndex = null) {
  const myOpenSeq = state.lightboxOpenSeq;
  const blobCacheKey = `${safeRawUrl}|${curDigest}`;
  cur.verifyingVersion = true;
  cur.versionUnconfirmed = '';
  void (async () => {
    try {
      // Bypass browser HTTP cache (e.g. Cache-Control: max-age=3600) while sending the EXACT unmodified URL!
      const resp = await fetch(safeRawUrl, { cache: 'reload' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (isStandardSha256Digest(curDigest)) {
        const forms = await computeBlobSha256Forms(blob);
        const matches = Boolean(
          forms &&
          (forms.hex.toLowerCase() === curDigest.toLowerCase() || forms.b64 === curDigest),
        );
        if (!matches) {
          throw new Error('远端图片摘要与当前版本不一致（可能仍返回旧版缓存）');
        }
      }
      const blobUrl = URL.createObjectURL(blob);
      const lbEl = document.getElementById('lightbox');
      const liveCur = getLiveLightboxSlotItem(slotIndex);
      if (
        myOpenSeq !== state.lightboxOpenSeq ||
        !lbEl ||
        lbEl.hidden ||
        !liveCur ||
        lightboxItemIdentityKey(liveCur) !== curRenderKey ||
        safeHttpHref(liveCur.url) !== safeRawUrl
      ) {
        try { URL.revokeObjectURL(blobUrl); } catch {}
        return;
      }
      const prevBlob = state.lightboxBlobUrlByKey.get(blobCacheKey);
      if (prevBlob && prevBlob !== blobUrl) {
        try { URL.revokeObjectURL(prevBlob); } catch {}
      }
      state.lightboxBlobUrlByKey.set(blobCacheKey, blobUrl);
      state.lightboxUrlLastHash.set(safeRawUrl, curDigest);
      liveCur.verifyingVersion = false;
      liveCur.versionUnconfirmed = '';
      renderLightboxCurrent();
    } catch (err) {
      const lbEl = document.getElementById('lightbox');
      const liveCur = getLiveLightboxSlotItem(slotIndex);
      if (
        myOpenSeq !== state.lightboxOpenSeq ||
        !lbEl ||
        lbEl.hidden ||
        !liveCur ||
        lightboxItemIdentityKey(liveCur) !== curRenderKey ||
        safeHttpHref(liveCur.url) !== safeRawUrl
      ) {
        return;
      }
      liveCur.verifyingVersion = false;
      liveCur.versionUnconfirmed = err?.message || '无法绕过缓存确认新版图片内容';
      renderLightboxCurrent();
    }
  })();
}

function replaceLightboxImageElement(imgEl) {
  if (!imgEl || !imgEl.parentNode) return imgEl;
  const freshImg = document.createElement('img');
  freshImg.id = 'lightbox-img';
  freshImg.alt = imgEl.alt || '';
  bindLightboxImgEvents(freshImg);
  imgEl.replaceWith(freshImg);
  return freshImg;
}

function resolveLightboxItemDisplay(cur, slotIndex = null) {
  const safeRawUrl = safeHttpHref(cur?.url);
  const curRenderKey = lightboxItemIdentityKey(cur);
  const curDigest = extractKeyHash(curRenderKey);
  const hasLoadErr = Boolean(cur?.loadError && cur.loadErrorUrl === safeRawUrl);
  const hasVersionErr = Boolean(cur?.versionUnconfirmed);
  const prevSeenHash = safeRawUrl ? (state.lightboxUrlLastHash.get(safeRawUrl) || '') : '';
  const sameUrlDigestChanged = Boolean(safeRawUrl && curDigest && prevSeenHash && prevSeenHash !== curDigest);
  const blobCacheKey = safeRawUrl && curDigest ? `${safeRawUrl}|${curDigest}` : '';
  const verifiedBlobUrl = blobCacheKey ? (state.lightboxBlobUrlByKey.get(blobCacheKey) || '') : '';
  const needVerifiedBypass = Boolean(
    safeRawUrl &&
    !hasLoadErr &&
    !cur?.renewing &&
    !hasVersionErr &&
    sameUrlDigestChanged &&
    !verifiedBlobUrl,
  );
  if (needVerifiedBypass && !cur?.verifyingVersion) {
    fetchFreshVersionedLightboxImage(cur, safeRawUrl, curRenderKey, curDigest, slotIndex);
  }
  const displaySrc = verifiedBlobUrl || safeRawUrl;
  const isRetrying = Boolean(cur?.retrying);
  const canShowImg = Boolean(displaySrc && !hasLoadErr && !cur?.renewing && !isRetrying && !cur?.verifyingVersion && !hasVersionErr);
  const statusText = cur?.renewing
    ? '⏳ 正在重新获取图片签名…'
    : isRetrying
      ? `⏳ 图片加载重试中 (${cur.retrying.attempt}/${cur.retrying.maxAttempts})…`
      : cur?.verifyingVersion
        ? '⏳ 正在绕过缓存加载新版图片…'
        : hasVersionErr
          ? `⚠ 版本未确认：${cur.versionUnconfirmed}`
          : hasLoadErr
            ? `❌ ${cur.loadError}`
            : !safeRawUrl
              ? (cur?.error ? `❌ ${cur.error}` : '⏳ 正在加载图片…')
              : '';
  const canRetry = Boolean(
    isRetrying ||
    (hasLoadErr && (cur?.mediaId || safeRawUrl)) ||
    (hasVersionErr && safeRawUrl) ||
    (!safeRawUrl && cur?.error && cur?.mediaId),
  );
  return {
    safeRawUrl,
    curRenderKey,
    curDigest,
    hasLoadErr,
    hasVersionErr,
    displaySrc,
    canShowImg,
    statusText,
    canRetry,
  };
}

function ensureLightboxCompareSlider() {
  if (lightboxCompareSliderCtrl) return lightboxCompareSliderCtrl;
  const host = document.getElementById('lightbox-compare-slider');
  if (!host) return null;
  lightboxCompareSliderCtrl = createCompareSliderController(host, {
    initialPos: state.lightbox.sliderPos ?? state.compareSliderPos ?? 50,
    onPosChange: (nextPos) => {
      state.lightbox.sliderPos = nextPos;
      state.compareSliderPos = nextPos;
    },
    onImgLoad: (slotIdx) => {
      handleLightboxSlotImgLoad(slotIdx);
    },
    onImgError: (slotIdx, imgEl) => {
      handleLightboxSlotImgError(slotIdx, imgEl);
    },
    onRetrySlot: (slotIdx) => {
      void retryLightboxCurrentImage(slotIdx);
    },
  });
  return lightboxCompareSliderCtrl;
}

function renderLightboxCurrent({ forceReload = false, forceReloadSlot = null } = {}) {
  const lb = state.lightbox;
  const items = lb.items || [];
  const imgWrapEl = document.querySelector('#lightbox .lightbox-img-wrap');
  const innerEl = document.querySelector('#lightbox .lightbox-inner');
  const sliderWrapEl = document.getElementById('lightbox-compare-slider');
  const swapBtn = document.getElementById('btn-lightbox-swap');
  const sliderBtn = document.getElementById('btn-lightbox-slider');
  const scopeBtn = document.getElementById('btn-lightbox-scope');
  const openRawEl = document.getElementById('lightbox-open-raw');
  const counter = document.getElementById('lightbox-counter');
  const prevBtn = document.getElementById('btn-lightbox-prev');
  const nextBtn = document.getElementById('btn-lightbox-next');
  const capEl = document.getElementById('lightbox-caption');

  const canSlider = Boolean(lb.compareItems?.length >= 2);
  const isSliderMode = Boolean(lb.viewMode === 'slider' && canSlider);

  if (isSliderMode) {
    lb.scope = 'compare';
    lb.items = lb.compareItems;
    const leftItem = lb.compareItems[0];
    const rightItem = lb.compareItems[1];
    const imgEl = document.getElementById('lightbox-img');
    if (imgEl) {
      imgEl.removeAttribute('src');
      delete imgEl.dataset.renderedKey;
      imgEl.hidden = true;
    }
    imgWrapEl?.classList.add('is-slider-mode');
    innerEl?.classList.add('is-slider-mode');
    if (sliderWrapEl) sliderWrapEl.hidden = false;

    const ctrl = ensureLightboxCompareSlider();
    if (ctrl) {
      ctrl.setPos(clampSliderPos(lb.sliderPos ?? state.compareSliderPos ?? 50), { notify: false });
      const leftDisplay = resolveLightboxItemDisplay(leftItem, 0);
      const rightDisplay = resolveLightboxItemDisplay(rightItem, 1);
      if (leftDisplay.canShowImg && leftDisplay.safeRawUrl && leftDisplay.curDigest) {
        state.lightboxUrlLastHash.set(leftDisplay.safeRawUrl, leftDisplay.curDigest);
      }
      if (rightDisplay.canShowImg && rightDisplay.safeRawUrl && rightDisplay.curDigest) {
        state.lightboxUrlLastHash.set(rightDisplay.safeRawUrl, rightDisplay.curDigest);
      }
      ctrl.syncSlot('left', {
        label: leftItem.shortLabel || leftItem.caption || '左图',
        key: leftDisplay.curRenderKey,
        src: leftDisplay.displaySrc,
        canShow: leftDisplay.canShowImg,
        forceReload: forceReload || forceReloadSlot === 0,
        statusText: leftDisplay.statusText,
        canRetry: leftDisplay.canRetry,
      });
      ctrl.syncSlot('right', {
        label: rightItem.shortLabel || rightItem.caption || '右图',
        key: rightDisplay.curRenderKey,
        src: rightDisplay.displaySrc,
        canShow: rightDisplay.canShowImg,
        forceReload: forceReload || forceReloadSlot === 1,
        statusText: rightDisplay.statusText,
        canRetry: rightDisplay.canRetry,
      });
    }

    const leftShort = leftItem.shortLabel || leftItem.caption || '左图';
    const rightShort = rightItem.shortLabel || rightItem.caption || '右图';
    const sliderCapText = `${leftShort}  ⇄  ${rightShort}`;
    capEl.textContent = sliderCapText;
    capEl.title = `${leftItem.caption || leftShort}\n⇄\n${rightItem.caption || rightShort}`;

    counter.textContent = '⇄ 滑动对比';
    counter.hidden = false;
    prevBtn.hidden = true;
    nextBtn.hidden = true;
    if (openRawEl) {
      openRawEl.removeAttribute('href');
      openRawEl.hidden = true;
    }
    if (swapBtn) swapBtn.hidden = false;
    if (sliderBtn) {
      sliderBtn.hidden = false;
      sliderBtn.classList.add('accent');
      sliderBtn.textContent = '🖼 切回单图';
      sliderBtn.title = '切回单图左右翻页模式';
    }
    if (scopeBtn) {
      const canToggleScope = Boolean(lb.allItems?.length > 2);
      scopeBtn.hidden = !canToggleScope;
      if (canToggleScope) {
        scopeBtn.textContent = `当前：双图对比 (切到全部 ${lb.allItems.length} 张)`;
      }
    }
    return;
  }

  lb.viewMode = 'single';
  imgWrapEl?.classList.remove('is-slider-mode');
  innerEl?.classList.remove('is-slider-mode');
  if (sliderWrapEl) sliderWrapEl.hidden = true;
  lightboxCompareSliderCtrl?.clear();
  if (swapBtn) swapBtn.hidden = true;

  if (items.length === 0) return;
  const idx = ((lb.index % items.length) + items.length) % items.length;
  lb.index = idx;
  const cur = items[idx];

  let imgEl = document.getElementById('lightbox-img');
  const disp = resolveLightboxItemDisplay(cur, null);
  if (disp.canShowImg) {
    const prevSrc = imgEl.getAttribute('src') || '';
    const prevRenderKey = imgEl.dataset.renderedKey || '';
    const needReload = forceReload || prevSrc !== disp.displaySrc || prevRenderKey !== disp.curRenderKey;
    if (needReload) {
      if (prevSrc === disp.displaySrc) {
        // Same URL for a new version key (or manual reload): replace the <img> element so the browser reloads without mutating signed URLs
        imgEl = replaceLightboxImageElement(imgEl);
      }
      imgEl.dataset.renderedKey = disp.curRenderKey;
      imgEl.src = disp.displaySrc;
    }
    if (disp.safeRawUrl && disp.curDigest) {
      state.lightboxUrlLastHash.set(disp.safeRawUrl, disp.curDigest);
    }
    imgEl.hidden = false;
  } else {
    imgEl.removeAttribute('src');
    delete imgEl.dataset.renderedKey;
    imgEl.hidden = true;
  }
  const lbMeta = getMediaMetaForUrl(disp.safeRawUrl, disp.curDigest);
  const lbMetaTxt = lbMeta?.displayShort ? `  ·  ${lbMeta.displayKind === 'workflow' ? '⚙' : '🧩'} ${lbMeta.displayShort}` : '';
  const stateSuffix = disp.statusText ? `  ·  ${disp.statusText}` : '';
  capEl.textContent = '';
  capEl.title = `${cur.caption || ''}${lbMetaTxt}`;
  capEl.appendChild(document.createTextNode(`${cur.caption || ''}${lbMetaTxt}${stateSuffix}`));
  if (disp.canRetry) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.id = 'btn-lightbox-retry';
    retryBtn.className = 'tool-btn';
    retryBtn.style.cssText = 'margin-left:8px;padding:2px 8px;font-size:11.5px;vertical-align:middle;';
    retryBtn.textContent = '↻ 重新加载';
    retryBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void retryLightboxCurrentImage();
    });
    capEl.appendChild(retryBtn);
  }

  if (openRawEl) {
    if (disp.safeRawUrl) {
      openRawEl.href = disp.safeRawUrl;
      openRawEl.hidden = false;
    } else {
      openRawEl.removeAttribute('href');
      openRawEl.hidden = true;
    }
  }

  const multi = items.length > 1;
  counter.textContent = `${idx + 1} / ${items.length}`;
  counter.hidden = !multi;
  prevBtn.hidden = !multi;
  nextBtn.hidden = !multi;

  if (sliderBtn) {
    sliderBtn.hidden = !canSlider;
    sliderBtn.classList.remove('accent');
    sliderBtn.textContent = '⇄ 滑动对比';
    sliderBtn.title = '切换到左右拖动滑块对比双图';
  }
  if (scopeBtn) {
    const canToggleScope = Boolean(lb.compareItems?.length >= 2 && lb.allItems?.length > 2);
    scopeBtn.hidden = !canToggleScope;
    if (canToggleScope) {
      scopeBtn.textContent = lb.scope === 'compare'
        ? `当前：双图对比 (切到全部 ${lb.allItems.length} 张)`
        : `当前：全部 ${lb.allItems.length} 张 (切回双图对比)`;
    }
  }
}

function stepLightbox(delta) {
  if (state.lightbox.viewMode === 'slider') return;
  if (!state.lightbox.items || state.lightbox.items.length <= 1) return;
  state.lightbox.index += delta;
  renderLightboxCurrent();
}

function toggleLightboxSliderMode() {
  const lb = state.lightbox;
  if (!lb.compareItems || lb.compareItems.length < 2) return;
  if (lb.viewMode === 'slider') {
    lb.viewMode = 'single';
    lb.scope = 'compare';
    lb.items = [...lb.compareItems];
    lb.index = lb.index === 0 || lb.index === 1 ? lb.index : 0;
  } else {
    lb.standaloneKey = '';
    lb.scope = 'compare';
    lb.items = [...lb.compareItems];
    lb.index = lb.index === 0 || lb.index === 1 ? lb.index : 0;
    lb.viewMode = 'slider';
    lb.sliderPos = clampSliderPos(lb.sliderPos ?? state.compareSliderPos ?? 50);
  }
  renderLightboxCurrent();
}

function toggleLightboxScope() {
  const lb = state.lightbox;
  if (!lb.compareItems?.length || !lb.allItems?.length) return;
  const cur = lb.items[lb.index] || null;
  lb.standaloneKey = '';
  if (lb.scope === 'compare') {
    lb.scope = 'all';
    lb.viewMode = 'single';
    lb.items = lb.allItems;
  } else {
    lb.scope = 'compare';
    lb.viewMode = 'single';
    lb.items = lb.compareItems;
  }
  let found = cur?.key ? lb.items.findIndex((it) => it.key === cur.key) : -1;
  if (found < 0 && cur?.mediaId) {
    found = findUniqueIndex(lb.items, (it) => it.mediaId === cur.mediaId && !keysHaveConflictingVersion(cur?.key, it.key));
  }
  if (found < 0 && cur?.url) {
    found = findUniqueIndex(lb.items, (it) => it.url === cur.url && !keysHaveConflictingVersion(cur?.key, it.key));
  }
  lb.index = found >= 0 ? found : 0;
  renderLightboxCurrent();
}

function openCompareSliderLightbox(triggerEl = null) {
  const compareItems = buildCompareLightboxSlots();
  if (!compareItems || compareItems.length < 2) {
    showToast('至少需要 2 张图片才能使用滑动对比');
    return;
  }
  const lbEl = document.getElementById('lightbox');
  const wasHidden = lbEl ? lbEl.hidden : true;
  if (wasHidden) {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusOrigin = triggerEl instanceof HTMLElement ? triggerEl : active;
    state.lightboxReturnFocusEl = active || focusOrigin;
    state.lightboxReturnFocusId = focusOrigin?.id || active?.id || '';
    state.lightboxReturnFocusSelector = focusOrigin?.id ? `#${CSS.escape(focusOrigin.id)}` : '#btn-cmp-open-slider';
  }
  const allItems = buildResolvedAllLightboxItems();
  state.lightboxOpenSeq++;
  state.lightbox = {
    items: [...compareItems],
    index: 0,
    scope: 'compare',
    viewMode: 'slider',
    sliderPos: clampSliderPos(state.compareSliderPos ?? 50),
    standaloneKey: '',
    compareItems,
    allItems,
  };
  renderLightboxCurrent();
  if (lbEl) lbEl.hidden = false;
  syncModalInert();
  if (wasHidden) {
    document.getElementById('btn-close-lightbox')?.focus({ preventScroll: true });
  }
}

function openLightbox(url, caption, { group = 'all', pos = -1, mediaId = '', key = '', triggerEl = null, viewMode = 'single' } = {}) {
  const safeUrl = safeHttpHref(url);
  if (!safeUrl) return;
  const lbEl = document.getElementById('lightbox');
  const wasHidden = lbEl ? lbEl.hidden : true;
  if (wasHidden) {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusOrigin = triggerEl instanceof HTMLElement ? triggerEl : active;
    state.lightboxReturnFocusEl = active || focusOrigin;
    state.lightboxReturnFocusId = active?.id || '';
    if (group === 'compare' && pos >= 0) {
      state.lightboxReturnFocusSelector = `#stage [data-lightbox-group="compare"][data-lightbox-pos="${pos}"]`;
    } else {
      const regionSel = focusOrigin?.closest?.('.gallery-grid')
        ? '#stage .gallery-grid'
        : focusOrigin?.closest?.('.scene-row')
          ? '#stage .scene-row'
          : focusOrigin?.closest?.('.media-strip')
            ? '#stage .media-strip'
            : '#stage';
      if (key) {
        state.lightboxReturnFocusSelector = `${regionSel} [data-lightbox-key="${CSS.escape(key)}"]`;
      } else if (mediaId) {
        state.lightboxReturnFocusSelector = `${regionSel} [data-lightbox-media-id="${CSS.escape(mediaId)}"]`;
      } else {
        state.lightboxReturnFocusSelector = `${regionSel} [data-lightbox-url="${CSS.escape(safeUrl)}"]`;
      }
    }
  }
  const allItems = buildResolvedAllLightboxItems();
  const compareItems = buildCompareLightboxSlots();
  let items = allItems;
  let index = -1;
  let scope = 'all';
  let standaloneKey = '';

  if (group === 'compare' && compareItems?.length >= 2) {
    items = [...compareItems];
    scope = 'compare';
    index = pos >= 0 && pos < compareItems.length
      ? pos
      : compareItems.findIndex((it) => (key && it.key === key) || (mediaId && it.mediaId === mediaId) || it.url === safeUrl);
    if (index < 0) index = 0;
  } else {
    if (key) {
      index = items.findIndex((it) => it.key === key);
    }
    if (index < 0 && mediaId) {
      index = findUniqueIndex(
        items,
        (it) => it.mediaId === mediaId && (!caption || it.caption === caption) && !keysHaveConflictingVersion(key, it.key),
      );
    }
    if (index < 0) {
      index = findUniqueIndex(
        items,
        (it) => it.url === safeUrl && (!caption || it.caption === caption) && !keysHaveConflictingVersion(key, it.key),
      );
    }
    if (index < 0 && mediaId) {
      index = findUniqueIndex(items, (it) => it.mediaId === mediaId && !keysHaveConflictingVersion(key, it.key));
    }
    if (index < 0) {
      index = findUniqueIndex(items, (it) => it.url === safeUrl && !keysHaveConflictingVersion(key, it.key));
    }
    if (index < 0) {
      const standaloneItem = {
        key: key || lightboxItemIdentityKey({ url: safeUrl, mediaId }),
        url: safeUrl,
        mediaId,
        caption: caption || '',
      };
      items = [...items, standaloneItem];
      index = items.length - 1;
      standaloneKey = lightboxItemIdentityKey(standaloneItem);
    }
  }

  const nextViewMode = viewMode === 'slider' && compareItems?.length >= 2 ? 'slider' : 'single';
  state.lightboxOpenSeq++;
  state.lightbox = {
    items: nextViewMode === 'slider' ? [...compareItems] : items,
    index: nextViewMode === 'slider' ? 0 : index,
    scope: nextViewMode === 'slider' ? 'compare' : scope,
    viewMode: nextViewMode,
    sliderPos: clampSliderPos(state.compareSliderPos ?? 50),
    standaloneKey: nextViewMode === 'slider' ? '' : standaloneKey,
    compareItems,
    allItems,
  };
  renderLightboxCurrent();
  if (lbEl) lbEl.hidden = false;
  syncModalInert();
  if (wasHidden) {
    document.getElementById('btn-close-lightbox')?.focus({ preventScroll: true });
  }
}

function closeLightbox() {
  const lbEl = document.getElementById('lightbox');
  if (!lbEl || lbEl.hidden) return;
  state.lightboxOpenSeq++;
  lbEl.hidden = true;
  state.lightbox.viewMode = 'single';
  const imgEl = document.getElementById('lightbox-img');
  if (imgEl) {
    imgEl.removeAttribute('src');
    delete imgEl.dataset.renderedKey;
    imgEl.hidden = true;
  }
  const sliderWrapEl = document.getElementById('lightbox-compare-slider');
  if (sliderWrapEl) sliderWrapEl.hidden = true;
  lightboxCompareSliderCtrl?.clear();
  document.querySelector('#lightbox .lightbox-img-wrap')?.classList.remove('is-slider-mode');
  document.querySelector('#lightbox .lightbox-inner')?.classList.remove('is-slider-mode');
  revokeAllLightboxBlobUrls();
  cancelLightboxRetries();
  state.lightboxAutoRetryCount.clear();
  syncModalInert();
  const insOpen = Boolean(document.getElementById('inspector-backdrop') && !document.getElementById('inspector-backdrop').hidden);
  const ret = state.lightboxReturnFocusEl;
  const retId = state.lightboxReturnFocusId;
  const retSel = state.lightboxReturnFocusSelector;
  state.lightboxReturnFocusEl = null;
  state.lightboxReturnFocusId = '';
  state.lightboxReturnFocusSelector = '';
  if (insOpen) {
    document.getElementById('btn-close-inspector')?.focus({ preventScroll: true });
  } else {
    let targetEl = (ret && ret.isConnected) ? ret : (retId ? document.getElementById(retId) : null);
    if (!targetEl && retSel) {
      try { targetEl = document.querySelector(retSel); } catch {}
    }
    if (targetEl && targetEl.isConnected) {
      try { targetEl.focus({ preventScroll: true }); } catch {}
    }
  }
}

async function fetchObservationDetailForInspector(traceId, obsId) {
  const entry = state.loadedTraces.get(traceId);
  const conv = entry?.conversation;
  const local = conv?.observationsById?.[obsId];
  if (local) return local;
  const cfgVer = entry?.configVersion ?? state.activeConfigVersion;
  const slotIdx = entry?.projectSlotIdx !== undefined ? entry.projectSlotIdx : state.activeProjectSlotIdx;
  return await sendMsg({
    type: 'GET_OBSERVATION_DETAIL',
    envId: (entry?.envId || state.envId) || undefined,
    baseUrl: entry?.baseUrl || state.baseUrl,
    projectId: entry?.project?.id || state.projectId,
    ...(slotIdx != null ? { projectSlotIdx: slotIdx } : {}),
    ...(cfgVer != null ? { configVersion: cfgVer } : {}),
    traceId,
    obsId,
  });
}

function bindStageEvents() {
  const stage = document.getElementById('stage');

  // Verifier rubric table: toggle "仅看扣分项"
  stage.querySelectorAll('[data-rubric-only-defects]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const tbl = document.getElementById(chk.dataset.rubricOnlyDefects);
      if (!tbl) return;
      tbl.querySelectorAll('tbody tr').forEach((tr) => {
        const isDefect = tr.dataset.defect === '1';
        tr.classList.toggle('v-row-hidden', chk.checked && !isDefect);
      });
    });
  });

  // Toggle long user prompt clamp
  stage.querySelectorAll('[data-expand-user-text]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.expandUserText);
      if (!target) return;
      const expandedNow = !target.classList.toggle('is-clamped');
      const cnt = Number(btn.dataset.charCount || 0);
      btn.textContent = expandedNow ? '收起用户输入' : `展开全部用户输入 (${formatNumber(cnt)} 字符)`;
    });
  });

  // Jump from inline Evaluator strip to the full Verdict card
  stage.querySelectorAll('[data-jump-verdict]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = document.getElementById(btn.dataset.jumpVerdict);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  // Toggle tool bodies
  stage.querySelectorAll('[data-toggle-target]').forEach((head) => {
    head.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) return;
      const target = document.getElementById(head.dataset.toggleTarget);
      if (target) target.hidden = !target.hidden;
    });
  });

  // Tool Markdown / Raw format switch (SKILL.md / Markdown read_file cards)
  stage.querySelectorAll('[data-tool-fmt-switch]').forEach((sw) => {
    const cardId = sw.dataset.toolFmtSwitch;
    const fmtKey = sw.dataset.toolFmtKey || '';
    sw.querySelectorAll('[data-tool-fmt]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mode = btn.dataset.toolFmt === 'raw' ? 'raw' : 'md';
        if (fmtKey) state.toolOutputFmtByKey.set(fmtKey, mode);
        sw.querySelectorAll('[data-tool-fmt]').forEach((b) => {
          const isActive = b.dataset.toolFmt === mode;
          b.classList.toggle('active', isActive);
          b.setAttribute('aria-selected', isActive ? 'true' : 'false');
        });
        const bodyEl = cardId ? document.getElementById(cardId) : null;
        if (bodyEl) {
          bodyEl.hidden = false;
          bodyEl.querySelectorAll(':scope > .code-block-wrap > [data-tool-fmt-pane]').forEach((pane) => {
            pane.hidden = pane.dataset.toolFmtPane !== mode;
          });
        }
      });
    });
  });

  // Copy buttons
  stage.querySelectorAll('[data-copy-text]').forEach(bindCopyButton);

  // Image lightbox
  stage.querySelectorAll('[data-lightbox-url]').forEach(bindLightboxTrigger);

  // Broken <img> fallback & retry
  stage.querySelectorAll('.media-thumb img, .compare-pane img').forEach(attachImgErrorFallback);

  // Retry failed media resolution on click
  stage.querySelectorAll('[data-retry-media]').forEach(bindRetryMediaTrigger);

  // Raw observation JSON inspector
  stage.querySelectorAll('[data-inspect-obs]').forEach((el) => {
    el.addEventListener('click', async (e) => {
      const innerCtrl = e.target.closest('a, button');
      if (innerCtrl && innerCtrl !== el) return;
      e.stopPropagation();
      const traceId = el.dataset.traceId;
      const obsId = el.dataset.inspectObs;
      const reqSeq = ++state.inspectorSeq;
      const reqTargetGen = state.targetGen;
      state.inspectorPendingTraceId = traceId || '';
      let obs;
      try {
        obs = await fetchObservationDetailForInspector(traceId, obsId);
      } catch (err) {
        if (reqSeq !== state.inspectorSeq || reqTargetGen !== state.targetGen) return;
        state.inspectorPendingTraceId = '';
        showToast(`加载原始 Span 失败：${err.message}`);
        return;
      }
      if (!obs || reqSeq !== state.inspectorSeq || reqTargetGen !== state.targetGen) return;
      state.inspectorPendingTraceId = '';
      const pretty = JSON.stringify(obs, null, 2);
      openInspector(
        `${obs.type} · ${obs.name}`,
        `id=${obs.id} · ${formatDuration(obs.latency)}`,
        `<pre class="code-block standalone">${escapeHtml(pretty)}</pre>`,
        pretty,
        { kind: 'obs', ownerTraceId: traceId || '' },
      );
    });
  });

  // Full LLM Context Inspector (System + Messages + Tool Schemas)
  stage.querySelectorAll('[data-inspect-context]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const traceId = btn.dataset.traceId;
      const obsId = btn.dataset.inspectContext;
      const reqSeq = ++state.inspectorSeq;
      const reqTargetGen = state.targetGen;
      state.inspectorPendingTraceId = traceId || '';
      let obs;
      try {
        obs = await fetchObservationDetailForInspector(traceId, obsId);
      } catch (err) {
        if (reqSeq !== state.inspectorSeq || reqTargetGen !== state.targetGen) return;
        state.inspectorPendingTraceId = '';
        showToast(`加载完整上下文失败：${err.message}`);
        return;
      }
      if (!obs || reqSeq !== state.inspectorSeq || reqTargetGen !== state.targetGen) return;
      state.inspectorPendingTraceId = '';
      const { systemMessages, conversationMessages, toolSchemas } = splitGenerationInput(obs.input);
      const rawStr = JSON.stringify({ systemMessages, conversationMessages, toolSchemas, output: obs.output }, null, 2);
      const msgCards = conversationMessages
        .map(
          (m, idx) => `
          <details style="margin-bottom:8px;border:1px solid var(--border);border-radius:8px;padding:8px 10px;background:var(--surface-2)" ${idx >= conversationMessages.length - 3 ? 'open' : ''}>
            <summary style="cursor:pointer;font-weight:700;font-size:12px">#${idx + 1} · role=${escapeHtml(m.role || m.type || '?')}</summary>
            <pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(typeof m.content === 'string' ? m.content : JSON.stringify(m, null, 2))}</pre>
          </details>`,
        )
        .join('');

      const sysPromptText = systemMessages.map((m) => extractTextFromContent(m.content)).join('\n\n').trim();
      const sysPromptJson = JSON.stringify(systemMessages, null, 2);
      openInspector(
        `完整上下文 · ${obs.model || obs.name}`,
        `对话消息 ${conversationMessages.length} 条 · 工具定义 ${toolSchemas.length} 个`,
        `
          <details id="ctx-sys-prompt-box" style="margin-bottom:10px;border:1px solid var(--accent-border);border-radius:8px;padding:8px 10px;background:var(--accent-soft)">
            <summary style="cursor:pointer;font-weight:700;font-size:12.5px">System Prompt (${systemMessages.length})</summary>
            <div class="prompt-toolbar compact">
              <div class="seg-switch" role="tablist" aria-label="System Prompt 格式">
                <button type="button" class="seg-btn active" data-fmt-mode="md">📝 Markdown</button>
                <button type="button" class="seg-btn" data-fmt-mode="raw">📄 原始文本</button>
                <button type="button" class="seg-btn" data-fmt-mode="json">{ } JSON</button>
              </div>
              <span class="prompt-meta">${formatNumber(sysPromptText.length)} 字符</span>
            </div>
            <div class="sys-prompt-md" data-fmt-pane="md">${sysPromptText ? renderMarkdown(sysPromptText) : '<p class="md-p" style="color:var(--muted)">(无 System Prompt)</p>'}</div>
            <pre class="code-block light-pre sys-prompt-raw" data-fmt-pane="raw" hidden>${escapeHtml(sysPromptText || '(无 System Prompt)')}</pre>
            <pre class="code-block light-pre sys-prompt-raw" data-fmt-pane="json" hidden>${escapeHtml(sysPromptJson)}</pre>
          </details>
          <details style="margin-bottom:10px;border:1px solid var(--border);border-radius:8px;padding:8px 10px">
            <summary style="cursor:pointer;font-weight:700;font-size:12.5px">Tool Schemas (${toolSchemas.length}: ${escapeHtml(toolSchemas.map((t) => t.name).join(', '))})</summary>
            <pre class="code-block light-pre" style="margin-top:8px">${escapeHtml(JSON.stringify(toolSchemas, null, 2))}</pre>
          </details>
          <h4 style="margin:12px 0 8px">全部历史消息 (${conversationMessages.length})</h4>
          ${msgCards}
        `,
        rawStr,
        { kind: 'context', ownerTraceId: traceId || '' },
      );
      bindFormatSwitch(document.getElementById('ctx-sys-prompt-box'), 'md');
    });
  });
}

function switchView(view) {
  state.activeView = view;
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  renderActiveView();
}

function stopAutoRefresh() {
  state.autoRefresh = false;
  state.autoRefreshGen++;
  clearTimeout(state.autoRefreshTimer);
  state.autoRefreshTimer = null;
  const btn = document.getElementById('btn-auto-refresh');
  if (btn) {
    btn.classList.remove('active');
    btn.textContent = '🔄 自动刷新';
  }
}

function scheduleNextAutoRefresh(gen) {
  // Check generation BEFORE clearing any timer so an older finishing request never cancels a newer timer!
  if (!state.autoRefresh || gen !== state.autoRefreshGen) return;
  clearTimeout(state.autoRefreshTimer);
  state.autoRefreshTimer = null;
  const delayMs = Math.max(2, Number(state.autoRefreshIntervalSec) || 5) * 1000;
  state.autoRefreshTimer = setTimeout(async () => {
    if (!state.autoRefresh || gen !== state.autoRefreshGen) return;
    // Wait until initial/foreground target load finishes and commits before running silent auto-refresh
    if (state.foregroundLoading || !state.hasCommittedTarget) {
      scheduleNextAutoRefresh(gen);
      return;
    }
    // P2-C: While an ambiguous UUID lookup has NEVER been confirmed as a real Session and is still unresolved,
    // replay the original lastReqTarget so auto-refresh preserves whether projectId was explicitly specified!
    if (
      state.lastReqTarget?.allowTraceFallback &&
      !state.confirmedSessionUuid &&
      !state.selectedTraceId &&
      state.turns.length === 0
    ) {
      await loadTarget({
        ...state.lastReqTarget,
        forceRefresh: true,
        silent: true,
      });
    } else {
      const isSingleTraceRefresh = Boolean(
        !state.combineSessionMode && !state.combineTurnMode && !state.turnSelectionPinned && state.traceSelectionPinned,
      );
      const confirmed =
        !isSingleTraceRefresh &&
        state.confirmedSessionTarget &&
        (!state.sessionId || state.confirmedSessionTarget.sessionId === state.sessionId)
          ? state.confirmedSessionTarget
          : null;
      const matchingPendingHint =
        isSingleTraceRefresh &&
        !state.sessionId &&
        state.pendingSessionHint &&
        isPendingSessionHintMatch(state.pendingSessionHint, {
          envId: state.envId,
          baseUrl: state.baseUrl,
          projectId: state.projectId,
          traceId: state.selectedTraceId,
          sessionId: state.pendingSessionHint.sessionId,
        })
          ? state.pendingSessionHint
          : null;
      await loadTarget({
        envId: state.envId || confirmed?.envId || '',
        baseUrl: state.baseUrl || confirmed?.baseUrl || '',
        projectId: state.projectId || confirmed?.projectId || '',
        projectSlotIdx: state.activeProjectSlotIdx ?? confirmed?.projectSlotIdx ?? null,
        preferredProjectId: state.preferredProjectId,
        sessionId: isSingleTraceRefresh
          ? (state.sessionId || matchingPendingHint?.sessionId || '')
          : (state.sessionId || confirmed?.sessionId || ''),
        traceId: isSingleTraceRefresh ? state.selectedTraceId : undefined,
        turnId: (!state.combineSessionMode && state.turnSelectionPinned)
          ? state.selectedTurnId
          : (matchingPendingHint?.turnId || undefined),
        combineSessionMode: state.combineSessionMode,
        allowTraceFallback: false,
        configVersion: state.activeConfigVersion ?? confirmed?.configVersion ?? null,
        forceRefresh: true,
        silent: true,
      });
    }
    scheduleNextAutoRefresh(gen);
  }, delayMs);
}

function toggleAutoRefresh() {
  if (state.autoRefresh) {
    stopAutoRefresh();
    return;
  }
  state.autoRefresh = true;
  const gen = ++state.autoRefreshGen;
  const btn = document.getElementById('btn-auto-refresh');
  if (btn) {
    btn.classList.add('active');
    btn.textContent = `🟢 刷新中 (${state.autoRefreshIntervalSec}s)`;
  }
  scheduleNextAutoRefresh(gen);
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function bindGlobalUiEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  document.getElementById('btn-toggle-sidebar').addEventListener('click', () => {
    document.getElementById('sidebar').classList.add('collapsed');
    document.getElementById('btn-show-sidebar').hidden = false;
    document.getElementById('compact-nav').hidden = false;
  });
  document.getElementById('btn-show-sidebar').addEventListener('click', () => {
    document.getElementById('sidebar').classList.remove('collapsed');
    document.getElementById('btn-show-sidebar').hidden = true;
    document.getElementById('compact-nav').hidden = true;
  });

  document.getElementById('compact-trace-select').addEventListener('change', async (e) => {
    const val = e.target.value;
    if (val === 'combine-session') {
      state.combineSessionMode = true;
      state.combineTurnMode = false;
      state.selectedTurnId = '';
      state.selectedTraceId = '';
      state.traceSelectionPinned = false;
      state.turnSelectionPinned = false;
      await selectAndRenderTraces(getAllSessionTraceIds(), { sessionWide: true });
    } else if (val.startsWith('combine:')) {
      const turnId = val.slice('combine:'.length);
      const turn = state.turns.find((t) => t.turnId === turnId);
      if (turn) {
        state.selectedTurnId = turnId;
        state.combineSessionMode = false;
        state.combineTurnMode = turn.traces.length > 1;
        state.selectedTraceId = turn.traces[0].traceId;
        state.traceSelectionPinned = false;
        state.turnSelectionPinned = true;
        await selectAndRenderTraces(turn.traces.map((t) => t.traceId));
      }
    } else if (val.startsWith('trace|')) {
      const rest = val.slice('trace|'.length);
      const lastBar = rest.lastIndexOf('|');
      const turnId = lastBar >= 0 ? rest.slice(0, lastBar) : '';
      const traceId = lastBar >= 0 ? rest.slice(lastBar + 1) : rest;
      state.selectedTurnId = turnId;
      state.combineSessionMode = false;
      state.combineTurnMode = false;
      state.selectedTraceId = traceId;
      state.traceSelectionPinned = true;
      state.turnSelectionPinned = false;
      await selectAndRenderTraces([traceId]);
    }
  });

  document.getElementById('btn-copy-session').addEventListener('click', async () => {
    await navigator.clipboard.writeText(state.sessionId || '');
    showToast('已复制 Session chatId');
  });

  document.getElementById('btn-refresh').addEventListener('click', () => {
    if (
      (!state.hasCommittedTarget ||
        state.foregroundLoading ||
        (state.lastReqTarget?.allowTraceFallback && !state.confirmedSessionUuid && !state.selectedTraceId && state.turns.length === 0)) &&
      state.lastReqTarget
    ) {
      loadTarget({ ...state.lastReqTarget, forceRefresh: true });
      return;
    }
    if (!state.selectedTraceId && !state.sessionId && state.lastReqTarget) {
      loadTarget({ ...state.lastReqTarget, forceRefresh: true });
      return;
    }
    const isSingleTraceRefresh = Boolean(
      !state.combineSessionMode && !state.combineTurnMode && !state.turnSelectionPinned && state.traceSelectionPinned,
    );
    const confirmed =
      !isSingleTraceRefresh &&
      state.confirmedSessionTarget &&
      (!state.sessionId || state.confirmedSessionTarget.sessionId === state.sessionId)
        ? state.confirmedSessionTarget
        : null;
    const matchingPendingHint =
      isSingleTraceRefresh &&
      !state.sessionId &&
      state.pendingSessionHint &&
      isPendingSessionHintMatch(state.pendingSessionHint, {
        envId: state.envId,
        baseUrl: state.baseUrl,
        projectId: state.projectId,
        traceId: state.selectedTraceId,
        sessionId: state.pendingSessionHint.sessionId,
      })
        ? state.pendingSessionHint
        : null;
    loadTarget({
      envId: state.envId || confirmed?.envId || '',
      baseUrl: state.baseUrl || confirmed?.baseUrl || '',
      projectId: state.projectId || confirmed?.projectId || '',
      projectSlotIdx: state.activeProjectSlotIdx ?? confirmed?.projectSlotIdx ?? null,
      preferredProjectId: state.preferredProjectId,
      sessionId: isSingleTraceRefresh
        ? (state.sessionId || matchingPendingHint?.sessionId || '')
        : (state.sessionId || confirmed?.sessionId || ''),
      traceId: isSingleTraceRefresh ? state.selectedTraceId : undefined,
      turnId: (!state.combineSessionMode && state.turnSelectionPinned)
        ? state.selectedTurnId
        : (matchingPendingHint?.turnId || undefined),
      combineSessionMode: state.combineSessionMode,
      configVersion: state.activeConfigVersion ?? confirmed?.configVersion ?? null,
      forceRefresh: true,
    });
  });

  document.getElementById('btn-auto-refresh').addEventListener('click', toggleAutoRefresh);

  document.getElementById('btn-sys-prompt').addEventListener('click', () => {
    openSystemPromptInspector(activeConversations());
  });

  document.getElementById('btn-export-md').addEventListener('click', () => {
    if (!areExpectedTracesLoaded()) {
      showToast('Trace 仍在加载中，请稍候再导出');
      return;
    }
    const convs = activeConversations();
    if (!convs.length) return;
    const md = exportConversationToMarkdown(convs, {
      projectName: state.project?.name || '',
      sessionId: state.sessionId,
      langfuseUrl: safeHttpHref(document.getElementById('btn-open-lf')?.getAttribute('href')),
      pricing: state.pricing,
      costDisplayMode: state.costDisplayMode,
    });
    const name = `agent-trace-${(state.sessionId || convs[0].traceId).slice(0, 12)}.md`;
    downloadFile(name, md, 'text/markdown;charset=utf-8');
    showToast(`已导出 ${name}`);
  });

  document.getElementById('btn-export-html').addEventListener('click', () => {
    if (!areExpectedTracesLoaded()) {
      showToast('Trace 仍在加载中，请稍候再导出');
      return;
    }
    const convs = activeConversations();
    if (!convs.length) return;
    const html = exportConversationToHtml(convs, {
      projectName: state.project?.name || '',
      sessionId: state.sessionId,
      langfuseUrl: safeHttpHref(document.getElementById('btn-open-lf')?.getAttribute('href')),
      mediaMap: state.mediaMap,
      pricing: state.pricing,
      costDisplayMode: state.costDisplayMode,
    });
    const name = `agent-trace-${(state.sessionId || convs[0].traceId).slice(0, 12)}.html`;
    downloadFile(name, html, 'text/html;charset=utf-8');
    showToast(`已导出 ${name}`);
  });

  document.getElementById('btn-theme').addEventListener('click', () => {
    const next = document.body.dataset.theme === 'dark' ? 'light' : 'dark';
    document.body.dataset.theme = next;
    document.getElementById('btn-theme').textContent = next === 'dark' ? '☀' : '🌙';
    try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch {}
  });

  document.getElementById('btn-check-update')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-check-update');
    btn.disabled = true;
    const reqSeq = ++state.inspectorSeq;
    showToast('正在连接 GitHub 检查更新…');
    try {
      const res = await sendMsg({ type: 'CHECK_GITHUB_UPDATE' });
      if (reqSeq !== state.inspectorSeq) return;
      const remoteVerText = res.remoteVersion ? `v${res.remoteVersion}` : '未知版本';
      const checkedRepo = res.repo || '';
      const checkedBranch = res.branch || 'main';
      const isReleaseTarget = res.versionSource === 'release';
      const isUnknownStatus = !res.hasUpdate && Boolean(res.versionUnknown);
      const isPartialReleaseOnly = isUnknownStatus && res.versionSource === 'release_only' && Boolean(res.remoteVersion);
      const isCommitOrReleaseUnknown =
        isUnknownStatus && !isPartialReleaseOnly && !res.branchVersionUnknown && Boolean(res.commitStatusUnknown || res.releaseStatusUnknown);
      const commitInfo = res.latestCommit
        ? `${res.latestCommit.shortSha} · ${res.latestCommit.message || ''}`
        : (isReleaseTarget && res.release?.tag ? `Release ${res.release.tag}` : '无 commit 信息');
      const statusHtml = res.hasUpdate
        ? `<div style="padding:10px 12px;border-radius:8px;background:var(--amber-soft);color:var(--amber);font-weight:700;margin-bottom:12px">⬆ 发现 GitHub 新版本：当前 v${escapeHtml(res.currentVersion)} → 远端 ${escapeHtml(remoteVerText)}${isReleaseTarget ? ' (Release)' : ''}</div>`
        : isPartialReleaseOnly
          ? `<div style="padding:10px 12px;border-radius:8px;background:var(--amber-soft);color:var(--amber);font-weight:700;margin-bottom:12px">⚠ 最新 Release 为 ${escapeHtml(remoteVerText)}，但 ${escapeHtml(checkedBranch)} 分支版本未能确认（请稍后重试）</div>`
          : isCommitOrReleaseUnknown
            ? `<div style="padding:10px 12px;border-radius:8px;background:var(--amber-soft);color:var(--amber);font-weight:700;margin-bottom:12px">⚠ ${escapeHtml(checkedBranch)} 分支版本号相同 (${escapeHtml(remoteVerText)})，但提交或 Release 状态未能确认（请稍后重试）</div>`
            : isUnknownStatus
              ? `<div style="padding:10px 12px;border-radius:8px;background:var(--amber-soft);color:var(--amber);font-weight:700;margin-bottom:12px">⚠ 未能确认远端版本（GitHub 限流或暂不可达，请稍后重试）</div>`
              : `<div style="padding:10px 12px;border-radius:8px;background:var(--green-soft);color:var(--green);font-weight:700;margin-bottom:12px">✅ 已是最新 (v${escapeHtml(res.currentVersion)})</div>`;
      const hasNative = Boolean(res.nativeUpdater?.installed);
      const nativeHint = hasNative
        ? `<span style="color:var(--green);font-weight:700">🟢 本地更新助手已就绪（${escapeHtml(res.nativeUpdater.mode === 'git' ? 'Git 模式' : 'ZIP 模式')}）</span>`
        : `<span style="color:var(--amber)">⚪ 未注册本地更新助手（双击插件目录内 <code>install-updater.bat</code> / <code>install-updater.command</code> 即可启用一键直更）</span>`;
      const safeRepoUrl = safeHttpHref(res.repoUrl);
      const safeReleaseUrl = safeHttpHref(res.release?.url);
      const safeZipUrl = safeHttpHref(res.downloadZipUrl);
      const nativeBtnLabel = `⚡ 同步 ${checkedBranch} 分支并重载`;
      const html = `
        ${statusHtml}
        <div style="font-size:13px;line-height:1.7;margin-bottom:12px">
          <div><strong>GitHub 仓库：</strong>${safeRepoUrl ? `<a href="${escapeHtml(safeRepoUrl)}" target="_blank" rel="noopener">${escapeHtml(res.repo)}</a>` : escapeHtml(res.repo)}</div>
          <div><strong>${isReleaseTarget ? '目标 Release' : '最新提交'}：</strong><code>${escapeHtml(commitInfo)}</code></div>
          <div><strong>本地一键助手：</strong>${nativeHint}</div>
          ${res.downloadTargetUnavailable ? `<div style="color:var(--amber)"><strong>下载提示：</strong>暂未取得精确提交 SHA，已暂停 ZIP 下载以避免版本漂移；请稍后重试或用 <code>git pull</code> 更新。</div>` : ''}
          ${isReleaseTarget ? `<div style="color:var(--muted)"><strong>说明：</strong>当前版本来自 Release；一键助手仅同步 <code>${escapeHtml(checkedBranch)}</code> 分支最新代码，如需精准安装该 Release 请点击下方 Release ZIP。</div>` : ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${!isReleaseTarget ? `<button class="tool-btn accent" id="btn-ins-native-upd">${escapeHtml(nativeBtnLabel)}</button>` : ''}
          ${safeZipUrl ? `<a class="tool-btn${isReleaseTarget ? ' accent' : ''}" href="${escapeHtml(safeZipUrl)}" target="_blank" rel="noopener">⬇ 下载${isReleaseTarget ? ' Release' : '最新'} ZIP</a>` : ''}
          ${isReleaseTarget && safeReleaseUrl ? `<a class="tool-btn" href="${escapeHtml(safeReleaseUrl)}" target="_blank" rel="noopener">↗ 查看 Release</a>` : ''}
          ${!isReleaseTarget ? `<button class="tool-btn" id="btn-ins-copy-pull">📋 复制 git pull</button>` : ''}
          ${safeRepoUrl ? `<a class="tool-btn" href="${escapeHtml(safeRepoUrl)}" target="_blank" rel="noopener">↗ 打开 GitHub</a>` : ''}
          ${res.hasUpdate && res.latestCommit?.sha && !isReleaseTarget ? `<button class="tool-btn" id="btn-ins-mark-seen">✓ 标记已知</button>` : ''}
          <button class="tool-btn" id="btn-ins-reload">🔄 重载插件</button>
        </div>
        <div id="ins-upd-msg" style="margin-top:12px;font-size:12.5px;color:var(--muted)">
          已注册本地助手时，点击「${escapeHtml(nativeBtnLabel)}」会同步该分支最新代码并重载插件；浏览器内已导入的 JSON 配置会完整保留。
        </div>`;
      openInspector('GitHub 一键更新', res.repo, html, res.gitPullCommand, { kind: 'update' });
      document.getElementById('btn-ins-native-upd')?.addEventListener('click', async () => {
        const uBtn = document.getElementById('btn-ins-native-upd');
        const msgBox = document.getElementById('ins-upd-msg');
        uBtn.disabled = true;
        uBtn.textContent = '⏳ 正在更新…';
        msgBox.textContent = `正在从 GitHub ${checkedBranch} 分支同步最新代码到本地插件目录…`;
        try {
          const upd = await sendMsg({
            type: 'RUN_NATIVE_UPDATE',
            githubRepo: checkedRepo || undefined,
            branch: checkedBranch,
            expectedConfigRepo: checkedRepo || undefined,
            ...(res.configVersion != null ? { expectedConfigVersion: res.configVersion } : {}),
          });
          msgBox.style.color = 'var(--green)';
          msgBox.textContent = `✅ 更新成功（v${upd.previousVersion || res.currentVersion} → ${upd.newVersion ? `v${upd.newVersion}` : remoteVerText}），正在自动重载插件…`;
          showToast('更新成功，正在重载插件…');
        } catch (err) {
          msgBox.style.color = 'var(--red)';
          msgBox.textContent = `❌ ${err.message}`;
          uBtn.disabled = false;
          uBtn.textContent = nativeBtnLabel;
        }
      });
      document.getElementById('btn-ins-copy-pull')?.addEventListener('click', async () => {
        await navigator.clipboard.writeText(res.gitPullCommand);
        showToast(`已复制: ${res.gitPullCommand}`);
      });
      document.getElementById('btn-ins-mark-seen')?.addEventListener('click', async () => {
        await sendMsg({
          type: 'MARK_UPDATE_SEEN',
          sha: res.latestCommit.sha,
          githubRepo: checkedRepo || undefined,
          branch: checkedBranch,
        });
        showToast('已标记当前远端提交为已知');
      });
      document.getElementById('btn-ins-reload')?.addEventListener('click', async () => {
        showToast('正在重载插件…');
        await sendMsg({ type: 'RELOAD_EXTENSION' });
      });
    } catch (err) {
      showToast(`检查更新失败: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-options').addEventListener('click', () => sendMsg({ type: 'OPEN_OPTIONS' }));

  // Filters
  document.getElementById('search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderStepsOutline();
    renderActiveView();
  });
  document.getElementById('chk-thinking').addEventListener('change', (e) => {
    state.showThinking = e.target.checked;
    renderActiveView();
  });
  document.getElementById('chk-expand-tools').addEventListener('change', (e) => {
    state.expandAllTools = e.target.checked;
    renderActiveView();
  });
  document.getElementById('chk-only-issues').addEventListener('change', (e) => {
    state.onlyIssues = e.target.checked;
    renderStepsOutline();
    renderActiveView();
  });

  // Inspector & Lightbox close
  document.getElementById('btn-close-inspector').addEventListener('click', closeInspector);
  document.getElementById('inspector-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'inspector-backdrop') closeInspector();
  });
  document.getElementById('btn-copy-inspector').addEventListener('click', async () => {
    await navigator.clipboard.writeText(state.inspectorText || '');
    showToast('已复制');
  });

  document.getElementById('btn-close-lightbox').addEventListener('click', closeLightbox);
  document.getElementById('btn-lightbox-prev')?.addEventListener('click', (e) => {
    e.stopPropagation();
    stepLightbox(-1);
  });
  document.getElementById('btn-lightbox-next')?.addEventListener('click', (e) => {
    e.stopPropagation();
    stepLightbox(1);
  });
  document.getElementById('btn-lightbox-swap')?.addEventListener('click', (e) => {
    e.stopPropagation();
    swapComparePair();
  });
  document.getElementById('btn-lightbox-slider')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLightboxSliderMode();
  });
  document.getElementById('btn-lightbox-scope')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLightboxScope();
  });
  document.getElementById('lightbox').addEventListener('click', (e) => {
    if (e.target.id === 'lightbox') closeLightbox();
  });
  // P2-J: Handle broken/expired #lightbox-img (including opening-pill-only signed images):
  // bind one auto-renew attempt per opened logical media item (persisted across item rebuilds),
  // reset budget on real load, and show a stable manual retry button if the renewed URL also fails.
  bindLightboxImgEvents(document.getElementById('lightbox-img'));

  document.addEventListener('keydown', (e) => {
    const lb = document.getElementById('lightbox');
    if (lb && !lb.hidden) {
      if (state.lightbox.viewMode === 'slider' && lightboxCompareSliderCtrl) {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
          if (e.defaultPrevented) return;
          e.preventDefault();
          if (e.key === 'ArrowLeft') lightboxCompareSliderCtrl.nudgePos(e.shiftKey ? -1 : -5);
          else if (e.key === 'ArrowRight') lightboxCompareSliderCtrl.nudgePos(e.shiftKey ? 1 : 5);
          else if (e.key === 'Home') lightboxCompareSliderCtrl.setPos(0);
          else if (e.key === 'End') lightboxCompareSliderCtrl.setPos(100);
          return;
        }
      } else {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          stepLightbox(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          stepLightbox(1);
          return;
        }
      }
    }
    if (e.key === 'Escape') {
      const ins = document.getElementById('inspector-backdrop');
      if (lb && !lb.hidden) {
        closeLightbox();
      } else if (!ins.hidden) {
        closeInspector();
      } else if (state.mode === 'drawer' && window.parent !== window) {
        window.parent.postMessage({ type: 'ZLF_CLOSE_DRAWER' }, '*');
      }
    }
  });
}

function handleLightboxSlotImgLoad(slotIndex = null) {
  const lbEl = document.getElementById('lightbox');
  if (!lbEl || lbEl.hidden) return;
  const cur = getLiveLightboxSlotItem(slotIndex);
  if (!cur) return;
  const budgetKey = lightboxItemIdentityKey(cur) || cur.mediaId;
  if (budgetKey) {
    cancelLightboxRetries(budgetKey);
    state.lightboxAutoRetryCount.delete(budgetKey);
  }
  cur.retrying = null;
}

function handleLightboxSlotImgError(slotIndex = null, imgEl = null) {
  const lbEl = document.getElementById('lightbox');
  if (!lbEl || lbEl.hidden) return;
  const cur = getLiveLightboxSlotItem(slotIndex);
  if (!cur) return;
  const failedSrc = safeHttpHref(imgEl?.getAttribute('src') || '');
  const curUrl = safeHttpHref(cur.url);
  if (!failedSrc || failedSrc !== curUrl) return;
  const myOpenSeq = state.lightboxOpenSeq;
  const expectedKey = lightboxItemIdentityKey(cur);
  const budgetKey = expectedKey || cur.mediaId || curUrl;
  const prevAttempts = budgetKey ? (state.lightboxAutoRetryCount.get(budgetKey) || 0) : LIGHTBOX_AUTO_RETRY_DELAYS_MS.length;
  const maxAuto = LIGHTBOX_AUTO_RETRY_DELAYS_MS.length;

  if (budgetKey && prevAttempts < maxAuto && (cur.mediaId || curUrl)) {
    const nextAttempt = prevAttempts + 1;
    state.lightboxAutoRetryCount.set(budgetKey, nextAttempt);
    cancelLightboxRetries(budgetKey);
    cur.retrying = { attempt: nextAttempt, maxAttempts: maxAuto };
    cur.loadError = '';
    cur.loadErrorUrl = '';
    renderLightboxCurrent();
    const targetMid = cur.mediaId || '';
    const delayMs = computeRetryDelayMs(prevAttempts, LIGHTBOX_AUTO_RETRY_DELAYS_MS);
    const handle = imgRetryQueue.enqueue({
      delayMs,
      isAlive: () => myOpenSeq === state.lightboxOpenSeq && Boolean(lbEl) && !lbEl.hidden,
      task: async () => {
        state.lightboxRetryHandles.delete(budgetKey);
        if (myOpenSeq !== state.lightboxOpenSeq || lbEl.hidden) return;
        const liveCur = getLiveLightboxSlotItem(slotIndex);
        if (!liveCur || lightboxItemIdentityKey(liveCur) !== expectedKey) return;
        liveCur.retrying = null;
        if (targetMid && liveCur.mediaId === targetMid) {
          liveCur.renewing = true;
          renderLightboxCurrent();
          await resolveMediaForActive([targetMid], { forceRefresh: true });
          if (myOpenSeq !== state.lightboxOpenSeq || lbEl.hidden) return;
          const afterCur = getLiveLightboxSlotItem(slotIndex);
          if (!afterCur || lightboxItemIdentityKey(afterCur) !== expectedKey) return;
          if (!afterCur.mediaId || afterCur.mediaId !== targetMid) return;
          afterCur.renewing = false;
          const rawLatest = state.mediaMap[targetMid];
          const latest = rawLatest && domKeyMatchesVersionHash(afterCur.key || '', rawLatest.versionHash) ? rawLatest : null;
          if (latest?.url) {
            afterCur.url = latest.url;
            afterCur.error = '';
            afterCur.loadError = '';
            afterCur.loadErrorUrl = '';
            renderLightboxCurrent(slotIndex != null ? { forceReloadSlot: slotIndex } : { forceReload: true });
            return;
          }
          if (latest?.error) {
            afterCur.url = '';
            afterCur.error = latest.error;
            afterCur.loadError = '';
            afterCur.loadErrorUrl = '';
          } else if (state.mediaConflictingIds?.has(targetMid) && !safeHttpHref(afterCur.url)) {
            afterCur.url = '';
            afterCur.error = '同一媒体 ID 存在多个内容版本，无法按 ID 唯一解析';
            afterCur.loadError = '';
            afterCur.loadErrorUrl = '';
          } else {
            afterCur.loadError = '图片加载失败（签名可能已过期）';
            afterCur.loadErrorUrl = latest?.url || curUrl;
          }
          renderLightboxCurrent();
          return;
        }
        // Direct URL auto-retry
        liveCur.loadError = '';
        liveCur.loadErrorUrl = '';
        renderLightboxCurrent(slotIndex != null ? { forceReloadSlot: slotIndex } : { forceReload: true });
      },
    });
    state.lightboxRetryHandles.set(budgetKey, handle);
    return;
  }
  cur.retrying = null;
  cur.loadError = cur.mediaId ? '图片加载失败（签名可能已过期）' : '图片加载失败';
  cur.loadErrorUrl = curUrl;
  renderLightboxCurrent();
}

function bindLightboxImgEvents(imgEl) {
  if (!imgEl || imgEl.dataset.lbImgBound === '1') return;
  imgEl.dataset.lbImgBound = '1';
  imgEl.addEventListener('load', () => {
    if (imgEl !== document.getElementById('lightbox-img')) return;
    handleLightboxSlotImgLoad(null);
  });
  imgEl.addEventListener('error', () => {
    if (imgEl !== document.getElementById('lightbox-img')) return;
    handleLightboxSlotImgError(null, imgEl);
  });
}

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.body.dataset.theme = next;
  const btn = document.getElementById('btn-theme');
  if (btn) btn.textContent = next === 'dark' ? '☀' : '🌙';
}

function resetTargetStateForReplacement() {
  stopAutoRefresh();
  closeLightbox();
  closeInspector();
  state.loadSeq++;
  state.targetGen++;
  state.metaSeq++;
  state.inspectorSeq++;
  state.hasCommittedTarget = false;
  state.foregroundLoading = false;
  state.stageStatus = 'idle';
  state.stageLoadingText = '';
  state.stageError = null;
  state.lastReqTarget = null;
  state.envId = '';
  state.baseUrl = '';
  state.projectId = '';
  state.preferredProjectId = '';
  state.project = null;
  state.activeConfigVersion = null;
  state.activeProjectSlotIdx = null;
  state.auxNavInFlight = null;
  state.auxNavEpoch++;
  state.auxNavLastConditionSig = '';
  state.pendingSessionHint = null;
  revokeAllLightboxBlobUrls();
  state.lightboxUrlLastHash.clear();
  state.sessionId = '';
  state.confirmedSessionUuid = false;
  state.confirmedSessionTarget = null;
  state.sessionUrl = '';
  state.turns = [];
  state.loadedTraces.clear();
  state.mediaMap = {};
  state.mediaVersionById = new Map();
  state.mediaDirectUrlByVersion = new Map();
  state.mediaConflictingIds = new Set();
  state.mediaReqSeqById.clear();
  state.mediaInFlightById = new Map();
  state.mediaMetaMap = {};
  state.mediaMetaInFlight = new Set();
  imgRetryQueue.cancelAll();
  cancelInlineCompareRetries();
  inlineCompareSlotRetryCount = [0, 0];
  cancelLightboxRetries();
  state.lightboxAutoRetryCount = new Map();
  state.selectedTraceId = '';
  state.selectedTurnId = '';
  state.traceSelectionPinned = false;
  state.turnSelectionPinned = false;
  state.combineTurnMode = false;
  state.combineSessionMode = false;
  state.inspectorKind = '';
  state.inspectorOwnerTraceId = '';
  state.inspectorOwnerTraceIds = [];
  state.inspectorSystemSig = '';
  state.inspectorSystemMode = 'md';
  state.inspectorSystemTraceId = '';
  state.inspectorPendingTraceId = '';
  state.compareUserTouched = false;
  state.compareLeftKey = '';
  state.compareRightKey = '';
  state.compareLeftIdx = 0;
  state.compareRightIdx = 1;
  state.compareSliderPos = 50;
  state.rawCollapsedIds.clear();
  state.outlineCollapsedIds.clear();
  state.toolOutputFmtByKey.clear();
  inlineCompareSliderCtrl = null;
  inlineCompareSlotLoadErr = [null, null];
  syncExportButtons(true);

  // Immediately clear stale chrome/navigation from previous target while new target loads or if it fails
  const sub = document.getElementById('project-subtitle');
  if (sub) sub.textContent = '正在切换目标…';
  const turnsNav = document.getElementById('turns-nav');
  if (turnsNav) turnsNav.innerHTML = '';
  const stepsOut = document.getElementById('steps-outline');
  if (stepsOut) stepsOut.innerHTML = '';
  const stepsWrap = document.getElementById('steps-outline-wrap');
  if (stepsWrap) stepsWrap.hidden = true;
  const compactSel = document.getElementById('compact-trace-select');
  if (compactSel) compactSel.innerHTML = '';
  const sessBox = document.getElementById('session-box');
  if (sessBox) sessBox.hidden = true;
  const strip = document.getElementById('metrics-strip');
  if (strip) { strip.innerHTML = ''; strip.hidden = true; }
  const filterBar = document.getElementById('filter-bar');
  if (filterBar) filterBar.hidden = true;
  const mediaPill = document.getElementById('media-count-pill');
  if (mediaPill) mediaPill.hidden = true;
  const openLfBtn = document.getElementById('btn-open-lf');
  if (openLfBtn) { openLfBtn.removeAttribute('href'); openLfBtn.hidden = true; }
  const sysBtn = document.getElementById('btn-sys-prompt');
  if (sysBtn) sysBtn.disabled = true;
}

async function init() {
  // Apply locally persisted theme immediately before any async config call
  const savedTheme = (() => { try { return localStorage.getItem(THEME_STORAGE_KEY); } catch { return null; } })();
  if (savedTheme) applyTheme(savedTheme);
  const savedCostMode = (() => { try { return localStorage.getItem(COST_MODE_STORAGE_KEY); } catch { return null; } })();
  if (savedCostMode) state.costDisplayMode = savedCostMode;

  bindGlobalUiEvents();
  syncExportButtons(true);

  const params = new URLSearchParams(location.search);
  state.mode = params.get('mode') || 'tab';
  if (state.mode === 'sidepanel') {
    document.body.classList.add('narrow-mode');
  }

  // Resolve Side Panel windowId & register SIDEPANEL_LOAD_TARGET BEFORE first await so live updates never get dropped or overwritten
  const hasWindowsApi = Boolean(chrome.windows?.getCurrent);
  const winIdPromise =
    state.mode === 'sidepanel' && hasWindowsApi
      ? chrome.windows.getCurrent().then((w) => w?.id ?? null).catch(() => null)
      : Promise.resolve(null);

  if (state.mode === 'sidepanel') {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type !== 'SIDEPANEL_LOAD_TARGET' || !msg.payload) return;
      const targetWinId = msg.windowId ?? msg.payload?.windowId ?? null;
      void (async () => {
        const myWinId = state.myWindowId ?? (await winIdPromise);
        state.myWindowId = myWinId;
        // Strict window isolation: ALWAYS require both window IDs to be known and identical
        if (myWinId == null || targetWinId == null || targetWinId !== myWinId) return;
        state.liveTargetReceived = true;
        if (!state.initReady) {
          // Buffer until config & pricing are loaded so first render has full pricing/chatSites/mediaMeta
          state.pendingLiveTarget = msg.payload;
          return;
        }
        resetTargetStateForReplacement();
        await loadTarget(msg.payload);
      })();
    });
  }

  try {
    const [cfg, pricing, myWinId] = await Promise.all([
      sendMsg({ type: 'GET_CONFIG' }),
      sendMsg({ type: 'GET_PRICING' }).catch(() => null),
      winIdPromise,
    ]);
    state.myWindowId = myWinId;
    state.chatSites = Array.isArray(cfg?.chatSites) ? cfg.chatSites : [];
    state.mediaMetaConfig = cfg?.mediaMeta || null;
    state.pricing = pricing;
    if (cfg?.preferences) {
      state.jumpMode = cfg.preferences.defaultLangfuseJump || 'peek';
      state.autoRefreshIntervalSec = cfg.preferences.autoRefreshIntervalSec || 5;
      state.costDisplayMode = savedCostMode || cfg.preferences.costDisplayMode || 'points';
      if (!savedTheme) {
        applyTheme(cfg.preferences.theme || 'light');
      }
    }
  } catch {
    state.myWindowId = await winIdPromise;
  } finally {
    state.initReady = true;
  }

  // Live-update displayed costs / mediaMeta whenever local config changes in Options
  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes.lf_agent_trace_ext_pricing_v1) {
        state.pricing = changes.lf_agent_trace_ext_pricing_v1.newValue || null;
        renderHeaderAndMetrics();
        renderActiveView();
        const ins = document.getElementById('inspector-backdrop');
        if (ins && !ins.hidden && state.inspectorKind === 'cost') {
          if (state.stageStatus === 'ready' && areExpectedTracesLoaded()) {
            openCostBreakdownInspector(calculateConversationsCost(activeConversations(), state.pricing));
          } else {
            closeInspector();
          }
        }
      }
      if (areaName === 'local' && changes.lf_agent_trace_ext_config_v1) {
        const nextCfg = changes.lf_agent_trace_ext_config_v1.newValue || null;
        state.chatSites = Array.isArray(nextCfg?.chatSites) ? nextCfg.chatSites : [];
        state.mediaMetaConfig = nextCfg?.mediaMeta || null;
        state.metaSeq++;
        state.mediaMetaMap = {};
        state.mediaMetaInFlight = new Set();
        renderSidebar();
        renderActiveView();
        if (state.stageStatus === 'ready' && areExpectedTracesLoaded()) {
          void resolveMediaMetaForActive();
        }
      }
    });
  }

  // If a live Side Panel target arrived during cold-start config loading, load it now with full config/pricing!
  if (state.pendingLiveTarget) {
    const pending = state.pendingLiveTarget;
    state.pendingLiveTarget = null;
    resetTargetStateForReplacement();
    await loadTarget(pending);
    return;
  }
  if (state.liveTargetReceived) return;

  let target = {
    envId: params.get('envId') || '',
    baseUrl: params.get('baseUrl') || '',
    projectId: params.get('projectId') || '',
    projectSlotIdx: parseOptionalSlotIdx(params.get('projectSlotIdx')),
    preferredProjectId: params.get('preferredProjectId') || '',
    sessionId: params.get('sessionId') || '',
    traceId: params.get('traceId') || '',
    turnId: params.get('turnId') || '',
    observationId: params.get('observationId') || '',
    allowTraceFallback: params.get('allowTraceFallback') === '1',
    configVersion: parseOptionalConfigVersion(params.get('configVersion')),
  };

  if (!target.sessionId && !target.traceId && state.mode === 'sidepanel' && chrome.storage?.session) {
    // Strict per-window storage isolation: only load when windowId is known; migrate legacy key ONLY if owned by this window
    if (state.myWindowId != null) {
      const winKey = `lf_ext_sidepanel_target_${state.myWindowId}`;
      const saved = await chrome.storage.session.get([winKey, 'lf_ext_sidepanel_target']);
      if (state.liveTargetReceived) return;
      if (saved?.[winKey]) {
        target = { ...target, ...saved[winKey] };
      } else if (saved?.lf_ext_sidepanel_target && saved.lf_ext_sidepanel_target.windowId === state.myWindowId) {
        target = { ...target, ...saved.lf_ext_sidepanel_target };
      }
    }
  }

  if (state.liveTargetReceived) return;

  if (!target.sessionId && !target.traceId) {
    document.getElementById('stage').innerHTML = `
      <div class="state-box">
        <strong>尚未选择 Trace 或会话</strong>
        <div>请在已配置的对话站点或 <code>Langfuse</code> 页面点击「Agent 对话回放」，或在工具栏 Popup 中输入 sessionId / traceId。</div>
      </div>`;
    return;
  }

  await loadTarget(target);
}

init();
