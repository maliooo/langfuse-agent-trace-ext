/**
 * Core parser converting Langfuse v4 observations into a clean, noise-filtered
 * Agent Conversation model for LangGraph / DeepAgents multi-turn traces.
 */

const MEDIA_TOKEN_RE = /@@@langfuseMedia:type=([^|@]+)\|id=([^|@]+)\|source=([^@]+)@@@/g;

const NOISE_NAME_PATTERNS = [
  /\.before_agent$/i,
  /\.after_agent$/i,
  /\.before_model$/i,
  /\.after_model$/i,
  /^__start__$/i,
  /^__end__$/i,
];

export function safeJsonParse(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      // Handle double-encoded JSON strings occasionally stored in OTel attributes
      if (typeof parsed === 'string') {
        const inner = parsed.trim();
        if (
          (inner.startsWith('{') && inner.endsWith('}')) ||
          (inner.startsWith('[') && inner.endsWith(']'))
        ) {
          try {
            return JSON.parse(inner);
          } catch {
            return parsed;
          }
        }
      }
      return parsed;
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * Best-effort parser for Python single-quoted dict strings emitted by LangChain
 * on_tool_start (e.g. "{'file_path': '/a/b.txt', 'content': '...'}").
 */
export function parsePythonDictFallback(str) {
  if (typeof str !== 'string') return null;
  const t = str.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return null;

  const result = {};
  // Match top-level 'key': value for common fields
  const keyRe = /['"]([a-zA-Z0-9_]+)['"]\s*:\s*/g;
  const matches = [];
  let m;
  while ((m = keyRe.exec(t)) !== null) {
    matches.push({ key: m[1], valueStart: m.index + m[0].length, keyStart: m.index });
  }
  if (matches.length === 0) return null;

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].keyStart : t.length - 1;
    let rawVal = t.slice(cur.valueStart, nextStart).trim().replace(/,\s*$/, '').trim();
    if (!rawVal) continue;

    if ((rawVal.startsWith("'") && rawVal.endsWith("'")) || (rawVal.startsWith('"') && rawVal.endsWith('"'))) {
      const quote = rawVal[0];
      let inner = rawVal.slice(1, -1);
      inner = inner
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\r/g, '\r')
        .replace(quote === "'" ? /\\'/g : /\\"/g, quote)
        .replace(/\\\\/g, '\\');
      result[cur.key] = inner;
    } else if (/^-?\d+(\.\d+)?$/.test(rawVal)) {
      result[cur.key] = Number(rawVal);
    } else if (rawVal === 'True') {
      result[cur.key] = true;
    } else if (rawVal === 'False') {
      result[cur.key] = false;
    } else if (rawVal === 'None') {
      result[cur.key] = null;
    } else {
      result[cur.key] = rawVal;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

export function extractMediaTokens(value) {
  if (value == null) return [];
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (!str || !str.includes('@@@langfuseMedia:')) return [];
  const found = [];
  const seen = new Set();
  MEDIA_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = MEDIA_TOKEN_RE.exec(str)) !== null) {
    const mediaId = m[2];
    if (seen.has(mediaId)) continue;
    seen.add(mediaId);
    found.push({
      mime: m[1],
      mediaId,
      source: m[3],
      token: m[0],
    });
  }
  return found;
}

function classifyArtifactImage(img, art) {
  const hint = `${img?.name || ''} ${img?.path || ''}`.toLowerCase();
  const cat = String(art?.category || '').toLowerCase();
  if (/annot|mark|stroke|bbox|overlay/.test(hint)) return { tag: '标注图', tagKind: 'annot' };
  if (/mask/.test(hint)) return { tag: '遮罩 Mask', tagKind: 'mask' };
  if (/grid/.test(hint)) return { tag: '坐标网格', tagKind: 'grid' };
  if (cat === 'gen') return { tag: '生图结果', tagKind: 'gen' };
  if (cat === 'show' || /^outputs\//i.test(img?.path || '')) return { tag: '交付成品', tagKind: 'output' };
  if (cat === 'look' || /\blook/.test(hint)) return { tag: '拼图核查', tagKind: 'look' };
  if (cat === 'check') return { tag: '过程图', tagKind: 'check' };
  return { tag: '产物图片', tagKind: 'artifact' };
}

/**
 * Extract direct HTTP(S) image URLs from structured tool `artifact` / `artifact.artifacts[]`
 * payloads (e.g. annotated images, coordinate grids, generated outputs, side-by-side checks).
 */
export function extractArtifactImages(value, { toolCallId = null } = {}) {
  const parsed = safeJsonParse(value);
  if (!parsed || typeof parsed !== 'object') return [];

  const targets = [];
  if (Array.isArray(parsed.messages)) {
    const matched = toolCallId
      ? parsed.messages.filter((m) => m && m.tool_call_id === toolCallId)
      : [];
    targets.push(...(matched.length > 0 ? matched : parsed.messages));
  } else if (Array.isArray(parsed)) {
    targets.push(...parsed);
  } else {
    targets.push(parsed);
  }

  const found = [];
  const seenUrls = new Set();

  function collectFromArtifact(art) {
    if (!art || typeof art !== 'object') return;
    // Walk nested artifacts[] FIRST to preserve chronological step order (e.g. annot -> gen)
    if (Array.isArray(art.artifacts)) {
      for (const sub of art.artifacts) collectFromArtifact(sub);
    }
    const imgs = Array.isArray(art.images)
      ? art.images
      : (art.url && art.kind === 'image' ? [art] : []);
    for (const img of imgs) {
      const url = typeof img === 'string' ? img : img?.url;
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);

      const name = (typeof img === 'object' && img?.name) || url.split('/').pop()?.split('?')[0] || 'image';
      const imgPath = (typeof img === 'object' && img?.path) || '';
      const shortPath = shortenWorkspacePath(imgPath) || name;
      const { tag, tagKind } = classifyArtifactImage(
        typeof img === 'object' ? img : { name },
        art,
      );
      const dims = (typeof img === 'object' && img?.width && img?.height)
        ? `${img.width}×${img.height}`
        : '';
      const mime = /\.jpe?g(\?|$)/i.test(url)
        ? 'image/jpeg'
        : /\.webp(\?|$)/i.test(url)
          ? 'image/webp'
          : 'image/png';

      found.push({
        mediaId: `url:${url}`,
        url,
        mime,
        source: 'artifact_url',
        name,
        path: imgPath || name,
        width: (typeof img === 'object' && img?.width) || null,
        height: (typeof img === 'object' && img?.height) || null,
        category: art.category || '',
        role: art.role || '',
        tag,
        tagKind,
        label: `[${tag}] ${shortPath}${dims ? ` (${dims})` : ''}`,
      });
    }
  }

  for (const item of targets) {
    if (item && typeof item === 'object' && item.artifact) {
      collectFromArtifact(item.artifact);
    }
  }
  return found;
}

export function extractTextFromContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        }
      }
    }
    return parts.join('\n').trim();
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    return JSON.stringify(content, null, 2);
  }
  return String(content);
}

