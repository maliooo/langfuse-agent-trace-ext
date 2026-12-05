import { renderMarkdown, escapeHtml } from '../core/markdown.js';
import {
  formatDuration,
  formatNumber,
  formatBytes,
  splitGenerationInput,
  extractTextFromContent,
  pickDefaultComparePair,
  findMatchingMediaForRef,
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

const COST_MODE_STORAGE_KEY = 'lf_ext_cost_display_mode';
const THEME_STORAGE_KEY = 'lf_ext_viewer_theme';

const state = {
  mode: 'tab', // 'tab' | 'sidepanel' | 'drawer'
  loadSeq: 0,
  baseUrl: '',
  projectId: '',
  project: null,
  chatSites: [],
  pricing: null,
  costDisplayMode: 'points', // 'points' | 'usd' | 'cny'
  sessionId: '',
  selectedTurnId: '',
  selectedTraceId: '',
  combineTurnMode: false, // when true, renders all traces of selectedTurnId sequentially
  combineSessionMode: false, // when true, renders ALL turns & traces across the whole session sequentially
  turns: [], // from LOAD_SESSION / RESOLVE_SESSION
  sessionUrl: '',
  loadedTraces: new Map(), // traceId -> { conversation, langfuseTraceUrl, langfusePeekUrl, truncated }
  mediaMap: {}, // mediaId -> { url, contentType, error }
  mediaMetaConfig: null, // optional external image metadata enricher config
  mediaMetaMap: {}, // cleanUrl -> { workflowName, sceneName, checkpoint, taskId, displayLabel, displayShort, displayKind, hasData }
  mediaMetaInFlight: new Set(),
  activeView: 'conversation', // 'conversation' | 'raw' | 'gallery'
  showThinking: true,
  expandAllTools: false,
  onlyIssues: false,
  showRawNoise: false,
  searchQuery: '',
  autoRefresh: false,
  autoRefreshTimer: null,
  autoRefreshIntervalSec: 5,
  jumpMode: 'peek',
  inspectorText: '',
  compareLeftIdx: 0,
  compareRightIdx: 1,
  compareUserTouched: false,
  lightbox: {
    items: [],
    index: 0,
    scope: 'all', // 'compare' | 'all'
    compareItems: null,
    allItems: null,
  },
};

function sendMsg(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!resp?.ok) return reject(new Error(resp?.error || '请求失败'));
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
  if (state.combineSessionMode && state.turns.length > 0) {
    return getAllSessionTraceIds()
      .map((id) => state.loadedTraces.get(id)?.conversation)
      .filter(Boolean);
  }
  if (state.combineTurnMode && state.selectedTurnId) {
    const turn = state.turns.find((t) => t.turnId === state.selectedTurnId);
    if (turn) {
      return turn.traces
        .map((tr) => state.loadedTraces.get(tr.traceId)?.conversation)
        .filter(Boolean);
    }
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
  const seenIds = new Set();
  const list = [];
  const multiTurn = state.combineSessionMode && state.turns.length > 1;
  for (const conv of activeConversations()) {
    // Track artifact_url paths within this trace so immediately-following read_file copies don't duplicate in Gallery
    const artifactPaths = new Set();
    for (const m of conv.allMedia || []) {
      if (m.source === 'artifact_url' && m.pathHint) {
        artifactPaths.add(normMediaPath(m.pathHint));
      }
    }
    const turnPrefix = multiTurn && conv.turnNum != null ? `[第${conv.turnNum}轮] ` : '';
    for (const m of conv.allMedia || []) {
      if (seenIds.has(m.mediaId)) continue;
      if (m.source !== 'artifact_url' && m.pathHint && artifactPaths.has(normMediaPath(m.pathHint))) {
        continue;
      }
      seenIds.add(m.mediaId);
      list.push(turnPrefix ? { ...m, label: `${turnPrefix}${m.label || m.pathHint || m.mediaId}` } : m);
    }
  }
  return list;
}

function getMediaUrl(m) {
  if (!m) return '';
  return m.url || state.mediaMap[m.mediaId]?.url || '';
}

function collectAllLoadedSessionMedia(primaryConv) {
  const list = [];
  const seen = new Set();
  const addFrom = (c) => {
    if (!c) return;
    for (const m of [...(c.opening?.media || []), ...(c.allMedia || [])]) {
      if (m?.mediaId && !seen.has(m.mediaId)) {
        seen.add(m.mediaId);
        list.push(m);
      }
    }
  };
  addFrom(primaryConv);
  for (const entry of state.loadedTraces.values()) {
    addFrom(entry?.conversation);
  }
  return list;
}

function findOpeningMediaForRef(ref, conv) {
  if (!ref) return null;
  const pool = collectAllLoadedSessionMedia(conv);
  return findMatchingMediaForRef(ref, pool);
}

function collectOpeningDisplayMedia(conv) {
  const op = conv?.opening;
  if (!op) return [];
  const list = [];
  const seen = new Set();
  const push = (m) => {
    if (!m?.mediaId || seen.has(m.mediaId)) return;
    seen.add(m.mediaId);
    list.push(m);
  };
  for (const m of op.media || []) push(m);
  // Cross-trace fallback: if Pass 2 / Retry didn't re-read an uploaded image, borrow from loaded session traces
  for (const im of op.uploadedImages || []) {
    const matched = findOpeningMediaForRef(im, conv);
    if (matched) {
      push({
        ...matched,
        stepIndex: 0,
        tag: '输入原图',
        tagKind: 'input',
        label: `[输入原图] 图${im.index}: ${im.name}`,
      });
    }
  }
  for (const f of op.attachedFiles || []) {
    if (!f?.isImage) continue;
    const matched = findOpeningMediaForRef(f, conv);
    if (matched) {
      push({
        ...matched,
        stepIndex: 0,
        tag: '输入原图',
        tagKind: 'input',
        label: `[输入原图] ${f.name}`,
      });
    }
  }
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
  el.addEventListener('click', (e) => {
    if (e.target.closest('button[data-copy-text], a, [data-img-retry]')) return;
    if (!el.dataset.lightboxUrl) return;
    e.stopPropagation();
    const group = el.dataset.lightboxGroup || 'all';
    const pos = el.dataset.lightboxPos != null ? Number(el.dataset.lightboxPos) : -1;
    openLightbox(el.dataset.lightboxUrl, el.dataset.lightboxCap, { group, pos });
  });
}

function bindRetryMediaTrigger(el) {
  if (!el || el.dataset.retryBound === '1') return;
  el.dataset.retryBound = '1';
  el.addEventListener('click', async (e) => {
    const mediaId = el.dataset.retryMedia;
    if (!mediaId) return;
    e.stopPropagation();
    delete state.mediaMap[mediaId];
    el.removeAttribute('data-retry-media');
    const ph = el.querySelector('.media-placeholder');
    if (ph) {
      ph.textContent = '🖼 重新加载中…';
    } else if (el.hasAttribute('data-media-pill')) {
      el.textContent = `${el.dataset.pillLabel || '图片'} ⏳`;
    }
    await resolveMediaForActive([mediaId]);
  });
}

function attachImgErrorFallback(imgEl) {
  if (!imgEl || imgEl.dataset.errBound === '1') return;
  imgEl.dataset.errBound = '1';
  imgEl.addEventListener('error', () => {
    const src = imgEl.getAttribute('src') || '';
    const mediaId = imgEl.dataset.mediaId || '';
    const container = imgEl.closest('.media-thumb, .compare-pane');
    if (!container || container.querySelector('.media-img-err-box')) return;
    imgEl.style.display = 'none';
    if (container.classList.contains('media-thumb')) {
      delete container.dataset.lightboxUrl;
    }
    const errBox = document.createElement('div');
    errBox.className = 'media-placeholder media-img-err-box';
    errBox.innerHTML = `
      <div>❌ 图片加载失败</div>
      <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
        <button type="button" class="mini-link" data-img-retry="1">↻ 重试</button>
        ${src ? `<a class="mini-link" href="${escapeHtml(src)}" target="_blank" rel="noopener">↗ 原图</a>` : ''}
      </div>`;
    errBox.querySelector('[data-img-retry]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (mediaId) {
        errBox.textContent = '🖼 重新获取签名地址…';
        delete state.mediaMap[mediaId];
        if (container.classList.contains('media-thumb')) {
          container.dataset.mediaSlot = mediaId;
          container.dataset.mediaCap = imgEl.alt || mediaId;
        } else if (container.classList.contains('compare-pane')) {
          container.dataset.compareSlot = mediaId;
          container.dataset.compareCap = imgEl.dataset.lightboxCap || mediaId;
          container.dataset.comparePos = imgEl.dataset.lightboxPos || '0';
        }
        imgEl.remove();
        await resolveMediaForActive([mediaId]);
      } else if (src) {
        errBox.remove();
        imgEl.style.display = '';
        if (container.classList.contains('media-thumb')) {
          container.dataset.lightboxUrl = src;
        }
        try {
          const u = new URL(src);
          u.searchParams.set('_zlf_r', String(Date.now()));
          imgEl.src = u.toString();
        } catch {
          imgEl.src = src;
        }
      }
    });
    imgEl.insertAdjacentElement('afterend', errBox);
  });
}

function renderMediaMetaBadgeIntoContainer(container, url) {
  if (!container || !url) return;
  const html = renderMediaMetaBadge(url);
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
    if (clean && resolvedMetaMap[clean]?.hasData) {
      renderMediaMetaBadgeIntoContainer(el, url);
    }
  });
  stage.querySelectorAll('.compare-pane').forEach((pane) => {
    const img = pane.querySelector('img[data-lightbox-url]');
    if (!img) return;
    const url = img.dataset.lightboxUrl;
    const clean = cleanMediaMetaUrl(url, stripQuery);
    if (clean && resolvedMetaMap[clean]?.hasData) {
      renderMediaMetaBadgeIntoContainer(pane, url);
    }
  });
}

