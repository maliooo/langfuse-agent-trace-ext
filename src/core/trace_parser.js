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
  normalizeEvaluatorObservation,
} from './plugins/index.js';
import { parseStrictNonNegNumber } from './pricing.js';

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
  normalizeEvaluatorObservation,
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

function parseExplicitToolCallArgs(rawArgs, partialJson = null) {
  let args = null;
  let hasArgs = false;
  if (rawArgs !== undefined && rawArgs !== null) {
    if (typeof rawArgs === 'string') {
      if (rawArgs.trim()) {
        const parsed = safeJsonParse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed;
          hasArgs = true;
        }
      }
    } else if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = rawArgs;
      hasArgs = true;
    }
  }
  if (
    (!hasArgs || Object.keys(args).length === 0) &&
    typeof partialJson === 'string' &&
    partialJson.trim()
  ) {
    const parsedPartial = safeJsonParse(partialJson);
    if (parsedPartial && typeof parsedPartial === 'object' && !Array.isArray(parsedPartial)) {
      args = parsedPartial;
      hasArgs = true;
    }
  }
  return { hasArgs, args: hasArgs ? args : {} };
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
      } else if (block.type === 'tool_use' || block.type === 'tool_call') {
        const id = block.id || null;
        const rawBlockArgs = block.input !== undefined ? block.input : (block.args !== undefined ? block.args : block.arguments);
        const parsedArgs = parseExplicitToolCallArgs(rawBlockArgs, block.partial_json);
        if (id) seenToolCallIds.add(id);
        toolCalls.push({
          id,
          name: block.name || 'tool',
          args: parsedArgs.args,
          hasArgs: parsedArgs.hasArgs,
        });
      }
    }
  }

  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const id = tc.id || null;
      const rawArgs = tc.args !== undefined ? tc.args : tc.function?.arguments;
      const parsedArgs = parseExplicitToolCallArgs(rawArgs);
      if (id && seenToolCallIds.has(id)) {
        const existing = toolCalls.find((x) => x.id === id);
        if (existing && parsedArgs.hasArgs && (!existing.hasArgs || Object.keys(parsedArgs.args).length > 0)) {
          existing.args = parsedArgs.args;
          existing.hasArgs = true;
        }
        continue;
      }
      if (id) seenToolCallIds.add(id);
      toolCalls.push({
        id,
        name: tc.name || tc.function?.name || 'tool',
        args: parsedArgs.args,
        hasArgs: parsedArgs.hasArgs,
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

  // Parse this observation's own authoritative `toolObs.input` (distinguishing explicit `{}` from absent input)
  const ownInput = inspectOwnToolInput(toolObs);

  // Arg precedence:
  // 1. Exact tool_call_id match from parent LLM tool_calls (`options.exactCallArgs`, including explicit `{}` when `options.hasExactCallArgs` is true!)
  // 2. This observation's own authoritative `toolObs.input` (including explicit `{}`!)
  // 3. Fallback heuristic `matchedCallArgs` (only when own input is absent/unparseable)
  const hasExactCallArgs = Boolean(
    options?.hasExactCallArgs &&
    options?.exactCallArgs &&
    typeof options.exactCallArgs === 'object' &&
    !Array.isArray(options.exactCallArgs),
  );
  const exactCallArgs = hasExactCallArgs
    ? options.exactCallArgs
    : (options?.exactCallArgs && typeof options.exactCallArgs === 'object' && !Array.isArray(options.exactCallArgs) && Object.keys(options.exactCallArgs).length > 0
        ? options.exactCallArgs
        : null);
  const fallbackCallArgs = matchedCallArgs && typeof matchedCallArgs === 'object' && !Array.isArray(matchedCallArgs) && Object.keys(matchedCallArgs).length > 0
    ? matchedCallArgs
    : null;
  const args = exactCallArgs
    || (ownInput.hasInput ? ownInput.args : null)
    || fallbackCallArgs
    || (typeof toolObs.input === 'string' && toolObs.input.trim() ? { raw: toolObs.input } : {});

  // Collect media from toolObs.output; only pull from parent / ancestor CHAIN/SPAN:tools when the tool itself
  // had no media (e.g. Python VisualEvidence injecting image after binary preview error), avoiding
  // duplicate PNG+JPEG copies in JS SDK where SPAN:tools wraps a resized copy of the same image.
  const siblingToolCount = Math.max(1, Number(options?.siblingToolCount || 1));
  const mediaFromTool = extractMediaTokens(toolObs.output);
  const artifactFromTool = extractArtifactImages(unwrappedOut, { toolCallId, toolName: name, extraPrefixes });
  const hasOwnMedia = mediaFromTool.length > 0 || artifactFromTool.length > 0;
  let mediaFromChain = [];
  let artifactFromChain = [];
  let matchedChainMsgs = null;
  let matchedChainMsgIndices = null;
  let matchedParentObs = null;
  const parentCandidates = Array.isArray(options?.parentCandidates) && options.parentCandidates.length > 0
    ? options.parentCandidates
    : (parentChainObs ? [{ obs: parentChainObs, siblingToolCount }] : []);

  if (parentCandidates.length > 0 && !hasOwnMedia) {
    const isCompatibleToolMsg = (m, { requireToolRole = true } = {}) => {
      if (!m || typeof m !== 'object') return false;
      if (requireToolRole && !isWrapperToolResultMessage(m)) return false;
      if (toolCallId && m.tool_call_id && m.tool_call_id !== toolCallId) return false;
      if (m.name && m.name !== name) return false;
      return true;
    };

      const parsedCandidates = parentCandidates
        .filter((c) => c?.obs && c.obs.output)
        .map((cand) => {
          const candObs = cand.obs;
          const candSibCount = Math.max(1, Number(cand.siblingToolCount || siblingToolCount || 1));
          const sameCallToolCount = Math.max(1, Number(cand.sameCallToolCount || 1));
          const sameCallTools = Array.isArray(cand.sameCallTools) ? cand.sameCallTools : [];
          const chainParsed = parseAndUnwrap(candObs.output);
          const chainMsgs = extractOutputMessages(chainParsed);
          return { candObs, candSibCount, sameCallToolCount, sameCallTools, chainParsed, chainMsgs };
        });

      // Pass 1: exact tool_call_id match across ALL ancestor candidates (nearest-first) BEFORE any weak fallback!
      // When multiple sibling TOOL observations under the SAME wrapper share an identical (toolCallId, name),
      // even if only ONE matching message exists, only claim a message when path/filename evidence uniquely
      // identifies THIS tool (and ZERO sibling tools share that match); otherwise leave unclaimed for wrapper salvage!
      if (toolCallId) {
        const ownPathHint = String(args?.file_path || args?.path || args?.image_path || args?.filePath || '').trim();
        const ownNormPath = ownPathHint ? normalizeMediaMatchPath(ownPathHint, extraPrefixes) : '';
        const ownBaseName = ownPathHint ? String(pathBasename(ownPathHint) || '').trim().toLowerCase() : '';
        const msgMatchesHint = (msgTxt, normP, baseN) =>
          Boolean((normP && msgTxt.includes(normP)) || (baseN && msgTxt.includes(baseN)));
        for (const { candObs, sameCallToolCount, sameCallTools, chainMsgs } of parsedCandidates) {
          if (!chainMsgs) continue;
          const exactPairs = [];
          for (let mi = 0; mi < chainMsgs.length; mi++) {
            const m = chainMsgs[mi];
            if (m && m.tool_call_id === toolCallId && isCompatibleToolMsg(m, { requireToolRole: true })) {
              exactPairs.push({ idx: mi, msg: m });
            }
          }
          if (exactPairs.length === 0) continue;
          let chosenPairs = exactPairs;
          if (sameCallToolCount > 1) {
            if (!ownNormPath && !ownBaseName) {
              continue;
            }
            const uniquePairs = exactPairs.filter(({ msg }) => {
              const msgTxt = JSON.stringify(msg || '').replace(/\\/g, '/').toLowerCase();
              if (!msgMatchesHint(msgTxt, ownNormPath, ownBaseName)) return false;
              const otherMatches = sameCallTools.some(
                (sib) => sib && sib.id !== toolObs.id && msgMatchesHint(msgTxt, sib.normPath, sib.baseName),
              );
              return !otherMatches;
            });
            if (uniquePairs.length === 1) {
              chosenPairs = uniquePairs;
            } else {
              continue;
            }
          }
          const exactMsgs = chosenPairs.map((p) => p.msg);
          const candMedia = extractMediaTokens(exactMsgs);
          const candArtifact = extractArtifactImages(exactMsgs, { toolCallId, toolName: name, extraPrefixes });
          if (candMedia.length > 0 || candArtifact.length > 0) {
            matchedParentObs = candObs;
            matchedChainMsgs = exactMsgs;
            matchedChainMsgIndices = chosenPairs.map((p) => p.idx);
            mediaFromChain = candMedia;
            artifactFromChain = candArtifact;
            break;
          }
        }
      }

    // Pass 2: weak fallback (single message / tool-name match / raw wrapper output) ONLY if Pass 1 found no exact-ID media
    if (mediaFromChain.length === 0 && artifactFromChain.length === 0) {
      for (const { candObs, candSibCount, chainParsed, chainMsgs } of parsedCandidates) {
        let candMatchedPairs = null;
        let candMedia = [];
        let candArtifact = [];

        if (chainMsgs) {
          if (toolCallId) {
            if (
              candSibCount === 1 &&
              chainMsgs.length === 1 &&
              !chainMsgs[0]?.tool_call_id &&
              isCompatibleToolMsg(chainMsgs[0], { requireToolRole: true })
            ) {
              candMatchedPairs = [{ idx: 0, msg: chainMsgs[0] }];
              candMedia = extractMediaTokens(chainMsgs);
              candArtifact = extractArtifactImages(chainMsgs, { toolCallId, toolName: name, extraPrefixes });
            }
          } else if (candSibCount === 1) {
            // Without a toolCallId, only attribute compatible tool messages (never user/assistant or another named tool)
            const compatiblePairs = [];
            for (let mi = 0; mi < chainMsgs.length; mi++) {
              const m = chainMsgs[mi];
              if (isCompatibleToolMsg(m, { requireToolRole: true }) && !m.tool_call_id) {
                compatiblePairs.push({ idx: mi, msg: m });
              }
            }
            if (chainMsgs.length === 1 && compatiblePairs.length === 1) {
              candMatchedPairs = compatiblePairs;
            } else {
              const namedPairs = compatiblePairs.filter((p) => p.msg.name === name);
              if (namedPairs.length === 1) candMatchedPairs = namedPairs;
            }
            if (candMatchedPairs) {
              const candMatchedMsgs = candMatchedPairs.map((p) => p.msg);
              candMedia = extractMediaTokens(candMatchedMsgs);
              candArtifact = extractArtifactImages(candMatchedMsgs, { toolCallId, toolName: name, extraPrefixes });
            }
          }
        } else if (
          candSibCount === 1 &&
          !toolCallId &&
          !(chainParsed && typeof chainParsed === 'object' && !Array.isArray(chainParsed) && 'messages' in chainParsed)
        ) {
          candMedia = extractMediaTokens(candObs.output);
          candArtifact = extractArtifactImages(candObs.output, { toolCallId, toolName: name, extraPrefixes });
        }

        if (candMedia.length > 0 || candArtifact.length > 0) {
          matchedParentObs = candObs;
          matchedChainMsgs = candMatchedPairs ? candMatchedPairs.map((p) => p.msg) : null;
          matchedChainMsgIndices = candMatchedPairs ? candMatchedPairs.map((p) => p.idx) : null;
          mediaFromChain = candMedia;
          artifactFromChain = candArtifact;
          break;
        }
      }
    }
  }

  if (typeof options?.onParentClaim === 'function') {
    options.onParentClaim({
      matchedParentObsId: matchedParentObs?.id || null,
      matchedMsgIndices: matchedChainMsgIndices || [],
      hasOwnMedia,
    });
  }

  const mediaMap = new Map();
  for (const m of [...mediaFromTool, ...mediaFromChain, ...artifactFromTool, ...artifactFromChain]) {
    if (!mediaMap.has(m.mediaId)) mediaMap.set(m.mediaId, m);
  }
  let media = Array.from(mediaMap.values());

  // Extract visual note strictly from this tool's matched message(s) when available
  let visualNote = '';
  if (matchedParentObs && mediaFromChain.length > 0) {
    const chainOut = parseAndUnwrap(matchedParentObs.output);
    const msgs = matchedChainMsgs || extractOutputMessages(chainOut) || [];
    for (const cm of msgs) {
      if (toolCallId && cm?.tool_call_id && cm.tool_call_id !== toolCallId) continue;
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
    jsonLines,
    unwrappedOut,
    outputText,
    extraPrefixes,
  });

  if (enriched.statusOverride && status !== 'error') {
    status = enriched.statusOverride;
  }

  if (Array.isArray(enriched.extraMedia) && enriched.extraMedia.length > 0) {
    for (const em of enriched.extraMedia) {
      if (!mediaMap.has(em.mediaId)) mediaMap.set(em.mediaId, em);
    }
    media = Array.from(mediaMap.values());
  }

  // Ensure read_file visual-loaded media carry clean path & tag metadata so gallery and compare pickers stay tidy
  // (linkOpeningInputMedia will still promote uploads/* from '视觉看图' to '输入原图')
  if (name === 'read_file' && media.length > 0) {
    const rfPath = String(args?.file_path || args?.path || '').trim();
    const rfShort = rfPath ? shortenWorkspacePath(rfPath, extraPrefixes) : '';
    media = media.map((m) => {
      if (m.tag && m.tagKind) return m;
      return {
        ...m,
        path: m.path || rfPath || null,
        tag: m.tag || '视觉看图',
        tagKind: m.tagKind || 'view',
        label: m.label || (rfShort ? `[视觉看图] ${rfShort}` : '视觉看图'),
      };
    });
  }

  return {
    id: toolObs.id,
    parentChainId: parentChainObs?.id || null,
    synthesizedFromToolsWrapper: Boolean(meta._synthesizedFromToolsWrapper),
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
  const deduped = [];
  for (const obs of observations) {
    if (!obs?.id || byId.has(obs.id)) continue;
    byId.set(obs.id, obs);
    deduped.push(obs);
  }

  // Build parent->children map while breaking self-loops and ancestor cycles
  const rawChildrenByParent = new Map();
  for (const obs of deduped) {
    const pid = obs.parentObservationId && obs.parentObservationId !== obs.id ? obs.parentObservationId : '__root__';
    if (!rawChildrenByParent.has(pid)) rawChildrenByParent.set(pid, []);
    rawChildrenByParent.get(pid).push(obs);
  }
  for (const list of rawChildrenByParent.values()) {
    list.sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
  }

  // Prefer primary execution root spans (CHAIN / AGENT / SPAN) over auxiliary EVALUATOR / EVENT spans
  // sharing the same traceId (e.g. inline quality-gate evaluators flagged isRootObservation=true).
  const isAuxiliaryRoot = (o) => {
    const t = String(o?.type || '').toUpperCase();
    return t === 'EVALUATOR' || t === 'EVENT';
  };
  const explicitRoots = deduped.filter((o) => o.isRootObservation);
  const topNoParent = deduped.filter((o) => !o.parentObservationId);
  const primaryCandidates = [
    ...explicitRoots.filter((o) => !isAuxiliaryRoot(o)),
    ...topNoParent.filter((o) => !o.isRootObservation && !isAuxiliaryRoot(o)),
  ];
  const pickBestPrimary = (list) => {
    if (list.length === 0) return null;
    return (
      list.find((o) => (rawChildrenByParent.get(o.id)?.length || 0) > 0 && normalizeMetadata(o.metadata)?.is_langchain_root) ||
      list.find((o) => (rawChildrenByParent.get(o.id)?.length || 0) > 0) ||
      list.find((o) => normalizeMetadata(o.metadata)?.is_langchain_root) ||
      list[0]
    );
  };
  const nonAuxCount = deduped.filter((o) => !isAuxiliaryRoot(o)).length;
  const explicitRoot =
    pickBestPrimary(primaryCandidates) ||
    (nonAuxCount === 0 ? (explicitRoots[0] || topNoParent[0] || null) : null);

  // Detect orphan forest (e.g. live running trace or partially flushed trace)
  const orphans = deduped.filter((o) => !o.parentObservationId || !byId.has(o.parentObservationId) || o.parentObservationId === o.id);

  let rootObs = explicitRoot;
  if (!rootObs || (orphans.length > 1 && (rawChildrenByParent.get(rootObs.id)?.length || 0) === 0)) {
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

    const sortedAll = [...deduped].sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
    const first = sortedAll[0];
    const startMs = first?.startTime ? Date.parse(first.startTime) : NaN;
    let maxEndMs = startMs;
    for (const o of deduped) {
      const t = Date.parse(o.endTime || o.startTime || '');
      if (Number.isFinite(t) && (!Number.isFinite(maxEndMs) || t > maxEndMs)) maxEndMs = t;
    }
    const elapsedSec =
      Number.isFinite(startMs) && Number.isFinite(maxEndMs) && maxEndMs > startMs
        ? (maxEndMs - startMs) / 1000
        : 0;

    const metaCarrier =
      deduped.find((o) => extractTurnIdFromMetadata(o.metadata)) ||
      deduped.find((o) => o.sessionId) ||
      first;

    // Recover current turn's user message from the tail of the earliest GENERATION input
    let recoveredInput = null;
    const firstGen = sortedAll.find((o) => o.type === 'GENERATION' && o.input);
    if (firstGen) {
      const { conversationMessages } = splitGenerationInput(firstGen.input);
      let latestUser = null;
      for (let i = conversationMessages.length - 1; i >= 0; i--) {
        const m = conversationMessages[i];
        if (m && (m.role === 'user' || m.type === 'human')) {
          latestUser = m;
          break;
        }
      }
      if (latestUser) {
        recoveredInput = { messages: [latestUser] };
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
      endTime: Number.isFinite(maxEndMs)
        ? new Date(maxEndMs).toISOString()
        : (sortedAll[sortedAll.length - 1]?.endTime || sortedAll[sortedAll.length - 1]?.startTime || null),
      latency: elapsedSec,
      metadata: metaCarrier?.metadata || {},
      tags: metaCarrier?.tags || [],
      input: recoveredInput,
      output: null,
      orphanCount: orphans.length,
    };

    const sortedOrphans = [...orphans].sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
    byId.set(rootObs.id, rootObs);
    rawChildrenByParent.set(rootObs.id, sortedOrphans);
  }

  // Produce a strictly acyclic tree rooted at rootObs and attach any unreachable orphan branches
  const childrenByParent = new Map();
  const visited = new Set([rootObs.id]);
  const bfsQueue = [rootObs.id];
  while (bfsQueue.length > 0) {
    const pid = bfsQueue.shift();
    const rawKids = rawChildrenByParent.get(pid) || [];
    const cleanKids = [];
    for (const kid of rawKids) {
      if (!kid?.id || visited.has(kid.id)) continue;
      visited.add(kid.id);
      cleanKids.push(kid);
      bfsQueue.push(kid.id);
    }
    if (cleanKids.length > 0) {
      childrenByParent.set(pid, cleanKids);
    }
  }

  // Attach ALL unreachable branches (including multiple disjoint parent-pointer cycles)
  const rootKids = [...(childrenByParent.get(rootObs.id) || [])];
  let attachedAny = false;
  const attachFromSeed = (seed) => {
    if (!seed?.id || visited.has(seed.id)) return;
    visited.add(seed.id);
    rootKids.push(seed);
    attachedAny = true;
    const q = [seed.id];
    while (q.length > 0) {
      const pid = q.shift();
      const rawKids = rawChildrenByParent.get(pid) || [];
      const cleanKids = [];
      for (const kid of rawKids) {
        if (!kid?.id || visited.has(kid.id)) continue;
        visited.add(kid.id);
        cleanKids.push(kid);
        q.push(kid.id);
      }
      if (cleanKids.length > 0) childrenByParent.set(pid, cleanKids);
    }
  };

  const sortedUnreachable = deduped
    .filter((o) => !visited.has(o.id))
    .sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
  if (sortedUnreachable.length > 0) {
    const unreachableSet = new Set(sortedUnreachable.map((o) => o.id));
    // 1. Attach acyclic orphan roots first
    for (const o of sortedUnreachable) {
      if (!visited.has(o.id) && (!o.parentObservationId || !unreachableSet.has(o.parentObservationId))) {
        attachFromSeed(o);
      }
    }
    // 2. Attach every remaining disconnected cycle component
    for (const o of sortedUnreachable) {
      if (!visited.has(o.id)) {
        attachFromSeed(o);
      }
    }
  }
  if (attachedAny) {
    rootKids.sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
    childrenByParent.set(rootObs.id, rootKids);
  }

  return { byId, childrenByParent, rootObs, realObservations: deduped };
}

function extractUsage(obs) {
  const u = obs?.usageDetails && typeof obs.usageDetails === 'object' ? obs.usageDetails : {};
  const rawInputNum = parseStrictNonNegNumber(u.input ?? obs?.inputUsage);
  const rawOutputNum = parseStrictNonNegNumber(u.output ?? obs?.outputUsage);
  const rawCacheReadNum = parseStrictNonNegNumber(u.input_cache_read ?? u.cache_read_input_tokens ?? u.cached_tokens);
  const rawCacheWriteNum = parseStrictNonNegNumber(u.input_cache_creation ?? u.cache_creation_input_tokens ?? u.input_cache_write);
  const rawReasoningNum = parseStrictNonNegNumber(u.output_reasoning ?? u.reasoning_tokens);
  const rawTotalNum = parseStrictNonNegNumber(u.total ?? obs?.totalUsage);

  // Aggregate Langfuse v4 tiered/modality usage buckets (e.g. input_flex, input_flex_cache_read,
  // input_flex_cache_creation, output_flex, output_flex_reasoning, input_priority, output_audio).
  let extraInput = 0;
  let extraOutput = 0;
  let extraCacheRead = 0;
  let extraCacheWrite = 0;
  let extraReasoning = 0;
  let hasExtraNumeric = false;
  let hasTieredCacheReadKey = false;
  let hasTieredReasoningKey = false;
  const standardKeys = new Set([
    'input',
    'output',
    'total',
    'input_cache_read',
    'cache_read_input_tokens',
    'cached_tokens',
    'input_cache_creation',
    'cache_creation_input_tokens',
    'input_cache_write',
    'output_reasoning',
    'reasoning_tokens',
  ]);
  for (const [k, rawVal] of Object.entries(u)) {
    const lk = String(k || '').toLowerCase();
    if (!lk || standardKeys.has(lk)) continue;
    const val = parseStrictNonNegNumber(rawVal);
    if (val === null) continue;
    if (/^input_[a-z0-9_]+_cache_read$/.test(lk) || /^cache_read_[a-z0-9_]+_tokens$/.test(lk)) {
      extraCacheRead += val;
      hasExtraNumeric = true;
      if (val > 0) hasTieredCacheReadKey = true;
    } else if (/^input_[a-z0-9_]+_cache_(?:creation|write)$/.test(lk) || /^cache_(?:creation|write)_[a-z0-9_]+_tokens$/.test(lk)) {
      extraCacheWrite += val;
      hasExtraNumeric = true;
    } else if (/^output_[a-z0-9_]+_reasoning$/.test(lk)) {
      extraReasoning += val;
      hasExtraNumeric = true;
      if (val > 0) hasTieredReasoningKey = true;
    } else if (/^input_(?:flex|priority|batch|standard|default|text|audio|image|video|document|file)(?:_(?:text|audio|image|video|document|file))?$/.test(lk)) {
      extraInput += val;
      hasExtraNumeric = true;
    } else if (/^output_(?:flex|priority|batch|standard|default|text|audio|image|video|document|file)(?:_(?:text|audio|image|video|document|file))?$/.test(lk)) {
      extraOutput += val;
      hasExtraNumeric = true;
    }
  }

  const hasUsageData =
    rawInputNum !== null ||
    rawOutputNum !== null ||
    rawCacheReadNum !== null ||
    rawCacheWriteNum !== null ||
    rawReasoningNum !== null ||
    rawTotalNum !== null ||
    hasExtraNumeric;
  let rawInput = rawInputNum ?? 0;
  let rawOutput = rawOutputNum ?? 0;
  let cacheRead = rawCacheReadNum ?? 0;
  let cacheWrite = rawCacheWriteNum ?? 0;
  let reasoning = rawReasoningNum ?? 0;
  const rawTotal = rawTotalNum;

  const hasExtraPositive =
    extraInput > 0 || extraOutput > 0 || extraCacheRead > 0 || extraCacheWrite > 0 || extraReasoning > 0;
  if (hasExtraPositive) {
    const baseSum = rawInput + rawOutput + cacheRead + cacheWrite + reasoning;
    const additiveSum =
      rawInput + extraInput + rawOutput + extraOutput + cacheRead + extraCacheRead + cacheWrite + extraCacheWrite + reasoning + extraReasoning;
    const baseAlreadyMatchesTotal = rawTotal !== null && Number.isFinite(rawTotal) && baseSum > 0 && baseSum === rawTotal;
    if (!baseAlreadyMatchesTotal) {
      if (rawTotal !== null && Number.isFinite(rawTotal) && additiveSum === rawTotal) {
        rawInput += extraInput;
        rawOutput += extraOutput;
        cacheRead += extraCacheRead;
        cacheWrite += extraCacheWrite;
        reasoning += extraReasoning;
      } else {
        if (rawInput === 0) rawInput += extraInput;
        if (rawOutput === 0) rawOutput += extraOutput;
        if (cacheRead === 0) cacheRead += extraCacheRead;
        if (cacheWrite === 0) cacheWrite += extraCacheWrite;
        if (reasoning === 0) reasoning += extraReasoning;
      }
    }
  }

  let input = rawInput;
  let output = rawOutput;

  // Normalize inclusive OpenAI-style buckets using consistent non-null alias checks (treats explicit null as absent)
  const hasDedicatedCacheRead = u.input_cache_read != null || u.cache_read_input_tokens != null || hasTieredCacheReadKey;
  const hasDedicatedReasoning = u.output_reasoning != null || hasTieredReasoningKey;
  const canSubIn = !hasDedicatedCacheRead && u.cached_tokens != null && cacheRead > 0 && rawInput >= cacheRead;
  const canSubOut = !hasDedicatedReasoning && u.reasoning_tokens != null && reasoning > 0 && rawOutput >= reasoning;

  let hasAmbiguousBuckets = false;
  if (canSubIn || canSubOut) {
    if (rawTotal !== null && Number.isFinite(rawTotal)) {
      const combos = [
        [canSubIn, canSubOut],
        [canSubIn, false],
        [false, canSubOut],
        [false, false],
      ];
      // Collect & deduplicate ALL normalized bucket vectors that sum to rawTotal;
      // if 2+ distinct vectors match (e.g. input:100, output:100, cached_tokens:20, reasoning_tokens:20, total:220),
      // do NOT pick arbitrarily by loop order — mark inconsistent so pricing falls back to native cost / insufficient_usage!
      const matchingVectors = new Map();
      for (const [subIn, subOut] of combos) {
        const candIn = subIn ? rawInput - cacheRead : rawInput;
        const candOut = subOut ? rawOutput - reasoning : rawOutput;
        if (candIn + cacheRead + cacheWrite + candOut + reasoning === rawTotal) {
          const vecKey = `${candIn}|${candOut}`;
          if (!matchingVectors.has(vecKey)) {
            matchingVectors.set(vecKey, { input: candIn, output: candOut });
          }
        }
      }
      if (matchingVectors.size === 1) {
        const [only] = matchingVectors.values();
        input = only.input;
        output = only.output;
      } else if (matchingVectors.size > 1) {
        hasAmbiguousBuckets = true;
      }
    } else {
      if (canSubIn) input = rawInput - cacheRead;
      if (canSubOut) output = rawOutput - reasoning;
    }
  }

  const bucketSum = input + output + cacheRead + cacheWrite + reasoning;
  const total = rawTotal !== null && Number.isFinite(rawTotal) ? rawTotal : bucketSum;
  const hasInconsistentTotal = Boolean(
    hasAmbiguousBuckets || (rawTotal !== null && Number.isFinite(rawTotal) && rawTotal !== bucketSum),
  );
  const rawNativeCost =
    parseStrictNonNegNumber(obs?.calculatedTotalCost) ??
    parseStrictNonNegNumber(obs?.totalCost) ??
    parseStrictNonNegNumber(obs?.costDetails?.total);
  const hasNativeCost = rawNativeCost !== null;
  const langfuseCost = hasNativeCost ? rawNativeCost : 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    total,
    hasUsageData,
    hasInconsistentTotal,
    langfuseCost,
    hasNativeCost,
  };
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
  // An explicit mediaId is a hard identity constraint: never fall back to path matching and overwrite it with a different ID
  if (ref.mediaId) {
    return mediaList.find((m) => m && m.mediaId === ref.mediaId) || null;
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

  // 1. Exact normalized path match (require unique distinct mediaId to avoid cross-matching duplicate filenames)
  if (refPath) {
    const exactMatches = candidates.filter((m) => {
      const mp = normalizeMediaMatchPath(m.pathHint || m.path || '', extraPrefixes);
      return mp && mp === refPath;
    });
    if (exactMatches.length > 0) {
      const uniqById = [];
      const seenMid = new Set();
      for (const m of exactMatches) {
        const k = m.mediaId || m.url || '';
        if (k && seenMid.has(k)) continue;
        if (k) seenMid.add(k);
        uniqById.push(m);
      }
      if (uniqById.length === 1) return uniqById[0];
      const inUploads = uniqById.filter((m) => /(?:^|\/)uploads\//i.test(String(m.pathHint || m.path || '').replace(/\\/g, '/')));
      if (inUploads.length === 1) return inUploads[0];
      return null;
    }

    // 2. Suffix path match (only for multi-segment paths; bare filenames use strict uniqueness check in step 3)
    if (refPath.includes('/')) {
      const suffixMatches = candidates.filter((m) => {
        const mp = normalizeMediaMatchPath(m.pathHint || m.path || '', extraPrefixes);
        return mp && (mp.endsWith(`/${refPath}`) || refPath.endsWith(`/${mp}`));
      });
      if (suffixMatches.length === 1) return suffixMatches[0];
      if (suffixMatches.length > 1) {
        const inUploads = suffixMatches.filter((m) => /(?:^|\/)uploads\//i.test(String(m.pathHint || m.path || '').replace(/\\/g, '/')));
        if (inUploads.length === 1) return inUploads[0];
      }
    }
  }

  // 3. Exact basename match (only accept unambiguous unique candidate or unique uploads/ candidate)
  if (refBase && hasImgExt) {
    const matches = candidates.filter((m) => {
      const mb1 = String(pathBasename(m.pathHint || m.path || '') || '').trim().toLowerCase();
      const mb2 = String(pathBasename(m.name || '') || '').trim().toLowerCase();
      return (mb1 && mb1 === refBase) || (mb2 && mb2 === refBase);
    });
    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length > 1) {
      const inUploads = matches.filter((m) => /(?:^|\/)uploads\//i.test(String(m.pathHint || m.path || '').replace(/\\/g, '/')));
      if (inUploads.length === 1) return inUploads[0];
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
    // Look up matching media FIRST (before synthesizing a `url:` fallback ID) so URL-only refs
    // can match real media entries collected with a real mediaId and the same URL.
    const matched = findMatchingMediaForRef(obj, allMedia, extraPrefixes);
    if (!matched) {
      if (obj.url && /^https?:\/\//i.test(obj.url)) {
        const urlId = `url:${obj.url}`;
        if (!obj.mediaId) obj.mediaId = urlId;
        if (seenOpeningIds.has(urlId)) {
          promotedInputIds.add(urlId);
        }
      }
      continue;
    }
    if (obj.mediaId && matched.mediaId && obj.mediaId !== matched.mediaId) continue;
    if (obj.url && matched.url && obj.url !== matched.url) continue;

    if (!obj.mediaId) obj.mediaId = matched.mediaId;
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
    if (!matched.label || !matched.label.startsWith('[') || matched.label.startsWith('[视觉看图]')) {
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

function canonicalJsonForMatch(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJsonForMatch).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonForMatch(v[k])}`).join(',')}}`;
}

const SEMANTIC_MESSAGE_ROLES = new Set([
  'human',
  'ai',
  'user',
  'assistant',
  'tool',
  'system',
  'function',
  'developer',
]);

function getMessageSemanticRole(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  const rawRole = typeof obj.role === 'string' ? obj.role.trim().toLowerCase() : '';
  if (rawRole) return rawRole;
  const rawType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  return SEMANTIC_MESSAGE_ROLES.has(rawType) ? rawType : '';
}

function isWrapperToolResultMessage(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  const role = getMessageSemanticRole(m);
  if (role) return role === 'tool';
  return Boolean(m.tool_call_id || (typeof m.name === 'string' && m.name.trim() && 'content' in m));
}

function isMessageLikeObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (getMessageSemanticRole(obj)) return true;
  if (obj.tool_call_id) return true;
  if (Array.isArray(obj.tool_calls)) return true;
  if (messageHasPendingToolCalls(obj)) return true;
  if (typeof obj.name === 'string' && obj.name.trim() && 'content' in obj) return true;
  return false;
}

function extractOutputMessages(parsed) {
  if (!parsed) return null;
  if (Array.isArray(parsed?.messages) && parsed.messages.length > 0) return parsed.messages;
  if (Array.isArray(parsed) && parsed.some((m) => isMessageLikeObject(m))) return parsed;
  if (isMessageLikeObject(parsed)) return [parsed];
  return null;
}

function inspectOwnToolInput(toolObs) {
  const raw = toolObs?.input;
  if (raw === null || raw === undefined) return { hasInput: false, args: null };
  if (typeof raw === 'string' && !raw.trim()) return { hasInput: false, args: null };
  const parsedIn = parseAndUnwrap(raw);
  if (parsedIn && typeof parsedIn === 'object' && !Array.isArray(parsedIn)) {
    return { hasInput: true, args: parsedIn };
  }
  if (typeof raw === 'string' && raw.trim()) {
    const py = parsePythonDictFallback(raw);
    if (py && typeof py === 'object' && !Array.isArray(py)) {
      return { hasInput: true, args: py };
    }
  }
  return { hasInput: false, args: null };
}

function messageHasPendingToolCalls(m) {
  if (!m || typeof m !== 'object') return false;
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) return true;
  if (Array.isArray(m.content)) {
    return m.content.some((b) => b && typeof b === 'object' && (b.type === 'tool_use' || b.type === 'tool_call'));
  }
  return false;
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
  const globalMediaEntries = ctx.globalMediaEntries || new Map();
  const visitedSubScopes = ctx.visitedSubScopes || new Set();
  const scopeErrorIdsMap = ctx.scopeErrorIdsMap || new WeakMap();

  const steps = [];
  const allMedia = [];
  const evaluatorObsList = [];
  const seenEvaluatorIds = new Set();
  const recordEvaluatorObs = (obs) => {
    if (!obs?.id || seenEvaluatorIds.has(obs.id)) return;
    seenEvaluatorIds.add(obs.id);
    evaluatorObsList.push(obs);
    signalCount++;
  };
  let systemPrompt = '';
  let toolSchemaNames = [];
  let currentStep = null;
  let seenFirstGeneration = false;
  const scopeToolCallMap = new Map();
  const genStepByObsId = new Map();
  const scopeToolsWrappersWithToolDesc = new Map();
  const wrapperClaimState = new Map();
  const wrapperStepsById = new Map();
  const wrapperAnchorStepById = new Map();
  let noiseCount = 0;

  function getWrapperClaim(wid) {
    if (!wid) return null;
    let st = wrapperClaimState.get(wid);
    if (!st) {
      st = {
        claimedMsgIndices: new Set(),
        claimedMsgOwnInfo: new Map(),
        keylessOwnTools: [],
        keylessOwnMediaCountByName: new Map(),
        keylessOwnMediaTotal: 0,
      };
      wrapperClaimState.set(wid, st);
    }
    return st;
  }

  function registerAuthoritativeWrapperMedia(m, { obsId = '', stepIndex = 0, stepRef = null, label = '' } = {}) {
    if (!m?.mediaId) return;
    const item = {
      ...m,
      obsId: m.obsId || obsId || '',
      stepIndex,
      label: m.label || label || 'tools 输出图片',
      pathHint: m.path || null,
    };
    if (!stepIndex && stepRef && Array.isArray(stepRef._deferredMedia)) {
      stepRef._deferredMedia.push(item);
    }
    if (!globalSeenMedia.has(m.mediaId)) {
      globalSeenMedia.add(m.mediaId);
      allMedia.push(item);
      globalMediaEntries.set(m.mediaId, { item, authoritative: true });
    } else {
      const prevRec = globalMediaEntries.get(m.mediaId);
      if (prevRec && !prevRec.authoritative) {
        delete prevRec.item.source;
        delete prevRec.item.tag;
        delete prevRec.item.tagKind;
        Object.assign(prevRec.item, item);
        if (!stepIndex && stepRef && Array.isArray(stepRef._deferredMedia)) {
          stepRef._deferredMedia.push(prevRec.item);
        }
        prevRec.authoritative = true;
        if (!allMedia.some((x) => x.mediaId === m.mediaId)) {
          allMedia.push(prevRec.item);
        }
      }
    }
  }

  function recordWrapperStep(wid, step) {
    if (!wid || !step) return;
    let set = wrapperStepsById.get(wid);
    if (!set) {
      set = new Set();
      wrapperStepsById.set(wid, set);
    }
    set.add(step);
  }
  let signalCount = 0;
  const localErrorObsIds = new Set();
  const allErrorObsIds = new Set();
  let llmLatency = 0;
  let hasKnownLlmLatency = false;
  let toolLatency = 0;
  let executeLatency = 0;
  const tokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
  const subTokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
  let subGenerationCount = 0;
  let subToolCount = 0;
  let subNoiseCount = 0;
  let subSignalCount = 0;

  function registerScopeToolCall(callId, entry) {
    if (!callId) return;
    let list = scopeToolCallMap.get(callId);
    if (!list) {
      list = [];
      scopeToolCallMap.set(callId, list);
    }
    const existingIdx = list.findIndex((x) => x.step === entry.step);
    if (existingIdx >= 0) {
      list[existingIdx] = entry;
    } else {
      list.push(entry);
    }
  }

  const opening = parseOpeningMessage(scopeRoot.input, { extraPrefixes });
  for (const m of opening.media) {
    if (!globalSeenMedia.has(m.mediaId)) {
      globalSeenMedia.add(m.mediaId);
      const isTopLevelInput = depth === 0;
      const galleryItem = {
        ...m,
        stepIndex: 0,
        source: isTopLevelInput ? 'opening_input' : 'subagent_input',
        tag: m.tag || (isTopLevelInput ? '输入原图' : '子代理输入'),
        tagKind: m.tagKind || 'input',
        label: m.label || (isTopLevelInput ? '用户输入图片' : '子代理输入图片'),
        pathHint: m.path || null,
      };
      allMedia.push(galleryItem);
      globalMediaEntries.set(m.mediaId, { item: galleryItem, authoritative: isTopLevelInput });
    }
  }

  const genCountByParent = new Map();

  function handleGeneration(genObs, wrapperChain, preStep = null, preOut = null) {
    signalCount++;
    // Preserve explicit 0 latency; compute from timestamps if missing; only fall back to wrapperChain.latency
    // when wrapperChain is a verified 1-to-1 model wrapper (never a parent GENERATION, TOOL, or shared multi-gen SPAN!).
    let lat = parseStrictNonNegNumber(genObs.latency);
    if (lat === null && genObs.startTime && genObs.endTime) {
      const sMs = Date.parse(genObs.startTime);
      const eMs = Date.parse(genObs.endTime);
      if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs >= sMs) {
        lat = (eMs - sMs) / 1000;
      }
    }
    if (
      lat === null &&
      wrapperChain &&
      isModelWrapperObservation(wrapperChain) &&
      (genCountByParent.get(wrapperChain.id) || 0) === 1
    ) {
      lat = parseStrictNonNegNumber(wrapperChain.latency);
    }
    if (lat !== null) {
      llmLatency += lat;
      hasKnownLlmLatency = true;
    }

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

    const step = preStep || {
      stepIndex: 0,
      generation: null,
      _callArgsById: new Map(),
      _consumedToolCallIdx: new Set(),
      _preReservedOwnIdx: new Set(),
      _reservedCallIds: new Set(),
      _deferredMedia: [],
      tools: [],
    };
    step._isPreIndexedGen = false;
    if (!step.stepIndex) {
      step.stepIndex = steps.length + 1;
      steps.push(step);
    }
    if (Array.isArray(step._deferredMedia) && step._deferredMedia.length > 0) {
      for (const mi of step._deferredMedia) {
        if (!mi.stepIndex) mi.stepIndex = step.stepIndex;
      }
      step._deferredMedia = [];
    }

    const isFirstGenInScope = !seenFirstGeneration;
    seenFirstGeneration = true;
    const newMedia = [];
    // Record the last user prompt (text, message ID, cumulative user-turn count, and normalized turn history
    // up through the last user message) so root.output.messages cross-turn checks accurately recognize full
    // histories and unambiguous sliding windows even when messages lack explicit IDs!
    let genLastUserText = '';
    let genLastUserId = '';
    let genUserMsgCount = 0;
    let genLastUserIdx = -1;
    for (let i = 0; i < conversationMessages.length; i++) {
      const cm = conversationMessages[i];
      const cmRole = getMessageSemanticRole(cm);
      if (cmRole === 'user' || cmRole === 'human') {
        genUserMsgCount++;
        genLastUserIdx = i;
        genLastUserText = extractTextFromContent(cm.content);
        genLastUserId = String(cm.id || cm.message_id || cm.msg_id || '').trim();
      }
    }
    const normalizeTurnHistory = (msgsSlice) => {
      const seq = [];
      for (const m of msgsSlice || []) {
        if (!m || typeof m !== 'object') continue;
        const r = getMessageSemanticRole(m);
        if (r === 'system' || r === 'developer') continue;
        let normRole = '';
        if (r === 'user' || r === 'human') normRole = 'user';
        else if (r === 'assistant' || r === 'ai') normRole = 'assistant';
        else if (r === 'tool' || r === 'function' || m.tool_call_id || isWrapperToolResultMessage(m)) normRole = 'tool';
        else continue;
        seq.push({ role: normRole, text: extractTextFromContent(m.content) });
      }
      return seq;
    };
    step._lastUserText = genLastUserText;
    step._lastUserId = genLastUserId;
    step._userMsgCount = genUserMsgCount;
    step._historyUpToLastUser = genLastUserIdx >= 0 ? normalizeTurnHistory(conversationMessages.slice(0, genLastUserIdx + 1)) : [];
    // If the root span stripped binary images but the scope's first generation carries them inline, attach to opening.media
    // (even when a standalone TOOL preceded G1 and shifted G1 to Step 2!).
    // Keep opening/newMedia records decoupled from shared gallery entries so subagent inputs (depth > 0)
    // can be upgraded in `allMedia` by an outer producer tool without losing their own step record!
    if (isFirstGenInScope && opening.media.length === 0 && conversationMessages.length > 0) {
      let lastUserMsg = null;
      for (let i = conversationMessages.length - 1; i >= 0; i--) {
        const cm = conversationMessages[i];
        if (cm && (cm.role === 'user' || cm.type === 'human')) {
          lastUserMsg = cm;
          break;
        }
      }
      if (lastUserMsg) {
        const isTopLevelInput = depth === 0;
        const inlineUserToks = extractMediaTokens(lastUserMsg);
        for (const m of inlineUserToks) {
          if (!opening.media.some((x) => x.mediaId === m.mediaId)) {
            opening.media.push({
              ...m,
              stepIndex: 0,
              tag: isTopLevelInput ? '输入原图' : '子代理输入',
              tagKind: 'input',
              label: isTopLevelInput ? '[输入原图] 用户输入图片' : '[子代理输入] 委派输入图片',
              pathHint: null,
            });
          }
          if (!globalSeenMedia.has(m.mediaId)) {
            globalSeenMedia.add(m.mediaId);
            const galleryItem = {
              ...m,
              stepIndex: 0,
              source: isTopLevelInput ? 'opening_input' : 'subagent_input',
              tag: isTopLevelInput ? '输入原图' : '子代理输入',
              tagKind: 'input',
              label: isTopLevelInput ? '[输入原图] 用户输入图片' : '[子代理输入] 委派输入图片',
              pathHint: null,
            };
            allMedia.push(galleryItem);
            globalMediaEntries.set(m.mediaId, { item: galleryItem, authoritative: isTopLevelInput });
          }
        }
      }
    }
    // Scan all conversationMessages and deduplicate against globalSeenMedia so equal-length
    // sliding-window contexts never drop newly arriving images.
    for (const m of extractMediaTokens(conversationMessages)) {
      if (!globalSeenMedia.has(m.mediaId)) {
        globalSeenMedia.add(m.mediaId);
        const stepRecord = {
          ...m,
          stepIndex: step.stepIndex,
          source: 'generation_input',
          label: `Step ${step.stepIndex} 视觉输入`,
          pathHint: null,
        };
        const galleryItem = { ...stepRecord };
        newMedia.push(stepRecord);
        allMedia.push(galleryItem);
        globalMediaEntries.set(m.mediaId, { item: galleryItem, authoritative: false });
      }
    }

    const out = preOut || parseGenerationOutput(genObs.output);
    for (const tc of out.toolCalls) {
      if (tc.id) {
        const entry = { name: tc.name || '', args: tc.args, hasArgs: Boolean(tc.hasArgs) };
        step._callArgsById.set(tc.id, entry);
        registerScopeToolCall(tc.id, { step, name: tc.name || '', args: tc.args, hasArgs: Boolean(tc.hasArgs) });
      }
    }

    const genMeta = normalizeMetadata(genObs.metadata);
    const stepProvider = extractProviderFromMetadata(genMeta) || traceMeta.providerHint || '';
    const langfuseCostCurrency = String(genMeta.currency || traceMeta.currencyHint || '').trim().toUpperCase();

    step.generation = {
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
      hasNativeCost: Boolean(usage.hasNativeCost),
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
    };

    if (genObs.level === 'ERROR') {
      const errId = genObs.id || `gen:${step.stepIndex}`;
      localErrorObsIds.add(errId);
      allErrorObsIds.add(errId);
    }
    currentStep = step;
    return step;
  }

  function extractToolCallIdFromObs(toolObs) {
    const toolMeta = normalizeMetadata(toolObs?.metadata);
    let id = toolMeta.tool_call_id || null;
    if (!id && toolObs?.output) {
      const unwrappedForId = parseAndUnwrap(toolObs.output);
      if (unwrappedForId && typeof unwrappedForId === 'object' && unwrappedForId.tool_call_id) {
        id = unwrappedForId.tool_call_id;
      }
    }
    return id;
  }

  function findOwningGenStep(toolObs) {
    let cur = toolObs?.parentObservationId ? tree.byId.get(toolObs.parentObservationId) : null;
    const seen = new Set();
    while (cur?.id && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.type === 'TOOL') return null;
      if (genStepByObsId.has(cur.id)) return genStepByObsId.get(cur.id);
      if (cur.id === scopeRoot.id) break;
      cur = cur.parentObservationId ? tree.byId.get(cur.parentObservationId) : null;
    }
    return null;
  }

  function isCallEntryCompatibleWithTool(entry, toolName, ownIn, ownSig) {
    if (!entry) return false;
    if (toolName && entry.name && entry.name !== toolName) return false;
    if (ownIn.hasInput && entry.hasArgs && canonicalJsonForMatch(entry.args || {}) !== ownSig) {
      return false;
    }
    return true;
  }

  function resolveToolTargetStep(toolObs, chronologicalFallback) {
    const exactCallId = extractToolCallIdFromObs(toolObs);
    const owningGenStep = findOwningGenStep(toolObs);
    const ownIn = inspectOwnToolInput(toolObs);
    const ownSig = ownIn.hasInput ? canonicalJsonForMatch(ownIn.args || {}) : null;

    // 1. Explicit ancestor GENERATION always keeps structural ownership of its child TOOL!
    //    Only supply exactCallArgs when that ancestor declared a call compatible with BOTH name AND own input;
    //    NEVER overwrite conflicting own input or jump to a sibling generation!
    if (owningGenStep) {
      if (exactCallId && owningGenStep._callArgsById?.has(exactCallId)) {
        const rec = owningGenStep._callArgsById.get(exactCallId);
        if (isCallEntryCompatibleWithTool(rec, toolObs?.name, ownIn, ownSig)) {
          return {
            exactCallId,
            indexedMatch: { step: owningGenStep, args: rec.args, hasArgs: Boolean(rec.hasArgs) },
            targetStep: owningGenStep,
            ambiguousCallId: false,
          };
        }
        return { exactCallId, indexedMatch: null, targetStep: owningGenStep, ambiguousCallId: true };
      }
      return { exactCallId, indexedMatch: null, targetStep: owningGenStep, ambiguousCallId: Boolean(exactCallId) };
    }

    // 2. Scope-wide call ID lookup (when tool has no explicit ancestor GENERATION):
    //    Verify BOTH tool name AND own-input compatibility on EVERY candidate (including singletons!)
    //    so a conflicting declaration never overwrites the tool observation's own recorded input!
    if (exactCallId) {
      const entries = scopeToolCallMap.get(exactCallId) || [];
      if (entries.length > 0) {
        const compatible = entries.filter(
          (e) => e?.step && isCallEntryCompatibleWithTool(e, toolObs?.name, ownIn, ownSig),
        );
        if (compatible.length === 0) {
          return { exactCallId, indexedMatch: null, targetStep: null, ambiguousCallId: true };
        }
        if (compatible.length === 1) {
          return { exactCallId, indexedMatch: compatible[0], targetStep: compatible[0].step, ambiguousCallId: false };
        }
        let narrowed = compatible;
        if (ownIn.hasInput) {
          const byArgs = narrowed.filter(
            (e) => e.hasArgs && canonicalJsonForMatch(e.args || {}) === ownSig,
          );
          if (byArgs.length === 1) {
            return { exactCallId, indexedMatch: byArgs[0], targetStep: byArgs[0].step, ambiguousCallId: false };
          }
          if (byArgs.length > 1) {
            narrowed = byArgs;
          }
        }
        if (chronologicalFallback) {
          const fbMatch = narrowed.find((e) => e.step === chronologicalFallback);
          if (fbMatch) {
            return { exactCallId, indexedMatch: fbMatch, targetStep: fbMatch.step, ambiguousCallId: false };
          }
        }
        return { exactCallId, indexedMatch: null, targetStep: null, ambiguousCallId: true };
      }
    }
    return { exactCallId, indexedMatch: null, targetStep: chronologicalFallback || null, ambiguousCallId: false };
  }

  function countScopeDescendantTools(wrapperObs, matchCallId = '', matchName = '') {
    let total = 0;
    let sameCall = 0;
    const sameCallTools = [];
    const q = [...(childrenByParent.get(wrapperObs.id) || [])];
    const seenQ = new Set();
    while (q.length > 0) {
      const n = q.shift();
      if (!n?.id || seenQ.has(n.id)) continue;
      seenQ.add(n.id);
      if (n.type === 'TOOL') {
        total++;
        if (matchCallId) {
          const nCid = extractToolCallIdFromObs(n);
          if (nCid === matchCallId && (!matchName || !n.name || n.name === matchName)) {
            sameCall++;
            const nIn = inspectOwnToolInput(n);
            const nArgs = nIn.args && typeof nIn.args === 'object' ? nIn.args : {};
            const rawP = String(nArgs.file_path || nArgs.path || nArgs.image_path || nArgs.filePath || '').trim();
            sameCallTools.push({
              id: n.id,
              normPath: rawP ? normalizeMediaMatchPath(rawP, extraPrefixes) : '',
              baseName: rawP ? String(pathBasename(rawP) || '').trim().toLowerCase() : '',
            });
          }
        }
        continue;
      }
      q.push(...(childrenByParent.get(n.id) || []));
    }
    return { total: Math.max(1, total), sameCall: Math.max(1, sameCall), sameCallTools };
  }

  function buildParentCandidatesForTool(toolObs, immediateParent, immediateSibCount) {
    const candidates = [];
    const seenIds = new Set();
    const myCallId = extractToolCallIdFromObs(toolObs);
    const myName = toolObs?.name || '';
    if (immediateParent?.id) {
      seenIds.add(immediateParent.id);
      const cnt = countScopeDescendantTools(immediateParent, myCallId, myName);
      candidates.push({
        obs: immediateParent,
        siblingToolCount: Math.max(1, immediateSibCount || cnt.total || 1),
        sameCallToolCount: cnt.sameCall,
        sameCallTools: cnt.sameCallTools,
      });
    }
    let cur = toolObs?.parentObservationId ? tree.byId.get(toolObs.parentObservationId) : null;
    const walkSeen = new Set();
    while (cur?.id && !walkSeen.has(cur.id)) {
      walkSeen.add(cur.id);
      if (cur.type === 'TOOL') break;
      if (isToolsWrapperObservation(cur) && !seenIds.has(cur.id)) {
        seenIds.add(cur.id);
        const cnt = countScopeDescendantTools(cur, myCallId, myName);
        candidates.push({
          obs: cur,
          siblingToolCount: cnt.total,
          sameCallToolCount: cnt.sameCall,
          sameCallTools: cnt.sameCallTools,
        });
      }
      if (cur.id === scopeRoot.id) break;
      cur = cur.parentObservationId ? tree.byId.get(cur.parentObservationId) : null;
    }
    return candidates;
  }

  function handleTool(
    toolObs,
    parentChain,
    { fallbackStep = null, siblingToolCount = 1, preOwnMatchedIdx = null } = {},
  ) {
    signalCount++;
    const { exactCallId, indexedMatch, targetStep: resolvedStep, ambiguousCallId } = resolveToolTargetStep(toolObs, fallbackStep);
    const callRec = indexedMatch || (!ambiguousCallId && exactCallId ? resolvedStep?._callArgsById?.get(exactCallId) : null);
    const exactCallArgs = callRec ? callRec.args : null;
    const hasExactCallArgs = Boolean(callRec?.hasArgs);
    let targetStep = resolvedStep;
    // Only number/insert non-pre-indexed steps immediately; pre-indexed generation stubs keep chronological step numbering
    // when their actual generation event runs in the chronological loop!
    if (targetStep && !targetStep.stepIndex && !targetStep._isPreIndexedGen) {
      targetStep.stepIndex = steps.length + 1;
      steps.push(targetStep);
    }
    let fallbackArgs = null;
    // Only fall back to same-name matching when the tool observation has NO explicit tool_call_id;
    // distinguish explicit `{}` own input from absent input, synchronize with per-step reservation,
    // and leave args unknown when multiple remaining same-name candidates have distinct arguments.
    const tcs = targetStep?.generation?.toolCalls || targetStep?._preToolCalls || null;
    if (!exactCallId && !hasExactCallArgs && Array.isArray(tcs) && tcs.length > 0) {
      const ownInput = inspectOwnToolInput(toolObs);
      if (ownInput.hasInput) {
        if (preOwnMatchedIdx != null && preOwnMatchedIdx >= 0 && preOwnMatchedIdx < tcs.length) {
          targetStep._consumedToolCallIdx?.add(preOwnMatchedIdx);
        } else {
          const ownSig = canonicalJsonForMatch(ownInput.args || {});
          const ownMatches = [];
          for (let idx = 0; idx < tcs.length; idx++) {
            const tc = tcs[idx];
            if (
              tc.name === toolObs.name &&
              !targetStep._consumedToolCallIdx?.has(idx) &&
              !(tc.id && targetStep._reservedCallIds?.has(tc.id)) &&
              !(tc.id && targetStep.tools.some((done) => done.toolCallId && done.toolCallId === tc.id)) &&
              canonicalJsonForMatch(tc.args || {}) === ownSig
            ) {
              ownMatches.push(idx);
            }
          }
          if (ownMatches.length === 1) {
            targetStep._consumedToolCallIdx?.add(ownMatches[0]);
          }
        }
      } else {
        const remIndices = [];
        for (let idx = 0; idx < tcs.length; idx++) {
          const tc = tcs[idx];
          if (
            tc.name === toolObs.name &&
            !targetStep._consumedToolCallIdx?.has(idx) &&
            !targetStep._preReservedOwnIdx?.has(idx) &&
            !(tc.id && targetStep._reservedCallIds?.has(tc.id)) &&
            !(tc.id && targetStep.tools.some((done) => done.toolCallId && done.toolCallId === tc.id))
          ) {
            remIndices.push(idx);
          }
        }
        if (remIndices.length === 1) {
          targetStep._consumedToolCallIdx?.add(remIndices[0]);
          fallbackArgs = tcs[remIndices[0]].args || null;
        } else if (remIndices.length > 1) {
          const firstSig = canonicalJsonForMatch(tcs[remIndices[0]].args || {});
          const allIdentical = remIndices.every((ri) => canonicalJsonForMatch(tcs[ri].args || {}) === firstSig);
          if (allIdentical) {
            targetStep._consumedToolCallIdx?.add(remIndices[0]);
            fallbackArgs = tcs[remIndices[0]].args || null;
          }
        }
      }
    }

    if (!targetStep) {
      targetStep = {
        stepIndex: steps.length + 1,
        generation: null,
        _callArgsById: new Map(),
        _consumedToolCallIdx: new Set(),
        _preReservedOwnIdx: new Set(),
        _reservedCallIds: new Set(),
        _deferredMedia: [],
        tools: [],
      };
      steps.push(targetStep);
    }

    const parentCandidates = buildParentCandidatesForTool(toolObs, parentChain, siblingToolCount);
    let parentClaimInfo = { matchedParentObsId: null, matchedMsgIndices: [], hasOwnMedia: false };
    const tool = parseToolObservation(toolObs, parentChain, fallbackArgs, {
      extraPrefixes,
      exactCallArgs,
      hasExactCallArgs,
      siblingToolCount,
      parentCandidates,
      onParentClaim: (info) => {
        parentClaimInfo = info;
      },
    });
    toolLatency += tool.latency;
    if (tool.name === 'execute' || tool.semanticKind === 'image_gen' || tool.semanticKind === 'mcp') {
      executeLatency += tool.latency;
    }
    if (toolObs.level === 'ERROR' || tool.status === 'error') {
      const errId = toolObs.id || `tool:${signalCount}`;
      localErrorObsIds.add(errId);
      allErrorObsIds.add(errId);
    }
    for (const pc of parentCandidates) {
      if (pc?.obs?.id) recordWrapperStep(pc.obs.id, targetStep);
    }
    if (parentClaimInfo.matchedParentObsId && parentClaimInfo.matchedMsgIndices.length > 0) {
      const claim = getWrapperClaim(parentClaimInfo.matchedParentObsId);
      for (const mi of parentClaimInfo.matchedMsgIndices) {
        claim.claimedMsgIndices.add(mi);
      }
    } else if (tool.toolCallId) {
      // Narrow callId claim strictly to the NEAREST ancestor wrapper containing a compatible (callId + name) message,
      // and record own media IDs/count so extra non-duplicate media in the same wrapper message is still salvaged!
      const ownMids = new Set((tool.media || []).map((x) => x.mediaId).filter(Boolean));
      for (const pc of parentCandidates) {
        const wObs = pc?.obs;
        if (!wObs?.id || !wObs.output) continue;
        const wMsgs = extractOutputMessages(parseAndUnwrap(wObs.output));
        if (!wMsgs) continue;
        const matchedIdx = [];
        for (let mi = 0; mi < wMsgs.length; mi++) {
          const wm = wMsgs[mi];
          if (!isWrapperToolResultMessage(wm)) continue;
          if (wm.tool_call_id !== tool.toolCallId) continue;
          if (wm.name && tool.name && wm.name !== tool.name) continue;
          matchedIdx.push(mi);
        }
        if (matchedIdx.length === 1) {
          // If multiple sibling TOOLs share this (callId, name) and THIS tool had no own media & did not claim it,
          // do NOT mark the message claimed (so wrapper salvage still preserves its media with stepIndex omitted!).
          if (pc.sameCallToolCount > 1 && !parentClaimInfo.hasOwnMedia) {
            break;
          }
          const claim = getWrapperClaim(wObs.id);
          claim.claimedMsgIndices.add(matchedIdx[0]);
          if (parentClaimInfo.hasOwnMedia) {
            claim.claimedMsgOwnInfo.set(matchedIdx[0], { ownCount: ownMids.size || tool.media.length, ownIds: ownMids });
          }
          break;
        }
        if (matchedIdx.length > 1) {
          if (ownMids.size > 0) {
            const byMid = matchedIdx.filter((mi) => {
              const toks = extractMediaTokens(wMsgs[mi]);
              return toks.some((tk) => ownMids.has(tk.mediaId));
            });
            if (byMid.length > 0) {
              const claim = getWrapperClaim(wObs.id);
              for (const mi of byMid) {
                claim.claimedMsgIndices.add(mi);
                claim.claimedMsgOwnInfo.set(mi, { ownCount: ownMids.size || tool.media.length, ownIds: ownMids });
              }
            }
          }
          break;
        }
      }
    } else if (parentClaimInfo.hasOwnMedia) {
      // Keyless own-media tool: record per-tool own media IDs & count on the nearest ancestor wrapper that carries messages
      // so 1-to-1 resized duplicates dedupe while any extra image in the same message or sibling messages stays salvaged!
      const ownMids = new Set((tool.media || []).map((x) => x.mediaId).filter(Boolean));
      for (const pc of parentCandidates) {
        const wObs = pc?.obs;
        if (!wObs?.id || !wObs.output) continue;
        const wMsgs = extractOutputMessages(parseAndUnwrap(wObs.output));
        if (!wMsgs) continue;
        const claim = getWrapperClaim(wObs.id);
        const kName = tool.name || '';
        claim.keylessOwnTools.push({ name: kName, ownCount: ownMids.size || tool.media.length, ownIds: ownMids });
        claim.keylessOwnMediaCountByName.set(kName, (claim.keylessOwnMediaCountByName.get(kName) || 0) + 1);
        claim.keylessOwnMediaTotal += 1;
        break;
      }
    }

    for (const m of tool.media) {
      if (!m.obsId && tool.id) m.obsId = tool.id;
      const producerEntry = {
        ...m,
        obsId: m.obsId || tool.id || '',
        stepIndex: targetStep.stepIndex,
        label: m.label || (tool.pathHint ? shortenWorkspacePath(tool.pathHint, extraPrefixes) : tool.summary),
        pathHint: m.path || tool.pathHint,
      };
      if (!targetStep.stepIndex && Array.isArray(targetStep._deferredMedia)) {
        targetStep._deferredMedia.push(producerEntry);
      }
      if (!globalSeenMedia.has(m.mediaId)) {
        globalSeenMedia.add(m.mediaId);
        allMedia.push(producerEntry);
        globalMediaEntries.set(m.mediaId, { item: producerEntry, authoritative: true });
      } else {
        // If a nested/later generation_input or subagent_input speculatively claimed this mediaId first,
        // upgrade that gallery entry in place with this authoritative producer tool's metadata & path!
        const prevRec = globalMediaEntries.get(m.mediaId);
        if (prevRec && !prevRec.authoritative) {
          delete prevRec.item.source;
          delete prevRec.item.tag;
          delete prevRec.item.tagKind;
          Object.assign(prevRec.item, producerEntry);
          if (!targetStep.stepIndex && Array.isArray(targetStep._deferredMedia)) {
            targetStep._deferredMedia.push(prevRec.item);
          }
          prevRec.authoritative = true;
          if (!allMedia.some((x) => x.mediaId === m.mediaId)) {
            allMedia.push(prevRec.item);
          }
        }
      }
    }

    const toolChildren = childrenByParent.get(toolObs.id) || [];
    if (toolChildren.length > 0) {
      // Only drill into a child container when it is the SOLE direct child of toolObs (and has descendants or output);
      // otherwise delegate from toolObs itself so sibling direct GENERATION/TOOL nodes are never dropped.
      // Traverse full acyclic tree with visitedSubScopes cycle protection (no arbitrary depth truncation).
      const sole = toolChildren.length === 1 ? toolChildren[0] : null;
      const soleIsContainer = Boolean(
        sole &&
        (sole.type === 'CHAIN' || sole.type === 'SPAN' || sole.type === 'AGENT') &&
        ((childrenByParent.get(sole.id) || []).length > 0 || Boolean(sole.output)),
      );
      const subRoot = soleIsContainer ? sole : toolObs;
      if (subRoot?.id && !visitedSubScopes.has(subRoot.id)) {
        visitedSubScopes.add(subRoot.id);
        const subConv = buildConversationForScope(subRoot, tree, globalSeenMedia, depth + 1, {
          ...ctx,
          visitedSubScopes,
          scopeErrorIdsMap,
        });
        // Always merge sub-scope media into parent allMedia even if sub-scope had 0 steps & no finalAnswer (e.g. media-only tools wrapper!)
        for (const sm of subConv.allMedia) {
          if (!allMedia.some((x) => x.mediaId === sm.mediaId)) {
            allMedia.push(sm);
          }
        }
        // Roll up subagent tokens & call counts into trace-level totals (keeping wall-clock totalLatency un-inflated
        // and deduplicating error observation IDs so a shared ERROR toolObs/subRoot is never double-counted!)
        if (subConv.metrics) {
          subTokenTotals.input += subConv.metrics.tokens.input || 0;
          subTokenTotals.output += subConv.metrics.tokens.output || 0;
          subTokenTotals.cacheRead += subConv.metrics.tokens.cacheRead || 0;
          subTokenTotals.cacheWrite += subConv.metrics.tokens.cacheWrite || 0;
          subTokenTotals.reasoning += subConv.metrics.tokens.reasoning || 0;
          subTokenTotals.total += subConv.metrics.tokens.total || 0;
          subGenerationCount += subConv.metrics.generationCount || 0;
          subToolCount += subConv.metrics.toolCount || 0;
          subNoiseCount += subConv.metrics.noiseCount || 0;
          subSignalCount += subConv.metrics.signalCount || 0;
        }
        const subErrIds = scopeErrorIdsMap.get(subConv);
        if (subErrIds) {
          for (const eid of subErrIds) allErrorObsIds.add(eid);
        }
        if (subConv.steps.length > 0 || subConv.finalAnswer) {
          tool.subagentConversation = subConv;
        }
      }
    }

    targetStep.tools.push(tool);
    return targetStep;
  }

  // Standalone single-LLM, root-TOOL, or standalone EVALUATOR trace
  let rootInitialStep = null;
  let rootAlreadyHandledChildren = false;
  if (scopeRoot.type === 'GENERATION') {
    rootInitialStep = handleGeneration(scopeRoot, null);
    genStepByObsId.set(scopeRoot.id, rootInitialStep);
  } else if (depth === 0 && scopeRoot.type === 'TOOL') {
    rootInitialStep = handleTool(scopeRoot, null);
    // handleTool already traversed scopeRoot's children into tool.subagentConversation
    rootAlreadyHandledChildren = true;
  } else if (scopeRoot.type === 'EVALUATOR') {
    recordEvaluatorObs(scopeRoot);
  }

  // Collect all scope-level GENERATION & TOOL events (continuing below GENERATION so nested TOOLs aren't lost;
  // stopping at TOOL so each TOOL owns its subagent conversation subtree).
  const scopeEvents = [];
  const handledObsIds = new Set();

  function hasDescendantTool(startNode) {
    const q = [...(childrenByParent.get(startNode.id) || [])];
    const seenQ = new Set();
    while (q.length > 0) {
      const n = q.shift();
      if (!n?.id || seenQ.has(n.id)) continue;
      seenQ.add(n.id);
      if (n.type === 'TOOL') return true;
      q.push(...(childrenByParent.get(n.id) || []));
    }
    return false;
  }

  function registerToolsWrapperWithToolDesc(wrapObs) {
    if (!wrapObs?.id || !wrapObs.output) return;
    scopeToolsWrappersWithToolDesc.set(wrapObs.id, wrapObs);
    const waKey = `wa:${wrapObs.id}`;
    if (!handledObsIds.has(waKey)) {
      handledObsIds.add(waKey);
      scopeEvents.push({ kind: 'wrapper_anchor', obs: wrapObs, parent: null, siblingToolCount: 1 });
    }
  }

  function synthesizeToolsFromChildlessWrapper(wrapObs) {
    if (!wrapObs?.output) return [];
    const parsedOut = parseAndUnwrap(wrapObs.output);
    const wrapMsgs = extractOutputMessages(parsedOut);
    if (!wrapMsgs || wrapMsgs.length === 0) return [];

    // Parse wrapper input tool_call descriptors (e.g. `[{"name":"deliver","args":{...},"id":"call_...","type":"tool_call"}]`)
    const parsedIn = wrapObs.input ? parseAndUnwrap(wrapObs.input) : null;
    const rawInList = Array.isArray(parsedIn)
      ? parsedIn
      : (Array.isArray(parsedIn?.tool_calls) ? parsedIn.tool_calls : (parsedIn && typeof parsedIn === 'object' ? [parsedIn] : []));
    const inputCalls = rawInList.filter(
      (c) => c && typeof c === 'object' && typeof c.name === 'string' && c.name.trim(),
    );

    const namedToolMsgs = wrapMsgs.filter((m) => {
      if (!m || typeof m !== 'object') return false;
      const role = getMessageSemanticRole(m);
      if (role !== 'tool') return false;
      if (typeof m.name !== 'string' || !m.name.trim()) return false;
      const artKind = String(m.artifact?.kind || '');
      return (
        inputCalls.length > 0 ||
        artKind === 'deliver_deferred' ||
        artKind === 'delivery_receipt'
      );
    });
    if (namedToolMsgs.length === 0) return [];

    const baseMeta = normalizeMetadata(wrapObs.metadata);
    const perLatency = namedToolMsgs.length === 1
      ? Number(wrapObs.latency || 0)
      : Number(wrapObs.latency || 0) / namedToolMsgs.length;

    return namedToolMsgs.map((m, idx) => {
      const matchedCall =
        (m.tool_call_id ? inputCalls.find((c) => c.id === m.tool_call_id) : null) ||
        inputCalls.find((c) => c.name === m.name) ||
        null;
      const callArgs =
        matchedCall && matchedCall.args && typeof matchedCall.args === 'object' && !Array.isArray(matchedCall.args)
          ? matchedCall.args
          : null;
      return {
        id: namedToolMsgs.length === 1 ? wrapObs.id : `${wrapObs.id}#${idx}`,
        traceId: wrapObs.traceId,
        parentObservationId: wrapObs.parentObservationId || null,
        type: 'TOOL',
        name: m.name,
        startTime: wrapObs.startTime,
        endTime: wrapObs.endTime,
        latency: perLatency,
        level: wrapObs.level || 'DEFAULT',
        statusMessage: wrapObs.statusMessage || '',
        input: callArgs,
        output: m,
        metadata: {
          ...baseMeta,
          ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
          _synthesizedFromToolsWrapper: true,
        },
      };
    });
  }

  function collectScopeSignals(wrapperNode, { defaultParent = null } = {}) {
    const found = [];
    const stack = [...(childrenByParent.get(wrapperNode.id) || [])];
    const seen = new Set();
    while (stack.length > 0) {
      const cur = stack.shift();
      if (!cur?.id || seen.has(cur.id)) continue;
      seen.add(cur.id);
      // Always prefer the observation's ACTUAL immediate parent wrapper over an outer wrapper!
      const actualParent = tree.byId.get(cur.parentObservationId) || defaultParent || null;
      if (cur.type === 'GENERATION') {
        found.push({ kind: 'generation', obs: cur, parent: actualParent });
        // Still inspect children of GENERATION in case a TOOL is nested under it
        stack.push(...(childrenByParent.get(cur.id) || []));
      } else if (cur.type === 'TOOL') {
        found.push({ kind: 'tool', obs: cur, parent: actualParent });
      } else if (cur.type === 'EVALUATOR') {
        recordEvaluatorObs(cur);
        stack.push(...(childrenByParent.get(cur.id) || []));
      } else {
        noiseCount++;
        if (isToolsWrapperObservation(cur)) {
          if (!hasDescendantTool(cur)) {
            const synthTools = synthesizeToolsFromChildlessWrapper(cur);
            if (synthTools.length > 0) {
              for (const st of synthTools) {
                found.push({ kind: 'tool', obs: st, parent: cur });
              }
            } else {
              found.push({ kind: 'media_wrapper', obs: cur, parent: null });
            }
          } else if (cur.output) {
            registerToolsWrapperWithToolDesc(cur);
          }
        }
        stack.push(...(childrenByParent.get(cur.id) || []));
      }
    }
    return found;
  }

  function pushCollectedEvents(found) {
    const toolCountByParent = new Map();
    for (const it of found) {
      if (it.kind === 'tool' || it.obs.type === 'TOOL') {
        const pk = it.parent?.id || '__none__';
        toolCountByParent.set(pk, (toolCountByParent.get(pk) || 0) + 1);
      }
    }
    for (const it of found) {
      if (it.kind === 'media_wrapper') {
        const mwKey = `mw:${it.obs.id}`;
        if (handledObsIds.has(mwKey)) continue;
        handledObsIds.add(mwKey);
        scopeEvents.push({ kind: 'media_wrapper', obs: it.obs, parent: null, siblingToolCount: 1 });
        continue;
      }
      if (handledObsIds.has(it.obs.id)) continue;
      handledObsIds.add(it.obs.id);
      const pk = it.parent?.id || '__none__';
      scopeEvents.push({
        kind: it.obs.type === 'GENERATION' ? 'generation' : 'tool',
        obs: it.obs,
        parent: it.parent,
        siblingToolCount: it.obs.type === 'TOOL' ? Math.max(1, toolCountByParent.get(pk) || 1) : 1,
      });
    }
  }

  if (!rootAlreadyHandledChildren) {
    const directToolCount = directChildren.filter((c) => c?.type === 'TOOL').length;
    const scopeRootAsToolsParent = isToolsWrapperObservation(scopeRoot) ? scopeRoot : null;
    const scopeRootAsModelParent = isModelWrapperObservation(scopeRoot) ? scopeRoot : null;
    if (scopeRootAsToolsParent && scopeRoot.output) {
      if (!hasDescendantTool(scopeRoot)) {
        const mwKey = `mw:${scopeRoot.id}`;
        handledObsIds.add(mwKey);
        scopeEvents.push({ kind: 'media_wrapper', obs: scopeRoot, parent: null, siblingToolCount: 1 });
      } else {
        registerToolsWrapperWithToolDesc(scopeRoot);
      }
    }
    for (const child of directChildren) {
      if (!child?.id || handledObsIds.has(child.id)) continue;
      if (child.type === 'GENERATION') {
        handledObsIds.add(child.id);
        scopeEvents.push({ kind: 'generation', obs: child, parent: scopeRootAsModelParent, siblingToolCount: 1 });
        pushCollectedEvents(collectScopeSignals(child));
        continue;
      }
      if (child.type === 'TOOL') {
        handledObsIds.add(child.id);
        scopeEvents.push({
          kind: 'tool',
          obs: child,
          parent: scopeRootAsToolsParent,
          siblingToolCount: Math.max(1, directToolCount),
        });
        continue;
      }

      if (child.type === 'EVALUATOR') {
        handledObsIds.add(child.id);
        recordEvaluatorObs(child);
        pushCollectedEvents(collectScopeSignals(child));
        continue;
      }

      if (isModelWrapperObservation(child)) {
        noiseCount++;
        pushCollectedEvents(collectScopeSignals(child, { defaultParent: child }));
        continue;
      }

      if (isToolsWrapperObservation(child)) {
        noiseCount++;
        const found = collectScopeSignals(child, { defaultParent: child });
        const hasToolChild = found.some((x) => x.kind === 'tool' || x.obs.type === 'TOOL');
        if (found.length > 0) {
          pushCollectedEvents(found);
        }
        // If tools wrapper has NO TOOL child: first check for middleware-intercepted named tool results
        // (e.g. deferred deliver returning quality-gate feedback), otherwise preserve wrapper media output.
        if (!hasToolChild) {
          const synthTools = synthesizeToolsFromChildlessWrapper(child);
          if (synthTools.length > 0) {
            pushCollectedEvents(synthTools.map((st) => ({ kind: 'tool', obs: st, parent: child })));
          } else {
            const mwKey = `mw:${child.id}`;
            if (!handledObsIds.has(mwKey)) {
              handledObsIds.add(mwKey);
              scopeEvents.push({ kind: 'media_wrapper', obs: child, parent: null, siblingToolCount: 1 });
            }
          }
        } else if (child.output) {
          registerToolsWrapperWithToolDesc(child);
        }
        continue;
      }

      if (isNoiseObservation(child, extraNoiseRegexes)) {
        noiseCount++;
        // Even when a wrapper matches noise patterns (e.g. extraNoisePatterns), keep collecting valid GENERATION/TOOL descendants!
        pushCollectedEvents(collectScopeSignals(child));
        continue;
      }

      noiseCount++;
      pushCollectedEvents(collectScopeSignals(child));
    }
  }

  // Sort ALL scope events chronologically.
  // Pre-pass (read-only):
  // 1) Pre-index generation call IDs & obsId->step map;
  // 2) Reserve explicit tool_call_ids ONLY on their resolved target step (so duplicate IDs across generations never collide);
  // 3) Pre-reserve uniquely matching own-input args (including explicit `{}`) for keyless sibling tools.
  scopeEvents.sort((a, b) => String(a.obs.startTime || '').localeCompare(String(b.obs.startTime || '')));
  const preGenStepByIdx = new Map();
  const preGenOutByIdx = new Map();

  scopeEvents.forEach((ev, idx) => {
    if (ev.kind === 'generation') {
      const seenAnc = new Set();
      let curAnc = ev.parent;
      while (curAnc?.id && !seenAnc.has(curAnc.id)) {
        if (curAnc.id === scopeRoot?.id && !isModelWrapperObservation(scopeRoot)) break;
        seenAnc.add(curAnc.id);
        genCountByParent.set(curAnc.id, (genCountByParent.get(curAnc.id) || 0) + 1);
        if (curAnc.id === scopeRoot?.id) break;
        curAnc = curAnc.parentObservationId ? tree.byId.get(curAnc.parentObservationId) : null;
      }
      const out = parseGenerationOutput(ev.obs.output);
      const stubStep = {
        stepIndex: 0,
        generation: null,
        _isPreIndexedGen: true,
        _callArgsById: new Map(),
        _consumedToolCallIdx: new Set(),
        _preReservedOwnIdx: new Set(),
        _reservedCallIds: new Set(),
        _deferredMedia: [],
        _preToolCalls: out.toolCalls,
        tools: [],
      };
      for (const tc of out.toolCalls) {
        if (tc.id) {
          const entry = { name: tc.name || '', args: tc.args, hasArgs: Boolean(tc.hasArgs) };
          stubStep._callArgsById.set(tc.id, entry);
          registerScopeToolCall(tc.id, { step: stubStep, name: tc.name || '', args: tc.args, hasArgs: Boolean(tc.hasArgs) });
        }
      }
      preGenStepByIdx.set(idx, stubStep);
      preGenOutByIdx.set(idx, out);
      if (ev.obs?.id) genStepByObsId.set(ev.obs.id, stubStep);
    }
  });

  // Pass 2: reserve explicit tool_call_ids scoped to each resolved target step
  let preResGenStep = rootInitialStep?.generation ? rootInitialStep : null;
  scopeEvents.forEach((ev, idx) => {
    if (ev.kind === 'generation') {
      preResGenStep = preGenStepByIdx.get(idx) || null;
      return;
    }
    if (ev.kind === 'tool') {
      const cid = extractToolCallIdFromObs(ev.obs);
      if (!cid) return;
      const { targetStep: resolvedStep } = resolveToolTargetStep(ev.obs, preResGenStep);
      if (resolvedStep && resolvedStep._callArgsById?.has(cid)) {
        resolvedStep._reservedCallIds?.add(cid);
      }
    }
  });

  // Pass 3: pre-reserve unique own-input matches for keyless tools using the exact same step-resolution order as handleTool
  const preOwnMatchedIdxByEv = new Map();
  let preCurGenStep = rootInitialStep?.generation ? rootInitialStep : null;
  scopeEvents.forEach((ev, idx) => {
    if (ev.kind === 'generation') {
      preCurGenStep = preGenStepByIdx.get(idx) || null;
      return;
    }
    if (ev.kind === 'tool') {
      if (extractToolCallIdFromObs(ev.obs)) return;
      const ownInput = inspectOwnToolInput(ev.obs);
      if (!ownInput.hasInput) return;
      const { targetStep: preTargetStep } = resolveToolTargetStep(ev.obs, preCurGenStep);
      if (!preTargetStep) return;
      const tcs = preTargetStep._preToolCalls || preTargetStep.generation?.toolCalls || [];
      const ownSig = canonicalJsonForMatch(ownInput.args || {});
      const matches = [];
      for (let ti = 0; ti < tcs.length; ti++) {
        const tc = tcs[ti];
        if (
          tc.name === ev.obs.name &&
          !(tc.id && preTargetStep._reservedCallIds?.has(tc.id)) &&
          !preTargetStep._preReservedOwnIdx?.has(ti) &&
          canonicalJsonForMatch(tc.args || {}) === ownSig
        ) {
          matches.push(ti);
        }
      }
      if (matches.length === 1) {
        preTargetStep._preReservedOwnIdx?.add(matches[0]);
        preOwnMatchedIdxByEv.set(idx, matches[0]);
      }
    }
  });

  // Single chronological pass: tools register produced media at their true step BEFORE subsequent generations scan inputs,
  // and consecutive keyless tools before G1 (or in tool-only traces) group into their own standalone step instead of attaching to future generations.
  let lastActiveStep = rootInitialStep;
  let lastProcessedGenStep = rootInitialStep?.generation ? rootInitialStep : null;
  scopeEvents.forEach((ev, idx) => {
    if (ev.kind === 'generation') {
      lastActiveStep = handleGeneration(ev.obs, ev.parent, preGenStepByIdx.get(idx), preGenOutByIdx.get(idx));
      lastProcessedGenStep = lastActiveStep;
    } else if (ev.kind === 'tool') {
      const usedStep = handleTool(ev.obs, ev.parent, {
        fallbackStep: lastActiveStep,
        siblingToolCount: ev.siblingToolCount,
        preOwnMatchedIdx: preOwnMatchedIdxByEv.has(idx) ? preOwnMatchedIdxByEv.get(idx) : null,
      });
      // Only a true standalone tool step (NOT an early pre-indexed future generation stub!) may become lastActiveStep
      if (!lastActiveStep && usedStep && !usedStep.generation && !usedStep._isPreIndexedGen) {
        lastActiveStep = usedStep;
      }
    } else if (ev.kind === 'wrapper_anchor') {
      if (ev.obs?.id && !wrapperAnchorStepById.has(ev.obs.id)) {
        wrapperAnchorStepById.set(ev.obs.id, lastActiveStep || null);
      }
    } else if (ev.kind === 'media_wrapper') {
      const parsedWrap = parseAndUnwrap(ev.obs.output);
      const wrapMsgs = extractOutputMessages(parsedWrap);
      // Prefer explicit ancestor GENERATION first over chronological lastActiveStep (parallel G2 protection)
      const fallbackWrapStep = findOwningGenStep(ev.obs) || lastActiveStep || null;
      if (wrapMsgs) {
        const toolRoleMsgs = wrapMsgs.filter((m) => isWrapperToolResultMessage(m));
        for (const tm of toolRoleMsgs) {
          let msgStep = null;
          let hasAmbiguousStepCands = false;
          if (tm.tool_call_id) {
            const cands = (scopeToolCallMap.get(tm.tool_call_id) || []).filter(
              (e) => e?.step && (!tm.name || !e.name || e.name === tm.name),
            );
            const uniqSteps = [...new Set(cands.map((e) => e.step))];
            if (uniqSteps.length === 1) msgStep = uniqSteps[0];
            else if (uniqSteps.length > 1) hasAmbiguousStepCands = true;
          }
          const stepRef = msgStep || (hasAmbiguousStepCands ? null : fallbackWrapStep);
          const stepIdx = stepRef?.stepIndex > 0 ? stepRef.stepIndex : 0;
          const extraMedia = [
            ...extractMediaTokens(tm),
            ...extractArtifactImages(tm, { toolCallId: tm.tool_call_id || '', toolName: tm.name || '', extraPrefixes }),
          ];
          for (const m of extraMedia) {
            registerAuthoritativeWrapperMedia(m, {
              obsId: ev.obs.id || '',
              stepIndex: stepIdx,
              stepRef,
              label: `${ev.obs.name || 'tools'} 输出图片`,
            });
          }
        }
      } else if (!(parsedWrap && typeof parsedWrap === 'object' && !Array.isArray(parsedWrap) && 'messages' in parsedWrap)) {
        const extraMedia = [
          ...extractMediaTokens(ev.obs.output),
          ...extractArtifactImages(ev.obs.output, { extraPrefixes }),
        ];
        const wrapStepIdx = fallbackWrapStep?.stepIndex > 0 ? fallbackWrapStep.stepIndex : 0;
        for (const m of extraMedia) {
          registerAuthoritativeWrapperMedia(m, {
            obsId: ev.obs.id || '',
            stepIndex: wrapStepIdx,
            stepRef: fallbackWrapStep,
            label: `${ev.obs.name || 'tools'} 输出图片`,
          });
        }
      }
    }
  });

  // Defensive: ensure any pre-indexed stub that somehow received tools without hitting handleGeneration is still numbered
  // BEFORE wrapper salvage resolves finalized stepIndex values.
  for (const stub of preGenStepByIdx.values()) {
    if (!stub.stepIndex && stub.tools.length > 0) {
      stub.stepIndex = steps.length + 1;
      steps.push(stub);
      for (const mi of stub._deferredMedia || []) {
        if (!mi.stepIndex) mi.stepIndex = stub.stepIndex;
      }
    }
  }

  // Salvage unowned or extra tool-result media from tools wrappers that ALSO had TOOL descendants:
  // - Uses shared `isWrapperToolResultMessage` (also covering roleless, keyless `{ name, content }` tool results).
  // - Reconciles strictly per media item (deduped by mediaId via globalSeenMedia / explicit thumbnail link;
  //   NEVER suppresses a distinct mediaId solely because image counts match!).
  // - Resolves stepIndex PER MESSAGE (by message tool_call_id + name first); when a wrapper spans multiple
  //   distinct steps (`attachedSteps.size > 1`) and a message is ambiguous, omits stepIndex (0) rather than guessing!
  for (const wrapObs of scopeToolsWrappersWithToolDesc.values()) {
    const parsedWrap = parseAndUnwrap(wrapObs.output);
    const wrapMsgs = extractOutputMessages(parsedWrap);
    const claim = wrapperClaimState.get(wrapObs.id) || null;

    let fallbackWrapStep = null;
    const attachedSteps = wrapperStepsById.get(wrapObs.id);
    const spansMultipleSteps = Boolean(attachedSteps && attachedSteps.size > 1);
    if (attachedSteps && attachedSteps.size === 1) {
      fallbackWrapStep = [...attachedSteps][0];
    }
    if (!fallbackWrapStep && !spansMultipleSteps) {
      fallbackWrapStep = findOwningGenStep(wrapObs);
    }
    if (!fallbackWrapStep && !spansMultipleSteps) {
      fallbackWrapStep = wrapperAnchorStepById.get(wrapObs.id) || null;
    }

    // Non-message direct media output on a tools wrapper that ALSO had TOOL descendants:
    // salvage directly (deduped by mediaId / explicit thumbnail link) using the unique step or omitting stepIndex!
    if (!wrapMsgs) {
      if (!(parsedWrap && typeof parsedWrap === 'object' && !Array.isArray(parsedWrap) && 'messages' in parsedWrap)) {
        const directMedia = [
          ...extractMediaTokens(wrapObs.output),
          ...extractArtifactImages(wrapObs.output, { extraPrefixes }),
        ].filter((item) => {
          const origRef = item?.originalMediaId || item?.sourceMediaId || item?.thumbnailOf || '';
          return !(origRef && globalSeenMedia.has(origRef));
        });
        const stepIdx = fallbackWrapStep?.stepIndex > 0 ? fallbackWrapStep.stepIndex : 0;
        for (const item of directMedia) {
          registerAuthoritativeWrapperMedia(item, {
            obsId: wrapObs.id || '',
            stepIndex: stepIdx,
            stepRef: fallbackWrapStep,
            label: `${wrapObs.name || 'tools'} 输出图片`,
          });
        }
      }
      continue;
    }

    for (let msgIdx = 0; msgIdx < wrapMsgs.length; msgIdx++) {
      const m = wrapMsgs[msgIdx];
      if (!isWrapperToolResultMessage(m)) continue;
      if (claim?.claimedMsgIndices.has(msgIdx) && !claim.claimedMsgOwnInfo?.has(msgIdx)) {
        // Claimed by a TOOL that had NO own media and already extracted ALL media from this exact message.
        continue;
      }

      const msgTokens = extractMediaTokens(m);
      const msgArtifacts = extractArtifactImages(m, {
        toolCallId: m.tool_call_id || '',
        toolName: m.name || '',
        extraPrefixes,
      });
      if (msgTokens.length === 0 && msgArtifacts.length === 0) continue;

      const itemsToRegister = [...msgTokens, ...msgArtifacts].filter((item) => {
        const origRef = item?.originalMediaId || item?.sourceMediaId || item?.thumbnailOf || '';
        return !(origRef && globalSeenMedia.has(origRef));
      });
      if (itemsToRegister.length === 0) continue;

      // Resolve step PER MESSAGE first (by tool_call_id + name in scopeToolCallMap); distinguish no-match vs ambiguous multi-step!
      let msgStep = null;
      let hasAmbiguousStepCands = false;
      if (m.tool_call_id) {
        const cands = (scopeToolCallMap.get(m.tool_call_id) || []).filter(
          (e) => e?.step && (!m.name || !e.name || e.name === m.name),
        );
        const uniqSteps = [...new Set(cands.map((e) => e.step))];
        if (uniqSteps.length === 1) {
          msgStep = uniqSteps[0];
        } else if (uniqSteps.length > 1) {
          hasAmbiguousStepCands = true;
        }
      }
      const stepRef = msgStep || (hasAmbiguousStepCands ? null : fallbackWrapStep);
      const stepIdx = stepRef?.stepIndex > 0 ? stepRef.stepIndex : 0;

      for (const item of itemsToRegister) {
        registerAuthoritativeWrapperMedia(item, {
          obsId: wrapObs.id || '',
          stepIndex: stepIdx,
          stepRef,
          label: `${wrapObs.name || 'tools'} 输出图片`,
        });
      }
    }
  }

  const lastGenUserText = lastProcessedGenStep?._lastUserText || '';
  const lastGenUserId = lastProcessedGenStep?._lastUserId || '';
  const lastGenUserCount = Number(lastProcessedGenStep?._userMsgCount || 0);
  const lastGenHistoryUpToLastUser = Array.isArray(lastProcessedGenStep?._historyUpToLastUser)
    ? lastProcessedGenStep._historyUpToLastUser
    : [];
  for (const s of steps) {
    delete s._callArgsById;
    delete s._consumedToolCallIdx;
    delete s._preReservedOwnIdx;
    delete s._reservedCallIds;
    delete s._preToolCalls;
    delete s._isPreIndexedGen;
    delete s._deferredMedia;
    delete s._lastUserText;
    delete s._lastUserId;
    delete s._userMsgCount;
    delete s._historyUpToLastUser;
  }
  linkOpeningInputMedia(opening, allMedia, extraPrefixes);

  // Detect trace-level / root / wrapper errors (prefer level === 'ERROR'; text fallback strips English & Chinese negations).
  // Pick a single representative `traceError` for display, while deduplicating EVERY distinct error observation ID via Set.add!
  let traceError = null;
  const rootStatusTxt = String(scopeRoot.statusMessage || '').trim();
  const rootStatusStripped = rootStatusTxt
    .replace(/\b(?:without|no|zero|0)\s+(?:any\s+)?(?:errors?|exceptions?|failures?|issues?)\b/gi, '')
    .replace(/(?:无|没有|未(?:出现|发生|检测到|发现|见|报)|零|0\s*个?)\s*(?:任何)?(?:异常|报错|错误|失败)/g, '');
  const rootStatusLooksError = Boolean(
    rootStatusStripped &&
    /(?:\b(?:error|fail(?:ed|ure)?|exception|abort(?:ed)?|user_stopped|timed?\s*out|cancel(?:led|ed)?|crash(?:ed)?|traceback)\b|异常|失败|已停止)/i.test(rootStatusStripped),
  );
  if (scopeRoot.level === 'ERROR' || rootStatusLooksError) {
    const errId = scopeRoot.id || `traceErr:${scopeRoot.id}`;
    traceError = {
      level: scopeRoot.level || 'ERROR',
      statusMessage: rootStatusTxt || 'Trace 执行异常终止',
      obsId: scopeRoot.id,
      obsName: scopeRoot.name || 'LangGraph',
      obsType: scopeRoot.type || 'SPAN',
    };
    localErrorObsIds.add(errId);
    allErrorObsIds.add(errId);
  }
  if (!rootAlreadyHandledChildren) {
    const stackErr = [...directChildren];
    const seenErr = new Set();
    while (stackErr.length > 0) {
      const cur = stackErr.shift();
      if (!cur?.id || seenErr.has(cur.id)) continue;
      seenErr.add(cur.id);
      if (cur.type !== 'GENERATION' && cur.type !== 'TOOL' && cur.level === 'ERROR') {
        if (!traceError) {
          traceError = {
            level: 'ERROR',
            statusMessage: String(cur.statusMessage || `${cur.name || cur.type} 执行报错`),
            obsId: cur.id,
            obsName: cur.name || cur.type,
            obsType: cur.type || 'SPAN',
          };
        }
        localErrorObsIds.add(cur.id);
        allErrorObsIds.add(cur.id);
      }
      if (cur.type !== 'TOOL') {
        stackErr.push(...(childrenByParent.get(cur.id) || []));
      }
    }
  }

  // Determine final answer strictly from the LATEST decisive state of this turn:
  // 1. If root output is a message / messages sequence, inspect messages after the last user message FIRST:
  //    a trailing tool message, trailing new user turn (after prior assistant/tool history or mismatching lastGen's user prompt),
  //    or assistant/role-less model message with pending tool calls is decisive empty (`''`).
  //    (When scopeRoot itself is a TOOL or tools wrapper acting as a subagent container, ignore its own raw return value
  //     and let its child GENERATION or explicit assistant message decide finalAnswer.)
  // 2. For conversation containers (`!isToolScopeRoot`), an explicit non-empty plain text/object root.output
  //    wins even when an earlier generation emitted tool calls.
  // 3. Otherwise fall back to the chronologically LAST processed generation (`lastProcessedGenStep`) when it has no pending tool calls.
  let finalAnswer = '';
  const isToolScopeRoot = scopeRoot.type === 'TOOL' || isToolsWrapperObservation(scopeRoot);
  const parsedOut = scopeRoot.output ? parseAndUnwrap(scopeRoot.output) : null;
  const rootMsgs = extractOutputMessages(parsedOut);
  const lastGenHasPendingCalls = Boolean(lastProcessedGenStep?.generation?.toolCalls && lastProcessedGenStep.generation.toolCalls.length > 0);
  const lastGenCleanText = Boolean(
    lastProcessedGenStep?.generation?.text &&
    lastProcessedGenStep.tools.length === 0 &&
    !lastGenHasPendingCalls,
  ) ? lastProcessedGenStep.generation.text : '';

  let rootDecidedEmpty = false;
  if (rootMsgs) {
    let lastUserIdx = -1;
    for (let i = rootMsgs.length - 1; i >= 0; i--) {
      const r = getMessageSemanticRole(rootMsgs[i]);
      if (r === 'user' || r === 'human') {
        lastUserIdx = i;
        break;
      }
    }
    for (let i = rootMsgs.length - 1; i > lastUserIdx; i--) {
      const m = rootMsgs[i];
      if (!m || typeof m !== 'object') continue;
      const role = getMessageSemanticRole(m);
      if (role === 'system' || role === 'developer') continue;
      if (role === 'tool' || role === 'function' || m.tool_call_id || isWrapperToolResultMessage(m)) {
        if (isToolScopeRoot) {
          // Stop at trailing tool-result boundary inside a tool/tools container so older assistant
          // tool-calling messages do NOT override the child scope's final GENERATION answer!
          break;
        }
        rootDecidedEmpty = true;
        break;
      }
      if (role === 'user' || role === 'human') break;
      const isExplicitAssistant = role === 'assistant' || role === 'ai';
      const isRolelessModelMsg =
        !isToolScopeRoot && !role && (Array.isArray(m.tool_calls) || messageHasPendingToolCalls(m));
      if (!isExplicitAssistant && !isRolelessModelMsg) continue;
      if (messageHasPendingToolCalls(m)) {
        rootDecidedEmpty = true;
        break;
      }
      const txt = extractTextFromContent(m.content);
      if (txt) {
        finalAnswer = txt;
        break;
      }
    }
    // User-turn boundary guard: whenever rootMsgs did NOT produce a decisive final answer after lastUserIdx
    // (including trailing system/developer messages OR trailing empty assistant `""` messages!), verify that
    // the fallback generation actually belonged to this user turn. Explicit matching message IDs (`idExactMatch`)
    // take precedence over text-repetition heuristics so legitimate repeated answers ("收到") are preserved!
    if (!finalAnswer && !rootDecidedEmpty && lastUserIdx >= 0) {
      let rootUserCount = 0;
      for (let i = 0; i <= lastUserIdx; i++) {
        const pr = getMessageSemanticRole(rootMsgs[i]);
        if (pr === 'user' || pr === 'human') rootUserCount++;
      }
      const lastRootUserMsg = rootMsgs[lastUserIdx];
      const lastRootUserText = extractTextFromContent(lastRootUserMsg?.content);
      const lastRootUserId = String(lastRootUserMsg?.id || lastRootUserMsg?.message_id || lastRootUserMsg?.msg_id || '').trim();
      const hasPriorTurnActivity = rootMsgs.slice(0, lastUserIdx).some((pm) => {
        const pr = getMessageSemanticRole(pm);
        return pr === 'assistant' || pr === 'ai' || pr === 'tool' || pr === 'function' || Boolean(pm?.tool_call_id);
      });
      const idExactMatch = Boolean(lastRootUserId && lastGenUserId && lastRootUserId === lastGenUserId);
      const idMismatch = Boolean(lastRootUserId && lastGenUserId && lastRootUserId !== lastGenUserId);
      const textMismatch = Boolean(lastRootUserText && lastGenUserText && lastRootUserText !== lastGenUserText);
      const genAnswerAlreadyInPriorHistory = Boolean(
        lastGenCleanText &&
        rootMsgs.slice(0, lastUserIdx).some((pm) => {
          const pr = getMessageSemanticRole(pm);
          return (pr === 'assistant' || pr === 'ai') && extractTextFromContent(pm?.content) === lastGenCleanText;
        }),
      );
      const genSawPriorPrefixOnly = Boolean(
        hasPriorTurnActivity && rootUserCount > 1 && lastGenUserCount > 0 && lastGenUserCount < rootUserCount,
      );
      if (idExactMatch) {
        // Authoritative message ID match proves the generation answered this exact user turn (even if answer text repeats).
      } else if (idMismatch) {
        rootDecidedEmpty = true;
      } else {
        // Without explicit IDs, compare normalized conversation history up through lastUserIdx FIRST:
        // - Full-history exact match OR an unambiguous suffix match (sliding window matching ONLY the current user turn
        //   and NO earlier user turn in rootMsgs) authoritatively proves this generation answered the current turn!
        // - Only fall back to repeated-answer / user-count heuristics when history alignment is ambiguous or absent.
        const rootHistSeq = [];
        for (let i = 0; i <= lastUserIdx; i++) {
          const pm = rootMsgs[i];
          if (!pm || typeof pm !== 'object') continue;
          const pr = getMessageSemanticRole(pm);
          if (pr === 'system' || pr === 'developer') continue;
          let normRole = '';
          if (pr === 'user' || pr === 'human') normRole = 'user';
          else if (pr === 'assistant' || pr === 'ai') normRole = 'assistant';
          else if (pr === 'tool' || pr === 'function' || pm.tool_call_id || isWrapperToolResultMessage(pm)) normRole = 'tool';
          else continue;
          rootHistSeq.push({ role: normRole, text: extractTextFromContent(pm.content) });
        }
        const seqMatchesAt = (rootSeq, genSeq, endPos) => {
          if (!genSeq.length || endPos + 1 < genSeq.length) return false;
          const offset = endPos - genSeq.length + 1;
          for (let k = 0; k < genSeq.length; k++) {
            if (rootSeq[offset + k].role !== genSeq[k].role || rootSeq[offset + k].text !== genSeq[k].text) {
              return false;
            }
          }
          return true;
        };
        const curEndPos = rootHistSeq.length - 1;
        const genHist = lastGenHistoryUpToLastUser;
        const matchesCurrentEnd = Boolean(
          curEndPos >= 0 &&
          rootHistSeq[curEndPos].role === 'user' &&
          genHist.length > 0 &&
          seqMatchesAt(rootHistSeq, genHist, curEndPos),
        );
        const fullHistoryExactMatch = Boolean(matchesCurrentEnd && genHist.length === rootHistSeq.length);
        let earlierUserMatch = false;
        if (matchesCurrentEnd && !fullHistoryExactMatch) {
          for (let p = 0; p < curEndPos; p++) {
            if (rootHistSeq[p].role === 'user' && seqMatchesAt(rootHistSeq, genHist, p)) {
              earlierUserMatch = true;
              break;
            }
          }
        }
        const unambiguousCurrentHistoryMatch = Boolean(fullHistoryExactMatch || (matchesCurrentEnd && !earlierUserMatch));
        if (!unambiguousCurrentHistoryMatch) {
          const alignedWithCurrentTurn =
            !textMismatch &&
            !genAnswerAlreadyInPriorHistory &&
            !genSawPriorPrefixOnly &&
            Boolean(
              lastRootUserText &&
              lastGenUserText &&
              lastRootUserText === lastGenUserText &&
              (lastGenUserCount >= rootUserCount || !hasPriorTurnActivity),
            );
          if (textMismatch || genAnswerAlreadyInPriorHistory || (hasPriorTurnActivity && !alignedWithCurrentTurn)) {
            rootDecidedEmpty = true;
          }
        }
      }
    }
  }
  if (!finalAnswer && !rootDecidedEmpty) {
    if (!isToolScopeRoot && parsedOut && !rootMsgs) {
      const rootDirectText = extractTextFromContent(parsedOut);
      if (rootDirectText) {
        finalAnswer = rootDirectText;
      }
    }
    if (!finalAnswer && lastGenCleanText) {
      finalAnswer = lastGenCleanText;
    }
    if (!finalAnswer && scopeRoot.type === 'TOOL' && rootAlreadyHandledChildren) {
      const rootSubConvs = (rootInitialStep?.tools || [])
        .map((t) => t.subagentConversation)
        .filter(Boolean);
      if (rootSubConvs.length === 1 && rootSubConvs[0].finalAnswer) {
        finalAnswer = rootSubConvs[0].finalAnswer;
      }
    }
  }

  const legacyVerdict = opening.role === 'verifier' ? extractVerifierVerdict(steps, finalAnswer) : null;
  const inlineVerdicts = evaluatorObsList
    .map((evObs) => normalizeEvaluatorObservation(evObs))
    .filter(Boolean)
    .sort((a, b) => {
      if (a.verifyRound != null && b.verifyRound != null && a.verifyRound !== b.verifyRound) {
        return a.verifyRound - b.verifyRound;
      }
      return String(a.startTime || '').localeCompare(String(b.startTime || ''));
    });

  // Link each inline EVALUATOR verdict to its enclosing deliver / tools step by time overlap
  const usedToolIdsForEval = new Set();
  let unaccountedEvaluatorLatency = 0;
  let embeddedEvalLatency = 0;
  inlineVerdicts.forEach((ev, vIdx) => {
    ev.verdictIndex = vIdx;
    const evStart = ev.startTime ? Date.parse(ev.startTime) : NaN;
    const evEnd = ev.endTime ? Date.parse(ev.endTime) : evStart;
    let bestMatch = null;
    if (Number.isFinite(evStart)) {
      const candidates = [];
      for (const s of steps) {
        for (const t of s.tools || []) {
          if (usedToolIdsForEval.has(t.id)) continue;
          const wrap = t.parentChainId ? tree.byId.get(t.parentChainId) : null;
          const spanStart = wrap?.startTime ? Date.parse(wrap.startTime) : (t.startTime ? Date.parse(t.startTime) : NaN);
          const spanEnd = wrap?.endTime ? Date.parse(wrap.endTime) : (t.endTime ? Date.parse(t.endTime) : spanStart);
          if (!Number.isFinite(spanStart) || !Number.isFinite(spanEnd)) continue;
          if (evStart >= spanStart - 2000 && evEnd <= spanEnd + 2000) {
            const isDeliver = t.semanticKind === 'deliver' || t.semanticKind === 'deliver_deferred' || t.name === 'deliver';
            candidates.push({ step: s, tool: t, isDeliver, spanDur: Math.max(0, spanEnd - spanStart) });
          }
        }
      }
      candidates.sort((a, b) => {
        if (a.isDeliver !== b.isDeliver) return a.isDeliver ? -1 : 1;
        return a.spanDur - b.spanDur;
      });
      bestMatch = candidates[0] || null;
    }
    if (bestMatch) {
      usedToolIdsForEval.add(bestMatch.tool.id);
      bestMatch.tool.evaluatorVerdict = ev;
      ev.linkedStepIndex = bestMatch.step.stepIndex;
      ev.linkedToolId = bestMatch.tool.id;
      if (bestMatch.tool.synthesizedFromToolsWrapper) {
        embeddedEvalLatency += Math.min(Number(bestMatch.tool.latency || 0), Number(ev.latency || 0));
      } else {
        unaccountedEvaluatorLatency += Number(ev.latency || 0);
      }
    } else {
      unaccountedEvaluatorLatency += Number(ev.latency || 0);
    }
  });

  const verdicts = inlineVerdicts.length > 0 ? inlineVerdicts : (legacyVerdict ? [legacyVerdict] : []);
  const verdict = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null;
  const evaluatorCount = inlineVerdicts.length;
  const evaluatorLatency = inlineVerdicts.reduce((acc, ev) => acc + (Number(ev.latency) || 0), 0);

  const totalLatency = Number(scopeRoot.latency || 0) || llmLatency + toolLatency + unaccountedEvaluatorLatency;
  const overheadLatency = Math.max(0, totalLatency - llmLatency - toolLatency - unaccountedEvaluatorLatency);
  const localPromptWithCache = tokenTotals.input + tokenTotals.cacheRead;
  const localCacheHitRate = localPromptWithCache > 0 ? tokenTotals.cacheRead / localPromptWithCache : 0;
  const localGenerationCount = steps.filter((s) => s.generation).length;
  const localToolCount = steps.reduce((acc, s) => acc + s.tools.length, 0);
  const llmLatencyKnown = localGenerationCount === 0 || hasKnownLlmLatency;

  const combinedTokens = {
    input: tokenTotals.input + subTokenTotals.input,
    output: tokenTotals.output + subTokenTotals.output,
    cacheRead: tokenTotals.cacheRead + subTokenTotals.cacheRead,
    cacheWrite: tokenTotals.cacheWrite + subTokenTotals.cacheWrite,
    reasoning: tokenTotals.reasoning + subTokenTotals.reasoning,
    total: tokenTotals.total + subTokenTotals.total,
  };
  const combinedPromptWithCache = combinedTokens.input + combinedTokens.cacheRead;
  const combinedCacheHitRate = combinedPromptWithCache > 0 ? combinedTokens.cacheRead / combinedPromptWithCache : 0;

  const rootMeta = normalizeMetadata(scopeRoot.metadata);
  const turnId = extractTurnIdFromMetadata(rootMeta);

  const convResult = {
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
    verdicts,
    traceError,
    allMedia,
    localMetrics: {
      tokens: { ...tokenTotals, cacheHitRate: localCacheHitRate },
      generationCount: localGenerationCount,
      toolCount: localToolCount,
      evaluatorCount,
      evaluatorLatency,
      noiseCount,
      signalCount,
      errorCount: localErrorObsIds.size,
    },
    metrics: {
      totalLatency,
      llmLatency,
      llmLatencyKnown,
      toolLatency,
      executeLatency,
      otherToolLatency: Math.max(0, toolLatency - executeLatency - embeddedEvalLatency),
      evaluatorCount,
      evaluatorLatency,
      overheadLatency,
      tokens: { ...combinedTokens, cacheHitRate: combinedCacheHitRate },
      generationCount: localGenerationCount + subGenerationCount,
      toolCount: localToolCount + subToolCount,
      noiseCount: noiseCount + subNoiseCount,
      signalCount: signalCount + subSignalCount,
      errorCount: allErrorObsIds.size,
    },
  };
  scopeErrorIdsMap.set(convResult, allErrorObsIds);
  return convResult;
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
  const globalMediaEntries = new Map();
  const visitedSubScopes = new Set();
  const conv = buildConversationForScope(tree.rootObs, tree, globalSeenMedia, 0, {
    extraPrefixes,
    extraNoiseRegexes,
    traceMeta,
    globalMediaEntries,
    visitedSubScopes,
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

  const realObs = tree.realObservations || [];
  return {
    ...conv,
    totalObservationCount: realObs.length,
    rawTree: buildRawNode(tree.rootObs),
    observationsById: Object.fromEntries(realObs.map((o) => [o.id, o])),
  };
}

/**
 * Summarize a root trace observation (from fetchSessionRootTraces) and group by turn.
 */
export function summarizeRootTrace(rootObs) {
  const meta = normalizeMetadata(rootObs?.metadata);
  const turnId = extractTurnIdFromMetadata(meta);
  const turnNum = parseTurnNumFromTurnId(turnId);
  const isStandaloneEval = String(rootObs?.type || '').toUpperCase() === 'EVALUATOR';

  if (isStandaloneEval) {
    const ev = normalizeEvaluatorObservation(rootObs);
    const roundSuffix = ev?.verifyRound ? ` (第 ${ev.verifyRound} 轮)` : '';
    const previewParts = [
      ev?.decision || '',
      ev?.grade ? `${ev.grade}档` : '',
      ev?.score != null ? `${ev.score}分` : '',
      ev?.summary || '',
    ].filter(Boolean);
    return {
      traceId: rootObs.traceId,
      rootObsId: rootObs.id,
      projectId: rootObs.projectId,
      sessionId: rootObs.sessionId || meta.thread_id || '',
      userId: rootObs.userId || '',
      turnId,
      turnNum,
      name: rootObs.name || 'evaluator',
      startTime: rootObs.startTime,
      endTime: rootObs.endTime,
      latency: Number(rootObs.latency || 0),
      role: 'verifier',
      roleLabel: `质量验收 Evaluator${roundSuffix}`,
      preview: previewParts.join(' · ').slice(0, 100),
      scene: null,
      verifierFeedback: null,
      inlineVerdicts: ev
        ? [{ round: ev.verifyRound, decision: ev.decision, grade: ev.grade, score: ev.score, pass: ev.pass, latency: ev.latency }]
        : [],
    };
  }

  const opening = rootObs?.input ? parseOpeningMessage(rootObs.input) : null;
  const siblingEvals = Array.isArray(rootObs?._siblingEvaluators) ? rootObs._siblingEvaluators : [];
  const inlineVerdicts = siblingEvals
    .map((evObs) => normalizeEvaluatorObservation(evObs))
    .filter(Boolean)
    .map((ev) => ({
      round: ev.verifyRound,
      decision: ev.decision,
      grade: ev.grade,
      score: ev.score,
      pass: ev.pass,
      latency: ev.latency,
    }));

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
    inlineVerdicts,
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
    if (s.startTime) {
      const sMs = Date.parse(s.startTime);
      const curMs = group.startTime ? Date.parse(group.startTime) : NaN;
      if (!group.startTime || (Number.isFinite(sMs) && (!Number.isFinite(curMs) || sMs < curMs))) {
        group.startTime = s.startTime;
      }
    }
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
  if (s < 0.9995) return `${Math.round(s * 1000)}ms`;
  if (s < 59.95) return `${s.toFixed(s < 10 ? 2 : 1)}s`;
  const totalSec = Math.round(s);
  const m = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${m}m ${rem}s`;
}

export function formatLocalDateTime(isoLike, { withYear = true } = {}) {
  if (isoLike === null || isoLike === undefined || isoLike === '') return '';
  const d = isoLike instanceof Date ? isoLike : new Date(isoLike);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return withYear ? `${d.getFullYear()}-${md} ${hms}` : `${md} ${hms}`;
}

export function formatToolSemanticDetail(tool, { maxLen = 88 } = {}) {
  if (!tool) return '';
  const name = String(tool.name || '').trim();
  const rawSummary = String(tool.summary || '').trim();
  let detail = '';
  if (rawSummary && rawSummary.toLowerCase() !== name.toLowerCase()) {
    const nameEsc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stripped = nameEsc
      ? rawSummary.replace(new RegExp(`^${nameEsc}\\s*[:：·\\-–—]?\\s*`, 'i'), '').trim()
      : rawSummary;
    detail = stripped || rawSummary;
  } else if (tool.pathHint) {
    detail = shortenWorkspacePath(tool.pathHint);
  }
  if (!detail || detail.toLowerCase() === name.toLowerCase()) return '';
  return maxLen > 0 && detail.length > maxLen ? `${detail.slice(0, maxLen)}…` : detail;
}

export function formatStepOutlineTitle(step) {
  const tools = Array.isArray(step?.tools) ? step.tools : [];
  if (tools.length === 0) {
    return step?.generation?.text ? '回复正文' : 'LLM';
  }
  const counts = [];
  for (const t of tools) {
    const nm = String(t?.name || 'tool');
    const last = counts[counts.length - 1];
    if (last && last.name === nm) last.count++;
    else counts.push({ name: nm, count: 1 });
  }
  return counts.map((c) => (c.count > 1 ? `${c.name} ×${c.count}` : c.name)).join(', ');
}

export function buildRawDisplayTree(rawTree, { showNoise = false, conv = null } = {}) {
  if (!rawTree) return [];

  const toolIdToGenId = new Map();
  const toolInfoById = new Map();

  const walkConv = (c) => {
    if (!c || !Array.isArray(c.steps)) return;
    for (const st of c.steps) {
      const genId = st?.generation?.id || '';
      for (const t of st?.tools || []) {
        if (t?.id) {
          if (genId && !toolIdToGenId.has(t.id)) {
            toolIdToGenId.set(t.id, genId);
          }
          if (!toolInfoById.has(t.id)) {
            toolInfoById.set(t.id, {
              detail: formatToolSemanticDetail(t, { maxLen: 88 }),
              badge: t.badge || null,
            });
          }
        }
        if (t?.subagentConversation) {
          walkConv(t.subagentConversation);
        }
      }
    }
  };
  walkConv(conv);

  const groupToolsUnderGenerations = (siblings) => {
    const genNodeById = new Map();
    for (const n of siblings) {
      if (n.type === 'GENERATION' && n.id) {
        genNodeById.set(n.id, n);
      }
    }
    const result = [];
    let lastGen = null;
    for (const n of siblings) {
      if (n.type === 'GENERATION') {
        result.push(n);
        lastGen = n;
      } else if (n.type === 'TOOL') {
        const mappedGenId = n.id ? toolIdToGenId.get(n.id) : '';
        const targetGen = (mappedGenId && genNodeById.get(mappedGenId)) || lastGen;
        if (targetGen) {
          targetGen.children.push(n);
        } else {
          result.push(n);
        }
      } else {
        result.push(n);
        lastGen = null;
      }
    }
    return result;
  };

  const transformList = (nodes) => {
    const out = [];
    for (const n of nodes || []) {
      if (!n) continue;
      if (!showNoise && n.isNoise) {
        if (Array.isArray(n.children) && n.children.length > 0) {
          out.push(...transformList(n.children));
        }
        continue;
      }
      const nextChildren = transformList(n.children || []);
      const groupedChildren = showNoise ? nextChildren : groupToolsUnderGenerations(nextChildren);
      const tInfo = n.type === 'TOOL' ? toolInfoById.get(n.id) : null;
      out.push({
        ...n,
        detail: tInfo?.detail || '',
        badge: tInfo?.badge || null,
        children: groupedChildren,
      });
    }
    return out;
  };

  const roots = transformList([rawTree]);
  return showNoise ? roots : groupToolsUnderGenerations(roots);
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
