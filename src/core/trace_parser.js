/**
 * Core parser converting Langfuse v4 / OTEL observations into a structured
 * Agent Conversation model across Python (LangGraph / DeepAgents) and
 * Node.js/TypeScript (@langchain/langgraph / @langfuse/otel) runtimes.
 */

import {
  safeJsonParse,
  unwrapLangChainObject,
  parseAndUnwrap,
  parsePythonDictFallback,
  extractMediaTokens,
  extractArtifactImages,
  extractTextFromContent,
  shortenWorkspacePath,
  pathBasename,
  compileExtraNoisePatterns,
  isModelWrapperObservation,
  isToolsWrapperObservation,
  isNoiseObservation,
  normalizeMetadata,
  findMetaBySuffix,
  extractTurnIdFromMetadata,
  extractProviderFromMetadata,
  parseTurnNumFromTurnId,
  extractTraceMetaSummary,
  formatBytes,
} from './normalizer.js';

import {
  parseOpeningMessage,
  enrichToolWithPlugins,
  splitMcpToolName,
  VERIFIER_DIM_NAMES,
  VERIFIER_CLASS_LABELS,
  VERIFIER_PLUGIN_LABELS,
  VERIFIER_STAGE2_LABELS,
  parseVerifierResponseJson,
  extractVerifierVerdict,
} from './plugins/index.js';

export {
  safeJsonParse,
  unwrapLangChainObject,
  parsePythonDictFallback,
  extractMediaTokens,
  extractArtifactImages,
  extractTextFromContent,
  isNoiseObservation,
  extractTurnIdFromMetadata,
  extractProviderFromMetadata,
  parseTurnNumFromTurnId,
  parseOpeningMessage,
  shortenWorkspacePath,
  extractTraceMetaSummary,
  formatBytes,
  splitMcpToolName,
  VERIFIER_DIM_NAMES,
  VERIFIER_CLASS_LABELS,
  VERIFIER_PLUGIN_LABELS,
  VERIFIER_STAGE2_LABELS,
  parseVerifierResponseJson,
};

/**
 * Filter Langfuse GENERATION.input array to separate conversation messages from
 * trailing tool function schema definitions.
 */
export function splitGenerationInput(rawInput) {
  const parsed = parseAndUnwrap(rawInput);
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.messages)
      ? parsed.messages
      : [];

  const systemMessages = [];
  const conversationMessages = [];
  const toolSchemas = [];

  for (const rawItem of rawList) {
    const item = unwrapLangChainObject(rawItem);
    if (!item || typeof item !== 'object') continue;
    if (
      item.role === 'tool' &&
      item.content &&
      typeof item.content === 'object' &&
      !Array.isArray(item.content) &&
      item.content.type === 'function'
    ) {
      toolSchemas.push(item.content.function || item.content);
      continue;
    }
    if (item.role === 'system' || item.type === 'system') {
      systemMessages.push(item);
      continue;
    }
    conversationMessages.push(item);
  }

  return { systemMessages, conversationMessages, toolSchemas };
}

/**
 * Normalize GENERATION output across Gemini, Anthropic, DeepSeek, Qwen, Kimi,
 * OpenAI, and LangChain.js constructor formats.
 */
export function parseGenerationOutput(rawOutput) {
  const parsed = parseAndUnwrap(rawOutput);
  const thinking = [];
  const textParts = [];
  const toolCalls = [];
  const seenToolCallIds = new Set();

  if (!parsed) {
    return { thinking, text: '', toolCalls, raw: rawOutput };
  }

  if (typeof parsed === 'string') {
    return { thinking, text: parsed, toolCalls, raw: parsed };
  }

  const msg = unwrapLangChainObject(
    parsed.role || parsed.content !== undefined || parsed.tool_calls !== undefined
      ? parsed
      : parsed.message || parsed.choices?.[0]?.message || parsed,
  );

  const extraReasoning =
    msg?.additional_kwargs?.reasoning_content ||
    msg?.additional_kwargs?.reasoning ||
    msg?.reasoning_content ||
    msg?.reasoning;
  if (typeof extraReasoning === 'string' && extraReasoning.trim()) {
    thinking.push(extraReasoning.trim());
  }

  const content = msg?.content;
  if (typeof content === 'string') {
    if (content.trim()) textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === 'string') {
        if (block.trim()) textParts.push(block);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'thinking' || block.type === 'reasoning') {
        const t = block.thinking || block.reasoning || block.text || '';
        if (typeof t === 'string' && t.trim()) thinking.push(t.trim());
      } else if (block.type === 'text') {
        if (typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text);
        }
      } else if (block.type === 'tool_use') {
        const id = block.id || null;
        let args = block.input;
        if (
          (!args || (typeof args === 'object' && Object.keys(args).length === 0)) &&
          typeof block.partial_json === 'string' &&
          block.partial_json.trim()
        ) {
          args = safeJsonParse(block.partial_json);
        }
        if (id) seenToolCallIds.add(id);
        toolCalls.push({
          id,
          name: block.name || 'tool',
          args: args && typeof args === 'object' ? args : {},
        });
      }
    }
  }

  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const id = tc.id || null;
      const args = typeof tc.args === 'string' ? safeJsonParse(tc.args) : tc.args || {};
      if (id && seenToolCallIds.has(id)) {
        const existing = toolCalls.find((x) => x.id === id);
        if (existing && args && typeof args === 'object' && Object.keys(args).length > 0) {
          existing.args = args;
        }
        continue;
      }
      if (id) seenToolCallIds.add(id);
      toolCalls.push({
        id,
        name: tc.name || tc.function?.name || 'tool',
        args: args && typeof args === 'object' ? args : {},
      });
    }
  }

  return {
    thinking,
    text: textParts.join('\n\n').trim(),
    toolCalls,
    raw: parsed,
  };
}

/**
 * Parse a TOOL observation output (Python ToolMessage dict, LangChain.js constructor
 * envelope, or plain text) and enrich via the feature plugin registry.
 */