function patchMediaInDom(resolvedMap) {
  if (!resolvedMap || Object.keys(resolvedMap).length === 0) return;
  const stage = document.getElementById('stage');
  if (!stage) return;

  // 1. Patch unresolved .media-thumb placeholders in-place (Conversation + Gallery)
  stage.querySelectorAll('.media-thumb[data-media-slot]').forEach((el) => {
    const mid = el.dataset.mediaSlot;
    if (!mid || !(mid in resolvedMap)) return;
    const res = resolvedMap[mid];
    const cap = el.dataset.mediaCap || mid;
    const ph = el.querySelector('.media-placeholder');
    if (res?.url) {
      el.removeAttribute('data-media-slot');
      el.removeAttribute('data-retry-media');
      el.removeAttribute('title');
      el.dataset.lightboxUrl = res.url;
      el.dataset.lightboxCap = cap;
      const img = document.createElement('img');
      img.src = res.url;
      img.alt = cap;
      img.loading = 'lazy';
      img.dataset.mediaId = mid;
      attachImgErrorFallback(img);
      if (ph) ph.replaceWith(img);
      else el.insertBefore(img, el.querySelector('.media-thumb-cap') || null);
      bindLightboxTrigger(el);
      renderMediaMetaBadgeIntoContainer(el, res.url);
    } else if (res?.error) {
      el.dataset.retryMedia = mid;
      el.title = '点击重新加载图片';
      if (ph) {
        ph.innerHTML = `❌ ${escapeHtml(res.error)}<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>`;
      }
      bindRetryMediaTrigger(el);
    }
  });

  // 2. Patch unresolved .compare-pane placeholders in-place (Gallery Compare)
  stage.querySelectorAll('.compare-pane[data-compare-slot]').forEach((pane) => {
    const mid = pane.dataset.compareSlot;
    if (!mid || !(mid in resolvedMap)) return;
    const res = resolvedMap[mid];
    const cap = pane.dataset.compareCap || mid;
    const pos = pane.dataset.comparePos || '0';
    const ph = pane.querySelector('.media-placeholder');
    if (res?.url) {
      pane.removeAttribute('data-compare-slot');
      pane.removeAttribute('data-retry-media');
      pane.removeAttribute('title');
      const img = document.createElement('img');
      img.src = res.url;
      img.dataset.lightboxUrl = res.url;
      img.dataset.lightboxCap = cap;
      img.dataset.lightboxGroup = 'compare';
      img.dataset.lightboxPos = pos;
      img.dataset.mediaId = mid;
      attachImgErrorFallback(img);
      bindLightboxTrigger(img);
      if (ph) ph.replaceWith(img);
      else pane.insertBefore(img, pane.firstChild);
      renderMediaMetaBadgeIntoContainer(pane, res.url);
    } else if (res?.error) {
      pane.dataset.retryMedia = mid;
      pane.title = '点击重新加载图片';
      if (ph) {
        ph.innerHTML = `❌ ${escapeHtml(res.error)}<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>`;
      }
      bindRetryMediaTrigger(pane);
    }
  });

  // 3. Patch opening input image pills in-place
  stage.querySelectorAll('[data-media-pill]').forEach((pillEl) => {
    const mid = pillEl.dataset.mediaPill;
    if (!mid || !(mid in resolvedMap)) return;
    const res = resolvedMap[mid];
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
      btn.dataset.pillPath = pathTip;
      btn.title = `${res.error} — 点击重试加载${pathTip ? ` · ${pathTip}` : ''}`;
      btn.textContent = `${label} ↻`;
      bindRetryMediaTrigger(btn);
      pillEl.replaceWith(btn);
    }
  });

  // 4. Keep open Lightbox synced if new images resolved
  const lb = document.getElementById('lightbox');
  if (lb && !lb.hidden) {
    state.lightbox.allItems = buildResolvedAllLightboxItems();
    renderLightboxCurrent();
  }
}

async function resolveMediaForActive(explicitIds = null) {
  const seq = state.loadSeq;
  const missingSet = new Set();
  if (Array.isArray(explicitIds) && explicitIds.length > 0) {
    for (const id of explicitIds) {
      if (id) {
        delete state.mediaMap[id];
        missingSet.add(id);
      }
    }
  } else {
    // Prioritize opening user-input images first so they render immediately
    for (const conv of activeConversations()) {
      for (const m of [...collectOpeningDisplayMedia(conv), ...(conv.allMedia || [])]) {
        if (!m.url && m.mediaId && !state.mediaMap[m.mediaId]?.url) {
          missingSet.add(m.mediaId);
        }
      }
    }
  }
  const missing = Array.from(missingSet);
  if (missing.length === 0 || !state.projectId) return;

  // Chunk into batches of 8 so long traces show images progressively instead of blocking until all finish,
  // and patch resolved items in-place without wiping #stage.innerHTML / scroll / expanded panels!
  const chunkSize = 8;
  for (let i = 0; i < missing.length; i += chunkSize) {
    if (seq !== state.loadSeq) return;
    const chunk = missing.slice(i, i + chunkSize);
    try {
      const res = await sendMsg({
        type: 'RESOLVE_MEDIA',
        baseUrl: state.baseUrl,
        projectId: state.projectId,
        mediaIds: chunk,
      });
      if (seq !== state.loadSeq) return;
      const chunkMap = res || {};
      Object.assign(state.mediaMap, chunkMap);
      patchMediaInDom(chunkMap);
      if (Object.values(chunkMap).some((v) => v?.url)) {
        void resolveMediaMetaForActive();
      }
    } catch {
      // non-fatal
    }
  }
}

function getMediaMetaForUrl(url) {
  if (!url || !isMediaMetaEnabled(state.mediaMetaConfig)) return null;
  const clean = cleanMediaMetaUrl(url, state.mediaMetaConfig.stripQueryParams !== false);
  if (!clean) return null;
  const meta = state.mediaMetaMap[clean];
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

function renderMediaMetaBadge(url) {
  const meta = getMediaMetaForUrl(url);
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
  const seq = state.loadSeq;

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
          if (!clean || state.mediaMetaMap[clean] || state.mediaMetaInFlight.has(clean)) continue;
          if (!candidates.has(clean)) {
            candidates.set(clean, { url: clean, tagKind: m.tagKind, taskId: taskHint });
          } else if (!candidates.get(clean).taskId && taskHint) {
            candidates.get(clean).taskId = taskHint;
          }
        }
      }
    }
    // 2. Also sweep conv.allMedia in case a generated/delivered image lived outside step.tools
    for (const m of conv.allMedia || []) {
      const url = getMediaUrl(m);
      if (!url || !isEligibleForMediaMeta({ url, tagKind: m.tagKind }, cfg)) continue;
      const clean = cleanMediaMetaUrl(url, cfg.stripQueryParams !== false);
      if (!clean || state.mediaMetaMap[clean] || state.mediaMetaInFlight.has(clean)) continue;
      if (!candidates.has(clean)) {
        candidates.set(clean, { url: clean, tagKind: m.tagKind, taskId: '' });
      }
    }
  }

  const items = Array.from(candidates.values());
  if (items.length === 0) return;

  for (const it of items) state.mediaMetaInFlight.add(it.url);
  const chunkSize = Math.max(2, Number(cfg.concurrency) || 2);
  try {
    for (let i = 0; i < items.length; i += chunkSize) {
      if (seq !== state.loadSeq) return;
      const chunk = items.slice(i, i + chunkSize);
      const res = await sendMsg({
        type: 'RESOLVE_MEDIA_META',
        items: chunk,
      });
      if (seq !== state.loadSeq) return;
      const hits = {};
      for (const [cleanUrl, data] of Object.entries(res || {})) {
        if (!data?.error) {
          state.mediaMetaMap[cleanUrl] = data;
        }
        if (data?.hasData) hits[cleanUrl] = data;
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
    for (const it of items) state.mediaMetaInFlight.delete(it.url);
  }
}

async function ensureTraceLoaded(traceId, forceRefresh = false) {
  if (!traceId) return null;
  if (!forceRefresh && state.loadedTraces.has(traceId)) {
    return state.loadedTraces.get(traceId);
  }
  const res = await sendMsg({
    type: 'LOAD_TRACE',
    baseUrl: state.baseUrl,
    projectId: state.projectId,
    traceId,
  });
  state.baseUrl = res.baseUrl || state.baseUrl;
  state.projectId = res.project?.id || state.projectId;
  state.project = res.project || state.project;
  state.loadedTraces.set(traceId, res);
  return res;
}

async function loadTracesBatched(traceIds, forceRefresh = false, { onProgress = null, concurrency = 4 } = {}) {
  const unique = Array.from(new Set(traceIds.filter(Boolean)));
  const total = unique.length;
  let done = 0;
  for (let i = 0; i < unique.length; i += concurrency) {
    const batch = unique.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (id) => {
        await ensureTraceLoaded(id, forceRefresh);
        done++;
        if (onProgress) onProgress(done, total);
      }),
    );
  }
}