export function isNoiseObservation(obs) {
  if (!obs) return true;
  const name = String(obs.name || '');
  if (NOISE_NAME_PATTERNS.some((re) => re.test(name))) return true;
  if (obs.type === 'CHAIN' && (name === 'model' || name === 'tools')) return true;
  return false;
}

export function extractTurnIdFromMetadata(meta) {
  if (!meta || typeof meta !== 'object') return '';
  if (typeof meta.turnId === 'string' && meta.turnId) return meta.turnId;
  if (typeof meta.turn_id === 'string' && meta.turn_id) return meta.turn_id;
  for (const [k, v] of Object.entries(meta)) {
    if (/turn_?id$/i.test(k) && typeof v === 'string' && v) return v;
  }
  return '';
}

export function extractProviderFromMetadata(meta) {
  if (!meta || typeof meta !== 'object') return '';
  // Prefer explicit custom billing/channel provider keys (e.g., billing_provider, *_provider other than wire protocol ls_provider)
  for (const k of ['billing_provider', 'model_provider', 'channel', 'provider']) {
    if (typeof meta[k] === 'string' && meta[k].trim()) return meta[k].trim();
  }
  for (const [k, v] of Object.entries(meta)) {
    if (k !== 'ls_provider' && /_provider$/i.test(k) && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  if (typeof meta.ls_provider === 'string' && meta.ls_provider.trim()) return meta.ls_provider.trim();
  return '';
}

export function parseTurnNumFromTurnId(turnId) {
  if (!turnId || typeof turnId !== 'string') return null;
  const m = turnId.match(/#(\d+)$/);
  return m ? Number(m[1]) : null;
}

/**
 * Parse opening prompt text to separate clean user requirement, <scene> block,
 * uploaded image paths, verifier feedback, or verifier instruction.
 */
export function parseOpeningMessage(rawInput) {
  const parsed = safeJsonParse(rawInput);
  let text = '';
  let media = extractMediaTokens(parsed);

  if (parsed && typeof parsed === 'object') {
    const msgs = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.messages)
        ? parsed.messages
        : null;
    if (msgs && msgs.length > 0) {
      // Find first human/user message or fallback to first message
      const userMsg =
        msgs.find((m) => m && (m.role === 'user' || m.type === 'human')) || msgs[0];
      text = extractTextFromContent(userMsg?.content ?? userMsg);
    } else if (typeof parsed.resume !== 'undefined') {
      return {
        role: 'resume',
        roleLabel: '澄清续跑',
        displayText: JSON.stringify(parsed.resume, null, 2),
        rawText: JSON.stringify(parsed, null, 2),
        scene: null,
        uploadedImages: [],
        systemNotes: '',
        verifierFeedback: null,
        verifyRound: null,
        media,
      };
    } else {
      text = extractTextFromContent(parsed);
    }
  } else if (typeof parsed === 'string') {
    text = parsed;
  }

  const trimmed = String(text || '').trim();

  // 1. Verifier trace detection
  const verifyMatch = trimmed.match(/执行第\s*(\d+)\s*轮独立质量验收/);
  if (verifyMatch || (trimmed.includes('candidate.png') && trimmed.includes('verdict.json'))) {
    const workdirMatch = trimmed.match(/`([^`]+)`/);
    return {
      role: 'verifier',
      roleLabel: `独立验收 Verifier${verifyMatch ? ` (第 ${verifyMatch[1]} 轮)` : ''}`,
      displayText: trimmed,
      rawText: trimmed,
      scene: null,
      uploadedImages: [],
      systemNotes: '',
      verifierFeedback: null,
      verifyRound: verifyMatch ? Number(verifyMatch[1]) : 1,
      verifyWorkdir: workdirMatch ? workdirMatch[1] : null,
      media,
    };
  }

  // 2. Verifier-rejected retry pass detection
  if (trimmed.startsWith('[校验器退回意见')) {
    const roundM = trimmed.match(/第\s*(\d+)\s*轮验收未通过/);
    const decisionM = trimmed.match(/决策码[：:]\s*([A-Z0-9_]+)/);
    const gradeM = trimmed.match(/档位[：:]\s*([A-Z+-]+)/);
    const scoreM = trimmed.match(/综合分[：:]\s*(\d+(?:\.\d+)?)/);
    const summaryM = trimmed.match(/总体意见[：:]\s*(.+)/);
    return {
      role: 'retry',
      roleLabel: `退回重试 Pass${roundM ? ` (回应第 ${roundM[1]} 轮验收)` : ''}`,
      displayText: trimmed,
      rawText: trimmed,
      scene: null,
      uploadedImages: [],
      systemNotes: '',
      verifierFeedback: {
        round: roundM ? Number(roundM[1]) : null,
        decision: decisionM ? decisionM[1] : null,
        grade: gradeM ? gradeM[1] : null,
        score: scoreM ? Number(scoreM[1]) : null,
        summary: summaryM ? summaryM[1].trim() : null,
      },
      verifyRound: roundM ? Number(roundM[1]) : null,
      media,
    };
  }

  // 3. Standard user turn (image or general agent)
  let scene = null;
  const sceneMatch = trimmed.match(/<scene([^>]*)>([\s\S]*?)<\/scene>/i);
  if (sceneMatch) {
    const attrs = sceneMatch[1] || '';
    const toolAttr = attrs.match(/tool="([^"]+)"/);
    const body = (sceneMatch[2] || '').trim();
    const drawModeM = body.match(/drawMode:\s*(\w+)/);
    const entryM = body.match(/entry:\s*(\w+)/);
    scene = {
      tool: toolAttr ? toolAttr[1] : null,
      drawMode: drawModeM ? drawModeM[1] : null,
      entry: entryM ? entryM[1] : null,
      raw: sceneMatch[0],
      body,
    };
  }

  const uploadedImages = [];
  const imgLineRe = /^-\s*图(\d+)[（(]([^）)]+)[）)][：:]\s*`?"?([^`"\n]+)"?`?/gm;
  let im;
  while ((im = imgLineRe.exec(trimmed)) !== null) {
    uploadedImages.push({
      index: Number(im[1]),
      name: im[2].trim(),
      path: im[3].trim(),
    });
  }

  // Extract clean user requirement if formatted as "用户需求：...\n本轮输入图片..." or "当前为第 N 轮追问修改..."
  let displayText = trimmed;
  let systemNotes = '';
  const reqMatch = trimmed.match(/^用户需求[：:]\s*([\s\S]*?)(?=\n当前为第\s*\d+\s*轮追问修改|\n本轮输入图片|\n【本轮执行模式|\n<scene|$)/);
  if (reqMatch) {
    displayText = reqMatch[1].trim();
    systemNotes = trimmed.slice(reqMatch[0].length).trim();
  } else if (sceneMatch) {
    displayText = trimmed.replace(sceneMatch[0], '').trim();
    systemNotes = sceneMatch[0];
  }

  return {
    role: 'main',
    roleLabel: scene?.drawMode ? `主控 Agent (${scene.drawMode.toUpperCase()})` : '主控 Agent',
    displayText: displayText || trimmed,
    rawText: trimmed,
    scene,
    uploadedImages,
    systemNotes,
    verifierFeedback: null,
    verifyRound: null,
    media,
  };
}

