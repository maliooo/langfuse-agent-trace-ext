/**
 * Generic protocol normalizer for Langfuse v4 / OTEL traces across both
 * Python (LangChain / LangGraph / DeepAgents) and Node.js/TypeScript
 * (@langchain/core / @langfuse/otel) runtimes.
 */

const MEDIA_TOKEN_RE = /@@@langfuseMedia:type=([^|@]+)\|id=([^|@]+)\|source=([^@]+)@@@/g;

const DEFAULT_NOISE_NAME_PATTERNS = [
  /\.before_agent$/i,
  /\.after_agent$/i,
  /\.before_model$/i,
  /\.after_model$/i,
  /^__start__$/i,
  /^__end__$/i,
  /^RunnableLambda$/i,
];

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif|jfif)(?:[?#].*)?$/i;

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
 * Unwrap LangChain.js constructor envelopes AND LangGraph `Command` envelopes:
 *  - {"lc": 1, "type": "constructor", "id": ["langchain_core", "messages", "ToolMessage"], "kwargs": {...}}
 *  - {"lg_name": "Command", "update": {"messages": [...], "todos": [...], "promoted": {...}}}
 *  - Python Command dict: {"graph": null, "update": {"todos": [...], "messages": [...]}}
 * Safe no-op on plain Python dicts / arrays / primitives.
 */
export function unwrapLangChainObject(value, depth = 0) {
  if (depth > 8 || value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => unwrapLangChainObject(item, depth + 1));
  }
  if (
    value.lc === 1 &&
    value.type === 'constructor' &&
    value.kwargs &&
    typeof value.kwargs === 'object' &&
    !Array.isArray(value.kwargs)
  ) {
    const cls = Array.isArray(value.id) ? String(value.id[value.id.length - 1] || '') : '';
    const unwrapped = { ...value.kwargs };
    if (cls && !unwrapped._lcClass) unwrapped._lcClass = cls;
    if (!unwrapped.type && cls) {
      if (/ToolMessage/i.test(cls)) unwrapped.type = 'tool';
      else if (/AIMessage/i.test(cls)) unwrapped.type = 'ai';
      else if (/HumanMessage/i.test(cls)) unwrapped.type = 'human';
      else if (/SystemMessage/i.test(cls)) unwrapped.type = 'system';
    }
    if (Array.isArray(unwrapped.messages)) {
      unwrapped.messages = unwrapped.messages.map((m) => unwrapLangChainObject(m, depth + 1));
    }
    return unwrapped;
  }

  // LangGraph Command envelope (both JS `{lg_name: "Command", update: ...}` and Python `{graph: null, update: ...}`)
  if (
    (value.lg_name === 'Command' || ('graph' in value && value.update && typeof value.update === 'object')) &&
    value.update &&
    typeof value.update === 'object' &&
    !Array.isArray(value.update)
  ) {
    const upd = unwrapLangChainObject(value.update, depth + 1);
    const msgs = Array.isArray(upd.messages)
      ? upd.messages.map((m) => unwrapLangChainObject(m, depth + 1))
      : [];
    const primaryMsg = msgs[0] && typeof msgs[0] === 'object' ? msgs[0] : null;
    if (primaryMsg) {
      return {
        ...primaryMsg,
        update: upd,
        _isCommand: true,
      };
    }
    return {
      ...value,
      update: upd,
      _isCommand: true,
    };
  }

  if (Array.isArray(value.messages)) {
    const hasWrapped = value.messages.some(
      (m) => m && typeof m === 'object' && ((m.lc === 1 && m.kwargs) || m.lg_name === 'Command'),
    );
    if (hasWrapped) {
      return {
        ...value,
        messages: value.messages.map((m) => unwrapLangChainObject(m, depth + 1)),
      };
    }
  }
  return value;
}

/**
 * Parse JSON string (if string) and unwrap any LangChain.js constructor envelope.
 */
export function parseAndUnwrap(value) {
  const parsed = safeJsonParse(value);
  return unwrapLangChainObject(parsed);
}

/**
 * Recursive-descent parser for Python literal expressions emitted by LangChain
 * `on_tool_start` (`repr(dict)` with single quotes, nested lists/dicts, True/False/None).
 */
function parsePythonLiteral(src) {
  let i = 0;
  const len = src.length;
  const skipWs = () => { while (i < len && /\s/.test(src[i])) i++; };

  function parseString() {
    const q = src[i];
    if (q !== "'" && q !== '"') return undefined;
    // Triple-quoted Python string '''...''' or """..."""
    const triple = src.slice(i, i + 3) === q + q + q;
    i += triple ? 3 : 1;
    let out = '';
    while (i < len) {
      if (triple && src.slice(i, i + 3) === q + q + q) {
        i += 3;
        return out;
      }
      if (!triple && src[i] === q) {
        i++;
        return out;
      }
      if (src[i] === '\\' && i + 1 < len) {
        const nxt = src[i + 1];
        i += 2;
        if (nxt === 'n') out += '\n';
        else if (nxt === 'r') out += '\r';
        else if (nxt === 't') out += '\t';
        else if (nxt === '\\') out += '\\';
        else if (nxt === "'") out += "'";
        else if (nxt === '"') out += '"';
        else if (nxt === 'u' && i + 4 <= len && /^[0-9a-fA-F]{4}$/.test(src.slice(i, i + 4))) {
          out += String.fromCharCode(parseInt(src.slice(i, i + 4), 16));
          i += 4;
        } else if (nxt === 'x' && i + 2 <= len && /^[0-9a-fA-F]{2}$/.test(src.slice(i, i + 2))) {
          out += String.fromCharCode(parseInt(src.slice(i, i + 2), 16));
          i += 2;
        } else {
          out += nxt;
        }
      } else {
        out += src[i++];
      }
    }
    throw new Error('unterminated string');
  }

  function parseValue(depth = 0) {
    if (depth > 32) throw new Error('max depth');
    skipWs();
    if (i >= len) throw new Error('unexpected EOF');
    const ch = src[i];

    // String (also handle r'...' / u'...' / b'...' prefixes)
    if (ch === "'" || ch === '"') return parseString();
    if ((ch === 'r' || ch === 'u' || ch === 'b' || ch === 'R' || ch === 'U' || ch === 'B') && (src[i + 1] === "'" || src[i + 1] === '"')) {
      i++;
      return parseString();
    }

    // Dict
    if (ch === '{') {
      i++;
      const obj = {};
      skipWs();
      if (src[i] === '}') { i++; return obj; }
      while (i < len) {
        skipWs();
        if (src[i] === '}') { i++; return obj; }
        const k = parseValue(depth + 1);
        skipWs();
        if (src[i] !== ':') throw new Error('expected :');
        i++;
        const v = parseValue(depth + 1);
        obj[String(k)] = v;
        skipWs();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; return obj; }
        throw new Error('expected , or }');
      }
      throw new Error('unterminated dict');
    }

    // List or Tuple
    if (ch === '[' || ch === '(') {
      const closeCh = ch === '[' ? ']' : ')';
      i++;
      const arr = [];
      skipWs();
      if (src[i] === closeCh) { i++; return arr; }
      while (i < len) {
        skipWs();
        if (src[i] === closeCh) { i++; return arr; }
        arr.push(parseValue(depth + 1));
        skipWs();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === closeCh) { i++; return arr; }
        throw new Error(`expected , or ${closeCh}`);
      }
      throw new Error('unterminated list');
    }

    // Keywords: True, False, None
    if (src.startsWith('True', i) && !/[a-zA-Z0-9_]/.test(src[i + 4] || '')) { i += 4; return true; }
    if (src.startsWith('False', i) && !/[a-zA-Z0-9_]/.test(src[i + 5] || '')) { i += 5; return false; }
    if (src.startsWith('None', i) && !/[a-zA-Z0-9_]/.test(src[i + 4] || '')) { i += 4; return null; }

    // Number
    const numM = src.slice(i).match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (numM) {
      i += numM[0].length;
      return Number(numM[0]);
    }
    throw new Error(`unexpected token at ${i}`);
  }

  const val = parseValue(0);
  skipWs();
  if (i !== len) throw new Error('trailing tokens');
  return val;
}