async function loadTarget({ baseUrl, projectId, sessionId, traceId, turnId, observationId, forceRefresh = false, silent = false }) {
  const reqTarget = { baseUrl, projectId, sessionId, traceId, turnId, observationId };
  const seq = ++state.loadSeq;
  const stage = document.getElementById('stage');
  const prevScrollTop = stage.scrollTop;
  if (!silent) {
    stage.innerHTML = `<div class="state-box"><div class="spinner"></div><div>正在从 Langfuse 加载 Trace 数据…</div></div>`;
  }

  if (baseUrl) state.baseUrl = baseUrl;
  if (projectId) state.projectId = projectId;
  if (sessionId) state.sessionId = sessionId;

  try {
    // 1. If we have traceId without sessionId, load trace first to discover its sessionId!
    if (traceId && !state.sessionId) {
      const trRes = await ensureTraceLoaded(traceId, forceRefresh);
      if (seq !== state.loadSeq) return;
      if (trRes?.conversation?.sessionId) {
        state.sessionId = trRes.conversation.sessionId;
      }
      state.selectedTraceId = traceId;
    }

    // 2. If we have sessionId, load all turns/traces in that session
    if (state.sessionId) {
      const sessRes = await sendMsg({
        type: 'LOAD_SESSION',
        baseUrl: state.baseUrl || undefined,
        projectId: state.projectId || undefined,
        sessionId: state.sessionId,
        forceRefresh,
      });
      if (seq !== state.loadSeq) return;
      state.baseUrl = sessRes.baseUrl || state.baseUrl;
      state.project = sessRes.project || state.project;
      state.projectId = sessRes.project?.id || state.projectId;
      state.sessionUrl = sessRes.sessionUrl || '';
      state.turns = sessRes.turns || [];

      if (turnId) {
        const t = state.turns.find((x) => x.turnId === turnId);
        if (t && t.traces.length > 0) {
          state.selectedTurnId = t.turnId;
          state.combineSessionMode = false;
          state.combineTurnMode = !traceId && t.traces.length > 1;
          state.selectedTraceId = traceId || t.traces[0].traceId;
        }
      } else if (traceId) {
        state.combineSessionMode = false;
        state.combineTurnMode = false;
        state.selectedTraceId = traceId;
        const ownerTurn = state.turns.find((t) => t.traces.some((tr) => tr.traceId === traceId));
        if (ownerTurn) {
          state.selectedTurnId = ownerTurn.turnId;
        }
      }

      if (!state.combineSessionMode && !state.selectedTraceId && state.turns.length > 0) {
        // Default to latest turn; auto-combine turns with 2..8 traces (e.g. Pass 1 + Verifier + Retry),
        // while keeping huge 20+ resume-approval turns instant to open with an explicit "串联 N 条" button.
        const latest = state.turns[state.turns.length - 1];
        state.selectedTurnId = latest.turnId;
        state.combineTurnMode = latest.traces.length > 1 && latest.traces.length <= 8;
        state.selectedTraceId = latest.traces[latest.traces.length - 1].traceId;
      }
    }

    // 3. Load the required trace(s)
    if (state.combineSessionMode && state.turns.length > 0) {
      const allIds = getAllSessionTraceIds();
      await loadTracesBatched(allIds, forceRefresh, {
        onProgress: !silent
          ? (done, total) => {
              const prog = document.getElementById('loading-progress-text');
              if (prog) prog.textContent = `正在加载整场多轮 Session（${done} / ${total} 条 Trace）…`;
            }
          : null,
      });
    } else if (state.combineTurnMode && state.selectedTurnId) {
      const turn = state.turns.find((t) => t.turnId === state.selectedTurnId);
      if (turn) {
        await loadTracesBatched(turn.traces.map((tr) => tr.traceId), forceRefresh);
      }
    } else if (state.selectedTraceId) {
      await ensureTraceLoaded(state.selectedTraceId, forceRefresh);
    }
    if (seq !== state.loadSeq) return;

    renderSidebar();
    renderCompactNav();
    renderHeaderAndMetrics();
    renderActiveView();
    if (silent && prevScrollTop > 0) {
      stage.scrollTop = prevScrollTop;
    }
    void resolveMediaForActive();
    void resolveMediaMetaForActive();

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
    stage.innerHTML = `
      <div class="state-box error">
        <strong>加载失败</strong>
        <div>${escapeHtml(err.message)}</div>
        <div style="display:flex;gap:8px;margin-top:6px">
          <button class="tool-btn" id="btn-retry-load">↻ 重试</button>
          <button class="tool-btn" id="btn-err-options">⚙ 检查设置</button>
        </div>
      </div>`;
    document.getElementById('btn-retry-load')?.addEventListener('click', () =>
      loadTarget({ ...reqTarget, forceRefresh: true }),
    );
    document.getElementById('btn-err-options')?.addEventListener('click', () =>
      sendMsg({ type: 'OPEN_OPTIONS' }),
    );
  }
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
    const chatUrl = buildChatPageUrl(state.chatSites, state.sessionId);
    if (chatUrl) {
      chatLink.href = chatUrl;
      chatLink.hidden = false;
    } else {
      chatLink.hidden = true;
    }
    const lfSess = document.getElementById('link-open-lf-session');
    if (state.sessionUrl) {
      lfSess.href = state.sessionUrl;
      lfSess.hidden = false;
    } else {
      lfSess.hidden = true;
    }
  } else {
    sessBox.hidden = true;
  }

  const nav = document.getElementById('turns-nav');
  nav.innerHTML = '';

  if (state.turns.length === 0 && state.selectedTraceId) {
    const conv = state.loadedTraces.get(state.selectedTraceId)?.conversation;
    nav.innerHTML = `<div class="turn-nav-group">
      <div class="turn-nav-head"><span>单条 Trace</span><span>${formatDuration(conv?.metrics?.totalLatency)}</span></div>
      <button class="trace-nav-item active">
        <div class="trace-nav-top"><span>${escapeHtml(conv?.opening?.roleLabel || 'Trace')}</span></div>
        <div class="trace-nav-preview">${escapeHtml(state.selectedTraceId)}</div>
      </button>
    </div>`;
  } else {
    if (state.turns.length > 1) {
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
      head.innerHTML = `<span>第 ${turn.turnNum ?? '?'} 轮 · ${formatDuration(turn.totalLatency)}</span>`;

      if (turn.traces.length > 1) {
        const combBtn = document.createElement('button');
        combBtn.className = `turn-combine-btn${!state.combineSessionMode && state.combineTurnMode && state.selectedTurnId === turn.turnId ? ' active' : ''}`;
        combBtn.textContent = `串联 ${turn.traces.length} 条`;
        combBtn.title = '将本轮主控 / Verifier / 重试按时间串联为一个完整对话流';
        combBtn.onclick = async () => {
          state.selectedTurnId = turn.turnId;
          state.combineSessionMode = false;
          state.combineTurnMode = true;
          state.selectedTraceId = turn.traces[0].traceId;
          await selectAndRenderTraces(turn.traces.map((t) => t.traceId));
        };
        head.appendChild(combBtn);
      }
      grp.appendChild(head);

      for (const tr of turn.traces) {
        const item = document.createElement('button');
        const isActive = !state.combineSessionMode && !state.combineTurnMode && state.selectedTraceId === tr.traceId;
        item.className = `trace-nav-item${isActive ? ' active' : ''}`;
        const pillCls =
          tr.role === 'verifier'
            ? 'pill-purple'
            : (tr.role === 'retry' || tr.role === 'resume')
              ? 'pill-amber'
              : 'pill-green';
        item.innerHTML = `
          <div class="trace-nav-top">
            <span class="pill ${pillCls}">${escapeHtml(tr.passLabel || tr.roleLabel)}</span>
            <span style="font-family:ui-monospace,monospace;font-size:11px;color:var(--muted)">${formatDuration(tr.latency)}</span>
          </div>
          <div class="trace-nav-preview" title="${escapeHtml(tr.preview)}">${escapeHtml(tr.preview || tr.traceId)}</div>
        `;
        item.onclick = async () => {
          state.selectedTurnId = turn.turnId;
          state.combineSessionMode = false;
          state.combineTurnMode = false;
          state.selectedTraceId = tr.traceId;
          await selectAndRenderTraces([tr.traceId]);
        };
        grp.appendChild(item);
      }
      nav.appendChild(grp);
    }
  }

  renderStepsOutline();
}

function renderStepsOutline() {
  const wrap = document.getElementById('steps-outline-wrap');
  const box = document.getElementById('steps-outline');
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
      const btn = document.createElement('button');
      const hasErr = step.tools.some((t) => t.status === 'error') || step.generation?.level === 'ERROR';
      btn.className = `step-outline-item${hasErr ? ' has-err' : ''}`;
      const toolNames = step.tools.map((t) => t.name).join(', ') || (step.generation?.text ? '回复正文' : 'LLM');
      const totalStepLat = (step.generation?.latency || 0) + step.tools.reduce((a, t) => a + (t.latency || 0), 0);
      btn.innerHTML = `
        <span class="step-outline-label">${prefixTxt}#${step.stepIndex} ${escapeHtml(toolNames)}${hasErr ? ' ❌' : ''}</span>
        <span class="step-outline-lat">${formatDuration(totalStepLat)}</span>
      `;
      btn.onclick = () => {
        if (state.activeView !== 'conversation') switchView('conversation');
        const target = document.getElementById(`step-${conv.traceId}-${step.stepIndex}`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      box.appendChild(btn);
    }

    if (conv.verdict) {
      const vBtn = document.createElement('button');
      const v = conv.verdict;
      const isPass = /PASS|ACCEPT|OK/i.test(String(v.decision || ''));
      vBtn.className = `step-outline-item is-verdict${v.decision && !isPass ? ' has-err' : ''}`;
      const badge = v.score != null
        ? `${v.score}${v.grade ? `·${v.grade}` : ''}`
        : (v.decision || '');
      vBtn.innerHTML = `
        <span class="step-outline-label">${prefixTxt}⚖️ 裁决与打分表</span>
        <span class="step-outline-lat">${escapeHtml(badge)}</span>
      `;
      vBtn.onclick = () => {
        if (state.activeView !== 'conversation') switchView('conversation');
        const target = document.getElementById(`verdict-${conv.traceId}`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      box.appendChild(vBtn);
    }
  });
}

function renderCompactNav() {
  const sel = document.getElementById('compact-trace-select');
  sel.innerHTML = '';
  if (state.turns.length === 0 && state.selectedTraceId) {
    const conv = state.loadedTraces.get(state.selectedTraceId)?.conversation;
    const opt = document.createElement('option');
    opt.value = `trace||${state.selectedTraceId}`;
    opt.textContent = `单条 Trace · ${conv?.opening?.roleLabel || state.selectedTraceId.slice(0, 14)}`;
    opt.selected = true;
    sel.appendChild(opt);
    return;
  }
  if (state.turns.length > 1) {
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
    if (turn.traces.length > 1) {
      const optAll = document.createElement('option');
      optAll.value = `combine:${turn.turnId}`;
      optAll.textContent = `第 ${turn.turnNum ?? '?'} 轮 · 串联全部 ${turn.traces.length} 条 Trace (${formatDuration(turn.totalLatency)})`;
      optAll.selected = !state.combineSessionMode && state.combineTurnMode && state.selectedTurnId === turn.turnId;
      sel.appendChild(optAll);
    }
    for (const tr of turn.traces) {
      const opt = document.createElement('option');
      opt.value = `trace|${turn.turnId}|${tr.traceId}`;
      opt.textContent = `第 ${turn.turnNum ?? '?'} 轮 · ${tr.passLabel || tr.roleLabel} (${formatDuration(tr.latency)})`;
      opt.selected = !state.combineSessionMode && !state.combineTurnMode && state.selectedTraceId === tr.traceId;
      sel.appendChild(opt);
    }
  }
}

async function selectAndRenderTraces(traceIds, { sessionWide = false } = {}) {
  const seq = ++state.loadSeq;
  state.compareUserTouched = false;
  const stage = document.getElementById('stage');
  const missing = traceIds.filter((id) => !state.loadedTraces.has(id));
  if (missing.length > 0) {
    stage.innerHTML = `<div class="state-box"><div class="spinner"></div><div id="loading-progress-text">${
      sessionWide
        ? `正在加载整场多轮 Session（0 / ${traceIds.length} 条 Trace）…`
        : `正在加载 Trace…`
    }</div></div>`;
  }
  try {
    await loadTracesBatched(traceIds, false, {
      onProgress: sessionWide
        ? (done, total) => {
            if (seq !== state.loadSeq) return;
            const el = document.getElementById('loading-progress-text');
            if (el) el.textContent = `正在加载整场多轮 Session（${done} / ${total} 条 Trace）…`;
          }
        : null,
    });
    if (seq !== state.loadSeq) return;
    renderSidebar();
    renderCompactNav();
    renderHeaderAndMetrics();
    renderActiveView();
    void resolveMediaForActive();
    void resolveMediaMetaForActive();
  } catch (err) {
    if (seq !== state.loadSeq) return;
    stage.innerHTML = `
      <div class="state-box error">
        <strong>切换 Trace 失败</strong>
        <div>${escapeHtml(err.message)}</div>
        <div style="display:flex;gap:8px;margin-top:6px">
          <button class="tool-btn" id="btn-retry-select">↻ 重试</button>
        </div>
      </div>`;
    document.getElementById('btn-retry-select')?.addEventListener('click', () =>
      selectAndRenderTraces(traceIds, { sessionWide }),
    );
  }
}

function renderHeaderAndMetrics() {
  const convs = activeConversations();
  const strip = document.getElementById('metrics-strip');
  const filterBar = document.getElementById('filter-bar');
  const openLfBtn = document.getElementById('btn-open-lf');
  const mediaPill = document.getElementById('media-count-pill');

  if (convs.length === 0) {
    strip.hidden = true;
    filterBar.hidden = true;
    return;
  }

  // Update Langfuse jump link
  const firstEntry = state.loadedTraces.get(convs[0].traceId);
  if ((state.combineSessionMode || state.combineTurnMode) && state.sessionUrl) {
    openLfBtn.href = state.sessionUrl;
    openLfBtn.textContent = '↗ Langfuse Session';
  } else if (firstEntry) {
    openLfBtn.href = state.jumpMode === 'trace' ? firstEntry.langfuseTraceUrl : firstEntry.langfusePeekUrl;
    openLfBtn.textContent = '↗ 在 Langfuse 打开';
  }

  // Aggregate metrics across active conversations
  let totalLat = 0;
  let llmLat = 0;
  let execLat = 0;
  let otherToolLat = 0;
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
  const sumParts = llmLat + execLat + otherToolLat + overheadLat;
  const denom = Math.max(sumParts, totalLat, 0.001);
  const parallelOverlap = llmLat + execLat + otherToolLat > totalLat * 1.05;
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
        <div class="wf-other" style="width:${((overheadLat / denom) * 100).toFixed(1)}%" title="框架调度: ${formatDuration(overheadLat)}"></div>
      </div>
      <div class="waterfall-legend">
        <span><i class="wf-dot wf-llm"></i>LLM 推理 ${formatDuration(llmLat)}</span>
        <span><i class="wf-dot wf-exec"></i>execute / 生图 / MCP ${formatDuration(execLat)}</span>
        <span><i class="wf-dot wf-tool"></i>文件与其他工具 ${formatDuration(otherToolLat)}</span>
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
    if (state.activeView !== 'conversation') switchView('conversation');
    else renderActiveView();
  });
}

