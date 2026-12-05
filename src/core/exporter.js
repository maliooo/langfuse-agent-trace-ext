import { formatDuration, formatNumber } from './trace_parser.js';
import { escapeHtml } from './markdown.js';
import {
  calculateConversationsCost,
  calculateGenerationCost,
  formatCost,
  formatPoints,
  formatCostByMode,
} from './pricing.js';

/**
 * Export one or more parsed conversations into a clean Markdown debug report
 * suitable for sharing in Feishu / Slack / issue trackers.
 */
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
  if (costSummary.hasCost) {
    const savedTxt = costSummary.savedByCachePoints >= 1
      ? `（Prompt Cache 节省 ${formatPoints(costSummary.savedByCachePoints, ptsLbl, { ceil: true })} / ${formatCost(costSummary.savedByCacheUsd, '$')} / ${formatCost(costSummary.savedByCacheCny, '¥')}）`
      : '';
    lines.push(
      `- **Token 费用估算**：${formatPoints(costSummary.totalPointsRaw, ptsLbl, { ceil: true })} / ${formatCost(costSummary.totalCostUsd, '$')} USD / ${formatCost(costSummary.totalCostCny, '¥')} CNY${savedTxt}`,
    );
  }
  lines.push(`- **导出时间**：${new Date().toISOString()}`);
  lines.push('');

  if (costSummary.hasCost && costSummary.byModel.length > 0) {
    lines.push(`## 费用估算汇总`);
    lines.push('');
    lines.push(`| 模型 | 渠道 | 调用次数 | Input | Cache Read | Output+思考 | ${ptsLbl} | USD | CNY |`);
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const m of costSummary.byModel) {
      lines.push(
        `| \`${m.model}\` | ${m.provider || '-'} | ${m.calls} | ${formatNumber(m.tokens.input)} | ${formatNumber(m.tokens.cacheRead)} | ${formatNumber(m.tokens.output + m.tokens.reasoning)} | ${formatPoints(m.points, ptsLbl, { ceil: true })} | ${formatCost(m.costUsd, '$')} | ${formatCost(m.costCny, '¥')} |`,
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
    lines.push(
      `- **Trace ID**: \`${conv.traceId}\` | **总耗时**: ${formatDuration(m.totalLatency)} ` +
      `(LLM ${formatDuration(m.llmLatency)} / 工具 ${formatDuration(m.toolLatency)})`,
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

    for (const step of conv.steps) {
      const g = step.generation;
      const stepCost = g
        ? calculateGenerationCost(g, pricing, { defaultProvider: conv.traceMeta?.providerHint || '' })
        : null;
      const costSuffix = stepCost?.hasCost ? ` · ${formatCostByMode(stepCost, costDisplayMode, { isTotal: false })}` : '';
      lines.push(
        `### Step ${step.stepIndex}` +
        (g ? ` · \`${g.model || g.name}\` (${formatDuration(g.latency)}${costSuffix})` : ''),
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

      for (const tool of step.tools) {
        const icon = tool.status === 'error' ? '❌' : tool.status === 'visual_loaded' ? '👁' : '🔧';
        lines.push(`- ${icon} **${tool.name}**: ${tool.summary} (${formatDuration(tool.latency)})`);
        if (tool.name === 'execute' && tool.args?.command) {
          lines.push('  ```bash');
          lines.push(`  ${tool.args.command}`);
          lines.push('  ```');
        }
        if (tool.media?.length) {
          for (const m of tool.media) {
            if (m.url) {
              lines.push(`  - ![${m.label || m.name || 'image'}](${m.url})`);
            }
          }
        }
        if (tool.detailPreview) {
          const clipped = tool.detailPreview.length > 2000
            ? `${tool.detailPreview.slice(0, 2000)}\n... (已截断)`
            : tool.detailPreview;
          lines.push('  ```text');
          lines.push(clipped);
          lines.push('  ```');
        }
        if (tool.outputText) {
          const clipped = tool.outputText.length > 1500
            ? `${tool.outputText.slice(0, 1500)}\n... (已截断)`
            : tool.outputText;
          lines.push('  ```text');
          lines.push(clipped);
          lines.push('  ```');
        }
      }
      lines.push('');
    }

    if (conv.verdict) {
      lines.push(`### Verifier 验收结果`);
      lines.push('');
      if (conv.verdict.stage1?.scoredItems?.length) {
        lines.push(`**Stage 1 逐维明细**（得分 ${conv.verdict.stage1.score ?? '-'} · Tier ${conv.verdict.stage1.tier || '-'}）：`);
        lines.push('');
        lines.push('| 维度 | 权重 | 原子分 | 画面客观事实 (fact) | 定位 (loc) | 整改建议 (fix) |');
        lines.push('|---|---|---|---|---|---|');
        for (const it of conv.verdict.stage1.scoredItems) {
          const esc = (s) => String(s || '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
          lines.push(`| ${it.d} ${it.name} | ${it.role === 'req' ? '必要 ×2' : '重要 ×1'} | ${it.sc} | ${esc(it.fact)} | ${esc(it.loc)} | ${esc(it.fix)} |`);
        }
        lines.push('');
      }
      if (conv.verdict.stage2?.triggered && conv.verdict.stage2.subscores) {
        const s2 = conv.verdict.stage2;
        lines.push(`**Stage 2 写实审美专审**（得分 ${s2.score ?? '-'} / 100 · Tier ${s2.tier || '-'}${s2.vsPro95 ? ` · ${s2.vsPro95}` : ''}）：`);
        lines.push('');
        lines.push('| 审美维度 | 得分 |');
        lines.push('|---|---|');
        for (const [k, val] of Object.entries(s2.subscores)) {
          lines.push(`| ${k} | ${val} / 25 |`);
        }
        lines.push('');
      }
      lines.push('```json');
      lines.push(JSON.stringify(conv.verdict.raw || conv.verdict, null, 2));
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
      const url = item.url || mediaMap[item.mediaId]?.url;
      if (url) {
        mediaCards.push(
          `<figure style="margin:0;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;background:#fff">` +
          `<img src="${escapeHtml(url)}" style="width:100%;max-height:280px;object-fit:contain;background:#f8fafc" />` +
          `<figcaption style="padding:6px 10px;font-size:12px;color:#475569">Step ${item.stepIndex} · ${escapeHtml(item.label || item.mediaId)}</figcaption>` +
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