/**
 * Filter Langfuse GENERATION.input array to separate conversation messages from
 * trailing tool function schema definitions.
 */
export function splitGenerationInput(rawInput) {
  const parsed = safeJsonParse(rawInput);
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.messages)
      ? parsed.messages
      : [];

  const systemMessages = [];
  const conversationMessages = [];
  const toolSchemas = [];

  for (const item of rawList) {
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
    if (item.role === 'system') {
      systemMessages.push(item);
      continue;
    }
    conversationMessages.push(item);
  }

  return { systemMessages, conversationMessages, toolSchemas };
}

/**
 * Normalize GENERATION output across Gemini (ChatGoogleGenerativeAI),
 * Anthropic/DeepSeek (ChatAnthropic), and OpenAI formats.
 */
export function parseGenerationOutput(rawOutput) {
  const parsed = safeJsonParse(rawOutput);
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

  // Some providers wrap output in { choices: [...] } or { generations: [...] }
  const msg = parsed.role || parsed.content !== undefined || parsed.tool_calls !== undefined
    ? parsed
    : parsed.message || parsed.choices?.[0]?.message || parsed;

  // Reasoning from additional_kwargs (OpenAI / DeepSeek / DashScope style)
  const extraReasoning =
    msg?.additional_kwargs?.reasoning_content ||
    msg?.additional_kwargs?.reasoning ||
    msg?.reasoning_content ||
    msg?.reasoning;
  if (typeof extraReasoning === 'string' && extraReasoning.trim()) {
    thinking.push(extraReasoning.trim());
  }

  // Parse content blocks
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

  // Preferred structured tool_calls (LangChain AIMessage standard)
  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const id = tc.id || null;
      const args = typeof tc.args === 'string' ? safeJsonParse(tc.args) : tc.args || {};
      if (id && seenToolCallIds.has(id)) {
        // Update existing tool_use entry with cleaner parsed args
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
 * Parse a TOOL observation output (LangChain ToolMessage JSON or plain text)
 * and enrich with semantic badges for write_file, read_file, execute, etc.
 */
export function parseToolObservation(toolObs, parentChainObs, matchedCallArgs = null) {
  const name = String(toolObs.name || 'tool');
  const meta = (toolObs.metadata && typeof toolObs.metadata === 'object') ? toolObs.metadata : {};

  // Parse args: prefer matched GENERATION.tool_calls args (exact JSON), fallback to toolObs.input
  let args = matchedCallArgs && typeof matchedCallArgs === 'object' && Object.keys(matchedCallArgs).length > 0
    ? matchedCallArgs
    : null;
  if (!args) {
    const parsedIn = safeJsonParse(toolObs.input);
    if (parsedIn && typeof parsedIn === 'object') {
      args = parsedIn;
    } else if (typeof toolObs.input === 'string') {
      args = parsePythonDictFallback(toolObs.input) || { raw: toolObs.input };
    } else {
      args = {};
    }
  }

  // Parse output
  const parsedOut = safeJsonParse(toolObs.output);
  let toolCallId = meta.tool_call_id || null;
  let outputStatus = null;
  let outputText = '';

  if (parsedOut && typeof parsedOut === 'object') {
    if (!toolCallId && parsedOut.tool_call_id) toolCallId = parsedOut.tool_call_id;
    if (parsedOut.status) outputStatus = parsedOut.status;
    outputText = extractTextFromContent(parsedOut.content ?? parsedOut);
  } else if (typeof parsedOut === 'string') {
    outputText = parsedOut;
  }

  // Collect media from BOTH toolObs.output AND parent CHAIN:tools.output
  // (Langfuse VisualEvidence tokens + structured tool artifact image URLs such as annotated images!)
  const mediaFromTool = extractMediaTokens(toolObs.output);
  let mediaFromChain = [];
  if (parentChainObs) {
    const chainParsed = safeJsonParse(parentChainObs.output);
    if (toolCallId && Array.isArray(chainParsed?.messages)) {
      const matchedMsgs = chainParsed.messages.filter((m) => m && m.tool_call_id === toolCallId);
      mediaFromChain = extractMediaTokens(matchedMsgs.length > 0 ? matchedMsgs : chainParsed.messages);
    } else {
      mediaFromChain = extractMediaTokens(parentChainObs.output);
    }
  }
  const artifactFromTool = extractArtifactImages(toolObs.output, { toolCallId });
  const artifactFromChain = parentChainObs ? extractArtifactImages(parentChainObs.output, { toolCallId }) : [];

  const mediaMap = new Map();
  for (const m of [...mediaFromTool, ...mediaFromChain, ...artifactFromTool, ...artifactFromChain]) {
    if (!mediaMap.has(m.mediaId)) mediaMap.set(m.mediaId, m);
  }
  const media = Array.from(mediaMap.values());

  // Extract visual note if CHAIN:tools wrapped image with descriptive text
  let visualNote = '';
  if (parentChainObs && mediaFromChain.length > 0) {
    const chainOut = safeJsonParse(parentChainObs.output);
    const msgs = Array.isArray(chainOut?.messages) ? chainOut.messages : [];
    for (const cm of msgs) {
      const t = extractTextFromContent(cm?.content);
      if (t) {
        visualNote = t;
        break;
      }
    }
  }

  // Determine status
  let status = 'ok';
  const binaryPreviewErr = /Binary file exceeds maximum preview size/i.test(outputText);
  if (media.length > 0 && binaryPreviewErr) {
    status = 'visual_loaded';
  } else if (outputStatus === 'error' || toolObs.level === 'ERROR') {
    status = 'error';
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
  if (primaryJson && primaryJson.ok === false) {
    status = 'error';
  } else if (primaryJson && primaryJson.status === 'running') {
    status = 'running';
  }

  // Semantic classification & concise human summary
  let semanticKind = 'generic';
  let summary = name;
  let badge = null;
  let detailPreview = null;

  if (name === 'write_file' || name === 'edit_file') {
    semanticKind = 'file_write';
    const filePath = args.file_path || args.path || '';
    const shortPath = shortenWorkspacePath(filePath);
    summary = `${name === 'write_file' ? '写入文件' : '编辑文件'} ${shortPath || ''}`.trim();
    if (/verdict\.json$/i.test(filePath)) {
      badge = { text: '验收裁决', tone: 'purple' };
    } else if (/report_v\d+\.json$/i.test(filePath)) {
      badge = { text: '质检报告', tone: 'blue' };
    } else if (/\/p\d+.*\.txt$|prompt/i.test(filePath)) {
      badge = { text: '提示词', tone: 'indigo' };
    }
    if (typeof args.content === 'string') {
      detailPreview = args.content;
    }
  } else if (name === 'read_file') {
    semanticKind = 'file_read';
    const filePath = args.file_path || args.path || '';
    const shortPath = shortenWorkspacePath(filePath);
    if (status === 'visual_loaded' || media.length > 0) {
      summary = `视觉看图 ${shortPath || ''}`.trim();
      badge = { text: `👁 视觉加载 (${media.length}图)`, tone: 'teal' };
    } else if (/SKILL\.md$/i.test(filePath)) {
      summary = `读取技能 ${shortPath}`;
      badge = { text: '技能文档', tone: 'blue' };
    } else {
      summary = `读取文件 ${shortPath || ''}`.trim();
    }
  } else if (name === 'execute') {
    semanticKind = 'shell';
    const desc = args.description || '';
    const cmd = args.command || '';
    summary = desc || (cmd.length > 80 ? `${cmd.slice(0, 80)}…` : cmd) || '执行命令';

    const hasAnnotMedia = media.some((m) => m.tagKind === 'annot');
    const hasGenMedia = media.some((m) => m.tagKind === 'gen');

    if (primaryJson) {
      if (primaryJson.ok === false) {
        badge = { text: `❌ ${primaryJson.status || '失败'}`, tone: 'red' };
      } else if (primaryJson.status === 'running') {
        badge = { text: `⏳ 后台轮询 ${primaryJson.rid || ''}`.trim(), tone: 'amber' };
      } else if (primaryJson.task_id || primaryJson.image_ids) {
        const outFile = primaryJson.output ? ` → ${primaryJson.output}` : '';
        badge = {
          text: `${hasAnnotMedia ? '🏷 标注 + ' : ''}🎨 生图完成 #${primaryJson.task_id || ''}${outFile}`,
          tone: 'green',
        };
      } else if (primaryJson.saved === 'goal.json') {
        badge = { text: '🎯 生成规划 goal.json', tone: 'blue' };
      } else if (primaryJson.out && primaryJson.size) {
        badge = { text: `🖼 产出 ${primaryJson.out}`, tone: 'teal' };
      }
    }
    if (!badge) {
      if (hasAnnotMedia && hasGenMedia) {
        badge = { text: '🏷 标注图 + 🎨 生图', tone: 'green' };
      } else if (hasAnnotMedia) {
        badge = { text: '🏷 标注图', tone: 'amber' };
      } else if (hasGenMedia) {
        badge = { text: '🎨 生图完成', tone: 'green' };
      } else if (media.length > 0) {
        badge = { text: `🖼 ${media[0].tag || '产物图片'} (${media.length}图)`, tone: 'teal' };
      } else if (cmd.includes('gen.py')) {
        badge = { text: '🎨 生图脚本', tone: 'indigo' };
      } else if (cmd.includes('verify') || cmd.includes('eval')) {
        badge = { text: '🔍 验收脚本', tone: 'purple' };
      }
    }
  } else if (name === 'task') {
    semanticKind = 'subagent';
    const subType = args.subagent_type || args.name || 'subagent';
    const desc = args.description || '';
    summary = `委派子代理 [${subType}]${desc ? ` · ${desc}` : ''}`;
    badge = { text: `子代理 · ${subType}`, tone: 'purple' };
  } else if (name === 'deliver') {
    semanticKind = 'deliver';
    summary = `交付成果 ${shortenWorkspacePath(args.path || '')}`;
    badge = { text: '📦 交付物', tone: 'green' };
  } else if (name === 'ask_user') {
    semanticKind = 'ask_user';
    summary = '发起需求澄清';
    badge = { text: '❓ 需求澄清', tone: 'amber' };
  } else if (name === 'ls' || name === 'glob' || name === 'grep') {
    semanticKind = 'fs_query';
    summary = `${name} ${shortenWorkspacePath(args.path || args.pattern || '')}`.trim();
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
    semanticKind,
    summary,
    badge,
    args,
    detailPreview,
    outputText:
      status === 'visual_loaded'
        ? (visualNote || 'VisualEvidence 已自动加载该图片并注入模型视觉上下文（已忽略二进制文本预览限制）')
        : outputText,
    rawOutputText: outputText,
    jsonLines,
    primaryJson,
    media,
    pathHint: args.file_path || args.path || primaryJson?.output || primaryJson?.out || null,
    subagentConversation: null,
    rawObs: toolObs,
  };
}

export function shortenWorkspacePath(p) {
  if (!p || typeof p !== 'string') return '';
  return p
    .replace(/^\/home\/user\/workspace\//, '')
    .replace(/^\/home\/user\/skills\/skills\//, 'skills/');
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

  const rootObs =
    observations.find((o) => o.isRootObservation) ||
    observations.find((o) => !o.parentObservationId) ||
    observations[0] ||
    null;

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

export const VERIFIER_DIM_NAMES = {
  A1: '局部改对区',
  A2: '增删与补景',
  A3: '多框/多子项完整',
  A4: '目标效果达成',
  B1: '体量比例与结构',
  B2: '机位构图锁死',
  B3: '跨视角一致性',
  B4: '既有材色保真',
  B5: '参考图隔离',
  C1: '建筑透视几何',
  C2: '接地与物理重力',
  C3a: '人物与生物解剖',
  C3b: '植被与配景形态',
  C4: '空间功能与动线',
  D1: '材质写实度',
  D2: '光影层次',
  D3: '色调与氛围',
  D4: '成像完整度',
  D5: '清晰度净提升',
  D6: '极端曝光红线',
  E1: '局部边界融合',
  E2: '全景/拼接接缝',
  E3: '缺口与扩图补全',
  E4: '批注与手绘清理',
  F1: '文字与LOGO准确',
  F2: '图解与图例可读',
  G1: '画幅/投影/视角格式',
  G2: '交付张数',
  G3: '文件完整与崩溃帧',
  'G3+': '相对分辨率防塌缩',
};

export const VERIFIER_CLASS_LABELS = {
  '1_whole_render': '1. 整图渲染与风格',
  '2_local_edit': '2. 局部精准编辑',
  '3_spatial_design': '3. 空间方案生成',
  '4_plan_drawing': '4. 平面与图纸表达',
  '5_quality_repair': '5. 画质与细节修复',
  '6_view_transform': '6. 视角与画幅变换',
};

export const VERIFIER_PLUGIN_LABELS = {
  b5_ref_isolation: 'B5 参考图隔离',
  e4_annotation_cleanup: 'E4 批注手绘清理',
  f1_named_text_strict2: 'F1 文字LOGO严审',
  no_base_t2i: '纯文生图免底图',
};

export const VERIFIER_STAGE2_LABELS = {
  lighting: '光影层次 (lighting)',
  material: '材质写实 (material)',
  environment: '环境氛围 (environment)',
  harmony: '整体和谐 (harmony)',
};

function extractBalancedJsonValue(text, startIndex) {
  let i = startIndex;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (i >= text.length) return null;
  const open = text[i];
  if (open !== '{' && open !== '[') return null;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(i, j + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function repairTruncatedJson(raw) {
  let s = String(raw || '').trim();
  if (!s.startsWith('{')) return null;

  // Try closing brackets/braces directly, trimming incomplete trailing lines if needed (up to 6 attempts)
  const lines = s.split(/\r?\n/);
  for (let trim = 0; trim <= Math.min(6, lines.length - 1); trim++) {
    let candidate = (trim === 0 ? s : lines.slice(0, lines.length - trim).join('\n')).trim();
    // Strip dangling trailing comma or colon-without-value line
    candidate = candidate.replace(/,\s*$/, '');
    const stack = [];
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        stack.push('}');
      } else if (ch === '[') {
        stack.push(']');
      } else if (ch === '}' || ch === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === ch) stack.pop();
      }
    }
    if (inStr) continue; // truncated mid-string; trim one line and retry
    const closed = candidate + stack.reverse().join('');
    try {
      const parsed = JSON.parse(closed);
      if (parsed && typeof parsed === 'object') {
        parsed._truncated = true;
        return parsed;
      }
    } catch {
      // trim another incomplete line and retry
    }
  }
  return null;
}

/**
 * Parse verifier `response.json` text even when `read_file` truncated the output
 * (e.g. `@@ lines 1-200 of 234 @@` cutting off mid-`stage2_result`, or `1-300 of 302`).
 */
export function parseVerifierResponseJson(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText.replace(/^@@[^\n]*@@\r?\n/, '').trim();
  if (!cleaned.startsWith('{')) return null;

  try {
    const full = JSON.parse(cleaned);
    if (full && typeof full === 'object') return full;
  } catch {
    // Fall through to resilient recovery
  }

  const repaired = repairTruncatedJson(cleaned);
  if (repaired && (repaired.stage1_result || repaired.stage2_result || repaired.ranked_outputs)) {
    return repaired;
  }

  const out = { _truncated: true };
  for (const key of ['l0_result', 'stage1_result', 'stage2_result', 'ranked_outputs', 'telemetry']) {
    const re = new RegExp(`"${key}"\\s*:\\s*`);
    const m = re.exec(cleaned);
    if (m) {
      const val = extractBalancedJsonValue(cleaned, m.index + m[0].length);
      if (val !== null) out[key] = val;
    }
  }
  for (const scalarKey of ['task_id', 'status', 'decision', 'final_tier', 'best_image_id', 'error_code']) {
    const m = cleaned.match(new RegExp(`"${scalarKey}"\\s*:\\s*(?:"([^"]*)"|null)`));
    if (m) out[scalarKey] = m[1] ?? null;
  }
  return (out.stage1_result || out.stage2_result || out.ranked_outputs) ? out : null;
}

function normalizeVerifierResponseDetails(resp) {
  if (!resp || typeof resp !== 'object') return null;
  const ranked = Array.isArray(resp.ranked_outputs) ? resp.ranked_outputs : [];
  const best = ranked[0] && typeof ranked[0] === 'object' ? ranked[0] : {};
  const bestId = String(best.image_id || resp.best_image_id || '');

  const s1Raw = resp.stage1_result && typeof resp.stage1_result === 'object' ? resp.stage1_result : null;
  let stage1 = null;
  if (s1Raw) {
    const s1Outs = Array.isArray(s1Raw.per_output) ? s1Raw.per_output : [];
    const po =
      s1Outs.find((o) => o && String(o.image_id || '') === bestId) ||
      s1Outs[0] ||
      null;
    const resolved = s1Raw.resolved_dims && typeof s1Raw.resolved_dims === 'object' ? s1Raw.resolved_dims : {};
    const strict2Set = new Set(Array.isArray(resolved.strict2) ? resolved.strict2 : []);
    const activePlugins = [];
    if (s1Raw.plugins_activated && typeof s1Raw.plugins_activated === 'object') {
      for (const [k, v] of Object.entries(s1Raw.plugins_activated)) {
        if (v) activePlugins.push({ key: k, label: VERIFIER_PLUGIN_LABELS[k] || k });
      }
    }
    const rawItems = Array.isArray(po?.scored_items) ? po.scored_items : [];
    const scoredItems = rawItems
      .filter((it) => it && typeof it === 'object' && it.d)
      .map((it) => {
        const d = String(it.d);
        const role = it.role === 'imp' ? 'imp' : 'req';
        const sc = typeof it.sc === 'number' ? it.sc : Number(it.sc);
        return {
          d,
          name: VERIFIER_DIM_NAMES[d] || d,
          role,
          weight: role === 'req' ? 2 : 1,
          strict2: strict2Set.has(d),
          sc: Number.isFinite(sc) ? sc : null,
          fact: String(it.fact || ''),
          loc: it.loc ? String(it.loc) : '',
          fix: it.fix ? String(it.fix) : '',
        };
      });

    stage1 = {
      imageId: po?.image_id || bestId || 'r1',
      score: po?.score ?? best.stage1_score ?? null,
      tier: po?.tier || best.stage1_tier || null,
      passed: typeof po?.passed === 'boolean' ? po.passed : null,
      guardrailPass: typeof po?.guardrail_pass === 'boolean' ? po.guardrail_pass : null,
      severeCollapse: Boolean(po?.severe_collapse),
      autoClasses: (Array.isArray(s1Raw.auto_classes) ? s1Raw.auto_classes : []).map((c) => ({
        key: c,
        label: VERIFIER_CLASS_LABELS[c] || c,
      })),
      styleMode: s1Raw.style_mode || '',
      lightingIntent: s1Raw.lighting_intent || '',
      anchorSceneHint: s1Raw.anchor_scene_hint || '',
      pluginsActivated: activePlugins,
      resolvedDims: {
        req: Array.isArray(resolved.req) ? resolved.req : [],
        imp: Array.isArray(resolved.imp) ? resolved.imp : [],
        strict2: Array.isArray(resolved.strict2) ? resolved.strict2 : [],
        pluginReq: Array.isArray(resolved.plugin_req) ? resolved.plugin_req : [],
      },
      unloadedDims: Array.isArray(po?.unloaded_dims) ? po.unloaded_dims : [],
      failReasons: Array.isArray(po?.fail_reasons) ? po.fail_reasons : [],
      failedDims: Array.isArray(po?.failed_dims) ? po.failed_dims : [],
      rewriteHints: Array.isArray(po?.rewrite_hints) ? po.rewrite_hints : [],
      scoredItems,
    };
  }

  const s2Raw = resp.stage2_result && typeof resp.stage2_result === 'object' ? resp.stage2_result : null;
  let stage2 = null;
  if (s2Raw) {
    const s2Outs = Array.isArray(s2Raw.per_output) ? s2Raw.per_output : [];
    const po2 =
      s2Outs.find((o) => o && String(o.image_id || '') === bestId) ||
      s2Outs[0] ||
      null;
    stage2 = {
      triggered: Boolean(s2Raw.triggered),
      skipReason: s2Raw.skip_reason || '',
      anchorSlot: s2Raw.anchor_slot || '',
      imageId: po2?.image_id || bestId || 'r1',
      score: po2?.score ?? best.stage2_score ?? null,
      tier: po2?.tier || best.stage2_tier || null,
      decision: po2?.s2_decision || null,
      subscores: po2?.subscores && typeof po2.subscores === 'object' ? po2.subscores : null,
      vsPro95: po2?.vs_pro95 || '',
      hardDefect: po2?.hard_defect || '',
      critique: po2?.critique || '',
      rewriteHints: Array.isArray(po2?.rewrite_hints) ? po2.rewrite_hints : [],
    };
  }

  return {
    decision: resp.decision || best.decision || null,
    tier: resp.final_tier || best.final_tier || null,
    score: best.stage2_score ?? best.stage1_score ?? stage2?.score ?? stage1?.score ?? null,
    stage1Score: best.stage1_score ?? stage1?.score ?? null,
    stage2Score: best.stage2_score ?? stage2?.score ?? null,
    stage1,
    stage2,
    l0: resp.l0_result || null,
    telemetry: resp.telemetry || null,
    truncated: Boolean(resp._truncated),
    raw: resp,
  };
}

/**
 * Extract structured Verifier verdict if present inside write_file(verdict.json) and/or read_file(response.json).
 */
function extractVerifierVerdict(steps, finalAnswerText) {
  let verdictDoc = null;
  let responseDetails = null;

  // Scan steps for read_file(response.json) and write_file(verdict.json)
  for (let i = steps.length - 1; i >= 0; i--) {
    for (const tool of steps[i].tools) {
      if (!verdictDoc && tool.name === 'write_file' && /verdict\.json$/i.test(tool.args?.file_path || '')) {
        const parsed = safeJsonParse(tool.args?.content);
        if (parsed && typeof parsed === 'object') {
          verdictDoc = parsed;
        }
      }
      if (!responseDetails && tool.name === 'read_file' && /response\.json$/i.test(tool.args?.file_path || tool.pathHint || '')) {
        const parsedResp = parseVerifierResponseJson(tool.rawOutputText || tool.outputText || '');
        if (parsedResp) {
          responseDetails = normalizeVerifierResponseDetails(parsedResp);
        }
      }
    }
  }

  if (verdictDoc || responseDetails) {
    const v = verdictDoc || {};
    const r = responseDetails || {};
    return {
      source: verdictDoc && responseDetails ? 'verdict.json + response.json' : (verdictDoc ? 'verdict.json' : 'response.json'),
      decision: v.decision || v.action || v.verdict || r.decision || null,
      grade: v.grade || v.tier || r.tier || null,
      score: v.score ?? v.overall_score ?? v.composite_score ?? r.score ?? null,
      stage1Score: v.stage1_score ?? r.stage1Score ?? null,
      stage2Score: v.stage2_score ?? r.stage2Score ?? null,
      summary: v.summary || v.reason || v.feedback || r.stage2?.critique || null,
      issues: v.issues || v.defects || v.failed_dimensions || [],
      rewriteHints: v.rewrite_hints || r.stage1?.rewriteHints || [],
      stage1: r.stage1 || null,
      stage2: r.stage2 || null,
      l0: r.l0 || null,
      telemetry: r.telemetry || null,
      responseTruncated: Boolean(r.truncated),
      raw: verdictDoc || r.raw,
      responseRaw: r.raw || null,
    };
  }

  // Fallback: check JSON inside final answer
  if (finalAnswerText && finalAnswerText.includes('{')) {
    const m = finalAnswerText.match(/\{[\s\S]*\}/);
    if (m) {
      const parsed = safeJsonParse(m[0]);
      if (parsed && typeof parsed === 'object' && (parsed.decision || parsed.verdict || parsed.grade)) {
        return {
          source: 'final_text',
          decision: parsed.decision || parsed.verdict || null,
          grade: parsed.grade || null,
          score: parsed.score ?? null,
          stage1Score: parsed.stage1_score ?? null,
          stage2Score: parsed.stage2_score ?? null,
          summary: parsed.summary || parsed.reason || null,
          issues: parsed.issues || parsed.defects || [],
          rewriteHints: parsed.rewrite_hints || [],
          stage1: null,
          stage2: null,
          l0: null,
          telemetry: null,
          responseTruncated: false,
          raw: parsed,
          responseRaw: null,
        };
      }
    }
  }
  return null;
}

/**
 * Recursively convert a subtree rooted at `scopeRoot` into a structured Agent Conversation.
 * Handles top-level traces AND nested subagent (`task`) subgraphs seamlessly!
 */
function buildConversationForScope(scopeRoot, tree, globalSeenMedia, depth = 0) {
  const { childrenByParent } = tree;
  const directChildren = childrenByParent.get(scopeRoot.id) || [];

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

  const opening = parseOpeningMessage(scopeRoot.input);
  for (const m of opening.media) {
    if (!globalSeenMedia.has(m.mediaId)) {
      globalSeenMedia.add(m.mediaId);
      allMedia.push({ ...m, stepIndex: 0, label: '用户输入图片', pathHint: null });
    }
  }

  // Helper to process a GENERATION observation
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

    const step = {
      stepIndex: steps.length + 1,
      generation: {
        id: genObs.id,
        wrapperId: wrapperChain?.id || null,
        name: genObs.name || 'LLM',
        model: genObs.model || genObs.providedModelName || genObs.metadata?.ls_model_name || '',
        provider: extractProviderFromMetadata(genObs.metadata),
        startTime: genObs.startTime,
        endTime: genObs.endTime,
        latency: lat,
        ttft: genObs.timeToFirstToken ?? null,
        usage,
        langfuseCost: usage.langfuseCost || 0,
        langfuseCostDetails: genObs.costDetails || null,
        thinking: out.thinking,
        text: out.text,
        toolCalls: out.toolCalls,
        totalInputMessages: conversationMessages.length,
        newMessages,
        newMedia,
        level: genObs.level,
        statusMessage: genObs.statusMessage || '',
        rawObs: genObs,
      },
      _callArgsById: callArgsById,
      tools: [],
    };

    if (genObs.level === 'ERROR') errorCount++;
    steps.push(step);
    currentStep = step;
  }

  // Helper to process a TOOL observation (plus its parent CHAIN:tools if any)
  function handleTool(toolObs, parentChain) {
    signalCount++;
    const metaCallId = toolObs.metadata?.tool_call_id || null;
    const matchedArgs =
      (metaCallId && currentStep?._callArgsById?.get(metaCallId)) ||
      currentStep?.generation?.toolCalls?.find(
        (tc) =>
          tc.name === toolObs.name &&
          !currentStep.tools.some((done) => done.toolCallId && done.toolCallId === tc.id),
      )?.args ||
      null;

    const tool = parseToolObservation(toolObs, parentChain, matchedArgs);
    toolLatency += tool.latency;
    if (tool.name === 'execute') executeLatency += tool.latency;
    if (tool.status === 'error') errorCount++;

    for (const m of tool.media) {
      if (!globalSeenMedia.has(m.mediaId)) {
        globalSeenMedia.add(m.mediaId);
        allMedia.push({
          ...m,
          stepIndex: currentStep ? currentStep.stepIndex : 0,
          label: m.label || (tool.pathHint ? shortenWorkspacePath(tool.pathHint) : tool.summary),
          pathHint: m.path || tool.pathHint,
        });
      }
    }

    // Check if this TOOL has nested subgraph/generation children (e.g., `task` subagent!)
    const toolChildren = childrenByParent.get(toolObs.id) || [];
    if (toolChildren.length > 0 && depth < 4) {
      const subRoot =
        toolChildren.find((c) => c.type === 'CHAIN' && /LangGraph|agent/i.test(c.name || '')) ||
        toolObs;
      const subConv = buildConversationForScope(subRoot, tree, globalSeenMedia, depth + 1);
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

  // Walk direct children of scopeRoot (LangGraph top-level execution nodes)
  for (const child of directChildren) {
    if (child.type === 'GENERATION') {
      handleGeneration(child, null);
      continue;
    }
    if (child.type === 'TOOL') {
      handleTool(child, null);
      continue;
    }

    // Wrapper CHAIN:model -> contains GENERATION (and possibly middleware)
    if (child.type === 'CHAIN' && child.name === 'model') {
      noiseCount++;
      const grandChildren = childrenByParent.get(child.id) || [];
      const gens = grandChildren.filter((g) => g.type === 'GENERATION');
      if (gens.length > 0) {
        for (const g of gens) handleGeneration(g, child);
      } else {
        // Recursive scan one level deeper just in case a retry/fallback chain wraps generation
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

    // Wrapper CHAIN:tools -> contains TOOL(s) + VisualEvidence output images
    if (child.type === 'CHAIN' && child.name === 'tools') {
      noiseCount++;
      const grandChildren = childrenByParent.get(child.id) || [];
      const tools = grandChildren.filter((g) => g.type === 'TOOL');
      if (tools.length > 0) {
        for (const t of tools) handleTool(t, child);
      } else {
        // Sometimes CHAIN:tools itself has output without child TOOL obs
        const extraMedia = [
          ...extractMediaTokens(child.output),
          ...extractArtifactImages(child.output),
        ];
        if (extraMedia.length > 0) {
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
      }
      continue;
    }

    // Known middleware noise
    if (isNoiseObservation(child)) {
      noiseCount++;
      continue;
    }

    // Other nested chains/agents (e.g. subgraphs or custom nodes): recursively pull any GENERATION/TOOL inside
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

  // Clean up internal map property
  for (const s of steps) delete s._callArgsById;

  // Determine final answer text
  let finalAnswer = '';
  const lastStep = steps[steps.length - 1];
  if (lastStep?.generation?.text && lastStep.tools.length === 0) {
    finalAnswer = lastStep.generation.text;
  } else if (scopeRoot.output) {
    const parsedOut = safeJsonParse(scopeRoot.output);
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

  const turnId = extractTurnIdFromMetadata(scopeRoot.metadata);
  return {
    rootObsId: scopeRoot.id,
    traceId: scopeRoot.traceId,
    sessionId: scopeRoot.sessionId || scopeRoot.metadata?.thread_id || '',
    userId: scopeRoot.userId || '',
    turnId,
    turnNum: parseTurnNumFromTurnId(turnId),
    startTime: scopeRoot.startTime,
    endTime: scopeRoot.endTime,
    name: scopeRoot.name || 'LangGraph',
    opening,
    systemPrompt,
    toolSchemaNames,
    steps,
    finalAnswer,
    verdict,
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
export function parseTraceToConversation(observations) {
  if (!Array.isArray(observations) || observations.length === 0) {
    return null;
  }
  const tree = buildTree(observations);
  if (!tree.rootObs) return null;

  const globalSeenMedia = new Set();
  const conv = buildConversationForScope(tree.rootObs, tree, globalSeenMedia, 0);

  // Build raw observation tree nodes for the "原始 Span 树" toggle view
  function buildRawNode(obs) {
    const children = (tree.childrenByParent.get(obs.id) || []).map(buildRawNode);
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
      isNoise: isNoiseObservation(obs),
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
  const meta = (rootObs?.metadata && typeof rootObs.metadata === 'object') ? rootObs.metadata : {};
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

  // Label pass numbers nicely within each turn
  for (const turn of turns) {
    let mainPass = 0;
    let verifyPass = 0;
    for (const tr of turn.traces) {
      if (tr.role === 'verifier') {
        verifyPass++;
        tr.passLabel = `Verifier 验收 #${verifyPass}`;
      } else if (tr.role === 'retry') {
        mainPass++;
        tr.passLabel = `退回重试 Pass ${mainPass}`;
      } else if (tr.role === 'resume') {
        mainPass++;
        tr.passLabel = `澄清续跑 Pass ${mainPass}`;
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
 *   - leftIdx:  first input / opening image (uploads/ or step 0, else index 0)
 *   - rightIdx: final deliverable image (tagKind==='deliver' / outputs/vN / final.*,
 *               else last generated image, else last image)
 */
export function pickDefaultComparePair(mediaList) {
  const list = Array.isArray(mediaList) ? mediaList : [];
  if (list.length <= 1) return { leftIdx: 0, rightIdx: 0 };

  const textOf = (m) => `${m?.pathHint || ''} ${m?.path || ''} ${m?.label || ''} ${m?.tag || ''}`;

  // 1. Left = first original / input image (or simply index 0)
  let leftIdx = list.findIndex((m) => {
    if (m?.stepIndex === 0) return true;
    const t = textOf(m);
    return /用户输入图片|(?:^|\/)uploads\//i.test(t);
  });
  if (leftIdx < 0) leftIdx = 0;

  // 2. Right = last deliverable image (prefer outputs/vN, final.*, tagKind === 'deliver')
  let rightIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    const t = textOf(m);
    if (
      m?.tagKind === 'deliver' ||
      /交付成品|最终成品|(?:^|\/)outputs\/(?:v\d+|final)\./i.test(t)
    ) {
      rightIdx = i;
      break;
    }
  }

  // Fallback 1: last generated result (skipping annot / mask / grid / check collages)
  if (rightIdx < 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m?.tagKind === 'annot' || m?.tagKind === 'mask' || m?.tagKind === 'grid' || m?.tagKind === 'check') {
        continue;
      }
      const t = textOf(m);
      if (m?.tagKind === 'gen' || /生图结果|(?:^|\/)(?:gen\d+|out_\d+|candidate)\./i.test(t)) {
        rightIdx = i;
        break;
      }
    }
  }

  // Fallback 2: very last image
  if (rightIdx < 0) rightIdx = list.length - 1;

  // Ensure two distinct images when >= 2 images exist
  if (rightIdx === leftIdx) {
    rightIdx = leftIdx === list.length - 1 ? 0 : list.length - 1;
  }
  return { leftIdx, rightIdx };
}