export function parseToolObservation(toolObs, parentChainObs, matchedCallArgs = null, options = {}) {
  const extraPrefixes = Array.isArray(options?.extraPrefixes) ? options.extraPrefixes : [];
  const name = String(toolObs.name || 'tool');
  const meta = normalizeMetadata(toolObs.metadata);

  // Unwrap LangChain.js ToolMessage envelopes first so we can read exact tool_call_id
  const unwrappedOut = parseAndUnwrap(toolObs.output);
  let toolCallId = meta.tool_call_id || null;
  let outputStatus = null;
  let outputText = '';

  if (unwrappedOut && typeof unwrappedOut === 'object') {
    if (!toolCallId && unwrappedOut.tool_call_id) toolCallId = unwrappedOut.tool_call_id;
    if (unwrappedOut.status) outputStatus = unwrappedOut.status;
    outputText = extractTextFromContent(unwrappedOut.content ?? unwrappedOut);
  } else if (typeof unwrappedOut === 'string') {
    outputText = unwrappedOut;
  }

  // Parse this observation's own authoritative `toolObs.input`
  let ownArgs = null;
  const parsedIn = parseAndUnwrap(toolObs.input);
  if (parsedIn && typeof parsedIn === 'object' && !Array.isArray(parsedIn) && Object.keys(parsedIn).length > 0) {
    ownArgs = parsedIn;
  } else if (typeof toolObs.input === 'string' && toolObs.input.trim()) {
    const py = parsePythonDictFallback(toolObs.input);
    if (py && Object.keys(py).length > 0) ownArgs = py;
  }

  // Arg precedence:
  // 1. Exact tool_call_id match from parent LLM tool_calls (`options.exactCallArgs`)
  // 2. This observation's own authoritative `toolObs.input` (critical for parallel same-name tools!)
  // 3. Fallback heuristic `matchedCallArgs` (only when own input is absent/unparseable)
  const exactCallArgs = options?.exactCallArgs && typeof options.exactCallArgs === 'object' && Object.keys(options.exactCallArgs).length > 0
    ? options.exactCallArgs
    : null;
  const fallbackCallArgs = matchedCallArgs && typeof matchedCallArgs === 'object' && Object.keys(matchedCallArgs).length > 0
    ? matchedCallArgs
    : null;
  const args = exactCallArgs || ownArgs || fallbackCallArgs || (typeof toolObs.input === 'string' && toolObs.input.trim() ? { raw: toolObs.input } : {});

  // Collect media from toolObs.output; only pull from parent CHAIN/SPAN:tools when the tool itself
  // had no media (e.g. Python VisualEvidence injecting image after binary preview error), avoiding
  // duplicate PNG+JPEG copies in JS SDK where SPAN:tools wraps a resized copy of the same image.
  const mediaFromTool = extractMediaTokens(toolObs.output);
  const artifactFromTool = extractArtifactImages(unwrappedOut, { toolCallId, toolName: name, extraPrefixes });
  let mediaFromChain = [];
  let artifactFromChain = [];
  if (parentChainObs && mediaFromTool.length === 0 && artifactFromTool.length === 0) {
    const chainParsed = parseAndUnwrap(parentChainObs.output);
    if (toolCallId && Array.isArray(chainParsed?.messages)) {
      const matchedMsgs = chainParsed.messages.filter((m) => m && m.tool_call_id === toolCallId);
      mediaFromChain = extractMediaTokens(matchedMsgs.length > 0 ? matchedMsgs : chainParsed.messages);
    } else {
      mediaFromChain = extractMediaTokens(parentChainObs.output);
    }
    artifactFromChain = extractArtifactImages(parentChainObs.output, { toolCallId, toolName: name, extraPrefixes });
  }

  const mediaMap = new Map();
  for (const m of [...mediaFromTool, ...mediaFromChain, ...artifactFromTool, ...artifactFromChain]) {
    if (!mediaMap.has(m.mediaId)) mediaMap.set(m.mediaId, m);
  }
  let media = Array.from(mediaMap.values());

  // Extract visual note if CHAIN/SPAN:tools wrapped image with descriptive text
  let visualNote = '';
  if (parentChainObs && mediaFromChain.length > 0) {
    const chainOut = parseAndUnwrap(parentChainObs.output);
    const msgs = Array.isArray(chainOut?.messages) ? chainOut.messages : [];
    for (const cm of msgs) {
      const t = extractTextFromContent(cm?.content);
      if (t) {
        visualNote = t;
        break;
      }
    }
  }

  // Determine status (including structured JSON soft business failures)
  let status = 'ok';
  let errorReason = '';
  const binaryPreviewErr = /Binary file exceeds maximum preview size/i.test(outputText);
  if (media.length > 0 && binaryPreviewErr) {
    status = 'visual_loaded';
  } else if (outputStatus === 'error' || toolObs.level === 'ERROR') {
    status = 'error';
    if (toolObs.statusMessage) errorReason = String(toolObs.statusMessage);
  }

  // Parse structured JSON lines inside outputText (common in execute stdout)
  const jsonLines = [];
  if (outputText) {
    for (const line of outputText.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('{') && t.endsWith('}')) {
        try {
          jsonLines.push(JSON.parse(t));
        } catch {
          // ignore non-json line
        }
      }
    }
  }
  const primaryJson = jsonLines.length > 0 ? jsonLines[jsonLines.length - 1] : null;
  const contentJson = primaryJson || safeJsonParse(unwrappedOut?.content ?? outputText);
  const softObj = contentJson && typeof contentJson === 'object' && !Array.isArray(contentJson)
    ? (contentJson.type === 'text' && typeof contentJson.text === 'string' ? safeJsonParse(contentJson.text) : contentJson)
    : null;

  if (softObj && typeof softObj === 'object' && !Array.isArray(softObj)) {
    const softStatus = String(softObj.status || '').toLowerCase();
    const isSoftFail =
      softObj.ok === false ||
      softObj.success === false ||
      Boolean(softObj.error_kind) ||
      softStatus === 'error' ||
      softStatus === 'failed' ||
      softStatus === 'query_error' ||
      softStatus === 'timeout';
    if (isSoftFail && status !== 'visual_loaded') {
      status = 'error';
      const rawReason = String(softObj.reason || softObj.error || softObj.message || softObj.error_kind || '').trim();
      const nestedErrMsg = rawReason.match(/['"]errorMsg['"]\s*:\s*['"]([^'"]+)['"]/i)?.[1];
      errorReason = nestedErrMsg || rawReason || errorReason;
    } else if (softStatus === 'running' && status === 'ok') {
      status = 'running';
    }
  }

  // Enrich via feature plugin registry (MCP, deliver v2, write_todos, generate_image, fill_draft, core FS/shell)
  const enriched = enrichToolWithPlugins({
    name,
    args,
    status,
    errorReason,
    media,
    primaryJson,
    unwrappedOut,
    outputText,
    extraPrefixes,
  });

  if (Array.isArray(enriched.extraMedia) && enriched.extraMedia.length > 0) {
    for (const em of enriched.extraMedia) {
      if (!mediaMap.has(em.mediaId)) mediaMap.set(em.mediaId, em);
    }
    media = Array.from(mediaMap.values());
  }

  return {
    id: toolObs.id,
    parentChainId: parentChainObs?.id || null,
    name,
    toolCallId,
    startTime: toolObs.startTime,
    endTime: toolObs.endTime,
    latency: Number(toolObs.latency || 0),
    status,
    errorReason: errorReason || '',
    pluginId: enriched.pluginId || 'generic',
    semanticKind: enriched.semanticKind || 'generic',
    summary: enriched.summary || name,
    badge: enriched.badge || null,
    mcpServer: enriched.mcpServer || null,
    mcpAction: enriched.mcpAction || null,
    args,
    detailPreview: enriched.detailPreview || null,
    codePreview: enriched.codePreview || null,
    deliverables: enriched.deliverables || null,
    structuredView: enriched.structuredView || null,
    outputText:
      status === 'visual_loaded'
        ? (visualNote || 'VisualEvidence 已自动加载该图片并注入模型视觉上下文（已忽略二进制文本预览限制）')
        : outputText,
    rawOutputText: outputText,
    jsonLines,
    primaryJson,
    media,
    pathHint: enriched.pathHint || args.file_path || args.path || primaryJson?.output || primaryJson?.out || null,
    subagentConversation: null,
  };
}

function buildTree(observations) {
  const byId = new Map();
  const childrenByParent = new Map();

  for (const obs of observations) {
    byId.set(obs.id, obs);
    const pid = obs.parentObservationId || '__root__';
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid).push(obs);
  }

  for (const list of childrenByParent.values()) {
    list.sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
  }

  const explicitRoot =
    observations.find((o) => o.isRootObservation) ||
    observations.find((o) => !o.parentObservationId) ||
    null;

  // Detect orphan forest (e.g. live running trace or crashed/aborted trace whose root span was not exported yet)
  const orphans = observations.filter((o) => !o.parentObservationId || !byId.has(o.parentObservationId));

  let rootObs = explicitRoot;
  if (!rootObs || (orphans.length > 1 && (childrenByParent.get(rootObs.id)?.length || 0) === 0)) {
    // Pick the missing parent ID shared by the most orphans (or synthesize a stable virtual root)
    const missingCounts = new Map();
    for (const o of orphans) {
      if (o.parentObservationId && !byId.has(o.parentObservationId)) {
        missingCounts.set(o.parentObservationId, (missingCounts.get(o.parentObservationId) || 0) + 1);
      }
    }
    let syntheticId = '__synthetic_root__';
    let bestCnt = 0;
    for (const [pid, cnt] of missingCounts.entries()) {
      if (cnt > bestCnt) {
        bestCnt = cnt;
        syntheticId = pid;
      }
    }

    const sortedAll = [...observations].sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
    const first = sortedAll[0];
    const startMs = first?.startTime ? Date.parse(first.startTime) : NaN;
    let maxEndMs = startMs;
    for (const o of observations) {
      const t = Date.parse(o.endTime || o.startTime || '');
      if (Number.isFinite(t) && (!Number.isFinite(maxEndMs) || t > maxEndMs)) maxEndMs = t;
    }
    const elapsedSec =
      Number.isFinite(startMs) && Number.isFinite(maxEndMs) && maxEndMs > startMs
        ? (maxEndMs - startMs) / 1000
        : 0;

    // Recover metadata/session/user from whichever observation carries them
    const metaCarrier =
      observations.find((o) => extractTurnIdFromMetadata(o.metadata)) ||
      observations.find((o) => o.sessionId) ||
      first;

    // Recover opening user message from the earliest GENERATION input if root input is absent
    let recoveredInput = null;
    const firstGen = sortedAll.find((o) => o.type === 'GENERATION' && o.input);
    if (firstGen) {
      const { conversationMessages } = splitGenerationInput(firstGen.input);
      const firstUser = conversationMessages.find((m) => m && (m.role === 'user' || m.type === 'human'));
      if (firstUser) {
        recoveredInput = { messages: [firstUser] };
      }
    }

    rootObs = {
      id: syntheticId,
      parentObservationId: null,
      isRootObservation: true,
      isSyntheticRoot: true,
      traceId: first?.traceId || '',
      projectId: first?.projectId || '',
      sessionId: metaCarrier?.sessionId || '',
      userId: metaCarrier?.userId || '',
      type: 'SPAN',
      name: 'LangGraph',
      startTime: first?.startTime || null,
      endTime: sortedAll[sortedAll.length - 1]?.endTime || sortedAll[sortedAll.length - 1]?.startTime || null,
      latency: elapsedSec,
      metadata: metaCarrier?.metadata || {},
      tags: metaCarrier?.tags || [],
      input: recoveredInput,
      output: null,
      orphanCount: orphans.length,
    };

    const sortedOrphans = [...orphans].sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
    byId.set(rootObs.id, rootObs);
    childrenByParent.set(rootObs.id, sortedOrphans);
  }

  return { byId, childrenByParent, rootObs };
}

function extractUsage(obs) {
  const u = obs?.usageDetails || {};
  const input = Number(u.input ?? obs?.inputUsage ?? 0);
  const output = Number(u.output ?? obs?.outputUsage ?? 0);
  const cacheRead = Number(u.input_cache_read ?? u.cache_read_input_tokens ?? u.cached_tokens ?? 0);
  const cacheWrite = Number(u.input_cache_creation ?? u.cache_creation_input_tokens ?? u.input_cache_write ?? 0);
  const reasoning = Number(u.output_reasoning ?? u.reasoning_tokens ?? 0);
  const total = Number(u.total ?? obs?.totalUsage ?? input + output + cacheRead + cacheWrite + reasoning);
  const langfuseCost = Number(obs?.calculatedTotalCost ?? obs?.totalCost ?? obs?.costDetails?.total ?? 0) || 0;
  return { input, output, cacheRead, cacheWrite, reasoning, total, langfuseCost };
}

function normalizeMediaMatchPath(p, extraPrefixes = []) {
  if (!p) return '';
  let s = String(p).trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  if (/^https?:\/\//i.test(s)) {
    try { s = new URL(s).pathname; } catch {}
  }
  s = shortenWorkspacePath(s, extraPrefixes);
  return s.replace(/^\.\/+/, '').replace(/^\/+/, '').toLowerCase();
}

/**
 * Match a user-uploaded / attached image reference (`{ path, name, url, mediaId }`)
 * against resolved media entries collected across a trace or session.
 */
export function findMatchingMediaForRef(ref, mediaList, extraPrefixes = []) {
  if (!ref || !Array.isArray(mediaList) || mediaList.length === 0) return null;
  if (ref.mediaId) {
    const direct = mediaList.find((m) => m && m.mediaId === ref.mediaId);
    if (direct) return direct;
  }
  if (ref.url && /^https?:\/\//i.test(ref.url)) {
    const byUrl = mediaList.find((m) => m && (m.url === ref.url || m.mediaId === `url:${ref.url}`));
    if (byUrl) return byUrl;
  }

  const refPath = normalizeMediaMatchPath(ref.path || '', extraPrefixes);
  const refBase = String(pathBasename(ref.path || ref.name || '') || '').trim().toLowerCase();
  const hasImgExt = /\.(png|jpe?g|webp|gif|bmp|avif|jfif)$/i.test(refBase);

  // Exclude anonymous `Step N 视觉输入` tokens that have no path/name/url metadata
  const candidates = mediaList.filter((m) => m && (m.pathHint || m.path || m.name || m.url));
  if (candidates.length === 0) return null;

  // 1. Exact normalized path match
  if (refPath) {
    const exact = candidates.find((m) => {
      const mp = normalizeMediaMatchPath(m.pathHint || m.path || '', extraPrefixes);
      return mp && mp === refPath;
    });
    if (exact) return exact;

    // 2. Suffix path match (e.g. `uploads/foo.jpg` vs `/abs/workspace/uploads/foo.jpg`)
    const suffix = candidates.find((m) => {
      const mp = normalizeMediaMatchPath(m.pathHint || m.path || '', extraPrefixes);
      return mp && (mp.endsWith(`/${refPath}`) || refPath.endsWith(`/${mp}`));
    });
    if (suffix) return suffix;
  }

  // 3. Exact basename match (requires explicit image extension to avoid false positives)
  if (refBase && hasImgExt) {
    const matches = candidates.filter((m) => {
      const mb1 = String(pathBasename(m.pathHint || m.path || '') || '').trim().toLowerCase();
      const mb2 = String(pathBasename(m.name || '') || '').trim().toLowerCase();
      return (mb1 && mb1 === refBase) || (mb2 && mb2 === refBase);
    });
    if (matches.length > 0) {
      const inUploads = matches.find((m) => /(?:^|\/)uploads\//i.test(String(m.pathHint || m.path || '').replace(/\\/g, '/')));
      return inUploads || matches[0];
    }
  }

  return null;
}

/**
 * Backfill `opening.media` and attach `mediaId` / `url` onto `opening.uploadedImages` &
 * image `opening.attachedFiles` when the root span only recorded local workspace paths
 * while a downstream `read_file` / `read_image` / artifact tool captured the actual image.
 */
function linkOpeningInputMedia(opening, allMedia, extraPrefixes = []) {
  if (!opening || !Array.isArray(allMedia)) return;
  if (!Array.isArray(opening.media)) opening.media = [];
  const seenOpeningIds = new Set(opening.media.map((m) => m.mediaId));

  const refs = [];
  for (const im of opening.uploadedImages || []) {
    refs.push({ obj: im, label: `[输入原图] 图${im.index}: ${im.name}` });
  }
  for (const f of opening.attachedFiles || []) {
    if (f?.isImage) {
      refs.push({ obj: f, label: `[输入原图] ${f.name}` });
    }
  }

  const promotedInputIds = new Set();
  for (const { obj, label } of refs) {
    if (obj.url && /^https?:\/\//i.test(obj.url)) {
      const urlId = `url:${obj.url}`;
      if (!obj.mediaId) obj.mediaId = urlId;
      if (seenOpeningIds.has(urlId)) {
        promotedInputIds.add(urlId);
        continue;
      }
    }
    const matched = findMatchingMediaForRef(obj, allMedia, extraPrefixes);
    if (!matched) continue;

    obj.mediaId = matched.mediaId;
    if (matched.url && !obj.url) obj.url = matched.url;
    if (matched.mime && !obj.mime) obj.mime = matched.mime;

    if (!seenOpeningIds.has(matched.mediaId)) {
      seenOpeningIds.add(matched.mediaId);
      opening.media.push({
        ...matched,
        stepIndex: 0,
        tag: '输入原图',
        tagKind: 'input',
        label,
        pathHint: obj.path || matched.pathHint || null,
      });
    }

    if (!matched.tag || matched.tag === '视觉看图' || matched.tag === '产物图片') {
      matched.tag = '输入原图';
      matched.tagKind = 'input';
    }
    if (!matched.label || !matched.label.startsWith('[')) {
      matched.label = label;
    }
    promotedInputIds.add(matched.mediaId);
  }

  // Keep linked user-input images at the front of allMedia so 双图对比 picks 输入原图 on the left
  if (promotedInputIds.size > 0) {
    const front = [];
    const rest = [];
    for (const m of allMedia) {
      if (promotedInputIds.has(m.mediaId)) front.push(m);
      else rest.push(m);
    }
    allMedia.length = 0;
    allMedia.push(...front, ...rest);
  }
}

/**
 * Recursively convert a subtree rooted at `scopeRoot` into a structured Agent Conversation.
 * Handles top-level traces AND nested subagent (`task`) subgraphs across Python & JS SDKs.
 */
function buildConversationForScope(scopeRoot, tree, globalSeenMedia, depth = 0, ctx = {}) {
  const { childrenByParent } = tree;
  const directChildren = childrenByParent.get(scopeRoot.id) || [];
  const extraPrefixes = ctx.extraPrefixes || [];
  const extraNoiseRegexes = ctx.extraNoiseRegexes || [];
  const traceMeta = ctx.traceMeta || extractTraceMetaSummary(scopeRoot);

  const steps = [];
  const allMedia = [];
  let systemPrompt = '';
  let toolSchemaNames = [];
  let currentStep = null;
  let prevMsgCount = 0;
  let noiseCount = 0;
  let signalCount = 0;
  let errorCount = 0;
  let llmLatency = 0;
  let toolLatency = 0;
  let executeLatency = 0;
  const tokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };

  const opening = parseOpeningMessage(scopeRoot.input, { extraPrefixes });
  for (const m of opening.media) {
    if (!globalSeenMedia.has(m.mediaId)) {
      globalSeenMedia.add(m.mediaId);
      allMedia.push({
        ...m,
        stepIndex: 0,
        tag: m.tag || '输入原图',
        tagKind: m.tagKind || 'input',
        label: m.label || '用户输入图片',
        pathHint: m.path || null,
      });
    }
  }

  function handleGeneration(genObs, wrapperChain) {
    signalCount++;
    const lat = Number(genObs.latency || wrapperChain?.latency || 0);
    llmLatency += lat;

    const usage = extractUsage(genObs);
    tokenTotals.input += usage.input;
    tokenTotals.output += usage.output;
    tokenTotals.cacheRead += usage.cacheRead;
    tokenTotals.cacheWrite += usage.cacheWrite;
    tokenTotals.reasoning += usage.reasoning;
    tokenTotals.total += usage.total;

    const { systemMessages, conversationMessages, toolSchemas } = splitGenerationInput(genObs.input);
    if (!systemPrompt && systemMessages.length > 0) {
      systemPrompt = systemMessages.map((m) => extractTextFromContent(m.content)).join('\n\n');
    }
    if (toolSchemaNames.length === 0 && toolSchemas.length > 0) {
      toolSchemaNames = toolSchemas.map((t) => t.name).filter(Boolean);
    }

    const newMessages =
      conversationMessages.length >= prevMsgCount
        ? conversationMessages.slice(prevMsgCount)
        : conversationMessages.slice(-2);
    prevMsgCount = conversationMessages.length;

    const newMedia = [];
    // If the root span stripped binary images but Step 1's current user message carries them inline, attach to opening.media
    if (steps.length === 0 && opening.media.length === 0 && conversationMessages.length > 0) {
      let lastUserMsg = null;
      for (let i = conversationMessages.length - 1; i >= 0; i--) {
        const cm = conversationMessages[i];
        if (cm && (cm.role === 'user' || cm.type === 'human')) {
          lastUserMsg = cm;
          break;
        }
      }
      if (lastUserMsg) {
        const inlineUserToks = extractMediaTokens(lastUserMsg);
        for (const m of inlineUserToks) {
          if (!globalSeenMedia.has(m.mediaId)) {
            globalSeenMedia.add(m.mediaId);
            const item = {
              ...m,
              stepIndex: 0,
              tag: '输入原图',
              tagKind: 'input',
              label: '[输入原图] 用户输入图片',
              pathHint: null,
            };
            opening.media.push(item);
            allMedia.push(item);
          }
        }
      }
    }
    for (const m of extractMediaTokens(newMessages)) {
      if (!globalSeenMedia.has(m.mediaId)) {
        globalSeenMedia.add(m.mediaId);
        const item = {
          ...m,
          stepIndex: steps.length + 1,
          label: `Step ${steps.length + 1} 视觉输入`,
          pathHint: null,
        };
        newMedia.push(item);
        allMedia.push(item);
      }
    }

    const out = parseGenerationOutput(genObs.output);
    const callArgsById = new Map();
    for (const tc of out.toolCalls) {
      if (tc.id) callArgsById.set(tc.id, tc.args);
    }

    const genMeta = normalizeMetadata(genObs.metadata);
    const stepProvider = extractProviderFromMetadata(genMeta) || traceMeta.providerHint || '';
    const langfuseCostCurrency = String(genMeta.currency || traceMeta.currencyHint || '').trim().toUpperCase();

    const step = {
      stepIndex: steps.length + 1,
      generation: {
        id: genObs.id,
        wrapperId: wrapperChain?.id || null,
        name: genObs.name || 'LLM',
        model: genObs.model || genObs.providedModelName || genMeta.ls_model_name || '',
        provider: stepProvider,
        startTime: genObs.startTime,
        endTime: genObs.endTime,
        latency: lat,
        ttft: genObs.timeToFirstToken ?? null,
        usage,
        langfuseCost: usage.langfuseCost || 0,
        langfuseCostCurrency,
        langfuseCostDetails: genObs.costDetails || null,
        thinking: out.thinking,
        text: out.text,
        toolCalls: out.toolCalls,
        totalInputMessages: conversationMessages.length,
        newMedia,
        level: genObs.level,
        statusMessage: genObs.statusMessage || '',
      },
      _callArgsById: callArgsById,
      tools: [],
    };

    if (genObs.level === 'ERROR') errorCount++;
    steps.push(step);
    currentStep = step;
  }

  function handleTool(toolObs, parentChain) {
    signalCount++;
    const toolMeta = normalizeMetadata(toolObs.metadata);
    let exactCallId = toolMeta.tool_call_id || null;
    if (!exactCallId && toolObs.output) {
      const unwrappedForId = parseAndUnwrap(toolObs.output);
      if (unwrappedForId && typeof unwrappedForId === 'object' && unwrappedForId.tool_call_id) {
        exactCallId = unwrappedForId.tool_call_id;
      }
    }
    const exactCallArgs = (exactCallId && currentStep?._callArgsById?.get(exactCallId)) || null;
    const fallbackArgs = !exactCallArgs
      ? currentStep?.generation?.toolCalls?.find(
          (tc) =>
            tc.name === toolObs.name &&
            !currentStep.tools.some((done) => done.toolCallId && done.toolCallId === tc.id),
        )?.args || null
      : null;

    const tool = parseToolObservation(toolObs, parentChain, fallbackArgs, { extraPrefixes, exactCallArgs });
    toolLatency += tool.latency;
    if (tool.name === 'execute' || tool.semanticKind === 'image_gen' || tool.semanticKind === 'mcp') {
      executeLatency += tool.latency;
    }
    if (tool.status === 'error') errorCount++;

    for (const m of tool.media) {
      if (!globalSeenMedia.has(m.mediaId)) {
        globalSeenMedia.add(m.mediaId);
        allMedia.push({
          ...m,
          stepIndex: currentStep ? currentStep.stepIndex : 0,
          label: m.label || (tool.pathHint ? shortenWorkspacePath(tool.pathHint, extraPrefixes) : tool.summary),
          pathHint: m.path || tool.pathHint,
        });
      }
    }

    const toolChildren = childrenByParent.get(toolObs.id) || [];
    if (toolChildren.length > 0 && depth < 4) {
      // Pick the child CHAIN/SPAN/AGENT with the most descendants (handles `CHAIN:general-purpose`,
      // `SPAN:general-purpose`, `CHAIN:LangGraph`, or custom subagent names cleanly!)
      let subRoot = null;
      let bestScore = -1;
      for (const c of toolChildren) {
        if (c.type !== 'CHAIN' && c.type !== 'SPAN' && c.type !== 'AGENT') continue;
        const directCnt = (childrenByParent.get(c.id) || []).length;
        if (directCnt > bestScore) {
          bestScore = directCnt;
          subRoot = c;
        }
      }
      if (!subRoot || bestScore <= 0) subRoot = toolObs;
      const subConv = buildConversationForScope(subRoot, tree, globalSeenMedia, depth + 1, ctx);
      if (subConv.steps.length > 0) {
        tool.subagentConversation = subConv;
        for (const sm of subConv.allMedia) {
          if (!allMedia.some((x) => x.mediaId === sm.mediaId)) {
            allMedia.push(sm);
          }
        }
      }
    }

    if (!currentStep) {
      currentStep = {
        stepIndex: steps.length + 1,
        generation: null,
        _callArgsById: new Map(),
        tools: [],
      };
      steps.push(currentStep);
    }
    currentStep.tools.push(tool);
  }

  // Standalone single-LLM trace whose root observation IS a GENERATION itself
  if (scopeRoot.type === 'GENERATION') {
    handleGeneration(scopeRoot, null);
  }

  // Walk direct children of scopeRoot (both Python CHAIN and JS SPAN structures)
  for (const child of directChildren) {
    if (child.type === 'GENERATION') {
      handleGeneration(child, null);
      continue;
    }
    if (child.type === 'TOOL') {
      handleTool(child, null);
      continue;
    }

    // Wrapper CHAIN:model or SPAN:model_request -> contains GENERATION
    if (isModelWrapperObservation(child)) {
      noiseCount++;
      const grandChildren = childrenByParent.get(child.id) || [];
      const gens = grandChildren.filter((g) => g.type === 'GENERATION');
      if (gens.length > 0) {
        for (const g of gens) handleGeneration(g, child);
      } else {
        const stack = [...grandChildren];
        while (stack.length > 0) {
          const cur = stack.shift();
          if (cur.type === 'GENERATION') {
            handleGeneration(cur, child);
          } else {
            noiseCount++;
            stack.push(...(childrenByParent.get(cur.id) || []));
          }
        }
      }
      continue;
    }

    // Wrapper CHAIN:tools or SPAN:tools -> contains TOOL(s) + VisualEvidence images
    if (isToolsWrapperObservation(child)) {
      noiseCount++;
      const grandChildren = childrenByParent.get(child.id) || [];
      const tools = grandChildren.filter((g) => g.type === 'TOOL');
      if (tools.length > 0) {
        for (const t of tools) handleTool(t, child);
      } else {
        const extraMedia = [
          ...extractMediaTokens(child.output),
          ...extractArtifactImages(child.output, { extraPrefixes }),
        ];
        for (const m of extraMedia) {
          if (!globalSeenMedia.has(m.mediaId)) {
            globalSeenMedia.add(m.mediaId);
            allMedia.push({
              ...m,
              stepIndex: currentStep ? currentStep.stepIndex : 0,
              label: m.label || '工具输出图片',
              pathHint: m.path || null,
            });
          }
        }
      }
      continue;
    }

    // Known middleware noise
    if (isNoiseObservation(child, extraNoiseRegexes)) {
      noiseCount++;
      continue;
    }

    // Any other nested chain/span/agent: recursively pull GENERATION/TOOL in chronological order
    const subNodes = [];
    const stack = [child];
    while (stack.length > 0) {
      const cur = stack.shift();
      if (cur.type === 'GENERATION' || cur.type === 'TOOL') {
        subNodes.push({ obs: cur, parent: tree.byId.get(cur.parentObservationId) || null });
      } else {
        noiseCount++;
        const ch = childrenByParent.get(cur.id) || [];
        stack.push(...ch);
      }
    }
    subNodes.sort((a, b) => String(a.obs.startTime || '').localeCompare(String(b.obs.startTime || '')));
    for (const item of subNodes) {
      if (item.obs.type === 'GENERATION') handleGeneration(item.obs, item.parent);
      else handleTool(item.obs, item.parent);
    }
  }

  for (const s of steps) delete s._callArgsById;
  linkOpeningInputMedia(opening, allMedia, extraPrefixes);

  // Detect trace-level / root / wrapper errors (e.g. user_stopped, upstream crash before Step 1)
  let traceError = null;
  if (scopeRoot.level === 'ERROR' || scopeRoot.statusMessage) {
    traceError = {
      level: scopeRoot.level || 'ERROR',
      statusMessage: String(scopeRoot.statusMessage || 'Trace 执行异常终止'),
      obsId: scopeRoot.id,
      obsName: scopeRoot.name || 'LangGraph',
      obsType: scopeRoot.type || 'SPAN',
    };
  } else {
    const stackErr = [...directChildren];
    while (stackErr.length > 0 && !traceError) {
      const cur = stackErr.shift();
      if (!cur) continue;
      if (cur.type !== 'GENERATION' && cur.type !== 'TOOL' && cur.level === 'ERROR') {
        traceError = {
          level: 'ERROR',
          statusMessage: String(cur.statusMessage || `${cur.name || cur.type} 执行报错`),
          obsId: cur.id,
          obsName: cur.name || cur.type,
          obsType: cur.type || 'SPAN',
        };
        break;
      }
      if (cur.type !== 'TOOL') {
        stackErr.push(...(childrenByParent.get(cur.id) || []));
      }
    }
  }
  if (traceError && errorCount === 0) {
    errorCount = 1;
  }

  // Determine final answer text
  let finalAnswer = '';
  const lastStep = steps[steps.length - 1];
  if (lastStep?.generation?.text && lastStep.tools.length === 0) {
    finalAnswer = lastStep.generation.text;
  } else if (scopeRoot.output) {
    const parsedOut = parseAndUnwrap(scopeRoot.output);
    const msgs = Array.isArray(parsedOut?.messages) ? parsedOut.messages : null;
    if (msgs && msgs.length > 0) {
      finalAnswer = extractTextFromContent(msgs[msgs.length - 1]?.content);
    } else {
      finalAnswer = extractTextFromContent(parsedOut);
    }
  }

  const verdict = opening.role === 'verifier' ? extractVerifierVerdict(steps, finalAnswer) : null;
  const totalLatency = Number(scopeRoot.latency || 0) || llmLatency + toolLatency;
  const overheadLatency = Math.max(0, totalLatency - llmLatency - toolLatency);
  const promptWithCache = tokenTotals.input + tokenTotals.cacheRead;
  const cacheHitRate = promptWithCache > 0 ? tokenTotals.cacheRead / promptWithCache : 0;

  const rootMeta = normalizeMetadata(scopeRoot.metadata);
  const turnId = extractTurnIdFromMetadata(rootMeta);

  return {
    rootObsId: scopeRoot.id,
    isSyntheticRoot: Boolean(scopeRoot.isSyntheticRoot),
    orphanCount: Number(scopeRoot.orphanCount || 0),
    traceId: scopeRoot.traceId,
    sessionId: scopeRoot.sessionId || rootMeta.thread_id || '',
    userId: scopeRoot.userId || '',
    turnId,
    turnNum: parseTurnNumFromTurnId(turnId),
    startTime: scopeRoot.startTime,
    endTime: scopeRoot.endTime,
    name: scopeRoot.name || 'LangGraph',
    traceMeta,
    opening,
    systemPrompt,
    toolSchemaNames,
    steps,
    finalAnswer,
    verdict,
    traceError,
    allMedia,
    metrics: {
      totalLatency,
      llmLatency,
      toolLatency,
      executeLatency,
      otherToolLatency: Math.max(0, toolLatency - executeLatency),
      overheadLatency,
      tokens: { ...tokenTotals, cacheHitRate },
      generationCount: steps.filter((s) => s.generation).length,
      toolCount: steps.reduce((acc, s) => acc + s.tools.length, 0),
      noiseCount,
      signalCount,
      errorCount,
    },
  };
}

/**
 * Main entry: convert raw Langfuse v4 observations array of a single trace
 * into a rich Agent Conversation + Raw Observation Tree.
 */
export function parseTraceToConversation(observations, options = {}) {
  if (!Array.isArray(observations) || observations.length === 0) {
    return null;
  }
  const tree = buildTree(observations);
  if (!tree.rootObs) return null;

  const hints = options?.hints && typeof options.hints === 'object' ? options.hints : {};
  const extraPrefixes = Array.isArray(hints.workspacePrefixes) ? hints.workspacePrefixes : [];
  const extraNoiseRegexes = compileExtraNoisePatterns(hints.extraNoisePatterns);
  const traceMeta = extractTraceMetaSummary(tree.rootObs);

  const globalSeenMedia = new Set();
  const conv = buildConversationForScope(tree.rootObs, tree, globalSeenMedia, 0, {
    extraPrefixes,
    extraNoiseRegexes,
    traceMeta,
  });

  function buildRawNode(obs) {
    const children = (tree.childrenByParent.get(obs.id) || []).map(buildRawNode);
    const meta = normalizeMetadata(obs.metadata);
    return {
      id: obs.id,
      parentObservationId: obs.parentObservationId || null,
      type: obs.type || 'SPAN',
      name: obs.name || '',
      model: obs.model || obs.providedModelName || '',
      startTime: obs.startTime,
      endTime: obs.endTime,
      latency: Number(obs.latency || 0),
      level: obs.level || 'DEFAULT',
      isNoise: isNoiseObservation(obs, extraNoiseRegexes),
      omittedMessages: Number(meta.omittedMessages || findMetaBySuffix(meta, /omitted_?messages$/i) || 0) || 0,
      usage: extractUsage(obs),
      children,
    };
  }

  return {
    ...conv,
    totalObservationCount: observations.length,
    rawTree: buildRawNode(tree.rootObs),
    observationsById: Object.fromEntries(observations.map((o) => [o.id, o])),
  };
}

/**
 * Summarize a root trace observation (from fetchSessionRootTraces) and group by turn.
 */
export function summarizeRootTrace(rootObs) {
  const meta = normalizeMetadata(rootObs?.metadata);
  const turnId = extractTurnIdFromMetadata(meta);
  const turnNum = parseTurnNumFromTurnId(turnId);
  const opening = rootObs?.input ? parseOpeningMessage(rootObs.input) : null;

  return {
    traceId: rootObs.traceId,
    rootObsId: rootObs.id,
    projectId: rootObs.projectId,
    sessionId: rootObs.sessionId || meta.thread_id || '',
    userId: rootObs.userId || '',
    turnId,
    turnNum,
    name: rootObs.name || 'LangGraph',
    startTime: rootObs.startTime,
    endTime: rootObs.endTime,
    latency: Number(rootObs.latency || 0),
    role: opening?.role || 'main',
    roleLabel: opening?.roleLabel || 'Agent Trace',
    preview: opening?.displayText ? opening.displayText.slice(0, 100) : '',
    scene: opening?.scene || null,
    verifierFeedback: opening?.verifierFeedback || null,
  };
}

export function groupSessionTracesByTurn(rootObservations) {
  const summaries = (rootObservations || []).map(summarizeRootTrace);
  summaries.sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));

  const byTurn = new Map();
  let unknownCounter = 0;

  for (const s of summaries) {
    const key = s.turnId || (s.turnNum != null ? `#${s.turnNum}` : `trace-${++unknownCounter}`);
    if (!byTurn.has(key)) {
      byTurn.set(key, {
        turnId: s.turnId || key,
        turnNum: s.turnNum,
        startTime: s.startTime,
        totalLatency: 0,
        traces: [],
      });
    }
    const group = byTurn.get(key);
    group.traces.push(s);
    group.totalLatency += s.latency;
  }

  const turns = Array.from(byTurn.values());
  turns.sort((a, b) => {
    if (a.turnNum != null && b.turnNum != null) return a.turnNum - b.turnNum;
    return String(a.startTime || '').localeCompare(String(b.startTime || ''));
  });

  for (const turn of turns) {
    let mainPass = 0;
    let verifyPass = 0;
    let resumePass = 0;
    for (const tr of turn.traces) {
      if (tr.role === 'verifier') {
        verifyPass++;
        tr.passLabel = `Verifier 验收 #${verifyPass}`;
      } else if (tr.role === 'retry') {
        mainPass++;
        tr.passLabel = `退回重试 Pass ${mainPass}`;
      } else if (tr.role === 'resume') {
        resumePass++;
        tr.passLabel = `▶ 中断续跑 #${resumePass}`;
      } else {
        mainPass++;
        tr.passLabel = turn.traces.length > 1 ? `主控 Pass ${mainPass}` : '主控 Agent';
      }
    }
  }

  return turns;
}

