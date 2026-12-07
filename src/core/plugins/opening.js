/**
 * Opening message parser plugin chain:
 * Cleanly separates actual user prompt from system-injected context blocks across
 * Web v2, Desktop Runtime, Design Image + Verifier, Draw Agent, and Param Selector.
 */

import {
  parseAndUnwrap,
  extractMediaTokens,
  extractTextFromContent,
  inferMimeFromUrl,
  isImageUrlOrPath,
  pathBasename,
  safeJsonParse,
  shortenWorkspacePath,
} from '../normalizer.js';

function parseFilesBlock(body, extraPrefixes = []) {
  const files = [];
  const urls = [];
  const lines = String(body || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const obj = safeJsonParse(line);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const rawPath = String(obj.path || obj.url || obj.file_path || '').trim();
      if (!rawPath) continue;
      const name = String(obj.name || obj.title || pathBasename(rawPath)).trim();
      const url = /^https?:\/\//i.test(obj.url || '')
        ? obj.url
        : (/^https?:\/\//i.test(rawPath) ? rawPath : '');
      const isImg = /^image\//i.test(obj.mime || obj.mimeType || '') || isImageUrlOrPath(url || rawPath);
      files.push({
        path: rawPath,
        shortPath: /^https?:\/\//i.test(rawPath) ? name : shortenWorkspacePath(rawPath, extraPrefixes),
        name,
        mime: obj.mime || obj.mimeType || (isImg ? inferMimeFromUrl(url || rawPath) : ''),
        isImage: isImg,
        url,
      });
      if (isImg && url) urls.push({ url, name, path: rawPath });
    } else if (/^https?:\/\//i.test(line)) {
      const name = pathBasename(line);
      const isImg = isImageUrlOrPath(line);
      files.push({ path: line, shortPath: name, name, mime: isImg ? inferMimeFromUrl(line) : '', isImage: isImg, url: line });
      if (isImg) urls.push({ url: line, name, path: line });
    }
  }
  return { files, imageUrls: urls };
}

function parseSceneBlock(attrs, body) {
  const toolAttr = String(attrs || '').match(/tool="([^"]+)"/);
  const trimmedBody = String(body || '').trim();
  const drawModeM = trimmedBody.match(/drawMode:\s*(\w+)/);
  const entryM = trimmedBody.match(/entry:\s*(\w+)/);
  const params = {};
  for (const line of trimmedBody.split(/\r?\n/)) {
    const m = line.match(/^([^:：]+)[：:]\s*(.+)$/);
    if (m) {
      const k = m[1].trim();
      const v = m[2].trim();
      if (k && v) params[k] = v;
    }
  }
  return {
    tool: toolAttr ? toolAttr[1] : null,
    drawMode: drawModeM ? drawModeM[1] : null,
    entry: entryM ? entryM[1] : null,
    params,
    raw: `<scene${attrs || ''}>${body || ''}</scene>`,
    body: trimmedBody,
  };
}

function summarizeResumePayload(resumeVal) {
  if (Array.isArray(resumeVal)) {
    if (resumeVal.length === 0) return '用户跳过澄清问题，继续执行';
    const lines = resumeVal.map((item, idx) => {
      if (typeof item === 'string') return `${idx + 1}. ${item}`;
      if (item && typeof item === 'object') {
        const q = item.question || item.title || item.id || `问题 ${idx + 1}`;
        const parts = [];
        if (Array.isArray(item.selected) && item.selected.length > 0) {
          parts.push(item.selected.map((x) => String(x)).filter(Boolean).join('、'));
        } else if (typeof item.selected === 'string' && item.selected.trim()) {
          parts.push(item.selected.trim());
        }
        if (Array.isArray(item.answers) && item.answers.length > 0) {
          parts.push(item.answers.map((x) => String(x)).filter(Boolean).join('、'));
        } else if (item.answer != null && String(item.answer).trim()) {
          parts.push(String(item.answer).trim());
        }
        const freeText = item.text ?? item.customText ?? item.value ?? item.decision;
        if (freeText != null && String(freeText).trim()) {
          parts.push(String(freeText).trim());
        }
        const a = parts.length > 0 ? parts.join('；') : '（未作答）';
        return `${q}：${a}`;
      }
      return `${idx + 1}. ${String(item)}`;
    });
    return lines.join('\n');
  }
  if (resumeVal && typeof resumeVal === 'object') {
    if (resumeVal.decisions && Array.isArray(resumeVal.decisions)) {
      return resumeVal.decisions
        .map((d) => {
          const t = d?.type || d?.decision || JSON.stringify(d);
          const actionName = d?.edited_action?.name || d?.action?.name || d?.toolName || '';
          const suffix = actionName ? ` · ${actionName}` : '';
          if (t === 'approve') return `✅ 用户已批准执行${suffix}`;
          if (t === 'reject') return `❌ 用户拒绝执行${suffix}${d?.message ? `：${d.message}` : ''}`;
          if (t === 'edit') return `✏️ 用户修改参数后放行${suffix}`;
          return String(t);
        })
        .join('\n');
    }
    if (Array.isArray(resumeVal.answers)) {
      return summarizeResumePayload(resumeVal.answers);
    }
    return JSON.stringify(resumeVal, null, 2);
  }
  return String(resumeVal ?? '');
}