function langfuseObsDeepLink(conv, obsId) {
  if (!state.baseUrl || !state.projectId) return '#';
  if (state.jumpMode === 'trace') {
    return buildLangfuseTraceUrl(state.baseUrl, state.projectId, conv.traceId, {
      observationId: obsId,
      timestamp: conv.startTime,
    });
  }
  return buildLangfusePeekUrl(state.baseUrl, state.projectId, conv.traceId, {
    rootObsId: conv.rootObsId,
    observationId: obsId,
    timestamp: conv.startTime,
  });
}

function renderMediaStrip(mediaList) {
  if (!mediaList || mediaList.length === 0) return '';
  const items = mediaList.map((m) => {
    const url = getMediaUrl(m);
    const resolved = state.mediaMap[m.mediaId];
    const cap = m.label || m.pathHint || m.mediaId;
    const tagBadge = m.tag
      ? `<span class="media-tag media-tag-${escapeHtml(m.tagKind || 'artifact')}">${escapeHtml(m.tag)}</span>`
      : '';
    if (url) {
      return `
        <div class="media-thumb" data-lightbox-url="${escapeHtml(url)}" data-lightbox-cap="${escapeHtml(cap)}">
          ${tagBadge}
          <img src="${escapeHtml(url)}" alt="${escapeHtml(cap)}" loading="lazy"${m.mediaId && !m.url ? ` data-media-id="${escapeHtml(m.mediaId)}"` : ''} />
          <div class="media-thumb-cap" title="${escapeHtml(cap)}">${escapeHtml(cap)}</div>
          ${renderMediaMetaBadge(url)}
        </div>`;
    }
    return `
      <div class="media-thumb"${m.mediaId ? ` data-media-slot="${escapeHtml(m.mediaId)}" data-media-cap="${escapeHtml(cap)}"` : ''}${resolved?.error && m.mediaId ? ` data-retry-media="${escapeHtml(m.mediaId)}" title="点击重新加载图片"` : ''}>
        ${tagBadge}
        <div class="media-placeholder">${resolved?.error ? `❌ ${escapeHtml(resolved.error)}<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>` : '🖼 加载图片中…'}</div>
        <div class="media-thumb-cap">${escapeHtml(cap)}</div>
      </div>`;
  });
  return `<div class="media-strip">${items.join('')}</div>`;
}