export function formatDuration(seconds) {
  const s = Number(seconds || 0);
  if (!Number.isFinite(s) || s <= 0) return '0.00s';
  if (s < 1) return `${Math.round(s * 1000)}ms`;
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${rem}s`;
}

export function formatNumber(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return '0';
  return v.toLocaleString('en-US');
}

/**
 * Pick sensible default indices for Side-by-Side Image Comparison:
 *   - leftIdx:  first input / opening image (tagKind==='input', stepIndex===0, uploads/, else index 0)
 *   - rightIdx: final deliverable image (tagKind==='deliver' / outputs/vN / final.*,
 *               else last generated image, else last viewport preview, else last image)
 */
export function pickDefaultComparePair(mediaList) {
  const list = Array.isArray(mediaList) ? mediaList : [];
  if (list.length <= 1) return { leftIdx: 0, rightIdx: 0 };

  const textOf = (m) => `${m?.pathHint || ''} ${m?.path || ''} ${m?.label || ''} ${m?.tag || ''}`;

  let leftIdx = list.findIndex((m) => {
    if (m?.stepIndex === 0 || m?.tagKind === 'input') return true;
    const t = textOf(m);
    return /用户输入图片|输入原图|(?:^|\/)uploads\//i.test(t);
  });
  if (leftIdx < 0) leftIdx = 0;

  let rightIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    const t = textOf(m);
    if (
      m?.tagKind === 'deliver' ||
      m?.tagKind === 'output' ||
      /交付成品|最终成品|(?:^|\/)outputs\/(?:v\d+|final)\./i.test(t)
    ) {
      rightIdx = i;
      break;
    }
  }

  if (rightIdx < 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m?.tagKind === 'annot' || m?.tagKind === 'mask' || m?.tagKind === 'grid' || m?.tagKind === 'check' || m?.tagKind === 'search') {
        continue;
      }
      const t = textOf(m);
      if (m?.tagKind === 'gen' || /生图结果|(?:^|\/)(?:gen\d+|out_\d+|candidate)\./i.test(t)) {
        rightIdx = i;
        break;
      }
    }
  }

  if (rightIdx < 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.tagKind === 'viewport') {
        rightIdx = i;
        break;
      }
    }
  }

  if (rightIdx < 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.tagKind !== 'search' && i !== leftIdx) {
        rightIdx = i;
        break;
      }
    }
  }

  if (rightIdx < 0) rightIdx = list.length - 1;

  if (rightIdx === leftIdx) {
    rightIdx = leftIdx === list.length - 1 ? 0 : list.length - 1;
  }
  return { leftIdx, rightIdx };
}