/**
 * Parse opening prompt text across all supported Agent families.
 */
export function parseOpeningMessage(rawInput, { extraPrefixes = [] } = {}) {
  const parsed = parseAndUnwrap(rawInput);
  let text = '';
  const media = extractMediaTokens(parsed);
  const seenMediaIds = new Set(media.map((m) => m.mediaId));

  function addUrlMedia(url, name, pathHint = null) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
    const mediaId = `url:${url}`;
    if (seenMediaIds.has(mediaId)) return;
    seenMediaIds.add(mediaId);
    media.push({
      mediaId,
      url,
      mime: inferMimeFromUrl(url),
      source: 'opening_url',
      name: name || pathBasename(url),
      path: pathHint || url,
      tag: '输入原图',
      tagKind: 'input',
      label: `[输入原图] ${name || pathBasename(url)}`,
    });
  }

  if (parsed && typeof parsed === 'object') {
    if (typeof parsed.resume !== 'undefined') {
      const summary = summarizeResumePayload(parsed.resume);
      return {
        role: 'resume',
        roleLabel: '中断续跑 (Resume)',
        displayText: summary,
        rawText: JSON.stringify(parsed, null, 2),
        scene: null,
        uploadedImages: [],
        attachedFiles: [],
        contextBlocks: [],
        dateText: '',
        systemNotes: '',
        verifierFeedback: null,
        verifyRound: null,
        resumeData: parsed.resume,
        media,
      };
    }

    const msgs = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.messages)
        ? parsed.messages
        : null;
    if (msgs && msgs.length > 0) {
      const userMsg =
        msgs.find((m) => m && (m.role === 'user' || m.type === 'human')) || msgs[0];
      text = extractTextFromContent(userMsg?.content ?? userMsg);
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
      attachedFiles: [],
      contextBlocks: [],
      dateText: '',
      systemNotes: '',
      verifierFeedback: null,
      verifyRound: verifyMatch ? Number(verifyMatch[1]) : 1,
      verifyWorkdir: workdirMatch ? workdirMatch[1] : null,
      resumeData: null,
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
      attachedFiles: [],
      contextBlocks: [],
      dateText: '',
      systemNotes: '',
      verifierFeedback: {
        round: roundM ? Number(roundM[1]) : null,
        decision: decisionM ? decisionM[1] : null,
        grade: gradeM ? gradeM[1] : null,
        score: scoreM ? Number(scoreM[1]) : null,
        summary: summaryM ? summaryM[1].trim() : null,
      },
      verifyRound: roundM ? Number(roundM[1]) : null,
      resumeData: null,
      media,
    };
  }

  // 3. Standard user turn: peel off structured XML / resource blocks cleanly
  let working = trimmed;
  let scene = null;
  let dateText = '';
  const attachedFiles = [];
  const contextBlocks = [];
  const uploadedImages = [];

  // <scene ...>...</scene>
  const sceneMatch = working.match(/<scene([^>]*)>([\s\S]*?)<\/scene>/i);
  if (sceneMatch) {
    scene = parseSceneBlock(sceneMatch[1], sceneMatch[2]);
    working = working.replace(sceneMatch[0], '').trim();
  }

  // <scene_guide ...>...</scene_guide>
  working = working.replace(/<scene_guide([^>]*)>([\s\S]*?)<\/scene_guide>/gi, (_all, attrs, body) => {
    const toolAttr = String(attrs || '').match(/tool="([^"]+)"/);
    contextBlocks.push({
      kind: 'scene_guide',
      title: `📘 场景指导文档${toolAttr ? ` · ${toolAttr[1]}` : ''}`,
      content: String(body || '').trim(),
    });
    return '';
  });

  // <files>...</files>
  working = working.replace(/<files([^>]*)>([\s\S]*?)<\/files>/gi, (_all, _attrs, body) => {
    const { files, imageUrls } = parseFilesBlock(body, extraPrefixes);
    attachedFiles.push(...files);
    for (const im of imageUrls) addUrlMedia(im.url, im.name, im.path);
    return '';
  });

  // <turn_workspace ...>...</turn_workspace> (per-turn workspace / mode / quota metadata)
  let turnWorkspaceMode = null;
  working = working.replace(/<turn_workspace([^>]*)>([\s\S]*?)<\/turn_workspace>/gi, (_all, _attrs, body) => {
    const content = String(body || '').trim();
    if (content) {
      const modeM = content.match(/本轮执行模式[：:]\s*([a-zA-Z0-9_-]+)/);
      if (modeM) turnWorkspaceMode = modeM[1];
      const quotaM = content.match(/生图配额上限[：:]\s*(\d+\s*次?)/);
      const titleSuffix = [modeM ? modeM[1].toUpperCase() : '', quotaM ? `配额 ${quotaM[1]}` : '']
        .filter(Boolean)
        .join(' · ');
      contextBlocks.push({
        kind: 'turn_workspace',
        title: `📁 轮次工作区配置${titleSuffix ? ` · ${titleSuffix}` : ''}`,
        content,
      });
    }
    return '';
  });
  if (turnWorkspaceMode) {
    if (!scene) {
      scene = { tool: null, drawMode: turnWorkspaceMode, entry: null, params: { drawMode: turnWorkspaceMode }, raw: '', body: '' };
    } else if (!scene.drawMode) {
      scene.drawMode = turnWorkspaceMode;
    }
  }

  // <previous_deliverables ...>...</previous_deliverables> (prior-turn deliverable references)
  working = working.replace(/<previous_deliverables([^>]*)>([\s\S]*?)<\/previous_deliverables>/gi, (_all, _attrs, body) => {
    const content = String(body || '').trim();
    if (content) {
      const itemCount = content.split(/\r?\n/).filter((l) => /^\s*[-*•]/.test(l)).length;
      contextBlocks.push({
        kind: 'previous_deliverables',
        title: `📦 历史轮次成品${itemCount > 0 ? ` (${itemCount} 项)` : ''}`,
        content,
      });
    }
    return '';
  });

  // <canvas_materials ...>...</canvas_materials>
  working = working.replace(/<canvas_materials([^>]*)>([\s\S]*?)<\/canvas_materials>/gi, (_all, _attrs, body) => {
    contextBlocks.push({
      kind: 'canvas_materials',
      title: '🎨 画布选材上下文',
      content: String(body || '').trim(),
    });
    return '';
  });

  // <reference_chat ...>...</reference_chat>
  working = working.replace(/<reference_chat([^>]*)>([\s\S]*?)<\/reference_chat>/gi, (_all, _attrs, body) => {
    contextBlocks.push({
      kind: 'reference_chat',
      title: '💬 引用历史会话上下文',
      content: String(body || '').trim(),
    });
    return '';
  });

  // <date>...</date>
  working = working.replace(/<date>([\s\S]*?)<\/date>/gi, (_all, body) => {
    const t = String(body || '').trim().replace(/^当前日期[：:]\s*/, '');
    if (t && !dateText) dateText = t;
    return '';
  });

  // <mcp>...</mcp> & <mcp-status>...</mcp-status> (Desktop local host software connector info/status)
  working = working.replace(/<mcp(?:-status)?([^>]*)>([\s\S]*?)<\/mcp(?:-status)?>/gi, (full, _attrs, body) => {
    const content = String(body || '').trim();
    if (content) {
      const isStatus = /^<mcp-status/i.test(full);
      contextBlocks.push({
        kind: isStatus ? 'mcp_status' : 'mcp_context',
        title: isStatus ? '🔌 本机连接器状态' : '🔌 连接器上下文',
        content,
      });
    }
    return '';
  });

  // Desktop pre-injected recent delivered asset paths block: "最近已交付的 ... 路径（JSON）\n[...]"
  working = working.replace(/\r?\n*最近已交付的[^\r\n]*（JSON）\r?\n(\[[\s\S]*?\])(?=\r?\n|$)/g, (_all, jsonArr) => {
    contextBlocks.push({
      kind: 'recent_delivered_paths',
      title: '📦 最近已交付素材路径',
      content: jsonArr.trim(),
    });
    return '';
  });

  // Draw / Param Selector: "[场景参数]: {...}" (strip empty {}, fold non-empty into contextBlocks)
  working = working.replace(/\r?\n?\[场景参数\][：:]\s*(\{[\s\S]*?\})(?=\r?\n|$)/g, (_all, jsonStr) => {
    const trimmedJson = jsonStr.trim();
    if (trimmedJson !== '{}') {
      contextBlocks.push({
        kind: 'scene_param',
        title: '⚙ 场景参数',
        content: trimmedJson,
      });
    }
    return '';
  });

  // Draw / Param Selector: "[已提交生图任务，仅为任务数据]: {...}"
  working = working.replace(/\[已提交生图任务，仅为任务数据\][：:]\s*(\{[\s\S]*?\})(?=\n|$)/g, (_all, jsonStr) => {
    contextBlocks.push({
      kind: 'generation_task',
      title: '🧾 已提交生图任务数据',
      content: jsonStr.trim(),
    });
    return '';
  });

  // Draw / Param Selector: "【本次上传资源】\n- 参考图: https://...\n用户请求: ..."
  const drawResMatch = working.match(/^【本次上传资源】\r?\n([\s\S]*?)(?=\r?\n用户请求[：:]|$)/);
  if (drawResMatch) {
    const resBody = drawResMatch[1];
    const urlMatches = [...resBody.matchAll(/https?:\/\/[^\s"'<>]+/g)];
    urlMatches.forEach((um, idx) => {
      const u = um[0].replace(/[),.;]+$/, '');
      const name = pathBasename(u) || `参考图 ${idx + 1}`;
      uploadedImages.push({ index: uploadedImages.length + 1, name, path: u });
      addUrlMedia(u, name, u);
    });
    const afterBlock = working.slice(drawResMatch[0].length).trim();
    const userReqM = afterBlock.match(/^用户请求[：:]\s*([\s\S]*)$/);
    working = userReqM ? userReqM[1].trim() : afterBlock;
  }

  // Design Image Agent: "- 图1（...）：path"
  const imgLineRe = /^-\s*图(\d+)[（(]([^）)]+)[）)][：:]\s*`?"?([^`"\n]+)"?`?/gm;
  let im;
  while ((im = imgLineRe.exec(trimmed)) !== null) {
    const rawPath = im[3].trim();
    uploadedImages.push({
      index: Number(im[1]),
      name: im[2].trim(),
      path: rawPath,
    });
    if (/^https?:\/\//i.test(rawPath)) {
      addUrlMedia(rawPath, im[2].trim(), rawPath);
    }
  }

  // Design Image Agent: "用户需求：...\n本轮输入图片..."
  let displayText = working.replace(/\n{3,}/g, '\n\n').trim();
  let systemNotes = '';
  const reqMatch = displayText.match(/^用户需求[：:]\s*([\s\S]*?)(?=\n当前为第\s*\d+\s*轮追问修改|\n本轮输入图片|\n【本轮执行模式|$)/);
  if (reqMatch) {
    const tail = displayText.slice(reqMatch[0].length).trim();
    displayText = reqMatch[1].trim();
    if (tail) systemNotes = tail;
  }

  if (scene && !systemNotes && !contextBlocks.length) {
    systemNotes = scene.raw;
  }

  const roleLabel = scene?.drawMode
    ? `主控 Agent (${scene.drawMode.toUpperCase()})`
    : scene?.tool
      ? `主控 Agent · ${scene.tool}`
      : '主控 Agent';

  const hadStructuredBlocks =
    Boolean(scene || dateText || attachedFiles.length || uploadedImages.length || contextBlocks.length);
  const finalDisplayText = displayText || (hadStructuredBlocks ? '（仅发送附件 / 场景指令）' : trimmed);

  return {
    role: 'main',
    roleLabel,
    displayText: finalDisplayText,
    rawText: trimmed,
    scene,
    uploadedImages,
    attachedFiles,
    contextBlocks,
    dateText,
    systemNotes,
    verifierFeedback: null,
    verifyRound: null,
    resumeData: null,
    media,
  };
}