/**
 * Best-effort parser for Python single-quoted dict strings emitted by LangChain
 * on_tool_start (e.g. "{'file_path': '/a/b.txt', 'questions': [{'question': '...'}]}").
 */
export function parsePythonDictFallback(str) {
  if (typeof str !== 'string') return null;
  const t = str.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return null;

  try {
    const parsed = parsePythonLiteral(t);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Fall back to flat regex extraction for truncated or non-literal Python reprs
  }

  const result = {};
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

export function isImageUrlOrPath(str) {
  if (typeof str !== 'string' || !str.trim()) return false;
  return IMAGE_EXT_RE.test(str.trim());
}

export function inferMimeFromUrl(url) {
  const s = String(url || '').toLowerCase();
  if (/\.jpe?g(?:[?#]|$)/.test(s)) return 'image/jpeg';
  if (/\.webp(?:[?#]|$)/.test(s)) return 'image/webp';
  if (/\.gif(?:[?#]|$)/.test(s)) return 'image/gif';
  if (/\.bmp(?:[?#]|$)/.test(s)) return 'image/bmp';
  if (/\.avif(?:[?#]|$)/.test(s)) return 'image/avif';
  return 'image/png';
}

export function pathBasename(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const trimmed = p.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const seg = u.pathname.replace(/\/+$/, '').split('/').pop() || '';
      return seg ? decodeURIComponent(seg) : trimmed;
    } catch {
      const bare = trimmed.split(/[?#]/)[0];
      return bare.replace(/\/+$/, '').split('/').pop() || trimmed;
    }
  }
  return trimmed.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || trimmed;
}

function wildcardPrefixToRegex(prefix) {
  const norm = String(prefix || '').replace(/\\/g, '/').trim();
  if (!norm) return null;
  const escaped = norm
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]+');
  return new RegExp(`^${escaped.endsWith('/') ? escaped : `${escaped}/`}`, 'i');
}

export function shortenWorkspacePath(p, extraPrefixes = []) {
  if (!p || typeof p !== 'string') return '';
  let out = p.replace(/\\/g, '/');

  const applyExtra = (str) => {
    if (!Array.isArray(extraPrefixes) || extraPrefixes.length === 0) return str;
    for (const pref of extraPrefixes) {
      const re = wildcardPrefixToRegex(pref);
      if (re && re.test(str)) {
        return str.replace(re, '');
      }
    }
    return str;
  };

  out = applyExtra(out);
  out = out
    .replace(/^\/home\/user\/workspace\//, '')
    .replace(/^\/home\/user\/skills\/skills\//, 'skills/')
    .replace(/^\/home\/user\/skills\//, 'skills/')
    .replace(/^[A-Za-z]:\/Users\/[^/]+\/AppData\/Roaming\/[^/]+\/[^/]+\/agent-runtime\/skills\//i, 'skills/')
    .replace(/^[A-Za-z]:\/Users\/[^/]+\/Documents\/[^/]+\/agent-workspace\/[0-9a-f-]{8,}\//i, '')
    .replace(/^\.[a-z0-9_-]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i, '');
  return applyExtra(out);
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

export function classifyArtifactImage(img, art = null, toolName = '') {
  const hint = `${img?.name || ''} ${img?.path || ''} ${img?.title || ''}`.toLowerCase();
  const cat = String(art?.category || '').toLowerCase();
  const tName = String(toolName || '').toLowerCase();
  if (/annot|mark|stroke|bbox|overlay/.test(hint)) return { tag: '标注图', tagKind: 'annot' };
  if (/mask/.test(hint)) return { tag: '遮罩 Mask', tagKind: 'mask' };
  if (/grid/.test(hint)) return { tag: '坐标网格', tagKind: 'grid' };
  if (
    tName === 'deliver' ||
    tName === 'deliver_example' ||
    art?.kind === 'delivery_receipt' ||
    cat === 'show' ||
    cat === 'deliver' ||
    /^outputs\//i.test(img?.path || '')
  ) {
    return { tag: '交付成品', tagKind: 'deliver' };
  }
  if (/viewport_screenshot|capture_viewport|screenshot/.test(tName)) {
    return { tag: '视口预览', tagKind: 'viewport' };
  }
  if (/^ai_search(?:_v\d+)?$|search_inspiration/.test(tName) || cat === 'search') {
    return { tag: '检索图', tagKind: 'search' };
  }
  if (cat === 'base_ref') {
    return { tag: '底图参考', tagKind: 'input' };
  }
  if (tName === 'read_image' || tName === 'get_file_content' || cat === 'read_image') {
    return { tag: '视觉看图', tagKind: 'input' };
  }
  if (tName === 'read_file') {
    return { tag: '视觉看图', tagKind: 'view' };
  }
  if (cat === 'gen' || tName === 'generate_image' || tName === 'generate_image_draw') {
    return { tag: '生图结果', tagKind: 'gen' };
  }
  if (cat === 'look' || /\blook/.test(hint)) return { tag: '拼图核查', tagKind: 'look' };
  if (cat === 'check') return { tag: '过程图', tagKind: 'check' };
  return { tag: '产物图片', tagKind: 'artifact' };
}

/**
 * Extract direct HTTP(S) image URLs from structured tool artifacts AND
 * JSON tool content payloads across all agent conventions:
 *  - `artifact.images[]` / nested `artifact.artifacts[]` (design_image, generate_image)
 *  - `artifact.kind === 'delivery_receipt' -> artifact.artifacts[]` (deliver v2)
 *  - JSON `content` fields: `images[]`, `path_b_urls[]`, `all_result[]`, `result[]` (generate_image_draw)
 */
export function extractArtifactImages(value, { toolCallId = null, toolName = '', extraPrefixes = [] } = {}) {
  const parsed = parseAndUnwrap(value);
  if (!parsed || typeof parsed !== 'object') return [];

  const targets = [];
  if (Array.isArray(parsed.messages)) {
    const unwrappedMsgs = parsed.messages.map((m) => unwrapLangChainObject(m));
    const matched = toolCallId
      ? unwrappedMsgs.filter((m) => m && m.tool_call_id === toolCallId)
      : [];
    targets.push(...(matched.length > 0 ? matched : unwrappedMsgs));
  } else if (Array.isArray(parsed)) {
    targets.push(...parsed.map((x) => unwrapLangChainObject(x)));
  } else {
    targets.push(parsed);
  }

  const found = [];
  const seenUrls = new Set();

  function pushImage(imgObj, art = null) {
    const url = typeof imgObj === 'string' ? imgObj : imgObj?.url;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
    const isLikelyImg =
      art?.kind === 'image' ||
      imgObj?.kind === 'image' ||
      Boolean(imgObj?.image_id || imgObj?.naturalWidth || imgObj?.width) ||
      isImageUrlOrPath(url) ||
      isImageUrlOrPath(imgObj?.path || imgObj?.name || imgObj?.title || '');
    if (!isLikelyImg) return;
    if (seenUrls.has(url)) return;
    seenUrls.add(url);

    const name = (typeof imgObj === 'object' && (imgObj?.title || imgObj?.name)) || pathBasename(url) || 'image';
    const imgPath = (typeof imgObj === 'object' && imgObj?.path) || '';
    const shortPath = shortenWorkspacePath(imgPath, extraPrefixes) || name;
    const { tag, tagKind } = classifyArtifactImage(
      typeof imgObj === 'object' ? imgObj : { name },
      art,
      toolName,
    );
    const w = (typeof imgObj === 'object' && (imgObj?.width || imgObj?.naturalWidth)) || null;
    const h = (typeof imgObj === 'object' && (imgObj?.height || imgObj?.naturalHeight)) || null;
    const dims = w && h ? `${w}×${h}` : '';

    found.push({
      mediaId: `url:${url}`,
      url,
      mime: inferMimeFromUrl(url),
      source: 'artifact_url',
      name,
      path: imgPath || name,
      width: w,
      height: h,
      category: art?.category || '',
      role: art?.role || '',
      tag,
      tagKind,
      label: `[${tag}] ${shortPath}${dims ? ` (${dims})` : ''}`,
    });
  }

  function collectFromArtifact(art) {
    if (!art || typeof art !== 'object') return;
    // Delivery receipt v2: { kind: 'delivery_receipt', schemaVersion: 2, artifacts: [...] }
    if (art.kind === 'delivery_receipt' && Array.isArray(art.artifacts)) {
      for (const item of art.artifacts) {
        if (item && typeof item === 'object' && item.url && (item.kind === 'image' || isImageUrlOrPath(item.url) || isImageUrlOrPath(item.path))) {
          pushImage(item, { ...art, category: 'deliver' });
        }
      }
      return;
    }
    // Walk nested artifacts[] FIRST to preserve chronological step order (e.g. annot -> gen)
    if (Array.isArray(art.artifacts)) {
      for (const sub of art.artifacts) collectFromArtifact(sub);
    }
    const imgs = Array.isArray(art.images)
      ? art.images
      : (art.url && (art.kind === 'image' || isImageUrlOrPath(art.url)) ? [art] : []);
    for (const img of imgs) pushImage(img, art);
  }

  function collectFromContentJson(contentVal, depth = 0) {
    if (depth > 4 || contentVal == null) return;
    // Multimodal content block array: [{type:"image_url", image_url:{url}}, {type:"image", url|source:{url}}, {type:"text", text}]
    if (Array.isArray(contentVal)) {
      for (const blk of contentVal) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'image_url') {
          const u = typeof blk.image_url === 'string' ? blk.image_url : blk.image_url?.url;
          if (typeof u === 'string' && /^https?:\/\//i.test(u)) {
            pushImage({ url: u, kind: 'image' }, { category: toolName === 'read_image' ? 'read_image' : 'artifact', kind: 'image' });
          }
        } else if (blk.type === 'image') {
          const u =
            (typeof blk.url === 'string' && blk.url) ||
            (typeof blk.source?.url === 'string' && blk.source.url) ||
            '';
          if (/^https?:\/\//i.test(u)) {
            pushImage({ url: u, kind: 'image' }, { category: toolName === 'get_file_content' || toolName === 'read_image' ? 'read_image' : 'artifact', kind: 'image' });
          }
        } else if (blk.type === 'text' && typeof blk.text === 'string') {
          collectFromContentJson(blk.text, depth + 1);
        }
      }
      return;
    }

    const obj = safeJsonParse(contentVal);
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      collectFromContentJson(obj, depth + 1);
      return;
    }

    // Single multimodal image block: {type:"image_url", image_url:{url}} or {type:"image", url|source:{url}}
    if (obj.type === 'image_url') {
      const u = typeof obj.image_url === 'string' ? obj.image_url : obj.image_url?.url;
      if (typeof u === 'string' && /^https?:\/\//i.test(u)) {
        pushImage({ url: u, kind: 'image' }, { category: toolName === 'read_image' ? 'read_image' : 'artifact', kind: 'image' });
      }
      return;
    }
    if (obj.type === 'image') {
      const u =
        (typeof obj.url === 'string' && obj.url) ||
        (typeof obj.source?.url === 'string' && obj.source.url) ||
        '';
      if (/^https?:\/\//i.test(u)) {
        pushImage({ url: u, kind: 'image' }, { category: toolName === 'get_file_content' || toolName === 'read_image' ? 'read_image' : 'artifact', kind: 'image' });
      }
      return;
    }

    // Unwrap single text block envelope `{ type: "text", text: "<json>" }` (Desktop generate_image / ai_search_v2)
    if (obj.type === 'text' && typeof obj.text === 'string') {
      collectFromContentJson(obj.text, depth + 1);
      return;
    }

    // String URL array: `urls: ["https://..."]` (Desktop generate_image)
    if (Array.isArray(obj.urls)) {
      for (const u of obj.urls) {
        if (typeof u === 'string' && /^https?:\/\//i.test(u)) {
          pushImage({ url: u, kind: 'image' }, { category: 'gen', kind: 'image' });
        }
      }
    }

    for (const key of ['images', 'path_b_urls', 'all_result', 'result']) {
      if (Array.isArray(obj[key])) {
        for (const item of obj[key]) {
          if (typeof item === 'string' && /^https?:\/\//i.test(item)) {
            pushImage({ url: item, kind: 'image' }, { category: 'gen', kind: 'image' });
          } else if (item && typeof item === 'object' && typeof item.url === 'string') {
            pushImage(item, { category: 'gen', kind: 'image' });
          }
        }
      }
    }

    // Draw generation query result (`get_image_by_taskid`): extract baseImageUrl reference when present
    if (toolName === 'get_image_by_taskid' || obj.kind === 'draw_generation_result') {
      const baseUrl = obj.actual_params?.params?.baseImageUrl || obj.params?.baseImageUrl || '';
      if (typeof baseUrl === 'string' && /^https?:\/\//i.test(baseUrl)) {
        pushImage({ url: baseUrl, kind: 'image' }, { category: 'base_ref', kind: 'image' });
      }
      for (const directKey of ['image_url', 'result_url', 'output_url']) {
        if (typeof obj[directKey] === 'string' && /^https?:\/\//i.test(obj[directKey])) {
          pushImage({ url: obj[directKey], kind: 'image' }, { category: 'gen', kind: 'image' });
        }
      }
    }

    // Search results (ai_search / ai_search_v2): collect up to 8 thumbnail/cover image URLs safely
    if (/^ai_search(?:_v\d+)?$|search_inspiration/i.test(toolName)) {
      const searchItems = [
        ...(Array.isArray(obj.items) ? obj.items : []),
        ...(Array.isArray(obj.results) ? obj.results : []),
        ...(Array.isArray(obj.hits) ? obj.hits : []),
        ...(Array.isArray(obj.data?.items) ? obj.data.items : []),
      ];
      let added = 0;
      for (const it of searchItems) {
        if (added >= 8) break;
        if (!it || typeof it !== 'object') continue;
        const u = it.imageUrl || it.image_url || it.coverUrl || it.cover_url || it.thumbnail || it.url;
        if (typeof u === 'string' && /^https?:\/\//i.test(u) && isImageUrlOrPath(u)) {
          const before = found.length;
          pushImage({ url: u, title: it.title || it.name || '', kind: 'image' }, { category: 'search', kind: 'image' });
          if (found.length > before) added++;
        }
      }
    }
  }

  for (const item of targets) {
    if (!item || typeof item !== 'object') continue;
    if (item.artifact) collectFromArtifact(item.artifact);
    if (item.content != null) {
      collectFromContentJson(item.content);
    } else {
      collectFromContentJson(item);
    }
  }
  return found;
}

/**
 * Extract structured deliverable entries from `deliver` / `delivery_receipt` tool outputs or args.
 */
export function extractDeliveryArtifacts(unwrappedOut, args = null, extraPrefixes = []) {
  const items = [];
  const seen = new Set();

  function addEntry(entry) {
    if (!entry || typeof entry !== 'object') return;
    const rawPath = String(entry.path || entry.url || '').trim();
    if (!rawPath) return;
    const dedupKey = entry.url || rawPath;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);

    const url = typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url)
      ? entry.url
      : (/^https?:\/\//i.test(rawPath) ? rawPath : '');
    const shortPath = /^https?:\/\//i.test(rawPath)
      ? pathBasename(rawPath)
      : shortenWorkspacePath(rawPath, extraPrefixes);
    const title = String(entry.title || pathBasename(rawPath) || shortPath).trim();
    const ext = (title.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
    const isImage = entry.kind === 'image' || isImageUrlOrPath(url || rawPath);
    const rawKind = String(entry.kind || '').toLowerCase();
    let kind = rawKind;
    if (isImage) {
      kind = 'image';
    } else if (!kind || kind === ext) {
      if (['glb', 'gltf', 'skp', '3dm', 'fbx', 'obj', 'blend', 'dwg', 'dxf'].includes(ext)) kind = 'model';
      else if (['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'md', 'txt', 'html'].includes(ext)) kind = 'document';
      else if (['zip', 'tar', 'gz', 'rar', '7z'].includes(ext)) kind = 'archive';
      else kind = 'file';
    }
    const sizeNum = Number(entry.size || 0);
    items.push({
      path: rawPath,
      shortPath: shortPath || title,
      title,
      ext,
      kind,
      isImage,
      size: Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : 0,
      url,
      artifactId: entry.artifactId ? String(entry.artifactId) : '',
    });
  }

  const art = unwrappedOut?.artifact;
  if (art && typeof art === 'object' && Array.isArray(art.artifacts)) {
    for (const a of art.artifacts) addEntry(a);
  }
  if (items.length === 0 && args && Array.isArray(args.items)) {
    for (const it of args.items) addEntry(it);
  }
  if (items.length === 0 && args && typeof args.path === 'string' && args.path.trim()) {
    addEntry({ path: args.path });
  }
  return items;
}

export function extractTextFromContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') {
    // Unwrap single JSON text block envelope `{"type":"text","text":"..."}` used by Desktop MCP/tool adapters
    const t = content.trim();
    if (t.startsWith('{') && t.endsWith('}') && t.includes('"type"') && t.includes('"text"')) {
      const p = safeJsonParse(t);
      if (p && typeof p === 'object' && !Array.isArray(p) && p.type === 'text' && typeof p.text === 'string') {
        return p.text;
      }
    }
    return content;
  }
  const unwrapped = unwrapLangChainObject(content);
  if (typeof unwrapped === 'string') return extractTextFromContent(unwrapped);
  if (Array.isArray(unwrapped)) {
    const parts = [];
    for (const block of unwrapped) {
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
  if (typeof unwrapped === 'object') {
    if (typeof unwrapped.text === 'string') return unwrapped.text;
    if (typeof unwrapped.content === 'string') return extractTextFromContent(unwrapped.content);
    if (Array.isArray(unwrapped.content)) return extractTextFromContent(unwrapped.content);
    return JSON.stringify(unwrapped, null, 2);
  }
  return String(unwrapped);
}

export function compileExtraNoisePatterns(rawPatterns) {
  if (!Array.isArray(rawPatterns) || rawPatterns.length === 0) return [];
  const out = [];
  for (const p of rawPatterns) {
    if (!p) continue;
    try {
      out.push(p instanceof RegExp ? p : new RegExp(String(p), 'i'));
    } catch {
      // ignore invalid user pattern
    }
  }
  return out;
}

export function isModelWrapperObservation(obs) {
  if (!obs) return false;
  const t = String(obs.type || '').toUpperCase();
  const n = String(obs.name || '');
  return (t === 'CHAIN' || t === 'SPAN') && (n === 'model' || n === 'model_request');
}

export function isToolsWrapperObservation(obs) {
  if (!obs) return false;
  const t = String(obs.type || '').toUpperCase();
  const n = String(obs.name || '');
  return (t === 'CHAIN' || t === 'SPAN') && n === 'tools';
}

export function isNoiseObservation(obs, extraNoiseRegexes = []) {
  if (!obs) return true;
  const name = String(obs.name || '');
  if (DEFAULT_NOISE_NAME_PATTERNS.some((re) => re.test(name))) return true;
  if (isModelWrapperObservation(obs) || isToolsWrapperObservation(obs)) return true;
  if (Array.isArray(extraNoiseRegexes) && extraNoiseRegexes.some((re) => re.test(name))) return true;
  return false;
}

export function normalizeMetadata(meta) {
  if (!meta) return {};
  if (typeof meta === 'string') {
    const parsed = safeJsonParse(meta);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }
  return typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
}

export function findMetaBySuffix(rawMeta, suffixRe) {
  const meta = normalizeMetadata(rawMeta);
  for (const [k, v] of Object.entries(meta)) {
    if (suffixRe.test(k) && v !== undefined && v !== null && v !== '') {
      return v;
    }
  }
  return null;
}

export function extractTurnIdFromMetadata(rawMeta) {
  const meta = normalizeMetadata(rawMeta);
  if (typeof meta.turnId === 'string' && meta.turnId) return meta.turnId;
  if (typeof meta.turn_id === 'string' && meta.turn_id) return meta.turn_id;
  const hit = findMetaBySuffix(meta, /turn_?id$/i);
  return typeof hit === 'string' ? hit : '';
}

export function extractProviderFromMetadata(rawMeta) {
  const meta = normalizeMetadata(rawMeta);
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

export function extractProviderFromTags(tags) {
  if (!Array.isArray(tags)) return { provider: '', model: '', thinking: '' };
  let provider = '';
  let model = '';
  let thinking = '';
  for (const raw of tags) {
    const t = String(raw || '').trim();
    if (!t) continue;
    if (t.startsWith('model:')) {
      const rest = t.slice('model:'.length).trim();
      const slash = rest.indexOf('/');
      if (slash > 0) {
        provider = rest.slice(0, slash).trim();
        model = rest.slice(slash + 1).trim();
      } else if (rest) {
        model = rest;
      }
    } else if (t.startsWith('thinking:')) {
      thinking = t.slice('thinking:'.length).trim();
    }
  }
  return { provider, model, thinking };
}

export function extractTraceMetaSummary(rootObs) {
  const meta = normalizeMetadata(rootObs?.metadata);
  const tags = Array.isArray(rootObs?.tags) ? rootObs.tags.map((t) => String(t)) : [];
  const tagInfo = extractProviderFromTags(tags);
  const sdkLang = String(
    meta['resourceAttributes.telemetry.sdk.language'] ||
      meta?.resourceAttributes?.telemetry?.sdk?.language ||
      '',
  ).trim();
  const sdkVersion = String(meta['scope.version'] || '').trim();
  const appVersion = String(meta.appVersion || findMetaBySuffix(meta, /app_?version$/i) || rootObs?.release || '').trim();
  const permissionMode = String(meta.permissionMode || findMetaBySuffix(meta, /permission_?mode$/i) || '').trim();
  const currencyHint = String(meta.currency || '').trim().toUpperCase();
  const omittedMessages = Number(meta.omittedMessages || findMetaBySuffix(meta, /omitted_?messages$/i) || 0) || 0;
  const providerHint = tagInfo.provider || extractProviderFromMetadata(meta);

  return {
    sdkLanguage: sdkLang,
    sdkVersion,
    appVersion,
    permissionMode,
    thinkingTag: tagInfo.thinking,
    modelTag: tagInfo.model,
    providerHint,
    currencyHint,
    omittedMessages,
    tags,
  };
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
