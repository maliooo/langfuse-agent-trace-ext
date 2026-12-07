import { formatDuration, formatNumber } from './trace_parser.js';
import { escapeHtml } from './markdown.js';
import {
  calculateConversationsCost,
  calculateGenerationCost,
  formatCost,
  formatPoints,
  formatCostByMode,
} from './pricing.js';

function safeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : '';
  } catch {
    return '';
  }
}

function pushFencedBlock(lines, content, lang = 'text', indent = '') {
  const text = String(content ?? '');
  let maxTicks = 2;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxTicks) maxTicks = m.length;
    }
  }
  const fence = '`'.repeat(maxTicks + 1);
  lines.push(`${indent}${fence}${lang}`);
  for (const ln of text.split(/\r?\n/)) {
    lines.push(`${indent}${ln}`);
  }
  lines.push(`${indent}${fence}`);
}

function mdHeading(level) {
  return '#'.repeat(Math.max(1, Math.min(6, level)));
}

function formatMdImageLine(label, safeUrl, indent = '') {
  const safeAlt = String(label || 'image').replace(/[\[\]\\]/g, '\\$&').replace(/\r?\n/g, ' ');
  const safeDest = safeUrl.replace(/[<>]/g, (c) => encodeURIComponent(c));
  return `${indent}- ![${safeAlt}](<${safeDest}>)`;
}

function formatOptionalDuration(seconds) {
  if (seconds === null || seconds === undefined) return '未知';
  return formatDuration(seconds);
}

