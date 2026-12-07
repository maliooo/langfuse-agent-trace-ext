/**
 * Verifier Stage 1 + Stage 2 structured verdict & rubric parser plugin.
 * Auto-triggered whenever a trace writes `verdict.json` / reads `response.json`
 * (zero projectId coupling).
 */

import { safeJsonParse } from '../normalizer.js';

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
  const s = String(raw || '').trim();
  if (!s.startsWith('{')) return null;

  const lines = s.split(/\r?\n/);
  for (let trim = 0; trim <= Math.min(6, lines.length - 1); trim++) {
    let candidate = (trim === 0 ? s : lines.slice(0, lines.length - trim).join('\n')).trim();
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
    if (inStr) continue;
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
 * Parse verifier `response.json` text even when `read_file` truncated the output.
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
 * Extract structured Verifier verdict if present inside write_file(verdict.json)
 * and/or read_file(response.json).
 */
export function extractVerifierVerdict(steps, finalAnswerText) {
  let verdictDoc = null;
  let responseDetails = null;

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
 * Normalize an inline Langfuse `EVALUATOR` observation (e.g. an in-turn quality gate
 * emitting JSON `{ pass, decision, tier, score, stage1_score, stage2_score, feedback,
 * issues, rewrite_hints, diag }` into the unified Verdict schema used by Viewer & Exporter.
 */
export function normalizeEvaluatorObservation(evalObs) {
  if (!evalObs || typeof evalObs !== 'object') return null;
  const rawOut = safeJsonParse(evalObs.output);
  const out = rawOut && typeof rawOut === 'object' && !Array.isArray(rawOut) ? rawOut : null;
  const rawIn = safeJsonParse(evalObs.input);
  const inp = rawIn && typeof rawIn === 'object' && !Array.isArray(rawIn) ? rawIn : {};
  const meta =
    evalObs.metadata && typeof evalObs.metadata === 'object' && !Array.isArray(evalObs.metadata)
      ? evalObs.metadata
      : (safeJsonParse(evalObs.metadata) || {});

  if (!out && !evalObs.output && evalObs.type !== 'EVALUATOR') return null;
  const v = out || {};
  const diag = v.diag && typeof v.diag === 'object' && !Array.isArray(v.diag) ? v.diag : {};

  const roundRaw = meta.verify_round ?? inp.verify_round ?? v.verify_round ?? null;
  const verifyRound = Number.isFinite(Number(roundRaw)) && Number(roundRaw) > 0 ? Number(roundRaw) : null;

  const decision =
    v.decision ||
    v.action ||
    v.verdict ||
    (v.pass === true ? 'PASS' : v.pass === false ? 'REJECT' : null);
  const isPass = typeof v.pass === 'boolean' ? v.pass : /PASS|ACCEPT|OK/i.test(String(decision || ''));
  const grade = v.tier || v.grade || null;
  const stage1Score = v.stage1_score != null && Number.isFinite(Number(v.stage1_score)) ? Number(v.stage1_score) : null;
  const stage2Score = v.stage2_score != null && Number.isFinite(Number(v.stage2_score)) ? Number(v.stage2_score) : null;
  const score =
    v.score != null && Number.isFinite(Number(v.score))
      ? Number(v.score)
      : (stage2Score ?? stage1Score ?? null);

  const rawIssues = Array.isArray(v.issues) ? v.issues : (Array.isArray(v.defects) ? v.defects : []);
  const scoredItems = rawIssues
    .filter((it) => it && typeof it === 'object')
    .map((it) => {
      const d = String(it.dim || it.d || '?');
      const role = it.role === 'imp' ? 'imp' : 'req';
      const scNum = it.score != null ? Number(it.score) : (it.sc != null ? Number(it.sc) : NaN);
      return {
        d,
        name: VERIFIER_DIM_NAMES[d] || d,
        role,
        weight: role === 'imp' ? 1 : 2,
        strict2: false,
        sc: Number.isFinite(scNum) ? scNum : null,
        fact: String(it.fact || it.reason || ''),
        loc: String(it.location || it.loc || ''),
        fix: String(it.fix || it.suggestion || ''),
      };
    });

  let stage1 = null;
  if (stage1Score != null || scoredItems.length > 0) {
    const s1Passed =
      scoredItems.length === 0
        ? (stage1Score != null ? stage1Score >= 85 : isPass)
        : false;
    stage1 = {
      imageId: inp.turn_num != null ? `turn#${inp.turn_num}` : (evalObs.name || 'candidate'),
      score: stage1Score,
      tier: stage2Score == null ? grade : null,
      passed: s1Passed,
      guardrailPass: scoredItems.length === 0,
      severeCollapse: false,
      autoClasses: [],
      styleMode: '',
      lightingIntent: '',
      anchorSceneHint: diag.anchor_slot || '',
      pluginsActivated: [],
      resolvedDims: {
        req: [],
        imp: [],
        strict2: [],
        pluginReq: [],
      },
      unloadedDims: [],
      failReasons: [],
      failedDims: scoredItems.map((it) => it.d),
      rewriteHints: Array.isArray(v.rewrite_hints) ? v.rewrite_hints : [],
      scoredItems,
      isIssuesOnly: scoredItems.length > 0,
      isSummaryOnly: scoredItems.length === 0,
    };
  }

  const s2Subscores = diag.s2_subscores && typeof diag.s2_subscores === 'object' ? diag.s2_subscores : null;
  let stage2 = null;
  if (stage2Score != null || s2Subscores) {
    stage2 = {
      triggered: true,
      skipReason: '',
      anchorSlot: diag.anchor_slot || '',
      imageId: inp.turn_num != null ? `turn#${inp.turn_num}` : (evalObs.name || 'candidate'),
      score: stage2Score,
      tier: grade,
      decision,
      subscores: s2Subscores,
      vsPro95: '',
      hardDefect: '',
      critique: '',
      rewriteHints: Array.isArray(v.rewrite_hints) ? v.rewrite_hints : [],
    };
  } else if (diag.stage2_ms === 0 || (stage1Score != null && stage2Score === null)) {
    stage2 = {
      triggered: false,
      skipReason: isPass ? 'Stage 1 已达标或当前任务无需 Stage 2 写实审美专审' : 'Stage 1 未通过，跳过 Stage 2',
      anchorSlot: '',
      imageId: '',
      score: null,
      tier: null,
      decision: null,
      subscores: null,
      vsPro95: '',
      hardDefect: '',
      critique: '',
      rewriteHints: [],
    };
  }

  const elapsedMs = Number(meta.elapsed_ms ?? diag.total_ms ?? (Number(evalObs.latency || 0) * 1000)) || 0;
  const telemetry = {
    stage1_model: diag.stage1_model || meta.s1_fast_chain || '',
    stage2_model: diag.stage2_model || (stage2?.triggered ? meta.s2_chain : '') || '',
    l0_ms: diag.l0_ms ?? null,
    stage1_ms: diag.stage1_ms ?? null,
    stage2_ms: diag.stage2_ms ?? null,
    total_ms: diag.total_ms ?? (elapsedMs > 0 ? Math.round(elapsedMs) : null),
    elapsed_ms: elapsedMs > 0 ? Math.round(elapsedMs) : null,
    escalated_to_flagship: Boolean(diag.escalated_to_flagship),
    anchor_slot: diag.anchor_slot || '',
    missing_req_dims: Array.isArray(diag.missing_req_dims) ? diag.missing_req_dims : [],
    missing_imp_dims: Array.isArray(diag.missing_imp_dims) ? diag.missing_imp_dims : [],
    exit_code: meta.exit_code ?? null,
  };

  const latSec = Number(evalObs.latency || 0) || (elapsedMs > 0 ? elapsedMs / 1000 : 0);
  const srcName = v.source ? `${evalObs.name || 'evaluator'} · ${v.source}` : (evalObs.name || 'evaluator');

  return {
    source: srcName,
    isInlineEvaluator: true,
    obsId: evalObs.id || '',
    obsName: evalObs.name || 'evaluator',
    startTime: evalObs.startTime || null,
    endTime: evalObs.endTime || null,
    latency: latSec,
    verifyRound,
    pass: isPass,
    decision,
    grade,
    score,
    stage1Score,
    stage2Score,
    summary: v.feedback || v.summary || v.reason || (typeof evalObs.output === 'string' && !out ? evalObs.output.slice(0, 300) : null),
    issues: rawIssues,
    rewriteHints: Array.isArray(v.rewrite_hints) ? v.rewrite_hints : [],
    degraded: Boolean(v.degraded),
    errorCode: v.error_code || null,
    stage1,
    stage2,
    l0: diag.l0_ms != null ? { elapsed_ms: diag.l0_ms } : null,
    telemetry,
    responseTruncated: false,
    raw: out || evalObs.output || null,
    responseRaw: null,
  };
}
