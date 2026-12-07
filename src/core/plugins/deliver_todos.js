/**
 * Delivery (v2 schema), Todo plan checklist, User interaction (ask_user),
 * Canvas generator, and Regulation tools plugin.
 */

import { extractDeliveryArtifacts, pathBasename, safeJsonParse, shortenWorkspacePath } from '../normalizer.js';

const REGULATION_LABELS = {
  search_regulations: { title: '规范检索', badge: '📚 规范检索', tone: 'blue' },
  fetch_standard_clauses: { title: '核验规范条文', badge: '📖 核验条文', tone: 'indigo' },
  submit_regulation_evidence: { title: '整理规范依据', badge: '✅ 规范依据', tone: 'green' },
  retrieve_regulation_chunks: { title: '检索规范片段', badge: '📚 检索规范', tone: 'blue' },
};

const AI_SEARCH_RE = /^ai_search(?:_v\d+)?$/i;

export const deliverTodosPlugin = {
  id: 'deliver-todos-interaction',
  match({ name, unwrappedOut }) {
    if (
      name === 'deliver' ||
      name === 'deliver_example' ||
      name === 'write_todos' ||
      name === 'ask_user' ||
      name === 'create_canvas_generator' ||
      name === 'text_search' ||
      AI_SEARCH_RE.test(name) ||
      name === 'search_inspiration' ||
      name === 'search_project_files' ||
      Boolean(REGULATION_LABELS[name])
    ) {
      return true;
    }
    return (
      unwrappedOut?.artifact?.kind === 'delivery_receipt' ||
      unwrappedOut?.artifact?.kind === 'deliver_deferred'
    );
  },

  enrich({ name, args, unwrappedOut, outputText, extraPrefixes }) {
    // 1a. deliver intercepted & deferred by an inline quality-gate verifier middleware
    const rawOutTxt = String(outputText || unwrappedOut?.content || '').trim();
    const isDeferredDeliver =
      unwrappedOut?.artifact?.kind === 'deliver_deferred' ||
      ((name === 'deliver' || name === 'deliver_example') && rawOutTxt.startsWith('[校验器退回意见'));
    if (isDeferredDeliver) {
      const deliverables = extractDeliveryArtifacts(unwrappedOut, args, extraPrefixes);
      const firstTitle = deliverables[0]?.title || shortenWorkspacePath(args?.path || '', extraPrefixes);
      const roundM = rawOutTxt.match(/第\s*(\d+)\s*轮验收未通过/);
      const decisionM = rawOutTxt.match(/决策码[：:]\s*([A-Z0-9_]+)/);
      const gradeM = rawOutTxt.match(/档位[：:]\s*([A-Z+-]+)/);
      const scoreM = rawOutTxt.match(/综合分[：:]\s*(\d+(?:\.\d+)?)/);
      const s1M = rawOutTxt.match(/Stage1\s*=\s*(\d+(?:\.\d+)?)/i);
      const s2M = rawOutTxt.match(/Stage2\s*=\s*(\d+(?:\.\d+)?)/i);
      const summaryM = rawOutTxt.match(/总体意见[：:]\s*(.+)/);
      const quotaM = rawOutTxt.match(/剩余生图配额[：:]\s*([^\r\n。]+)/);
      const deltaLabel = String(unwrappedOut?.artifact?.delta || '待精修重交').trim();
      const round = roundM ? Number(roundM[1]) : null;
      const decision = decisionM ? decisionM[1] : null;
      const grade = gradeM ? gradeM[1] : null;
      const score = scoreM ? Number(scoreM[1]) : null;
      const stage1Score = s1M ? Number(s1M[1]) : null;
      const stage2Score = s2M ? Number(s2M[1]) : null;
      const feedbackSummary = summaryM ? summaryM[1].trim() : '';
      const remainingQuota = quotaM ? quotaM[1].trim() : '';

      const roundTxt = round ? `第 ${round} 轮` : '';
      const badgeParts = [
        `🔁 ${roundTxt ? `${roundTxt}验收退回` : '验收退回'}`,
        decision || deltaLabel,
        score != null ? `${score}分${grade ? `·${grade}` : ''}` : (grade ? `${grade}档` : ''),
      ].filter(Boolean);

      return {
        semanticKind: 'deliver_deferred',
        statusOverride: 'deferred',
        summary: `尝试交付 ${firstTitle || '成品'}${roundTxt ? `（${roundTxt}验收退回）` : '（验收退回）'}`,
        badge: { text: badgeParts.join(' · '), tone: 'amber' },
        deliverables,
        structuredView: {
          kind: 'deliver_deferred',
          round,
          decision,
          grade,
          score,
          stage1Score,
          stage2Score,
          delta: deltaLabel,
          summary: feedbackSummary,
          remainingQuota,
          items: deliverables,
        },
        pathHint: deliverables[0]?.path || args?.path || null,
      };
    }

    // 1b. deliver (schemaVersion 2 multi-item delivery receipt + legacy single-path)
    if (name === 'deliver' || name === 'deliver_example' || unwrappedOut?.artifact?.kind === 'delivery_receipt') {
      const deliverables = extractDeliveryArtifacts(unwrappedOut, args, extraPrefixes);
      const groupTitle = args?.groupTitle ? `「${args.groupTitle}」` : '';
      const firstTitle = deliverables[0]?.title || shortenWorkspacePath(args?.path || '', extraPrefixes);
      const summary = deliverables.length > 1
        ? `交付${groupTitle} ${firstTitle} 等 ${deliverables.length} 项成品`
        : `交付${groupTitle} ${firstTitle || '成品'}`.trim();
      const imgCount = deliverables.filter((d) => d.isImage).length;
      const badgeText = deliverables.length > 0
        ? `📦 已交付 ${deliverables.length} 项${imgCount > 0 && imgCount < deliverables.length ? ` (含 ${imgCount} 图)` : ''}`
        : '📦 交付成果';

      return {
        semanticKind: 'deliver',
        summary,
        badge: { text: badgeText, tone: 'green' },
        deliverables,
        structuredView: deliverables.length > 0
          ? { kind: 'deliverables', groupTitle: args?.groupTitle || '', items: deliverables }
          : null,
        pathHint: deliverables[0]?.path || args?.path || null,
      };
    }

    // 2. write_todos (task plan checklist)
    if (name === 'write_todos') {
      const rawTodos =
        (Array.isArray(args?.todos) && args.todos) ||
        (Array.isArray(unwrappedOut?.update?.todos) && unwrappedOut.update.todos) ||
        [];
      const todos = rawTodos
        .filter((t) => t && typeof t === 'object')
        .map((t) => ({
          content: String(t.content || t.title || t.task || '').trim(),
          status: String(t.status || 'pending').toLowerCase(),
        }))
        .filter((t) => t.content);

      const doneCount = todos.filter((t) => t.status === 'completed' || t.status === 'done').length;
      const inProg = todos.filter((t) => t.status === 'in_progress').length;
      const summary = todos.length > 0
        ? `任务计划（已完成 ${doneCount}/${todos.length}${inProg ? ` · 进行中 ${inProg}` : ''}）`
        : '更新任务计划';

      return {
        semanticKind: 'todos',
        summary,
        badge: { text: `📋 计划 ${doneCount}/${todos.length}`, tone: doneCount === todos.length && todos.length > 0 ? 'green' : 'blue' },
        structuredView: todos.length > 0 ? { kind: 'todos', items: todos } : null,
      };
    }

    // 3. ask_user (clarification questions interrupt)
    if (name === 'ask_user') {
      const questions = Array.isArray(args?.questions) ? args.questions : [];
      const firstQ = questions[0]?.question || questions[0]?.title || args?.question || '';
      return {
        semanticKind: 'ask_user',
        summary: firstQ ? `发起需求澄清 · ${String(firstQ).slice(0, 50)}` : '发起需求澄清',
        badge: { text: `❓ 需求澄清${questions.length ? ` (${questions.length}题)` : ''}`, tone: 'amber' },
        structuredView: questions.length > 0 ? { kind: 'ask_user', questions } : null,
      };
    }

    // 4. create_canvas_generator
    if (name === 'create_canvas_generator') {
      const isVideo = args?.mediaType === 'video';
      return {
        semanticKind: 'canvas_generator',
        summary: `创建画布${isVideo ? '视频' : '图片'}生成器${args?.title ? ` · ${args.title}` : ''}`,
        badge: { text: isVideo ? '🎬 视频生成器' : '🖼 图片生成器', tone: 'purple' },
      };
    }

    // 5. Regulation tools
    if (REGULATION_LABELS[name]) {
      const meta = REGULATION_LABELS[name];
      let detail = '';
      if (name === 'search_regulations' && Array.isArray(args?.checks)) {
        const first = args.checks[0];
        const q = first?.question || first?.query || first?.standard_no || first?.standard_name || '';
        detail = q ? `${String(q).slice(0, 36)}${args.checks.length > 1 ? ` 等 ${args.checks.length} 项` : ''}` : `${args.checks.length} 项检索`;
      } else if (name === 'fetch_standard_clauses' && Array.isArray(args?.clause_keys)) {
        detail = `${args.clause_keys.length} 条规范条文`;
      } else if (name === 'submit_regulation_evidence') {
        const total = unwrappedOut?.artifact?.total ?? (Array.isArray(args?.evidences) ? args.evidences.length : null);
        if (total != null) detail = `已整理 ${total} 条依据`;
      } else if (args?.question_type || (Array.isArray(args?.queries) && args.queries[0])) {
        detail = String(args.question_type || args.queries[0]).slice(0, 48);
      }
      return {
        semanticKind: 'regulation',
        summary: `${meta.title}${detail ? ` · ${detail}` : ''}`,
        badge: { text: meta.badge, tone: meta.tone },
      };
    }

    // 6. Search tools (including ai_search, ai_search_v2, ai_search_v3)
    if (name === 'text_search' || AI_SEARCH_RE.test(name) || name === 'search_inspiration' || name === 'search_project_files') {
      const q = args?.queryText || args?.query || args?.keyword || '';
      const rawContent = safeJsonParse(unwrappedOut?.content ?? unwrappedOut);
      const innerContent = rawContent?.type === 'text' && typeof rawContent?.text === 'string'
        ? safeJsonParse(rawContent.text)
        : rawContent;
      const total =
        unwrappedOut?.artifact?.total ??
        innerContent?.total ??
        (Array.isArray(innerContent?.items) ? innerContent.items.length : null) ??
        (Array.isArray(innerContent?.results) ? innerContent.results.length : null);
      const label = AI_SEARCH_RE.test(name)
        ? '全网搜索'
        : name === 'text_search'
          ? '站内搜索'
          : name === 'search_inspiration'
            ? '灵感检索'
            : '项目文件检索';
      return {
        semanticKind: 'search',
        summary: `${label}${q ? ` · ${String(q).slice(0, 50)}` : ''}`,
        badge: { text: `🔎 ${Number.isFinite(Number(total)) && total !== null ? `${total} 条结果` : label}`, tone: 'teal' },
      };
    }

    return null;
  },
};