function renderStepsToMarkdown(lines, conv, { pricing, costDisplayMode, headingLevel = 3, indent = '' }) {
  const hPrefix = mdHeading(headingLevel);
  for (const step of conv.steps || []) {
    const g = step.generation;
    const stepCost = g
      ? calculateGenerationCost(g, pricing, { defaultProvider: conv.traceMeta?.providerHint || '' })
      : null;
    const costSuffix = stepCost?.hasCost ? ` · ${formatCostByMode(stepCost, costDisplayMode, { isTotal: false })}` : '';
    lines.push(
      `${hPrefix} Step ${step.stepIndex}` +
      (g ? ` · \`${g.model || g.name}\` (${formatOptionalDuration(g.latency)}${costSuffix})` : ''),
    );
    lines.push('');

    if (g?.thinking?.length) {
      lines.push(`<details><summary>Thinking 思考过程</summary>`);
      lines.push('');
      lines.push(g.thinking.join('\n\n'));
      lines.push('');
      lines.push(`</details>`);
      lines.push('');
    }

    if (g?.text) {
      lines.push(g.text);
      lines.push('');
    }

    for (const tool of step.tools || []) {
      const icon =
        tool.status === 'error'
          ? '❌'
          : tool.status === 'deferred'
            ? '🔁'
            : tool.status === 'visual_loaded'
              ? '👁'
              : '🔧';
      lines.push(`${indent}- ${icon} **${tool.name}**: ${tool.summary} (${formatDuration(tool.latency)})`);
      if (tool.name === 'execute' && tool.args?.command) {
        pushFencedBlock(lines, tool.args.command, 'bash', `${indent}  `);
      }
      if (tool.media?.length) {
        for (const m of tool.media) {
          const safeUrl = safeHttpUrl(m.url);
          if (safeUrl) {
            lines.push(formatMdImageLine(m.label || m.name || 'image', safeUrl, `${indent}  `));
          }
        }
      }
      if (tool.detailPreview) {
        const clipped = tool.detailPreview.length > 2000
          ? `${tool.detailPreview.slice(0, 2000)}\n... (已截断)`
          : tool.detailPreview;
        pushFencedBlock(lines, clipped, 'text', `${indent}  `);
      }
      if (tool.outputText) {
        const clipped = tool.outputText.length > 1500
          ? `${tool.outputText.slice(0, 1500)}\n... (已截断)`
          : tool.outputText;
        pushFencedBlock(lines, clipped, 'text', `${indent}  `);
      }
      if (tool.subagentConversation && (tool.subagentConversation.steps?.length || tool.subagentConversation.finalAnswer)) {
        const subSteps = tool.subagentConversation.steps?.length || 0;
        lines.push('');
        lines.push(`${mdHeading(headingLevel + 1)} 🤖 子代理执行流 · ${tool.name} (${subSteps} 步)`);
        lines.push('');
        renderStepsToMarkdown(lines, tool.subagentConversation, {
          pricing,
          costDisplayMode,
          headingLevel: Math.min(6, headingLevel + 2),
          indent: '',
        });
      }
    }
    lines.push('');
  }

  const lastStep = conv.steps?.[conv.steps.length - 1];
  const alreadyShownAsLast = lastStep && lastStep.tools.length === 0 && lastStep.generation?.text === conv.finalAnswer;
  if (conv.finalAnswer && !alreadyShownAsLast && conv.opening?.role !== 'verifier') {
    lines.push(`${hPrefix} 最终回复`);
    lines.push('');
    lines.push(conv.finalAnswer);
    lines.push('');
  }
}
export function exportConversationToMarkdown(
  conversations,
  { projectName = '', sessionId = '', langfuseUrl = '', pricing = null, costDisplayMode = 'points' } = {},
) {
  const list = Array.isArray(conversations) ? conversations : [conversations].filter(Boolean);
  const lines = [];
  const costSummary = calculateConversationsCost(list, pricing);
  const ptsLbl = costSummary.pointsLabel || '点数';

  lines.push(`# Agent Trace 对话回放报告`);
  lines.push('');
  if (projectName) lines.push(`- **Langfuse 项目**：\`${projectName}\``);
  if (sessionId) lines.push(`- **Session (chatId)**：\`${sessionId}\``);
  if (langfuseUrl) lines.push(`- **Langfuse 链接**：${langfuseUrl}`);
  lines.push(`- **Trace 数量**：${list.length}`);
  if (costSummary.hasCost || costSummary.unsupportedCurrencies?.length > 0 || costSummary.unmatchedModels?.length > 0) {
    const savedTxt = costSummary.savedByCachePoints >= 1
      ? `（Prompt Cache 节省 ${formatPoints(costSummary.savedByCachePoints, ptsLbl, { ceil: true })} / ${formatCost(costSummary.savedByCacheUsd, '$')} / ${formatCost(costSummary.savedByCacheCny, '¥')}）`
      : '';
    const exclParts = [];
    const missingPriceModels = costSummary.missingPriceModels ?? costSummary.unmatchedModels ?? [];
    const insufficientUsageModels = costSummary.insufficientUsageModels ?? [];
    if (costSummary.unsupportedCurrencies?.length) {
      exclParts.push(`已排除不支持的原生币种 ${costSummary.unsupportedCurrencies.join('/')}，未参与换算`);
    }
    if (missingPriceModels.length) {
      exclParts.push(`以下模型缺少单价且无原生费用：${missingPriceModels.join(', ')}，未计入总额`);
    }
    if (insufficientUsageModels.length) {
      exclParts.push(`以下模型用量明细不足且无原生费用：${insufficientUsageModels.join(', ')}，未计入总额`);
    }
    const exclTxt = exclParts.length ? `（${exclParts.join('；')}）` : '';
    if (costSummary.hasCost) {
      lines.push(
        `- **Token 费用估算**：${formatPoints(costSummary.totalPointsRaw, ptsLbl, { ceil: true })} / ${formatCost(costSummary.totalCostUsd, '$')} USD / ${formatCost(costSummary.totalCostCny, '¥')} CNY${savedTxt}${exclTxt}`,
      );
    } else if (costSummary.unsupportedCurrencies?.length > 0) {
      lines.push(`- **Token 费用估算**：未换算${exclTxt}`);
    } else if (insufficientUsageModels.length > 0 && missingPriceModels.length === 0) {
      lines.push(`- **Token 费用估算**：用量明细不足 / 未计价${exclTxt}`);
    } else {
      lines.push(`- **Token 费用估算**：无价目 / 未计价${exclTxt}`);
    }
  }
  lines.push(`- **导出时间**：${new Date().toISOString()}`);
  lines.push('');

  if ((costSummary.hasCost || costSummary.unsupportedCurrencies?.length > 0 || costSummary.unmatchedModels?.length > 0) && costSummary.byModel.length > 0) {
    const missingPriceModels = costSummary.missingPriceModels ?? costSummary.unmatchedModels ?? [];
    const insufficientUsageModels = costSummary.insufficientUsageModels ?? [];
    lines.push(`## 费用估算汇总`);
    lines.push('');
    if (costSummary.unsupportedCurrencies?.length > 0) {
      lines.push(`> 注：部分调用使用不支持的原生币种（${costSummary.unsupportedCurrencies.join(', ')}），已从总额中排除并标记为未换算。`);
      lines.push('');
    }
    if (missingPriceModels.length > 0) {
      lines.push(`> 注：部分模型（${missingPriceModels.join(', ')}）缺少本地单价且无原生费用，已从总额中排除并标记为无价目 / 未计价。`);
      lines.push('');
    }
    if (insufficientUsageModels.length > 0) {
      lines.push(`> 注：部分模型（${insufficientUsageModels.join(', ')}）用量明细不足且无原生费用，已从总额中排除并标记为用量明细不足。`);
      lines.push('');
    }
    lines.push(`| 模型 | 渠道 | 调用次数 | Input | Cache Read | Output+思考 | ${ptsLbl} | USD | CNY |`);
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const m of costSummary.byModel) {
      let ptsCell;
      let usdCell;
      let cnyCell;
      const missingCalls = m.missingPriceCalls ?? (m.insufficientUsageCalls ? Math.max(0, (m.unmatchedCalls || 0) - m.insufficientUsageCalls) : (m.unmatchedCalls || 0));
      const insuffCalls = m.insufficientUsageCalls || 0;
      if (m.pricedCalls === 0 && (m.unpricedCurrencyCalls > 0 || m.unmatchedCalls > 0)) {
        const tagParts = [];
        if (m.unpricedCurrencyCalls > 0) tagParts.push(`未换算 (${m.unsupportedCurrencies.join('/')})`);
        if (missingCalls > 0) tagParts.push('无价目 / 未计价');
        if (insuffCalls > 0) tagParts.push('用量明细不足');
        const tag = tagParts.join(' · ');
        ptsCell = tag;
        usdCell = tag;
        cnyCell = tag;
      } else {
        const partialReasons = [];
        if (m.unpricedCurrencyCalls > 0) partialReasons.push(`不含 ${m.unsupportedCurrencies.join('/')}`);
        if (missingCalls > 0) partialReasons.push(`含 ${missingCalls} 次无价目调用`);
        if (insuffCalls > 0) partialReasons.push(`含 ${insuffCalls} 次用量明细不足`);
        const partialNote = partialReasons.length ? ` (部分小计，${partialReasons.join('，')})` : '';
        ptsCell = `${formatPoints(m.points, ptsLbl, { ceil: true })}${partialNote}`;
        usdCell = `${formatCost(m.costUsd, '$')}${partialNote}`;
        cnyCell = `${formatCost(m.costCny, '¥')}${partialNote}`;
      }
      lines.push(
        `| \`${m.model}\` | ${m.provider || '-'} | ${m.calls} | ${formatNumber(m.tokens.input)} | ${formatNumber(m.tokens.cacheRead)} | ${formatNumber(m.tokens.output + m.tokens.reasoning)} | ${ptsCell} | ${usdCell} | ${cnyCell} |`,
      );
    }
    lines.push('');
  }

  for (let idx = 0; idx < list.length; idx++) {
    const conv = list[idx];
    const m = conv.metrics;
    lines.push(`---`);
    lines.push(`## Trace ${idx + 1}: ${conv.opening?.roleLabel || 'Agent'} (${conv.turnId || conv.traceId})`);
    lines.push('');
    const llmDurLabel = m.llmLatencyKnown === false ? '未知' : formatDuration(m.llmLatency);
    const evalDurSeg = m.evaluatorCount > 0 ? ` / 验收 ${formatDuration(m.evaluatorLatency || 0)} (${m.evaluatorCount} 轮)` : '';
    lines.push(
      `- **Trace ID**: \`${conv.traceId}\` | **总耗时**: ${formatDuration(m.totalLatency)} ` +
      `(LLM ${llmDurLabel} / 工具 ${formatDuration(m.toolLatency)}${evalDurSeg})`,
    );
    lines.push(
      `- **Tokens**: total=${formatNumber(m.tokens.total)}, input=${formatNumber(m.tokens.input)}, ` +
      `cache_read=${formatNumber(m.tokens.cacheRead)} (${Math.round(m.tokens.cacheHitRate * 100)}%), ` +
      `output=${formatNumber(m.tokens.output)}, reasoning=${formatNumber(m.tokens.reasoning)}`,
    );
    lines.push(`- **步骤数**: ${m.generationCount} 次 LLM 推理, ${m.toolCount} 次工具调用 (已折叠 ${m.noiseCount} 个噪音 Span)`);
    lines.push('');

    if (conv.opening?.displayText) {
      lines.push(`### 用户输入`);
      lines.push('');
      lines.push(conv.opening.displayText);
      lines.push('');
    }

    renderStepsToMarkdown(lines, conv, { pricing, costDisplayMode, headingLevel: 3 });

    const verdictList = Array.isArray(conv.verdicts) && conv.verdicts.length > 0
      ? conv.verdicts
      : (conv.verdict ? [conv.verdict] : []);
    for (let vIdx = 0; vIdx < verdictList.length; vIdx++) {
      const v = verdictList[vIdx];
      const roundTag = v.verifyRound ? `（第 ${v.verifyRound} 轮）` : (verdictList.length > 1 ? `（#${vIdx + 1}）` : '');
      const headerStats = [
        v.decision ? `决策 ${v.decision}` : '',
        v.grade ? `档位 ${v.grade}` : '',
        v.score != null ? `综合分 ${v.score}` : '',
        v.latency ? `耗时 ${formatDuration(v.latency)}` : '',
      ].filter(Boolean).join(' · ');
      lines.push(`### Verifier 验收结果${roundTag}`);
      lines.push('');
      if (headerStats) {
        lines.push(`- **结果**：${headerStats}`);
      }
      if (v.summary) {
        lines.push(`- **总体意见**：${v.summary}`);
      }
      if (headerStats || v.summary) lines.push('');
      if (v.stage1?.scoredItems?.length) {
        lines.push(`**Stage 1 ${v.stage1.isIssuesOnly ? '扣分问题明细' : '逐维明细'}**（得分 ${v.stage1.score ?? '-'} · Tier ${v.stage1.tier || '-'}）：`);
        lines.push('');
        lines.push('| 维度 | 权重 | 原子分 | 画面客观事实 (fact) | 定位 (loc) | 整改建议 (fix) |');
        lines.push('|---|---|---|---|---|---|');
        for (const it of v.stage1.scoredItems) {
          const esc = (s) => String(s || '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
          lines.push(`| ${it.d} ${it.name} | ${it.role === 'req' ? '必要 ×2' : '重要 ×1'} | ${it.sc} | ${esc(it.fact)} | ${esc(it.loc)} | ${esc(it.fix)} |`);
        }
        lines.push('');
      }
      if (v.stage2?.triggered && v.stage2.subscores) {
        const s2 = v.stage2;
        lines.push(`**Stage 2 写实审美专审**（得分 ${s2.score ?? '-'} / 100 · Tier ${s2.tier || '-'}${s2.anchorSlot ? ` · 标杆 ${s2.anchorSlot}` : ''}${s2.vsPro95 ? ` · ${s2.vsPro95}` : ''}）：`);
        lines.push('');
        lines.push('| 审美维度 | 得分 |');
        lines.push('|---|---|');
        for (const [k, val] of Object.entries(s2.subscores)) {
          lines.push(`| ${k} | ${val} / 25 |`);
        }
        lines.push('');
      }
      if (v.rewriteHints?.length) {
        lines.push(`**整改建议**：`);
        for (const h of v.rewriteHints) {
          lines.push(`- ${h}`);
        }
        lines.push('');
      }
      lines.push('```json');
      lines.push(JSON.stringify(v.raw || v, null, 2));
      lines.push('```');
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Export a self-contained HTML snapshot (with resolved image URLs if available).
 */
export function exportConversationToHtml(
  conversations,
  { projectName = '', sessionId = '', langfuseUrl = '', mediaMap = {}, pricing = null, costDisplayMode = 'points' } = {},
) {
  const md = exportConversationToMarkdown(conversations, { projectName, sessionId, langfuseUrl, pricing, costDisplayMode });
  const list = Array.isArray(conversations) ? conversations : [conversations].filter(Boolean);
  const mediaCards = [];
  for (const conv of list) {
    for (const item of conv.allMedia || []) {
      const url = safeHttpUrl(item.url || mediaMap[item.mediaId]?.url);
      if (url) {
        const hasStep =
          item.stepIndex !== null &&
          item.stepIndex !== undefined &&
          item.stepIndex !== '' &&
          item.stepIndex !== 0;
        const captionPrefix = hasStep ? `Step ${escapeHtml(item.stepIndex)} · ` : '';
        mediaCards.push(
          `<figure style="margin:0;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;background:#fff">` +
          `<img src="${escapeHtml(url)}" style="width:100%;max-height:280px;object-fit:contain;background:#f8fafc" />` +
          `<figcaption style="padding:6px 10px;font-size:12px;color:#475569">${captionPrefix}${escapeHtml(item.label || item.mediaId)}</figcaption>` +
          `</figure>`,
        );
      }
    }
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Agent Trace 报告 · ${escapeHtml(sessionId || list[0]?.traceId || '')}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 1040px; margin: 24px auto; padding: 0 20px; color: #0f172a; background: #f8fafc; line-height: 1.6; }
  pre { background: #0f172a; color: #e2e8f0; padding: 14px; border-radius: 8px; overflow-x: auto; font-size: 13px; white-space: pre-wrap; word-break: break-word; }
  .gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; margin: 16px 0 24px; }
</style>
</head>
<body>
${mediaCards.length ? `<h2>过程与交付图片 (${mediaCards.length})</h2><div class="gallery">${mediaCards.join('')}</div>` : ''}
<h2>完整对话流水 (Markdown 原文)</h2>
<pre>${escapeHtml(md)}</pre>
</body>
</html>`;
}