function renderStructuredToolView(sv) {
  if (!sv || typeof sv !== 'object') return '';

  if (sv.kind === 'deliverables' && Array.isArray(sv.items) && sv.items.length > 0) {
    const iconOf = (k) => (k === 'image' ? '🖼' : k === 'model' ? '🧊' : k === 'document' ? '📄' : k === 'archive' ? '🗜' : '📎');
    const rows = sv.items.map((it) => {
      const sizeStr = it.size ? formatBytes(it.size) : '';
      const linkHtml = it.url
        ? `<a class="mini-link" href="${escapeHtml(it.url)}" target="_blank" rel="noopener">↗ 打开</a>`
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

  return '';
}

function renderToolCard(tool, conv, stepKey) {
  const latCls = tool.latency >= 30 ? 'very-slow' : tool.latency >= 15 ? 'slow' : '';
  const badgeTone = tool.badge?.tone || 'gray';
  const hasRichView = Boolean(tool.structuredView);
  const expanded =
    state.expandAllTools ||
    tool.status === 'error' ||
    tool.media.length > 0 ||
    tool.semanticKind === 'subagent' ||
    tool.semanticKind === 'deliver' ||
    tool.semanticKind === 'todos' ||
    tool.semanticKind === 'draw_draft' ||
    tool.semanticKind === 'ask_user';
  const cardId = `tool-${stepKey}-${tool.id}`;

  let bodyHtml = '';

  // VisualEvidence / Tool artifact images (annotations, grids, generated outputs, deliverables, viewports)
  if (tool.media.length > 0) {
    bodyHtml += renderMediaStrip(tool.media.map((m) => ({
      ...m,
      label: m.label || (tool.pathHint ? `${tool.name} · ${tool.pathHint}` : tool.summary),
    })));
  }

  // Rich plugin structured views (deliver v2, write_todos, ask_user, fill_draft)
  if (hasRichView) {
    bodyHtml += renderStructuredToolView(tool.structuredView);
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
  const hideRawByDefault = hasRichView && (tool.semanticKind === 'todos' || tool.semanticKind === 'draw_draft' || tool.semanticKind === 'deliver');
  if (tool.outputText) {
    const clipped = tool.outputText.length > 4000
      ? `${tool.outputText.slice(0, 4000)}\n\n… (共 ${tool.outputText.length} 字符，点右上角「JSON」查看完整原文)`
      : tool.outputText;
    if (hideRawByDefault) {
      bodyHtml += `
        <details class="raw-out-collapse">
          <summary>查看原始工具返回 (${tool.outputText.length} 字符)</summary>
          <pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(clipped)}</pre>
        </details>`;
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

  // Nested Subagent conversation (for `task` tool)
  if (tool.subagentConversation) {
    const sub = tool.subagentConversation;
    bodyHtml += `
      <details class="subagent-box" open>
        <summary>🤖 子代理执行流 (${sub.steps.length} 步 · ${formatDuration(sub.metrics.totalLatency)})</summary>
        <div style="margin-top:10px;display:flex;flex-direction:column;gap:10px">
          ${sub.steps.map((st) => renderStepCard(st, conv, `${stepKey}-sub-${tool.id}`)).join('')}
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
          <span class="lat-badge ${latCls}">${formatDuration(tool.latency)}</span>
          <button class="mini-link" data-inspect-obs="${escapeHtml(tool.id)}" data-trace-id="${escapeHtml(conv.traceId)}">JSON</button>
          <a class="mini-link" href="${escapeHtml(langfuseObsDeepLink(conv, tool.id))}" target="_blank" rel="noopener" title="定位到 Langfuse 原 Span">↗</a>
        </div>
      </div>
      <div id="${escapeHtml(cardId)}" class="tool-body" ${expanded ? '' : 'hidden'}>
        ${bodyHtml || '<div style="color:var(--muted);font-size:12px">(无额外输出)</div>'}
      </div>
    </div>`;
}

function stepMatchesFilter(step) {
  if (state.onlyIssues) {
    const hasErr = step.tools.some((t) => t.status === 'error') || step.generation?.level === 'ERROR';
    const isSlow = (step.generation?.latency || 0) >= 15 || step.tools.some((t) => (t.latency || 0) >= 15);
    if (!hasErr && !isSlow) return false;
  }
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    step.generation?.text || '',
    ...(step.generation?.thinking || []),
    ...step.tools.map((t) => `${t.name} ${t.summary} ${t.args?.command || ''} ${t.detailPreview || ''} ${t.outputText || ''}`),
  ]
    .join('\n')
    .toLowerCase();
  return hay.includes(q);
}

function renderStepCard(step, conv, prefix = '') {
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
        <details style="border:1px solid var(--border);border-radius:9px;padding:7px 11px;background:var(--surface-2)">
          <summary style="cursor:pointer;font-size:12px;font-weight:700;color:var(--teal)">
            📚 多轮上下文历史 / 批量视觉图片 (${g.newMedia.length} 张，点击展开预览 · 也可在「图片对比」标签查看)
          </summary>
          <div style="margin-top:8px">${renderMediaStrip(g.newMedia)}</div>
        </details>`;
    } else {
      body += `
        <div>
          <div style="font-size:11.5px;font-weight:700;color:var(--teal);margin-bottom:4px">👁 本步新进入模型视野的图片 (${g.newMedia.length})</div>
          ${renderMediaStrip(g.newMedia)}
        </div>`;
    }
  }

  // Thinking blocks
  if (state.showThinking && g?.thinking?.length) {
    const thinkText = g.thinking.join('\n\n');
    body += `
      <details class="thinking-box" open>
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
    body += step.tools.map((t) => renderToolCard(t, conv, stepDomId)).join('');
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
          ${g ? `<span class="lat-badge ${g.latency >= 30 ? 'very-slow' : g.latency >= 15 ? 'slow' : ''}">${formatDuration(g.latency)}</span>` : ''}
          ${g?.ttft ? `<span class="step-meta">TTFT ${formatDuration(g.ttft)}</span>` : ''}
          ${tokStr ? `<span class="step-meta">${tokStr}</span>` : ''}
          ${stepCostHtml}
        </div>
        <div class="step-head-actions">
          ${g ? `<button class="mini-link" data-inspect-context="${escapeHtml(g.id)}" data-trace-id="${escapeHtml(conv.traceId)}">🔍 完整上下文 (${g.totalInputMessages}条)</button>` : ''}
          ${g ? `<a class="mini-link" href="${escapeHtml(langfuseObsDeepLink(conv, g.id))}" target="_blank" rel="noopener">↗ 原 Span</a>` : ''}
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
          <a class="mini-link" href="${escapeHtml(langfuseObsDeepLink(conv, conv.rootObsId))}" target="_blank" rel="noopener">↗ Langfuse 原 Trace</a>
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
    if (vf.score != null) pillItems.push(`<span class="pill pill-blue">分数：${vf.score}</span>`);
  }
  if (op.uploadedImages?.length) {
    for (const im of op.uploadedImages) {
      const matched = findOpeningMediaForRef(im, conv);
      const url = getMediaUrl(matched || im);
      const cap = `[输入原图] 图${im.index}: ${im.name}`;
      if (url) {
        pillItems.push(
          `<button type="button" class="pill pill-teal pill-clickable" data-lightbox-url="${escapeHtml(url)}" data-lightbox-cap="${escapeHtml(cap)}" title="点击放大查看输入原图 · ${escapeHtml(im.path)}">🖼 图${im.index}: ${escapeHtml(im.name)} 🔍</button>`,
        );
      } else if (matched?.mediaId || im.mediaId) {
        const mid = matched?.mediaId || im.mediaId;
        const mErr = state.mediaMap[mid]?.error;
        const pLabel = `🖼 图${im.index}: ${im.name}`;
        if (mErr) {
          pillItems.push(
            `<button type="button" class="pill pill-red pill-clickable" data-retry-media="${escapeHtml(mid)}" data-media-pill="${escapeHtml(mid)}" data-pill-label="${escapeHtml(pLabel)}" data-pill-tone="teal" data-pill-cap="${escapeHtml(cap)}" data-pill-path="${escapeHtml(im.path || '')}" title="${escapeHtml(mErr)} — 点击重试加载 · ${escapeHtml(im.path)}">${escapeHtml(pLabel)} ↻</button>`,
          );
        } else {
          pillItems.push(
            `<span class="pill pill-teal" data-media-pill="${escapeHtml(mid)}" data-pill-label="${escapeHtml(pLabel)}" data-pill-tone="teal" data-pill-cap="${escapeHtml(cap)}" data-pill-path="${escapeHtml(im.path || '')}" title="正在加载输入原图… · ${escapeHtml(im.path)}">${escapeHtml(pLabel)} ⏳</span>`,
          );
        }
      } else {
        pillItems.push(
          `<span class="pill pill-teal" title="${escapeHtml(im.path)}（当前 Trace 中未捕获此图二进制或 URL）">🖼 图${im.index}: ${escapeHtml(im.name)}</span>`,
        );
      }
    }
  }
  if (op.attachedFiles?.length) {
    for (const f of op.attachedFiles) {
      const ico = f.isImage ? '🖼' : '📄';
      if (f.isImage) {
        const matched = findOpeningMediaForRef(f, conv);
        const url = getMediaUrl(matched || f);
        const cap = `[输入原图] ${f.name}`;
        if (url) {
          pillItems.push(
            `<button type="button" class="pill pill-blue pill-clickable" data-lightbox-url="${escapeHtml(url)}" data-lightbox-cap="${escapeHtml(cap)}" title="点击放大查看输入原图 · ${escapeHtml(f.path)}">${ico} ${escapeHtml(f.name)} 🔍</button>`,
          );
          continue;
        } else if (matched?.mediaId || f.mediaId) {
          const mid = matched?.mediaId || f.mediaId;
          const mErr = state.mediaMap[mid]?.error;
          const pLabel = `${ico} ${f.name}`;
          if (mErr) {
            pillItems.push(
              `<button type="button" class="pill pill-red pill-clickable" data-retry-media="${escapeHtml(mid)}" data-media-pill="${escapeHtml(mid)}" data-pill-label="${escapeHtml(pLabel)}" data-pill-tone="blue" data-pill-cap="${escapeHtml(cap)}" data-pill-path="${escapeHtml(f.path || '')}" title="${escapeHtml(mErr)} — 点击重试加载 · ${escapeHtml(f.path)}">${escapeHtml(pLabel)} ↻</button>`,
            );
          } else {
            pillItems.push(
              `<span class="pill pill-blue" data-media-pill="${escapeHtml(mid)}" data-pill-label="${escapeHtml(pLabel)}" data-pill-tone="blue" data-pill-cap="${escapeHtml(cap)}" data-pill-path="${escapeHtml(f.path || '')}" title="正在加载输入原图… · ${escapeHtml(f.path)}">${escapeHtml(pLabel)} ⏳</span>`,
            );
          }
          continue;
        }
      }
      pillItems.push(
        `<span class="pill pill-blue" title="${escapeHtml(f.path)}${f.isImage ? '（当前 Trace 中未捕获此图二进制或 URL）' : ''}">${ico} ${escapeHtml(f.name)}</span>`,
      );
    }
  }
  if (op.dateText) {
    pillItems.push(`<span class="pill pill-gray">📅 ${escapeHtml(op.dateText)}</span>`);
  }
  const extraPills = pillItems.length ? `<div class="scene-row">${pillItems.join('')}</div>` : '';
  const openingMediaList = collectOpeningDisplayMedia(conv);

  const ctxBlocksHtml = (op.contextBlocks || [])
    .map(
      (blk) => `
      <details class="opening-ctx-box">
        <summary>${escapeHtml(blk.title)} (${blk.content.length} 字符)</summary>
        <pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(blk.content)}</pre>
      </details>`,
    )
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
      ${openingMediaList.length ? renderMediaStrip(openingMediaList) : ''}
      ${ctxBlocksHtml}
      ${op.systemNotes ? `<details class="opening-ctx-box"><summary>查看系统注入的输入图片路径与指令</summary><pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(op.systemNotes)}</pre></details>` : ''}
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
              <a class="mini-link" href="${escapeHtml(langfuseObsDeepLink(conv, te.obsId))}" target="_blank" rel="noopener">↗ 原 Span</a>
            </div>
          </div>
          <div class="trace-error-msg">${escapeHtml(te.statusMessage || '未知错误')}</div>
        </section>`);
    }
  }

  // Verifier Verdict + Stage 1 / Stage 2 visual scoring card at the end of the trace
  if (conv.verdict) {
    parts.push(renderVerdictCard(conv.verdict, conv.traceId));
  }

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

function renderVerdictCard(v, traceId) {
  const isPass = /PASS|ACCEPT|OK/i.test(String(v.decision || ''));
  const s1 = v.stage1;
  const s2 = v.stage2;
  const tel = v.telemetry;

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
      const tblId = `rubric-tbl-${escapeHtml(traceId || 'v')}`;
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
            <td class="v-col-sc"><span class="v-sc-dot ${scCls}">${it.sc != null ? it.sc : '-'}</span></td>
            <td class="v-col-fact">${escapeHtml(it.fact || '-')}</td>
            <td class="v-col-loc">${escapeHtml(it.loc || '-')}</td>
            <td class="v-col-fix">${escapeHtml(it.fix || '-')}</td>
          </tr>`;
      }).join('');

      tableHtml = `
        <div class="v-table-toolbar">
          <span class="v-table-meta">共评审 <strong>${s1.scoredItems.length}</strong> 个维度（必要 ${s1.scoredItems.filter((x) => x.role === 'req').length} · 重要 ${s1.scoredItems.filter((x) => x.role === 'imp').length} · 扣分项 ${defectCount}）</span>
          ${defectCount > 0 ? `<label class="chip-toggle"><input type="checkbox" data-rubric-only-defects="${tblId}" /> 仅看扣分项 (${defectCount})</label>` : ''}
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
            ${s1.score != null ? `<span class="pill ${scoreTierTone}">得分 ${s1.score}${s1.tier ? ` · Tier ${escapeHtml(s1.tier)}` : ''}</span>` : ''}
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
          const num = Number(val || 0);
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
              <td class="v-col-sc"><strong>${num}</strong> <span style="color:var(--muted);font-weight:400">/ 25</span></td>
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
            ${s2.score != null ? `<span class="pill ${s2.score >= 70 ? 'pill-green' : s2.score >= 60 ? 'pill-amber' : 'pill-red'}">得分 ${s2.score} / 100${s2.tier ? ` · Tier ${escapeHtml(s2.tier)}` : ''}</span>` : ''}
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

  const telMeta = tel?.stage1_model
    ? `<span class="pill pill-gray">${escapeHtml(tel.stage1_model)}${tel.stage1_thinking ? ` · ${escapeHtml(tel.stage1_thinking)}` : ''}${tel.total_ms ? ` · ${(tel.total_ms / 1000).toFixed(1)}s` : ''}</span>`
    : '';

  return `
    <section id="verdict-${escapeHtml(traceId || 'v')}" class="verdict-card">
      <div class="card-kicker">
        <span>⚖️ Verifier 最终裁决 (${escapeHtml(v.source)})</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          ${v.decision ? `<span class="pill ${isPass ? 'pill-green' : 'pill-red'}">${escapeHtml(v.decision)}</span>` : ''}
          ${v.grade ? `<span class="pill pill-purple">档位 ${escapeHtml(v.grade)}</span>` : ''}
          ${v.score != null ? `<span class="pill pill-blue">综合分 ${v.score}</span>` : ''}
          ${v.stage1Score != null && v.stage2Score != null ? `<span class="pill pill-gray">S1=${v.stage1Score} · S2=${v.stage2Score}</span>` : ''}
          ${telMeta}
        </div>
      </div>
      ${v.summary ? `<div style="font-weight:600;margin-bottom:10px;font-size:13.5px">${escapeHtml(v.summary)}</div>` : ''}
      ${stage1Html}
      ${stage2Html}
      <div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:10px">
        <details style="flex:1;min-width:240px">
          <summary style="cursor:pointer;font-size:12px;color:var(--muted)">展开完整 verdict.json</summary>
          <pre class="code-block light-pre" style="margin-top:6px">${escapeHtml(JSON.stringify(v.raw || v, null, 2))}</pre>
        </details>
        ${v.responseRaw ? `
        <details style="flex:1;min-width:240px">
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
    stage.innerHTML = `<div class="state-box"><div>当前会话在 Langfuse 中暂无 Trace 数据，请稍候点击刷新。</div></div>`;
    return;
  }

  let innerHtml = '';
  if (state.combineSessionMode && state.turns.length > 1) {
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

      blocks.push(`
        <div id="turn-section-${tIdx}" class="turn-section-divider">
          <div class="turn-section-left">
            <span class="turn-section-badge">第 ${turn.turnNum ?? tIdx + 1} 轮</span>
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
      await selectAndRenderTraces(turn.traces.map((t) => t.traceId));
    });
  });
  bindStageEvents();
}

function renderRawTreeNode(node, conv, depth = 0) {
  if (!node) return '';
  if (!state.showRawNoise && node.isNoise && node.children.length === 0) return '';
  const pad = depth * 18;
  const selfHtml =
    !state.showRawNoise && node.isNoise
      ? ''
      : `
      <div class="raw-node-row${node.isNoise ? ' is-noise' : ''}" style="padding-left:${pad + 8}px" data-inspect-obs="${escapeHtml(node.id)}" data-trace-id="${escapeHtml(conv.traceId)}">
        <span class="raw-type raw-type-${escapeHtml(node.type)}">${escapeHtml(node.type)}</span>
        <strong style="font-size:12.5px">${escapeHtml(node.name)}</strong>
        ${node.model ? `<span class="pill pill-indigo">${escapeHtml(node.model)}</span>` : ''}
        ${node.omittedMessages > 0 ? `<span class="pill pill-gray" title="上报瘦身已省略前置历史消息条数">✂ 略过 ${node.omittedMessages} 条</span>` : ''}
        <span class="lat-badge ${node.latency >= 15 ? 'slow' : ''}">${formatDuration(node.latency)}</span>
        ${node.usage?.total ? `<span class="step-meta">Σ ${formatNumber(node.usage.total)}</span>` : ''}
        <a class="mini-link" style="margin-left:auto" href="${escapeHtml(langfuseObsDeepLink(conv, node.id))}" target="_blank" rel="noopener">↗</a>
      </div>`;
  const nextDepth = !state.showRawNoise && node.isNoise ? depth : depth + 1;
  return selfHtml + node.children.map((ch) => renderRawTreeNode(ch, conv, nextDepth)).join('');
}

function renderRawTreeView() {
  const convs = activeConversations();
  const stage = document.getElementById('stage');
  if (convs.length === 0) {
    stage.innerHTML = `<div class="state-box"><div>当前暂无 Span 树数据。</div></div>`;
    return;
  }

  stage.innerHTML = `
    <div class="raw-tree-wrap">
      <div class="raw-tree-toolbar">
        <strong>原始 LangGraph Span 树 (${convs.reduce((a, c) => a + c.totalObservationCount, 0)} 个节点)</strong>
        <label class="chip-toggle">
          <input id="chk-raw-noise" type="checkbox" ${state.showRawNoise ? 'checked' : ''} />
          显示 0ms 中间件噪音节点 (before_model / model / model_request / tools / RunnableLambda)
        </label>
      </div>
      ${convs
        .map(
          (c) => `
        <div style="margin-bottom:14px">
          <div style="font-size:12px;font-weight:700;color:var(--muted);margin-bottom:6px">${escapeHtml(c.opening.roleLabel)} · trace=${escapeHtml(c.traceId)}</div>
          ${renderRawTreeNode(c.rawTree, c, 0)}
        </div>`,
        )
        .join('')}
    </div>`;

  document.getElementById('chk-raw-noise')?.addEventListener('change', (e) => {
    state.showRawNoise = e.target.checked;
    renderRawTreeView();
  });
  bindStageEvents();
}

function renderGalleryView() {
  const stage = document.getElementById('stage');
  const media = getAllActiveMedia();
  if (media.length === 0) {
    stage.innerHTML = `<div class="state-box"><div>当前 Trace 未检测到内联媒体图片或工具产物图片。</div></div>`;
    return;
  }

  if (!state.compareUserTouched) {
    const def = pickDefaultComparePair(media);
    state.compareLeftIdx = def.leftIdx;
    state.compareRightIdx = def.rightIdx;
  }

  const leftIdx = Math.min(state.compareLeftIdx, media.length - 1);
  const rightIdx = Math.min(media.length > 1 ? state.compareRightIdx : 0, media.length - 1);
  const leftM = media[leftIdx];
  const rightM = media[rightIdx];
  const leftUrl = getMediaUrl(leftM);
  const rightUrl = getMediaUrl(rightM);

  const optionsHtml = (selectedIdx) =>
    media
      .map(
        (m, i) =>
          `<option value="${i}" ${i === selectedIdx ? 'selected' : ''}>#${i + 1} · Step ${m.stepIndex} · ${escapeHtml(m.label || m.mediaId)}</option>`,
      )
      .join('');

  const leftErr = leftM?.mediaId ? state.mediaMap[leftM.mediaId]?.error : null;
  const rightErr = rightM?.mediaId ? state.mediaMap[rightM.mediaId]?.error : null;
  const leftCap = `左图 · #${leftIdx + 1} · Step ${leftM.stepIndex} · ${leftM.label || leftM.mediaId}`;
  const rightCap = `右图 · #${rightIdx + 1} · Step ${rightM.stepIndex} · ${rightM.label || rightM.mediaId}`;

  stage.innerHTML = `
    <div class="gallery-wrap">
      ${media.length >= 2 ? `
      <div class="compare-box">
        <div class="compare-controls">
          <strong>⚖️ 双图并排对比</strong>
          <label>左图：<select id="sel-cmp-left">${optionsHtml(leftIdx)}</select></label>
          <label>右图：<select id="sel-cmp-right">${optionsHtml(rightIdx)}</select></label>
          <button type="button" id="btn-cmp-reset" class="mini-link" title="重置为首图与最终交付图">↺ 首图 / 交付图</button>
        </div>
        <div class="compare-grid">
          <div class="compare-pane"${!leftUrl && leftM?.mediaId ? ` data-compare-slot="${escapeHtml(leftM.mediaId)}" data-compare-cap="${escapeHtml(leftCap)}" data-compare-pos="0"` : ''}${!leftUrl && leftErr && leftM?.mediaId ? ` data-retry-media="${escapeHtml(leftM.mediaId)}" title="点击重新加载图片"` : ''}>
            ${leftUrl ? `<img src="${escapeHtml(leftUrl)}" data-lightbox-url="${escapeHtml(leftUrl)}" data-lightbox-cap="${escapeHtml(leftCap)}" data-lightbox-group="compare" data-lightbox-pos="0"${leftM.mediaId && !leftM.url ? ` data-media-id="${escapeHtml(leftM.mediaId)}"` : ''} />` : `<div class="media-placeholder">${leftErr ? `❌ ${escapeHtml(leftErr)}<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>` : '🖼 加载中…'}</div>`}
            <div class="compare-pane-cap">${escapeHtml(leftCap)}</div>
            ${leftUrl ? renderMediaMetaBadge(leftUrl) : ''}
          </div>
          <div class="compare-pane"${!rightUrl && rightM?.mediaId ? ` data-compare-slot="${escapeHtml(rightM.mediaId)}" data-compare-cap="${escapeHtml(rightCap)}" data-compare-pos="1"` : ''}${!rightUrl && rightErr && rightM?.mediaId ? ` data-retry-media="${escapeHtml(rightM.mediaId)}" title="点击重新加载图片"` : ''}>
            ${rightUrl ? `<img src="${escapeHtml(rightUrl)}" data-lightbox-url="${escapeHtml(rightUrl)}" data-lightbox-cap="${escapeHtml(rightCap)}" data-lightbox-group="compare" data-lightbox-pos="1"${rightM.mediaId && !rightM.url ? ` data-media-id="${escapeHtml(rightM.mediaId)}"` : ''} />` : `<div class="media-placeholder">${rightErr ? `❌ ${escapeHtml(rightErr)}<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>` : '🖼 加载中…'}</div>`}
            <div class="compare-pane-cap">${escapeHtml(rightCap)}</div>
            ${rightUrl ? renderMediaMetaBadge(rightUrl) : ''}
          </div>
        </div>
      </div>` : ''}

      <div>
        <h3 style="margin:0 0 10px;font-size:14px">全部视觉与产物图片 (${media.length} 张 · 点击大图支持 ← / → 左右切换)</h3>
        <div class="gallery-grid">
          ${media
            .map((m, i) => {
              const url = getMediaUrl(m);
              const res = state.mediaMap[m.mediaId];
              const cap = `#${i + 1} · Step ${m.stepIndex} · ${m.label || m.mediaId}`;
              const tagBadge = m.tag
                ? `<span class="media-tag media-tag-${escapeHtml(m.tagKind || 'artifact')}">${escapeHtml(m.tag)}</span>`
                : '';
              return `
                <div class="media-thumb" ${url ? `data-lightbox-url="${escapeHtml(url)}" data-lightbox-cap="${escapeHtml(cap)}"` : `${m.mediaId ? `data-media-slot="${escapeHtml(m.mediaId)}" data-media-cap="${escapeHtml(cap)}"` : ''}${res?.error && m.mediaId ? ` data-retry-media="${escapeHtml(m.mediaId)}" title="点击重新加载图片"` : ''}`}>
                  ${tagBadge}
                  ${url ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(cap)}" loading="lazy"${m.mediaId && !m.url ? ` data-media-id="${escapeHtml(m.mediaId)}"` : ''} />` : `<div class="media-placeholder">${res?.error ? `❌ ${escapeHtml(res.error)}<div style="margin-top:4px;font-size:11px;font-weight:700;color:var(--accent)">↻ 点击重试</div>` : '🖼 加载中…'}</div>`}
                  <div class="media-thumb-cap" title="${escapeHtml(cap)}">${escapeHtml(cap)}</div>
                  ${url ? renderMediaMetaBadge(url) : ''}
                </div>`;
            })
            .join('')}
        </div>
      </div>
    </div>`;

  document.getElementById('sel-cmp-left')?.addEventListener('change', (e) => {
    state.compareUserTouched = true;
    state.compareLeftIdx = Number(e.target.value);
    renderGalleryView();
  });
  document.getElementById('sel-cmp-right')?.addEventListener('change', (e) => {
    state.compareUserTouched = true;
    state.compareRightIdx = Number(e.target.value);
    renderGalleryView();
  });
  document.getElementById('btn-cmp-reset')?.addEventListener('click', () => {
    state.compareUserTouched = false;
    renderGalleryView();
  });
  bindStageEvents();
}

function renderActiveView() {
  document.getElementById('filter-bar').hidden = state.activeView !== 'conversation';
  if (state.activeView === 'conversation') renderConversationView();
  else if (state.activeView === 'raw') renderRawTreeView();
  else renderGalleryView();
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

function openSystemPromptInspector(convs) {
  if (!convs || convs.length === 0) return;
  let activeIdx = 0;
  let activeMode = 'md'; // default: Markdown view

  const renderPanel = () => {
    const conv = convs[activeIdx] || convs[0];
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

    openInspector('System Prompt 与可用工具', subtitle, bodyHtml, text);

    const root = document.getElementById('sys-prompt-viewer');
    root?.querySelectorAll('[data-fmt-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeMode = btn.dataset.fmtMode;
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
          ? `${m.rule.provider ? `${m.rule.provider}/` : ''}${m.rule.model} (in ${m.rule.inputPer1k} / out ${m.rule.outputPer1k} · ×${m.profitMultiplier})`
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

function openInspector(title, subtitle, bodyHtml, copyText) {
  state.inspectorText = copyText || '';
  document.getElementById('inspector-title').textContent = title;
  document.getElementById('inspector-subtitle').textContent = subtitle || '';
  document.getElementById('inspector-body').innerHTML = bodyHtml;
  document.getElementById('inspector-backdrop').hidden = false;
}

function buildResolvedAllLightboxItems() {
  const media = getAllActiveMedia();
  const out = [];
  media.forEach((m, i) => {
    const url = getMediaUrl(m);
    if (!url) return;
    out.push({
      url,
      caption: `#${i + 1} · Step ${m.stepIndex} · ${m.label || m.mediaId}`,
    });
  });
  return out;
}

function renderLightboxCurrent() {
  const lb = state.lightbox;
  const items = lb.items || [];
  if (items.length === 0) return;
  const idx = ((lb.index % items.length) + items.length) % items.length;
  lb.index = idx;
  const cur = items[idx];

  document.getElementById('lightbox-img').src = cur.url;
  const lbMeta = getMediaMetaForUrl(cur.url);
  const lbMetaTxt = lbMeta?.displayShort ? `  ·  ${lbMeta.displayKind === 'workflow' ? '⚙' : '🧩'} ${lbMeta.displayShort}` : '';
  document.getElementById('lightbox-caption').textContent = `${cur.caption || ''}${lbMetaTxt}`;
  document.getElementById('lightbox-open-raw').href = cur.url;

  const counter = document.getElementById('lightbox-counter');
  const prevBtn = document.getElementById('btn-lightbox-prev');
  const nextBtn = document.getElementById('btn-lightbox-next');
  const multi = items.length > 1;
  counter.textContent = `${idx + 1} / ${items.length}`;
  counter.hidden = !multi;
  prevBtn.hidden = !multi;
  nextBtn.hidden = !multi;

  const scopeBtn = document.getElementById('btn-lightbox-scope');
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
  if (!state.lightbox.items || state.lightbox.items.length <= 1) return;
  state.lightbox.index += delta;
  renderLightboxCurrent();
}

function toggleLightboxScope() {
  const lb = state.lightbox;
  if (!lb.compareItems?.length || !lb.allItems?.length) return;
  const curUrl = lb.items[lb.index]?.url || '';
  if (lb.scope === 'compare') {
    lb.scope = 'all';
    lb.items = lb.allItems;
    const found = lb.items.findIndex((it) => it.url === curUrl);
    lb.index = found >= 0 ? found : 0;
  } else {
    lb.scope = 'compare';
    lb.items = lb.compareItems;
    const found = lb.items.findIndex((it) => it.url === curUrl);
    lb.index = found >= 0 ? found : 0;
  }
  renderLightboxCurrent();
}

function openLightbox(url, caption, { group = 'all', pos = -1 } = {}) {
  const allItems = buildResolvedAllLightboxItems();
  let items = allItems;
  let index = -1;
  let compareItems = null;
  let scope = 'all';

  if (group === 'compare') {
    const cmpEls = Array.from(document.querySelectorAll('#stage [data-lightbox-group="compare"][data-lightbox-url]'));
    const cmpList = cmpEls.map((el) => ({
      url: el.dataset.lightboxUrl,
      caption: el.dataset.lightboxCap || '',
    }));
    if (cmpList.length >= 2) {
      compareItems = cmpList;
      items = cmpList;
      scope = 'compare';
      index = pos >= 0 && pos < cmpList.length ? pos : cmpList.findIndex((it) => it.url === url);
    }
  }

  if (index < 0) {
    index = items.findIndex((it) => it.url === url && (!caption || it.caption === caption));
  }
  if (index < 0) {
    index = items.findIndex((it) => it.url === url);
  }
  if (index < 0) {
    items = [...items, { url, caption: caption || '' }];
    index = items.length - 1;
  }

  state.lightbox = { items, index, scope, compareItems, allItems };
  renderLightboxCurrent();
  document.getElementById('lightbox').hidden = false;
}

async function fetchObservationDetailForInspector(traceId, obsId) {
  const conv = state.loadedTraces.get(traceId)?.conversation;
  const local = conv?.observationsById?.[obsId];
  if (local) return local;
  return await sendMsg({
    type: 'GET_OBSERVATION_DETAIL',
    baseUrl: state.baseUrl,
    projectId: state.projectId,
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

  // Toggle tool bodies
  stage.querySelectorAll('[data-toggle-target]').forEach((head) => {
    head.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) return;
      const target = document.getElementById(head.dataset.toggleTarget);
      if (target) target.hidden = !target.hidden;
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
      if (e.target.closest('a')) return;
      e.stopPropagation();
      const traceId = el.dataset.traceId;
      const obsId = el.dataset.inspectObs;
      let obs;
      try {
        obs = await fetchObservationDetailForInspector(traceId, obsId);
      } catch (err) {
        showToast(`加载原始 Span 失败：${err.message}`);
        return;
      }
      if (!obs) return;
      const pretty = JSON.stringify(obs, null, 2);
      openInspector(
        `${obs.type} · ${obs.name}`,
        `id=${obs.id} · ${formatDuration(obs.latency)}`,
        `<pre class="code-block standalone">${escapeHtml(pretty)}</pre>`,
        pretty,
      );
    });
  });

  // Full LLM Context Inspector (System + Messages + Tool Schemas)
  stage.querySelectorAll('[data-inspect-context]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const traceId = btn.dataset.traceId;
      const obsId = btn.dataset.inspectContext;
      let obs;
      try {
        obs = await fetchObservationDetailForInspector(traceId, obsId);
      } catch (err) {
        showToast(`加载完整上下文失败：${err.message}`);
        return;
      }
      if (!obs) return;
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

function toggleAutoRefresh() {
  state.autoRefresh = !state.autoRefresh;
  const btn = document.getElementById('btn-auto-refresh');
  btn.classList.toggle('active', state.autoRefresh);
  btn.textContent = state.autoRefresh ? `🟢 刷新中 (${state.autoRefreshIntervalSec}s)` : '🔄 自动刷新';
  clearInterval(state.autoRefreshTimer);
  if (state.autoRefresh) {
    state.autoRefreshTimer = setInterval(() => {
      loadTarget({
        baseUrl: state.baseUrl,
        projectId: state.projectId,
        sessionId: state.sessionId,
        traceId: (state.combineSessionMode || state.combineTurnMode) ? undefined : state.selectedTraceId,
        turnId: (!state.combineSessionMode && state.combineTurnMode) ? state.selectedTurnId : undefined,
        forceRefresh: true,
        silent: true,
      });
    }, state.autoRefreshIntervalSec * 1000);
  }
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
      await selectAndRenderTraces(getAllSessionTraceIds(), { sessionWide: true });
    } else if (val.startsWith('combine:')) {
      const turnId = val.slice('combine:'.length);
      const turn = state.turns.find((t) => t.turnId === turnId);
      if (turn) {
        state.selectedTurnId = turnId;
        state.combineSessionMode = false;
        state.combineTurnMode = true;
        state.selectedTraceId = turn.traces[0].traceId;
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
      await selectAndRenderTraces([traceId]);
    }
  });

  document.getElementById('btn-copy-session').addEventListener('click', async () => {
    await navigator.clipboard.writeText(state.sessionId || '');
    showToast('已复制 Session chatId');
  });

  document.getElementById('btn-refresh').addEventListener('click', () => {
    loadTarget({
      baseUrl: state.baseUrl,
      projectId: state.projectId,
      sessionId: state.sessionId,
      traceId: (state.combineSessionMode || state.combineTurnMode) ? undefined : state.selectedTraceId,
      turnId: (!state.combineSessionMode && state.combineTurnMode) ? state.selectedTurnId : undefined,
      forceRefresh: true,
    });
  });

  document.getElementById('btn-auto-refresh').addEventListener('click', toggleAutoRefresh);

  document.getElementById('btn-sys-prompt').addEventListener('click', () => {
    openSystemPromptInspector(activeConversations());
  });

  document.getElementById('btn-export-md').addEventListener('click', () => {
    const convs = activeConversations();
    if (!convs.length) return;
    const md = exportConversationToMarkdown(convs, {
      projectName: state.project?.name || '',
      sessionId: state.sessionId,
      langfuseUrl: document.getElementById('btn-open-lf').href,
      pricing: state.pricing,
      costDisplayMode: state.costDisplayMode,
    });
    const name = `agent-trace-${(state.sessionId || convs[0].traceId).slice(0, 12)}.md`;
    downloadFile(name, md, 'text/markdown;charset=utf-8');
    showToast(`已导出 ${name}`);
  });

  document.getElementById('btn-export-html').addEventListener('click', () => {
    const convs = activeConversations();
    if (!convs.length) return;
    const html = exportConversationToHtml(convs, {
      projectName: state.project?.name || '',
      sessionId: state.sessionId,
      langfuseUrl: document.getElementById('btn-open-lf').href,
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
    showToast('正在连接 GitHub 检查更新…');
    try {
      const res = await sendMsg({ type: 'CHECK_GITHUB_UPDATE' });
      const commitInfo = res.latestCommit
        ? `${res.latestCommit.shortSha} · ${res.latestCommit.message || ''}`
        : '无 commit 信息';
      const statusHtml = res.hasUpdate
        ? `<div style="padding:10px 12px;border-radius:8px;background:var(--amber-soft);color:var(--amber);font-weight:700;margin-bottom:12px">⬆ 发现 GitHub 新版本：当前 v${escapeHtml(res.currentVersion)} → 远端 v${escapeHtml(res.remoteVersion)}</div>`
        : `<div style="padding:10px 12px;border-radius:8px;background:var(--green-soft);color:var(--green);font-weight:700;margin-bottom:12px">✅ 已是最新 (v${escapeHtml(res.currentVersion)})</div>`;
      const hasNative = Boolean(res.nativeUpdater?.installed);
      const nativeHint = hasNative
        ? `<span style="color:var(--green);font-weight:700">🟢 本地更新助手已就绪（${escapeHtml(res.nativeUpdater.mode === 'git' ? 'Git 模式' : 'ZIP 模式')}）</span>`
        : `<span style="color:var(--amber)">⚪ 未注册本地更新助手（双击插件目录内 <code>install-updater.bat</code> / <code>install-updater.command</code> 即可启用一键直更）</span>`;
      const html = `
        ${statusHtml}
        <div style="font-size:13px;line-height:1.7;margin-bottom:12px">
          <div><strong>GitHub 仓库：</strong><a href="${escapeHtml(res.repoUrl)}" target="_blank" rel="noopener">${escapeHtml(res.repo)}</a></div>
          <div><strong>最新提交：</strong><code>${escapeHtml(commitInfo)}</code></div>
          <div><strong>本地一键助手：</strong>${nativeHint}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="tool-btn accent" id="btn-ins-native-upd">⚡ 一键更新并重载</button>
          <a class="tool-btn" href="${escapeHtml(res.downloadZipUrl)}" target="_blank" rel="noopener">⬇ 下载最新 ZIP</a>
          <button class="tool-btn" id="btn-ins-copy-pull">📋 复制 git pull</button>
          <a class="tool-btn" href="${escapeHtml(res.repoUrl)}" target="_blank" rel="noopener">↗ 打开 GitHub</a>
          ${res.hasUpdate && res.latestCommit?.sha ? `<button class="tool-btn" id="btn-ins-mark-seen">✓ 标记已知</button>` : ''}
          <button class="tool-btn" id="btn-ins-reload">🔄 重载插件</button>
        </div>
        <div id="ins-upd-msg" style="margin-top:12px;font-size:12.5px;color:var(--muted)">
          已注册本地助手时，点击「⚡ 一键更新并重载」会自动同步最新代码并重载插件；浏览器内已导入的 JSON 配置会完整保留。
        </div>`;
      openInspector('GitHub 一键更新', res.repo, html, res.gitPullCommand);
      document.getElementById('btn-ins-native-upd')?.addEventListener('click', async () => {
        const uBtn = document.getElementById('btn-ins-native-upd');
        const msgBox = document.getElementById('ins-upd-msg');
        uBtn.disabled = true;
        uBtn.textContent = '⏳ 正在更新…';
        msgBox.textContent = '正在从 GitHub 同步最新代码到本地插件目录…';
        try {
          const upd = await sendMsg({ type: 'RUN_NATIVE_UPDATE', targetSha: res.latestCommit?.sha || '' });
          msgBox.style.color = 'var(--green)';
          msgBox.textContent = `✅ 更新成功（v${upd.previousVersion || res.currentVersion} → v${upd.newVersion || res.remoteVersion}），正在自动重载插件…`;
          showToast('更新成功，正在重载插件…');
        } catch (err) {
          msgBox.style.color = 'var(--red)';
          msgBox.textContent = `❌ ${err.message}`;
          uBtn.disabled = false;
          uBtn.textContent = '⚡ 一键更新并重载';
        }
      });
      document.getElementById('btn-ins-copy-pull')?.addEventListener('click', async () => {
        await navigator.clipboard.writeText(res.gitPullCommand);
        showToast(`已复制: ${res.gitPullCommand}`);
      });
      document.getElementById('btn-ins-mark-seen')?.addEventListener('click', async () => {
        await sendMsg({ type: 'MARK_UPDATE_SEEN', sha: res.latestCommit.sha });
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
    renderConversationView();
  });
  document.getElementById('chk-thinking').addEventListener('change', (e) => {
    state.showThinking = e.target.checked;
    renderConversationView();
  });
  document.getElementById('chk-expand-tools').addEventListener('change', (e) => {
    state.expandAllTools = e.target.checked;
    renderConversationView();
  });
  document.getElementById('chk-only-issues').addEventListener('change', (e) => {
    state.onlyIssues = e.target.checked;
    renderConversationView();
  });

  // Inspector & Lightbox close
  document.getElementById('btn-close-inspector').addEventListener('click', () => {
    document.getElementById('inspector-backdrop').hidden = true;
  });
  document.getElementById('inspector-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'inspector-backdrop') e.target.hidden = true;
  });
  document.getElementById('btn-copy-inspector').addEventListener('click', async () => {
    await navigator.clipboard.writeText(state.inspectorText || '');
    showToast('已复制');
  });

  document.getElementById('btn-close-lightbox').addEventListener('click', () => {
    document.getElementById('lightbox').hidden = true;
  });
  document.getElementById('btn-lightbox-prev')?.addEventListener('click', (e) => {
    e.stopPropagation();
    stepLightbox(-1);
  });
  document.getElementById('btn-lightbox-next')?.addEventListener('click', (e) => {
    e.stopPropagation();
    stepLightbox(1);
  });
  document.getElementById('btn-lightbox-scope')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLightboxScope();
  });
  document.getElementById('lightbox').addEventListener('click', (e) => {
    if (e.target.id === 'lightbox') e.target.hidden = true;
  });

  document.addEventListener('keydown', (e) => {
    const lb = document.getElementById('lightbox');
    if (lb && !lb.hidden) {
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
    if (e.key === 'Escape') {
      const ins = document.getElementById('inspector-backdrop');
      if (lb && !lb.hidden) {
        lb.hidden = true;
      } else if (!ins.hidden) {
        ins.hidden = true;
      } else if (state.mode === 'drawer' && window.parent !== window) {
        window.parent.postMessage({ type: 'ZLF_CLOSE_DRAWER' }, '*');
      }
    }
  });
}

async function init() {
  bindGlobalUiEvents();

  const params = new URLSearchParams(location.search);
  state.mode = params.get('mode') || 'tab';
  if (state.mode === 'sidepanel') {
    document.body.classList.add('narrow-mode');
  }

  try {
    const [cfg, pricing] = await Promise.all([
      sendMsg({ type: 'GET_CONFIG' }),
      sendMsg({ type: 'GET_PRICING' }).catch(() => null),
    ]);
    state.chatSites = Array.isArray(cfg?.chatSites) ? cfg.chatSites : [];
    state.mediaMetaConfig = cfg?.mediaMeta || null;
    state.pricing = pricing;
    if (cfg?.preferences) {
      state.jumpMode = cfg.preferences.defaultLangfuseJump || 'peek';
      state.autoRefreshIntervalSec = cfg.preferences.autoRefreshIntervalSec || 5;
      const savedMode = (() => { try { return localStorage.getItem(COST_MODE_STORAGE_KEY); } catch { return null; } })();
      state.costDisplayMode = savedMode || cfg.preferences.costDisplayMode || 'points';
      const savedTheme = (() => { try { return localStorage.getItem(THEME_STORAGE_KEY); } catch { return null; } })();
      const theme = savedTheme || cfg.preferences.theme || 'light';
      document.body.dataset.theme = theme;
      document.getElementById('btn-theme').textContent = theme === 'dark' ? '☀' : '🌙';
    }
  } catch {
    // ignore
  }

  // Listen for live target updates when running in Chrome Side Panel
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'SIDEPANEL_LOAD_TARGET' && msg.payload) {
      state.loadedTraces.clear();
      state.selectedTraceId = '';
      state.selectedTurnId = '';
      state.combineTurnMode = false;
      state.combineSessionMode = false;
      state.compareUserTouched = false;
      loadTarget(msg.payload);
    }
  });

  // Live-update displayed costs / mediaMeta whenever local config changes in Options
  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes.lf_agent_trace_ext_pricing_v1) {
        state.pricing = changes.lf_agent_trace_ext_pricing_v1.newValue || null;
        renderHeaderAndMetrics();
        renderActiveView();
      }
      if (areaName === 'local' && changes.lf_agent_trace_ext_config_v1) {
        const nextCfg = changes.lf_agent_trace_ext_config_v1.newValue || null;
        state.mediaMetaConfig = nextCfg?.mediaMeta || null;
        state.mediaMetaMap = {};
        renderActiveView();
        void resolveMediaMetaForActive();
      }
    });
  }

  let target = {
    baseUrl: params.get('baseUrl') || '',
    projectId: params.get('projectId') || '',
    sessionId: params.get('sessionId') || '',
    traceId: params.get('traceId') || '',
    turnId: params.get('turnId') || '',
    observationId: params.get('observationId') || '',
  };

  if (!target.sessionId && !target.traceId && state.mode === 'sidepanel' && chrome.storage?.session) {
    const saved = await chrome.storage.session.get('lf_ext_sidepanel_target');
    if (saved?.lf_ext_sidepanel_target) {
      target = { ...target, ...saved.lf_ext_sidepanel_target };
    }
  }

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
