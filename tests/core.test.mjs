import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveMediaBatch,
  probeTraceExists,
  fetchSessionRootTraces,
  fetchRecentRootTraces,
} from '../src/core/langfuse_client.js';
import {
  normalizeMediaMetaConfig,
  isEligibleForMediaMeta,
  cleanMediaMetaUrl,
  fetchSingleMediaMeta,
  resolveMediaMetaBatch,
} from '../src/core/media_meta.js';
import {
  IMG_AUTO_RETRY_DELAYS_MS,
  LIGHTBOX_AUTO_RETRY_DELAYS_MS,
  computeRetryDelayMs,
  createPacedRetryQueue,
} from '../src/core/media_retry.js';
import {
  parseChatSiteUrl,
  buildChatPageUrl,
  parseLangfuseUrl,
  buildLangfuseSessionUrl,
  buildLangfuseTraceUrl,
  buildLangfusePeekUrl,
  buildViewerParams,
  parseSidebarScrollKey,
  isRealChatId,
} from '../src/core/url_builder.js';
import {
  parsePythonDictFallback,
  extractMediaTokens,
  extractArtifactImages,
  parseVerifierResponseJson,
  parseOpeningMessage,
  splitGenerationInput,
  parseGenerationOutput,
  parseTraceToConversation,
  summarizeRootTrace,
  groupSessionTracesByTurn,
  normalizeEvaluatorObservation,
  extractProviderFromMetadata,
  pickDefaultComparePair,
  formatDuration,
  formatLocalDateTime,
  formatToolSemanticDetail,
  formatStepOutlineTitle,
  buildRawDisplayTree,
  unwrapLangChainObject,
  splitMcpToolName,
  shortenWorkspacePath,
} from '../src/core/trace_parser.js';
import {
  normalizePricingConfig,
  parsePricingJsonText,
  resolveModelPrice,
  calculateGenerationCost,
  calculateConversationsCost,
  formatCost,
  formatPoints,
  formatCostByMode,
} from '../src/core/pricing.js';
import {
  normalizeConfig,
  normalizeBaseUrl,
  normalizeOriginUrl,
  loadConfigSnapshot,
  saveConfigWithRevision,
  isConfigPopulated,
  parseConfigJsonText,
  extractOriginPattern,
  findProjectById,
  findProjectForEntryMode,
  validateRawConfigUrls,
} from '../src/core/storage.js';
import {
  DEFAULT_GITHUB_REPO,
  normalizeGithubRepo,
  compareSemver,
  checkGithubUpdate,
} from '../src/core/updater.js';
import { renderMarkdown, parseMarkdownDocument } from '../src/core/markdown.js';
import { exportConversationToMarkdown, exportConversationToHtml } from '../src/core/exporter.js';
import {
  DEFAULT_COMPARE_ASPECT_RATIO,
  clampSliderPos,
  computeSliderPosFromClientX,
  normalizeImageDims,
  computeCompareStageAspectRatio,
  describeComparePadding,
} from '../src/core/compare_slider.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('URL parsing & building for dynamic chatSites and Langfuse v4', () => {
  const sites = [
    {
      origin: 'https://chat.example.com',
      apiBaseUrl: 'https://api.chat.example.com',
      chatPathTemplate: '/chat/c/{chatId}',
    },
  ];

  const home = parseChatSiteUrl('https://chat.example.com/chat/image', sites);
  assert.equal(home.kind, 'home');
  assert.equal(home.entryHint, 'image');
  assert.equal(home.chatId, null);

  const otherOrigin = parseChatSiteUrl('https://unrelated.example.org/chat/c/abc-123', sites);
  assert.equal(otherOrigin, null);

  const c1 = parseChatSiteUrl('https://chat.example.com/chat/c/11111111-2222-3333-4444-555555555555', sites);
  assert.equal(c1.kind, 'chat');
  assert.equal(c1.chatId, '11111111-2222-3333-4444-555555555555');

  const c2 = parseChatSiteUrl('https://chat.example.com/chat/project/42/c/abc-123-def', sites);
  assert.equal(c2.kind, 'chat');
  assert.equal(c2.projectId, '42');
  assert.equal(c2.chatId, 'abc-123-def');

  assert.equal(
    buildChatPageUrl(sites, 'sess-demo-1'),
    'https://chat.example.com/chat/c/sess-demo-1',
  );
  assert.equal(buildChatPageUrl([], 'sess-demo-1'), '');

  const lfPeek = parseLangfuseUrl(
    'http://langfuse.example.local:3000/project/proj_demo_1/traces?filter=isRootObservation%3Bboolean%3B%3B%3D%3Btrue&peek=obs_root_1&observation=obs_root_1&traceId=trace_demo_1&timestamp=2026-12-03T02%3A10%3A25.654Z',
  );
  assert.equal(lfPeek.projectId, 'proj_demo_1');
  assert.equal(lfPeek.traceId, 'trace_demo_1');
  assert.equal(lfPeek.observationId, 'obs_root_1');
  assert.equal(lfPeek.baseUrl, 'http://langfuse.example.local:3000');

  const lfSess = parseLangfuseUrl(
    'http://langfuse.example.local:3000/project/proj_demo_1/sessions/sess_demo_1',
  );
  assert.equal(lfSess.sessionId, 'sess_demo_1');
  assert.equal(lfSess.section, 'sessions');

  assert.equal(
    buildLangfuseSessionUrl('http://langfuse.example.local:3000/', 'pid1', 'sid1'),
    'http://langfuse.example.local:3000/project/pid1/sessions/sid1',
  );
  assert.equal(
    buildLangfuseTraceUrl('http://langfuse.example.local:3000', 'pid1', 'tid1', { observationId: 'obs1' }),
    'http://langfuse.example.local:3000/project/pid1/traces/tid1?observation=obs1',
  );
  const peekUrl = buildLangfusePeekUrl('http://langfuse.example.local:3000', 'pid1', 'tid1', {
    rootObsId: 'root1',
    timestamp: '2026-12-03T02:10:25.654Z',
  });
  assert.ok(peekUrl.includes('peek=root1'));
  assert.ok(peekUrl.includes('traceId=tid1'));

  assert.equal(parseSidebarScrollKey('task-flat:11111111-2222-3333-4444-555555555555'), '11111111-2222-3333-4444-555555555555');
  assert.equal(parseSidebarScrollKey('task-nested:abc-123'), 'abc-123');
  assert.equal(parseSidebarScrollKey('project:93'), null);
  assert.equal(isRealChatId('temp-123'), false);
  assert.equal(isRealChatId('11111111-2222-3333-4444-555555555555'), true);
});

test('JSON config normalization, schema files, and dynamic origin pattern extraction', () => {
  const empty = normalizeConfig(null);
  assert.equal(isConfigPopulated(empty), false);
  assert.equal(empty.githubRepo, DEFAULT_GITHUB_REPO);
  assert.deepEqual(empty.chatSites, []);

  // Validate shipped config.schema.json & config.example.json
  const schemaJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'config.schema.json'), 'utf8'));
  const exampleText = fs.readFileSync(path.join(ROOT_DIR, 'config.example.json'), 'utf8');
  const exampleJson = JSON.parse(exampleText);
  assert.equal(schemaJson.properties.version.const, 1);
  assert.equal(exampleJson.version, 1);
  assert.equal(exampleJson.githubRepo, DEFAULT_GITHUB_REPO);
  assert.ok(Array.isArray(exampleJson.chatSites) && exampleJson.chatSites.length >= 1);
  assert.ok(Array.isArray(exampleJson.environments) && exampleJson.environments.length >= 1);
  const parsedExample = parseConfigJsonText(exampleText);
  assert.equal(isConfigPopulated(parsedExample), true);

  // Full schema JSON
  const full = parseConfigJsonText(
    JSON.stringify({
      activeEnvId: 'test',
      githubRepo: 'https://github.com/octocat/demo-ext.git',
      chatSites: [{ origin: 'https://chat.example.com/', apiBaseUrl: 'https://api.chat.example.com/' }],
      environments: [
        {
          id: 'test',
          name: 'Test Env',
          baseUrl: 'http://langfuse.example.local:3000/',
          projects: [
            {
              id: 'proj_1',
              name: 'image-agent',
              shortLabel: 'ImageTrace',
              entryModes: ['image'],
              publicKey: 'pk-lf-demo',
              secretKey: 'sk-lf-demo',
              enabled: true,
            },
          ],
        },
      ],
    }),
  );
  assert.equal(isConfigPopulated(full), true);
  assert.equal(full.githubRepo, 'octocat/demo-ext');
  assert.equal(full.chatSites[0].origin, 'https://chat.example.com');
  assert.equal(full.environments[0].baseUrl, 'http://langfuse.example.local:3000');
  assert.equal(extractOriginPattern(full.environments[0].baseUrl), 'http://langfuse.example.local:3000/*');
  assert.equal(extractOriginPattern(full.chatSites[0].origin), 'https://chat.example.com/*');

  // Single-env shorthand JSON
  const shortCfg = parseConfigJsonText(
    JSON.stringify({
      name: 'Quick Env',
      baseUrl: 'https://cloud.langfuse.com',
      projects: [{ id: 'p1', name: 'agent', publicKey: 'pk-1', secretKey: 'sk-1' }],
    }),
  );
  assert.equal(isConfigPopulated(shortCfg), true);
  assert.equal(shortCfg.environments[0].baseUrl, 'https://cloud.langfuse.com');

  // Rejects broken or empty JSON
  assert.throws(() => parseConfigJsonText('{bad json'));
  assert.throws(() => parseConfigJsonText(JSON.stringify({ environments: [] })));
});

test('GitHub update checker: semver, repo normalization, version & commit detection', async () => {
  assert.equal(normalizeGithubRepo('https://github.com/maliooo/langfuse-agent-trace-ext.git'), 'maliooo/langfuse-agent-trace-ext');
  assert.equal(normalizeGithubRepo('maliooo/langfuse-agent-trace-ext/'), 'maliooo/langfuse-agent-trace-ext');
  assert.equal(normalizeGithubRepo(''), DEFAULT_GITHUB_REPO);

  assert.equal(compareSemver('1.2.0', '1.1.9'), 1);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('0.9.5', '1.0.0'), -1);

  const mockFetch = async (url) => {
    if (url.includes('raw.githubusercontent.com')) {
      return { ok: true, json: async () => ({ version: '1.1.0' }) };
    }
    if (url.includes('/commits/')) {
      return {
        ok: true,
        json: async () => ({
          sha: 'abcdef1234567890',
          html_url: 'https://github.com/maliooo/langfuse-agent-trace-ext/commit/abcdef1234567890',
          commit: { message: 'feat: improve parser\n\ndetails', committer: { date: '2026-12-03T08:00:00Z' } },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => null };
  };

  const upd = await checkGithubUpdate({
    githubRepo: DEFAULT_GITHUB_REPO,
    currentVersion: '1.0.0',
    lastSeenSha: '0000000',
    fetchImpl: mockFetch,
  });
  assert.equal(upd.hasUpdate, true);
  assert.equal(upd.versionChanged, true);
  assert.equal(upd.commitChanged, true);
  assert.equal(upd.remoteVersion, '1.1.0');
  assert.equal(upd.latestCommit.shortSha, 'abcdef1');
  assert.ok(upd.downloadZipUrl.endsWith('/archive/abcdef1234567890.zip'));

  const upToDate = await checkGithubUpdate({
    githubRepo: DEFAULT_GITHUB_REPO,
    currentVersion: '1.1.0',
    lastSeenSha: 'abcdef1234567890',
    fetchImpl: mockFetch,
  });
  assert.equal(upToDate.hasUpdate, false);

  await assert.rejects(
    () =>
      checkGithubUpdate({
        githubRepo: DEFAULT_GITHUB_REPO,
        fetchImpl: async () => ({ ok: false, status: 404 }),
      }),
    /无法连接 GitHub/,
  );
});

test('Python dict fallback & media token extraction', () => {
  const py = parsePythonDictFallback(
    "{'timeout': 600, 'command': 'python3 gen.py --out outputs/v1.png', 'description': '调用生图'}",
  );
  assert.equal(py.timeout, 600);
  assert.equal(py.command, 'python3 gen.py --out outputs/v1.png');
  assert.equal(py.description, '调用生图');

  const tokens = extractMediaTokens(
    '{"img": "@@@langfuseMedia:type=image/jpeg|id=mediaDemo123|source=base64_data_uri@@@"}',
  );
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].mediaId, 'mediaDemo123');
  assert.equal(tokens[0].mime, 'image/jpeg');
});

test('Opening message classification (main, verifier, retry)', () => {
  const main = parseOpeningMessage({
    messages: [
      {
        role: 'user',
        content:
          '用户需求：渲染成夜景\n当前为第 2 轮追问修改。上一轮位于 outputs/v1.png\n本轮输入图片：\n- 图1（sketch.png）：`"/home/user/workspace/uploads/sketch.png"`\n<scene tool="精模渲染"> entry: image drawMode: pro toolId: 6 </scene>',
      },
    ],
  });
  assert.equal(main.role, 'main');
  assert.equal(main.displayText, '渲染成夜景');
  assert.equal(main.scene.tool, '精模渲染');
  assert.equal(main.scene.drawMode, 'pro');
  assert.equal(main.uploadedImages.length, 1);
  assert.equal(main.uploadedImages[0].name, 'sketch.png');

  const verifier = parseOpeningMessage({
    messages: [{ content: '请对本轮验收工作目录 `/home/user/workspace/t1_r1` 中的待验收成图 `candidate.png` 执行第 1 轮独立质量验收。' }],
  });
  assert.equal(verifier.role, 'verifier');
  assert.equal(verifier.verifyRound, 1);

  const retry = parseOpeningMessage({
    messages: [{ content: '[校验器退回意见（第 1 轮验收未通过）]\n- 决策码：RETRY_DEFECT（档位：C，综合分：100）\n- 总体意见：检测到缺陷' }],
  });
  assert.equal(retry.role, 'retry');
  assert.equal(retry.verifierFeedback.decision, 'RETRY_DEFECT');
  assert.equal(retry.verifierFeedback.grade, 'C');
});

test('splitGenerationInput filters tool schema definitions & parseGenerationOutput supports Anthropic/Gemini', () => {
  const { systemMessages, conversationMessages, toolSchemas } = splitGenerationInput([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
    { role: 'tool', content: { type: 'function', function: { name: 'execute', description: 'run' } } },
  ]);
  assert.equal(systemMessages.length, 1);
  assert.equal(conversationMessages.length, 1);
  assert.equal(toolSchemas.length, 1);
  assert.equal(toolSchemas[0].name, 'execute');

  const out = parseGenerationOutput({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '  ' },
      { type: 'thinking', thinking: 'Let me check' },
      { type: 'tool_use', id: 'c1', name: 'execute', input: {}, partial_json: '{"command":"ls"}' },
    ],
    tool_calls: [{ id: 'c1', name: 'execute', args: { command: 'ls -la' } }],
  });
  assert.deepEqual(out.thinking, ['Let me check']);
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0].args.command, 'ls -la');
});

test('Full trace parsing: noise filtering, VisualEvidence media preservation, Verifier verdict & export', () => {
  const syntheticTrace = [
    {
      id: 'root1',
      traceId: 'trace-demo-1',
      isRootObservation: true,
      parentObservationId: null,
      type: 'CHAIN',
      name: 'LangGraph',
      sessionId: 'sess-demo-1',
      userId: 'u1',
      startTime: '2026-12-03T02:00:00.000Z',
      latency: 85.4,
      metadata: { turnId: 'sess-demo-1#1' },
      input: JSON.stringify({
        messages: [{ role: 'user', content: '用户需求：渲染下\n<scene tool="精模渲染"> entry: image drawMode: pro </scene>' }],
      }),
      output: JSON.stringify({ messages: [{ role: 'assistant', content: '渲染完成，结果位于 outputs/v1.png。' }] }),
    },
    { id: 'n1', traceId: 'trace-demo-1', parentObservationId: 'root1', type: 'AGENT', name: 'PatchToolCallsMiddleware.before_agent', startTime: '2026-12-03T02:00:00.010Z', latency: 0.002 },
    { id: 'n2', traceId: 'trace-demo-1', parentObservationId: 'root1', type: 'CHAIN', name: 'VisualEvidence.before_model', startTime: '2026-12-03T02:00:00.020Z', latency: 0.001 },
    { id: 'm1', traceId: 'trace-demo-1', parentObservationId: 'root1', type: 'CHAIN', name: 'model', startTime: '2026-12-03T02:00:00.030Z', latency: 5.2 },
    {
      id: 'g1',
      traceId: 'trace-demo-1',
      parentObservationId: 'm1',
      type: 'GENERATION',
      name: 'ChatGoogleGenerativeAI',
      model: 'gemini-2.5-pro',
      startTime: '2026-12-03T02:00:00.040Z',
      latency: 5.1,
      usageDetails: { input: 3000, input_cache_read: 9000, output: 120, output_reasoning: 200, total: 12320 },
      input: JSON.stringify([{ role: 'system', content: 'System instructions' }, { role: 'user', content: '渲染下' }]),
      output: JSON.stringify({
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Reading input image first.' }],
        tool_calls: [{ id: 'tc1', name: 'read_file', args: { file_path: '/home/user/workspace/uploads/in.png' } }],
      }),
    },
    {
      id: 'tc_wrap',
      traceId: 'trace-demo-1',
      parentObservationId: 'root1',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-03T02:00:06.000Z',
      latency: 0.3,
      output: JSON.stringify({
        messages: [
          {
            role: 'tool',
            content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/jpeg|id=med_input_1|source=base64_data_uri@@@' }],
          },
        ],
      }),
    },
    {
      id: 't1',
      traceId: 'trace-demo-1',
      parentObservationId: 'tc_wrap',
      type: 'TOOL',
      name: 'read_file',
      startTime: '2026-12-03T02:00:06.010Z',
      latency: 0.25,
      metadata: { tool_call_id: 'tc1' },
      input: "{'file_path': '/home/user/workspace/uploads/in.png'}",
      output: JSON.stringify({
        content: "Error: File '/home/user/workspace/uploads/in.png': Binary file exceeds maximum preview size of 512000 bytes",
        status: 'error',
        tool_call_id: 'tc1',
      }),
    },
    { id: 'm2', traceId: 'trace-demo-1', parentObservationId: 'root1', type: 'CHAIN', name: 'model', startTime: '2026-12-03T02:00:07.000Z', latency: 3.1 },
    {
      id: 'g2',
      traceId: 'trace-demo-1',
      parentObservationId: 'm2',
      type: 'GENERATION',
      name: 'ChatGoogleGenerativeAI',
      model: 'gemini-2.5-pro',
      startTime: '2026-12-03T02:00:07.010Z',
      latency: 3.0,
      usageDetails: { input: 1000, input_cache_read: 11000, output: 200, total: 12200 },
      input: JSON.stringify([{ role: 'system', content: 'System instructions' }, { role: 'user', content: '渲染下' }]),
      output: JSON.stringify({
        role: 'assistant',
        content: [{ type: 'text', text: '渲染完成，结果位于 outputs/v1.png。' }],
      }),
    },
  ];

  const conv = parseTraceToConversation(syntheticTrace);
  assert.ok(conv);
  assert.equal(conv.steps.length, 2);
  assert.equal(conv.metrics.noiseCount, 5);
  assert.equal(conv.metrics.errorCount, 0, 'VisualEvidence binary read_file must NOT count as error');
  assert.equal(conv.steps[0].tools[0].status, 'visual_loaded');
  assert.equal(conv.allMedia.length, 1);
  assert.equal(conv.allMedia[0].mediaId, 'med_input_1');
  assert.equal(Math.round(conv.metrics.tokens.cacheHitRate * 100), 83);

  const md = exportConversationToMarkdown([conv], { projectName: 'image-agent', sessionId: 'sess-demo-1' });
  assert.ok(md.includes('Step 1') && md.includes('Step 2'));

  const html = exportConversationToHtml([conv], {
    projectName: 'image-agent',
    sessionId: 'sess-demo-1',
    mediaMap: { med_input_1: { url: 'https://example.com/in.jpg' } },
  });
  assert.ok(html.includes('https://example.com/in.jpg'));
  assert.equal(formatDuration(85.4), '1m 25s');

  // Session multi-pass turn grouping
  const turns = groupSessionTracesByTurn([
    { traceId: 't1', id: 'r1', startTime: '2026-12-03T02:00:00Z', latency: 60, metadata: { turnId: 's#1' }, input: '{"messages":[{"content":"用户需求：画图"}]}' },
    { traceId: 't2', id: 'r2', startTime: '2026-12-03T02:02:00Z', latency: 30, metadata: { turnId: 's#1' }, input: '{"messages":[{"content":"执行第 1 轮独立质量验收 candidate.png verdict.json"}]}' },
    { traceId: 't3', id: 'r3', startTime: '2026-12-03T02:03:00Z', latency: 40, metadata: { turnId: 's#1' }, input: '{"messages":[{"content":"[校验器退回意见（第 1 轮验收未通过）]\\n- 决策码：RETRY_DEFECT"}]}' },
  ]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].traces.length, 3);
  assert.deepEqual(turns[0].traces.map((t) => t.role), ['main', 'verifier', 'retry']);
});

test('Markdown renderer escapes HTML safely and renders blocks', () => {
  const html = renderMarkdown(
    '# 标题\n\n##### 五级标题\n\n**加粗** `code` <script>alert(1)</script> <rules>\n\n说明行\n| 列1 | 列2 |\n|---|---|\n| A | B |\n\n  ```json\n  {"a": 1}\n  ```\n\n- item 1\n- item 2',
  );
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;rules&gt;'));
  assert.ok(html.includes('class="md-h md-h5"'));
  assert.ok(html.includes('<strong>加粗</strong>'));
  assert.ok(html.includes('<table class="md-table">'));
  assert.ok(html.includes('<pre class="md-pre">'));
  assert.ok(html.includes('<ul class="md-ul">'));
});

test('extractArtifactImages parses nested annot + gen artifacts, preserves order, dedupes & exports', () => {
  const chainOut = {
    messages: [
      {
        type: 'tool',
        name: 'execute',
        tool_call_id: 'call_annot_1',
        artifact: {
          kind: 'image',
          role: 'primary',
          category: 'gen',
          images: [{ name: 'gen1.png', url: 'https://cdn.example.com/work/out_01.png', path: 'work/out_01.png', width: 1024, height: 1024 }],
          artifacts: [
            {
              kind: 'image',
              role: 'process',
              category: 'check',
              images: [{ name: 'plan_annot.png', url: 'https://cdn.example.com/work/plan_annot.png', path: 'work/t1/plan_annot.png', width: 1557, height: 1884 }],
            },
            {
              kind: 'image',
              role: 'primary',
              category: 'gen',
              images: [{ name: 'gen1.png', url: 'https://cdn.example.com/work/out_01.png', path: 'work/out_01.png', width: 1024, height: 1024 }],
            },
          ],
        },
      },
      {
        type: 'tool',
        name: 'execute',
        tool_call_id: 'call_other_2',
        artifact: {
          kind: 'image',
          role: 'process',
          category: 'check',
          images: [{ name: 'grid.jpg', url: 'https://cdn.example.com/work/grid.jpg', path: 'work/grid.jpg' }],
        },
      },
    ],
  };

  const imgs = extractArtifactImages(chainOut, { toolCallId: 'call_annot_1' });
  assert.equal(imgs.length, 2, 'dedupes outer gen1.png and isolates by toolCallId');
  assert.equal(imgs[0].tag, '标注图');
  assert.equal(imgs[0].tagKind, 'annot');
  assert.equal(imgs[0].url, 'https://cdn.example.com/work/plan_annot.png');
  assert.equal(imgs[1].tag, '生图结果');
  assert.equal(imgs[1].tagKind, 'gen');

  const conv = parseTraceToConversation([
    { id: 'r1', traceId: 'tr-annot', isRootObservation: true, parentObservationId: null, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-03T07:00:00Z', latency: 30, input: '{"messages":[{"role":"user","content":"标注改图"}]}' },
    { id: 'm1', traceId: 'tr-annot', parentObservationId: 'r1', type: 'CHAIN', name: 'model', startTime: '2026-12-03T07:00:01Z', latency: 2 },
    { id: 'g1', traceId: 'tr-annot', parentObservationId: 'm1', type: 'GENERATION', name: 'ChatModel', startTime: '2026-12-03T07:00:01Z', latency: 2, output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_annot_1', name: 'execute', args: { command: 'annot.py render && gen.py image', description: '标注并生图' } }] }) },
    { id: 'c1', traceId: 'tr-annot', parentObservationId: 'r1', type: 'CHAIN', name: 'tools', startTime: '2026-12-03T07:00:03Z', latency: 20, output: JSON.stringify(chainOut) },
    { id: 't1', traceId: 'tr-annot', parentObservationId: 'c1', type: 'TOOL', name: 'execute', startTime: '2026-12-03T07:00:03Z', latency: 20, metadata: { tool_call_id: 'call_annot_1' }, output: JSON.stringify({ content: '{"ok":true,"task_id":101,"output":"work/out_01.png"}', tool_call_id: 'call_annot_1', status: 'success' }) },
  ]);
  assert.equal(conv.steps[0].tools[0].media.length, 2);
  assert.ok(conv.steps[0].tools[0].badge.text.includes('标注'));
  // t1 strictly receives only call_annot_1's 2 images, while allMedia also salvages unowned call_other_2 (grid.jpg) from CHAIN:tools
  assert.equal(conv.allMedia.length, 3);

  const html = exportConversationToHtml([conv], { sessionId: 's1' });
  assert.ok(html.includes('https://cdn.example.com/work/plan_annot.png'));
  const md = exportConversationToMarkdown([conv], { sessionId: 's1' });
  assert.ok(md.includes('https://cdn.example.com/work/plan_annot.png'));
});

test('Verifier response.json parses Stage 1 scored_items, Stage 2 subscores, and tail-truncated reads', () => {
  const fullResp = {
    task_id: 'demo#1',
    status: 'OK',
    decision: 'RETRY_DEFECT',
    final_tier: 'C',
    best_image_id: 'r1',
    ranked_outputs: [{ image_id: 'r1', final_tier: 'C', decision: 'RETRY_DEFECT', stage1_score: 89, stage1_tier: 'C', stage2_score: null }],
    stage1_result: {
      auto_classes: ['2_local_edit'],
      style_mode: 'photorealistic',
      lighting_intent: 'daylight',
      anchor_scene_hint: 'none',
      plugins_activated: { e4_annotation_cleanup: true },
      resolved_dims: { req: ['A1', 'A3', 'E4'], imp: ['C1'], strict2: [], plugin_req: ['E4'] },
      per_output: [
        {
          image_id: 'r1',
          guardrail_pass: false,
          passed: false,
          score: 89,
          tier: 'C',
          fail_reasons: ['A3_req_zero'],
          scored_items: [
            { d: 'A1', role: 'req', sc: 1, fact: '部分覆盖', loc: '左侧立面', fix: '补改标记1' },
            { d: 'A3', role: 'req', sc: 0, fact: '标记1漏改', loc: '左侧立面', fix: '补改标记1为金属' },
            { d: 'E4', role: 'req', sc: 2, fact: '批注已清理', loc: null, fix: null },
            { d: 'C1', role: 'imp', sc: 2, fact: '透视自然', loc: null, fix: null },
          ],
        },
      ],
    },
    stage2_result: {
      triggered: true,
      anchor_slot: 'indoor_comm_day',
      per_output: [
        {
          image_id: 'r1',
          score: 76,
          tier: 'A',
          s2_decision: 'PASS',
          subscores: { lighting: 19, material: 19, environment: 19, harmony: 19 },
          vs_pro95: 'A_commercial_solid',
          critique: '光影自然通透',
        },
      ],
    },
    telemetry: { stage1_model: 'gemini-4-neon', stage1_thinking: 'low', total_ms: 21000, warnings: [] },
  };

  // Simulate read_file 300-line truncation cutting off the tail of telemetry!
  const rawFull = `@@ lines 1-300 of 302 | next offset 300 @@\n${JSON.stringify(fullResp, null, 2)}`;
  const truncated = rawFull.slice(0, rawFull.lastIndexOf('"warnings"'));
  const recovered = parseVerifierResponseJson(truncated);
  assert.ok(recovered && recovered._truncated);
  assert.equal(recovered.stage1_result.per_output[0].scored_items.length, 4);
  assert.equal(recovered.stage2_result.per_output[0].subscores.lighting, 19);

  const conv = parseTraceToConversation([
    { id: 'r1', traceId: 'tr-v', isRootObservation: true, parentObservationId: null, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-03T12:00:00Z', latency: 25, input: '{"messages":[{"content":"请对本轮验收工作目录中的 candidate.png 执行第 1 轮独立质量验收"}]}' },
    { id: 'm1', traceId: 'tr-v', parentObservationId: 'r1', type: 'CHAIN', name: 'model', startTime: '2026-12-03T12:00:01Z', latency: 2 },
    { id: 'g1', traceId: 'tr-v', parentObservationId: 'm1', type: 'GENERATION', name: 'ChatModel', startTime: '2026-12-03T12:00:01Z', latency: 2, output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'read_file', args: { file_path: '/home/user/workspace/t1_r1/response.json' } }] }) },
    { id: 't1', traceId: 'tr-v', parentObservationId: 'r1', type: 'TOOL', name: 'read_file', startTime: '2026-12-03T12:00:03Z', latency: 0.2, metadata: { tool_call_id: 'c1' }, output: JSON.stringify({ content: truncated, status: 'success' }) },
    { id: 't2', traceId: 'tr-v', parentObservationId: 'r1', type: 'TOOL', name: 'write_file', startTime: '2026-12-03T12:00:05Z', latency: 0.2, input: JSON.stringify({ file_path: '/home/user/workspace/t1_r1/verdict.json', content: JSON.stringify({ pass: false, decision: 'RETRY_DEFECT', tier: 'C', score: 89, feedback: '标记1漏改' }) }), output: 'ok' },
  ]);

  assert.ok(conv.verdict);
  assert.equal(conv.verdict.stage1.scoredItems.length, 4);
  assert.equal(conv.verdict.stage1.scoredItems[1].name, '多框/多子项完整');
  assert.equal(conv.verdict.stage1.failReasons[0], 'A3_req_zero');
  assert.equal(conv.verdict.stage2.subscores.material, 19);

  // Simulate read_file 200-line truncation cutting right inside stage2_result after vs_pro95!
  const midStage2Trunc = `@@ lines 1-200 of 234 | next offset 200 @@\n${JSON.stringify(fullResp, null, 2)}`.slice(
    0,
    `@@ lines 1-200 of 234 | next offset 200 @@\n${JSON.stringify(fullResp, null, 2)}`.indexOf('"critique"'),
  );
  const recMid = parseVerifierResponseJson(midStage2Trunc);
  assert.ok(recMid && recMid._truncated);
  assert.equal(recMid.stage2_result.triggered, true);
  assert.equal(recMid.stage2_result.per_output[0].subscores.lighting, 19);
  assert.equal(recMid.stage2_result.per_output[0].vs_pro95, 'A_commercial_solid');

  const md = exportConversationToMarkdown([conv], { sessionId: 's-ver' });
  assert.ok(md.includes('A3 多框/多子项完整'));
  assert.ok(md.includes('必要 ×2'));
  assert.ok(md.includes('Stage 2 写实审美专审'));
});

test('Dedicated pricing JSON schema, provider priority, per-step & conversation cost calculation', () => {
  // Verify pricing.example.json and pricing.schema.json exist and parse cleanly
  const pricingExample = fs.readFileSync(path.join(ROOT_DIR, 'pricing.example.json'), 'utf8');
  const pricingSchema = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'pricing.schema.json'), 'utf8'));
  assert.equal(pricingSchema.properties.models.type, 'array');
  const parsedExample = parsePricingJsonText(pricingExample);
  assert.ok(parsedExample.models.length >= 3);

  // Verify direct DB array export (snake_case) parses cleanly
  const dbExportPricing = parsePricingJsonText(
    JSON.stringify([
      {
        provider: 'default',
        model: 'default',
        input_per_1k: 0.01,
        output_per_1k: 0.05,
        cache_read_per_1k: 0.001,
        cache_write_per_1k: 0.0125,
      },
      {
        provider: 'gateway_a',
        model: 'google/gemini-test',
        input_per_1k: 0.02,
        output_per_1k: 0.1,
        cache_read_per_1k: 0.001,
        cache_write_per_1k: 0,
      },
      {
        provider: 'gateway_b',
        model: 'gemini-test',
        input_per_1k: 0.008,
        output_per_1k: 0.04,
        cache_read_per_1k: 0.0008,
        cache_write_per_1k: 0,
      },
      {
        provider: 'cloud_x',
        model: 'vendor/model-solo',
        input_per_1k: 0.006,
        output_per_1k: 0.024,
        cache_read_per_1k: 0.0006,
        cache_write_per_1k: 0,
      },
    ]),
  );

  // Custom billing provider metadata takes precedence over generic wire protocol ls_provider
  assert.equal(
    extractProviderFromMetadata({ ls_provider: 'openai', custom_provider: 'gateway_a' }),
    'gateway_a',
  );
  assert.equal(extractProviderFromMetadata({ ls_provider: 'openai' }), 'openai');

  // Exact (provider, model) differentiation for same model across two channels
  const mA = resolveModelPrice(dbExportPricing, { provider: 'gateway_a', model: 'google/gemini-test' });
  assert.equal(mA.matchedBy, 'exact');
  assert.equal(mA.rule.inputPer1k, 0.02);

  const mB = resolveModelPrice(dbExportPricing, { provider: 'gateway_b', model: 'google/gemini-test' });
  assert.equal(mB.matchedBy, 'provider_bare');
  assert.equal(mB.rule.inputPer1k, 0.008);

  // Unique model falls back cleanly when only generic ls_provider is present
  const mSolo = resolveModelPrice(dbExportPricing, { provider: 'openai', model: 'vendor/model-solo' });
  assert.equal(mSolo.matchedBy, 'model');
  assert.equal(mSolo.rule.inputPer1k, 0.006);

  // Exact generation cost math: input + cacheRead + cacheWrite + output + reasoning
  const gCost = calculateGenerationCost(
    {
      provider: 'gateway_a',
      model: 'google/gemini-test',
      usage: { input: 2000, cacheRead: 5000, cacheWrite: 0, output: 300, reasoning: 200, total: 7500 },
    },
    dbExportPricing,
  );
  assert.equal(gCost.hasCost, true);
  assert.equal(gCost.source, 'local_pricing');
  // 2*0.02 + 5*0.001 + 0.3*0.1 + 0.2*0.1 = 0.04 + 0.005 + 0.03 + 0.02 = 0.095
  assert.ok(Math.abs(gCost.cost - 0.095) < 1e-9);
  assert.ok(Math.abs(gCost.costUsd - 0.095 / 6.71) < 1e-9);
  // points = 0.095 * 2.0 / 0.027 = 7.037037...
  assert.ok(Math.abs(gCost.points - (0.095 * 2.0) / 0.027) < 1e-9);
  assert.equal(formatPoints(gCost.points, '点数', { ceil: true }), '8 点数');
  assert.equal(formatCostByMode(gCost, 'usd'), formatCost(0.095 / 6.71, '$'));
  assert.equal(formatCostByMode(gCost, 'cny'), '¥0.0950');
  // cache saved: 5 * (0.02 - 0.001) = 0.095
  assert.ok(Math.abs(gCost.savedByCache - 0.095) < 1e-9);
  assert.equal(formatCost(gCost.cost, '¥'), '¥0.0950');

  // Native Langfuse USD cost fallback when no local pricing is loaded
  const lfOnly = calculateGenerationCost(
    {
      provider: 'openai',
      model: 'unlisted-model',
      usage: { input: 1000, output: 100 },
      langfuseCost: 0.0123,
    },
    normalizePricingConfig({ models: [] }),
  );
  assert.equal(lfOnly.source, 'langfuse');
  assert.equal(lfOnly.currency, 'USD');
  assert.equal(lfOnly.symbol, '$');
  assert.ok(Math.abs(lfOnly.cost - 0.0123) < 1e-9);

  // Conversation aggregation & Markdown export with cost table
  const mockConv = {
    traceId: 'tr-cost-1',
    opening: { roleLabel: '主控 Agent', displayText: '测试计费' },
    metrics: {
      totalLatency: 5,
      llmLatency: 5,
      toolLatency: 0,
      tokens: { input: 2000, output: 300, cacheRead: 5000, cacheWrite: 0, reasoning: 200, total: 7500, cacheHitRate: 0.71 },
      generationCount: 1,
      toolCount: 0,
      noiseCount: 0,
    },
    steps: [
      {
        stepIndex: 1,
        generation: {
          model: 'google/gemini-test',
          provider: 'gateway_a',
          latency: 5,
          usage: { input: 2000, cacheRead: 5000, cacheWrite: 0, output: 300, reasoning: 200, total: 7500 },
          thinking: [],
          text: 'done',
        },
        tools: [],
      },
    ],
  };
  const agg = calculateConversationsCost([mockConv], dbExportPricing);
  assert.ok(Math.abs(agg.totalCost - 0.095) < 1e-9);
  assert.equal(agg.totalPoints, 8);
  assert.equal(agg.byModel.length, 1);
  const mdWithCost = exportConversationToMarkdown([mockConv], { pricing: dbExportPricing });
  assert.ok(mdWithCost.includes('## 费用估算汇总'));
  assert.ok(mdWithCost.includes('8 点数'));
  assert.ok(mdWithCost.includes('¥0.0950'));
});

test('pickDefaultComparePair defaults to first input image vs final deliverable image', () => {
  // Typical multi-step trace: input -> annot -> gen1 -> collage -> deliverable v1 -> verifier check
  const media1 = [
    { stepIndex: 0, label: '用户输入图片', pathHint: 'uploads/input.png' },
    { stepIndex: 2, label: '标注图', pathHint: 'work/t1/annot.png', tagKind: 'annot' },
    { stepIndex: 3, label: '生图结果', pathHint: 'work/t1/gen1.png', tagKind: 'gen' },
    { stepIndex: 4, label: '拼图核查', pathHint: 'work/t1/look.jpg', tagKind: 'check' },
    { stepIndex: 5, label: '[交付成品] outputs/v1.png', pathHint: 'outputs/v1.png', tagKind: 'deliver' },
    { stepIndex: 6, label: '验收标注', pathHint: 'work/t1_r1/check.png', tagKind: 'check' },
  ];
  assert.deepEqual(pickDefaultComparePair(media1), { leftIdx: 0, rightIdx: 4 });

  // Multi-turn session: picks first input vs LAST turn deliverable (v3)
  const mediaMultiTurn = [
    { stepIndex: 1, label: '[第1轮] work/t1/gen1.png', pathHint: 'work/t1/gen1.png', tagKind: 'gen' },
    { stepIndex: 2, label: '[第1轮] [交付成品] outputs/v1.png', pathHint: 'outputs/v1.png', tagKind: 'deliver' },
    { stepIndex: 3, label: '[第2轮] [交付成品] outputs/v2.png', pathHint: 'outputs/v2.png', tagKind: 'deliver' },
    { stepIndex: 4, label: '[第3轮] [交付成品] outputs/v3.png', pathHint: 'outputs/v3.png', tagKind: 'deliver' },
  ];
  assert.deepEqual(pickDefaultComparePair(mediaMultiTurn), { leftIdx: 0, rightIdx: 3 });

  // No deliverable yet: falls back to last generated image (skipping annot/check)
  const mediaNoDeliver = [
    { stepIndex: 0, label: '用户输入图片', pathHint: 'uploads/a.png' },
    { stepIndex: 2, label: '生图结果', pathHint: 'work/t1/out_01.png', tagKind: 'gen' },
    { stepIndex: 3, label: '拼图核查', pathHint: 'work/t1/look.jpg', tagKind: 'check' },
  ];
  assert.deepEqual(pickDefaultComparePair(mediaNoDeliver), { leftIdx: 0, rightIdx: 1 });
});

test('Desktop JS runtime: LangChain.js constructor unwrapping, SPAN:model_request/tools, MCP & deliver v2', () => {
  const unwrapped = unwrapLangChainObject({
    lc: 1,
    type: 'constructor',
    id: ['langchain_core', 'messages', 'ToolMessage'],
    kwargs: {
      status: 'success',
      content: '已把 2 项成品交付给用户。',
      artifact: {
        kind: 'delivery_receipt',
        schemaVersion: 2,
        artifacts: [
          { path: 'C:/Users/alice/Documents/AppProjects/agent-workspace/sess-1/交付/report.docx', size: 1812207 },
          { path: 'C:/Users/alice/Documents/AppProjects/agent-workspace/sess-1/交付/render.png', size: 512000, url: 'https://cdn.example.com/render.png', kind: 'image' },
        ],
      },
    },
  });
  assert.equal(unwrapped.status, 'success');
  assert.equal(unwrapped.artifact.kind, 'delivery_receipt');
  assert.equal(unwrapped._lcClass, 'ToolMessage');

  const observations = [
    {
      id: 'root',
      traceId: 'trace-desk-1',
      sessionId: 'sess-desk-1',
      isRootObservation: true,
      type: 'SPAN',
      name: 'LangGraph',
      startTime: '2026-12-04T01:00:00Z',
      latency: 18.5,
      metadata: JSON.stringify({
        appTurnId: 'sess-desk-1#2',
        appVersion: '1.2.3',
        permissionMode: 'default',
        omittedMessages: 6,
        'resourceAttributes.telemetry.sdk.language': 'nodejs',
      }),
      input: JSON.stringify({
        messages: [
          {
            role: 'user',
            content: '帮我建一个书架模型\n\n<date>\n当前日期：2026-12-04 星期五\n</date>',
          },
        ],
      }),
    },
    {
      id: 'mw1',
      parentObservationId: 'root',
      traceId: 'trace-desk-1',
      type: 'SPAN',
      name: 'Steer.before_model',
      startTime: '2026-12-04T01:00:01Z',
      latency: 0.01,
    },
    {
      id: 'rl1',
      parentObservationId: 'root',
      traceId: 'trace-desk-1',
      type: 'SPAN',
      name: 'RunnableLambda',
      startTime: '2026-12-04T01:00:01.5Z',
      latency: 0.01,
    },
    {
      id: 'mr1',
      parentObservationId: 'root',
      traceId: 'trace-desk-1',
      type: 'SPAN',
      name: 'model_request',
      startTime: '2026-12-04T01:00:02Z',
      latency: 4.2,
    },
    {
      id: 'gen1',
      parentObservationId: 'mr1',
      traceId: 'trace-desk-1',
      type: 'GENERATION',
      name: 'ChatOpenAI',
      providedModelName: 'gpt-demo',
      startTime: '2026-12-04T01:00:02.1Z',
      latency: 4.1,
      usageDetails: { input: 2000, output: 150, input_cache_read: 500, total: 2650 },
      input: JSON.stringify([{ role: 'system', content: 'You are desktop agent.' }, { role: 'user', content: '帮我建一个书架模型' }]),
      output: JSON.stringify({
        role: 'assistant',
        content: '正在通过 SketchUp 建立书架并交付。',
        tool_calls: [
          { id: 'c1', name: 'sketchup__eval_ruby', args: { code: 'puts "hello"' } },
          {
            id: 'c2',
            name: 'deliver',
            args: {
              items: [
                { path: 'C:/Users/alice/Documents/AppProjects/agent-workspace/sess-1/交付/report.docx' },
                { path: 'https://cdn.example.com/render.png' },
              ],
            },
          },
        ],
      }),
    },
    {
      id: 'tw1',
      parentObservationId: 'root',
      traceId: 'trace-desk-1',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-04T01:00:07Z',
      latency: 3.0,
    },
    {
      id: 't1',
      parentObservationId: 'tw1',
      traceId: 'trace-desk-1',
      type: 'TOOL',
      name: 'sketchup__eval_ruby',
      startTime: '2026-12-04T01:00:07.1Z',
      latency: 1.5,
      input: JSON.stringify({ code: 'puts "hello"' }),
      output: JSON.stringify({
        lc: 1,
        type: 'constructor',
        id: ['langchain_core', 'messages', 'ToolMessage'],
        kwargs: { status: 'success', content: '{"success": true}', tool_call_id: 'c1' },
      }),
    },
    {
      id: 't2',
      parentObservationId: 'tw1',
      traceId: 'trace-desk-1',
      type: 'TOOL',
      name: 'deliver',
      startTime: '2026-12-04T01:00:08.8Z',
      latency: 1.2,
      input: JSON.stringify({
        items: [
          { path: 'C:/Users/alice/Documents/AppProjects/agent-workspace/sess-1/交付/report.docx' },
          { path: 'https://cdn.example.com/render.png' },
        ],
      }),
      output: JSON.stringify({
        lc: 1,
        type: 'constructor',
        id: ['langchain_core', 'messages', 'ToolMessage'],
        kwargs: {
          status: 'success',
          tool_call_id: 'c2',
          content: '已把 2 项成品交付给用户。',
          artifact: {
            kind: 'delivery_receipt',
            schemaVersion: 2,
            artifacts: [
              { path: 'C:/Users/alice/Documents/AppProjects/agent-workspace/sess-1/交付/report.docx', size: 1812207 },
              { path: 'generated/render.png', title: 'render.png', kind: 'image', size: 512000, url: 'https://cdn.example.com/render.png' },
            ],
          },
        },
      }),
    },
  ];

  const conv = parseTraceToConversation(observations);
  assert.equal(conv.turnNum, 2);
  assert.equal(conv.traceMeta.sdkLanguage, 'nodejs');
  assert.equal(conv.traceMeta.appVersion, '1.2.3');
  assert.equal(conv.traceMeta.permissionMode, 'default');
  assert.equal(conv.opening.displayText, '帮我建一个书架模型');
  assert.equal(conv.opening.dateText, '2026-12-04 星期五');
  assert.equal(conv.steps.length, 1);
  assert.equal(conv.steps[0].tools.length, 2);

  // MCP tool enrichment
  const mcpTool = conv.steps[0].tools[0];
  assert.equal(mcpTool.semanticKind, 'mcp');
  assert.equal(mcpTool.mcpServer, 'SketchUp');
  assert.equal(mcpTool.codePreview?.code, 'puts "hello"');
  assert.equal(mcpTool.outputText, '{"success": true}');

  // deliver v2 enrichment + image media extraction
  const delTool = conv.steps[0].tools[1];
  assert.equal(delTool.semanticKind, 'deliver');
  assert.equal(delTool.deliverables.length, 2);
  assert.equal(delTool.deliverables[0].kind, 'document');
  assert.equal(delTool.deliverables[1].isImage, true);
  assert.equal(delTool.media.length, 1);
  assert.equal(delTool.media[0].tagKind, 'deliver');

  // SPAN noise marked properly in rawTree
  const childByName = Object.fromEntries(conv.rawTree.children.map((c) => [c.name, c]));
  assert.equal(childByName.model_request.isNoise, true);
  assert.equal(childByName.tools.isNoise, true);
  assert.equal(childByName.RunnableLambda.isNoise, true);
  assert.equal(conv.rawTree.omittedMessages, 6);
});

test('Opening XML blocks (<files>, <scene_guide>, <canvas_materials>, draw resources, resume)', () => {
  const webV2Input = {
    messages: [
      {
        type: 'human',
        content:
          '生成现代客厅效果图\n\n<files>\n{"path":"/home/user/workspace/uploads/ref.png","mime":"image/png"}\n{"path":"/home/user/workspace/brief.pdf","mime":"application/pdf"}\n</files>\n\n<scene tool="概念建模">\nstyle: modern\n</scene>\n\n<scene_guide tool="概念建模">\n详细建模指导文档内容\n</scene_guide>\n\n<canvas_materials>\n[image · node-1]\n</canvas_materials>',
      },
    ],
  };
  const op1 = parseOpeningMessage(webV2Input);
  assert.equal(op1.displayText, '生成现代客厅效果图');
  assert.equal(op1.attachedFiles.length, 2);
  assert.equal(op1.attachedFiles[0].name, 'ref.png');
  assert.equal(op1.attachedFiles[0].isImage, true);
  assert.equal(op1.scene.tool, '概念建模');
  assert.equal(op1.contextBlocks.length, 2);
  assert.equal(op1.contextBlocks[0].kind, 'scene_guide');
  assert.equal(op1.contextBlocks[1].kind, 'canvas_materials');

  const drawInput = {
    messages: [
      {
        content:
          '【本次上传资源】\n- 参考图: https://cdn.example.com/in_1.png\n- 额外图片 (1 张):\n  https://cdn.example.com/in_2.jpg\n用户请求: 帮我把风格改成奶油风',
      },
    ],
  };
  const op2 = parseOpeningMessage(drawInput);
  assert.equal(op2.displayText, '帮我把风格改成奶油风');
  assert.equal(op2.uploadedImages.length, 2);
  assert.equal(op2.media.length, 2);
  assert.equal(op2.media[0].tagKind, 'input');

  const resumeApproval = parseOpeningMessage({ resume: { decisions: [{ type: 'approve' }] } });
  assert.equal(resumeApproval.role, 'resume');
  assert.ok(resumeApproval.displayText.includes('批准'));
});

test('Multi-project tool plugins: write_todos, generate_image_draw path_b_urls, fill_draft, MCP split', () => {
  assert.deepEqual(splitMcpToolName('blender__execute_blender_code'), { server: 'blender', action: 'execute_blender_code' });
  assert.deepEqual(splitMcpToolName('multicad__manage__files'), { server: 'multicad', action: 'manage__files' });
  assert.equal(splitMcpToolName('read_file'), null);

  const observations = [
    {
      id: 'r',
      traceId: 't-draw-1',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-04T02:00:00Z',
      latency: 10,
      input: JSON.stringify({
        messages: [{ content: '【本次上传资源】\n- 参考图: https://cdn.example.com/orig.png\n用户请求: 优化LOGO' }],
      }),
    },
    {
      id: 'g1',
      parentObservationId: 'r',
      traceId: 't-draw-1',
      type: 'GENERATION',
      name: 'ChatOpenAI',
      providedModelName: 'kimi/kimi-k2.6',
      startTime: '2026-12-04T02:00:01Z',
      latency: 2,
      usageDetails: { input: 500, output: 100, total: 600 },
      input: JSON.stringify([{ role: 'user', content: '优化LOGO' }]),
      output: JSON.stringify({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'tc1', name: 'write_todos', args: { todos: [{ content: '分析原图', status: 'completed' }, { content: '生成新图', status: 'in_progress' }] } },
          { id: 'tc2', name: 'generate_image_draw', args: { image_name: 'LOGO优化', query: 'clean brand logo' } },
          { id: 'tc3', name: 'fill_draft', args: { draft: { schemaVersion: '0.5.0', primaryId: 'smartGenerate', params: { prompt: 'wabi-sabi lobby' } } } },
        ],
      }),
    },
    {
      id: 'tool-todo',
      parentObservationId: 'r',
      traceId: 't-draw-1',
      type: 'TOOL',
      name: 'write_todos',
      startTime: '2026-12-04T02:00:03Z',
      latency: 0.1,
      output: JSON.stringify({ update: { todos: [{ content: '分析原图', status: 'completed' }, { content: '生成新图', status: 'in_progress' }] } }),
    },
    {
      id: 'tool-draw',
      parentObservationId: 'r',
      traceId: 't-draw-1',
      type: 'TOOL',
      name: 'generate_image_draw',
      startTime: '2026-12-04T02:00:04Z',
      latency: 5,
      output: JSON.stringify({
        content: JSON.stringify({
          success: true,
          path_b_urls: [{ name: 'logo_1.png', url: 'https://cdn.example.com/logo_1.png', image_id: 101 }],
        }),
      }),
    },
    {
      id: 'tool-draft',
      parentObservationId: 'r',
      traceId: 't-draw-1',
      type: 'TOOL',
      name: 'fill_draft',
      startTime: '2026-12-04T02:00:09Z',
      latency: 0.2,
      output: JSON.stringify({
        content: JSON.stringify({
          kind: 'draw_param_draft',
          draftId: 'd-1',
          draft: { schemaVersion: '0.5.0', primaryId: 'smartGenerate', params: { prompt: 'wabi-sabi lobby', ratio: '16:9' } },
        }),
      }),
    },
  ];

  const conv = parseTraceToConversation(observations);
  const [todoTool, drawTool, draftTool] = conv.steps[0].tools;
  assert.equal(todoTool.semanticKind, 'todos');
  assert.equal(todoTool.structuredView.items.length, 2);
  assert.equal(drawTool.semanticKind, 'image_gen');
  assert.equal(drawTool.media.length, 1);
  assert.equal(drawTool.media[0].url, 'https://cdn.example.com/logo_1.png');
  assert.equal(draftTool.semanticKind, 'draw_draft');
  assert.equal(draftTool.structuredView.primaryId, 'smartGenerate');
  assert.equal(draftTool.structuredView.params.ratio, '16:9');
  // Opening ref URL + generated image => default compare picks orig (0) vs gen (1)
  assert.equal(conv.allMedia.length, 2);
  assert.deepEqual(pickDefaultComparePair(conv.allMedia), { leftIdx: 0, rightIdx: 1 });
});

test('Pricing: root tags provider disambiguation & native CNY eval currency protection', () => {
  const pricing = normalizePricingConfig({
    currency: 'CNY',
    usdToCny: 6.71,
    points: { label: '知点', unitPriceCny: 0.027, defaultMultiplier: 2.0 },
    models: [
      { provider: 'private', model: 'gpt-multi', inputPer1k: 0.01, outputPer1k: 0.05, profitMultiplier: 2.0 },
      { provider: 'channel_b', model: 'gpt-multi', inputPer1k: 0.02, outputPer1k: 0.10, profitMultiplier: 2.0 },
    ],
  });

  const conv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 't-tag-1',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      tags: ['agent_v2', 'model:channel_b/gpt-multi', 'thinking:high'],
      startTime: '2026-12-04T03:00:00Z',
      latency: 2,
      input: JSON.stringify({ messages: [{ content: 'hi' }] }),
    },
    {
      id: 'g1',
      parentObservationId: 'r',
      traceId: 't-tag-1',
      type: 'GENERATION',
      name: 'ReasoningChatOpenAI',
      providedModelName: 'gpt-multi',
      startTime: '2026-12-04T03:00:01Z',
      latency: 1.5,
      usageDetails: { input: 1000, output: 1000, total: 2000 },
      input: JSON.stringify([{ role: 'user', content: 'hi' }]),
      output: JSON.stringify({ role: 'assistant', content: 'ok' }),
    },
  ]);

  assert.equal(conv.traceMeta.providerHint, 'channel_b');
  assert.equal(conv.traceMeta.thinkingTag, 'high');
  assert.equal(conv.steps[0].generation.provider, 'channel_b');

  const agg = calculateConversationsCost([conv], pricing);
  // Must match channel_b (0.02 + 0.10 = 0.12 CNY), NOT private (0.06 CNY)
  assert.ok(Math.abs(agg.totalCostCny - 0.12) < 1e-9);

  // Native CNY eval trace (metadata.currency='CNY'): must NOT multiply by 6.71!
  const evalCost = calculateGenerationCost(
    {
      model: 'unlisted-eval-model',
      usage: { input: 1000, output: 500, total: 1500 },
      langfuseCost: 0.671,
      langfuseCostCurrency: 'CNY',
    },
    pricing,
  );
  assert.equal(evalCost.source, 'langfuse');
  assert.ok(Math.abs(evalCost.costCny - 0.671) < 1e-9);
  assert.ok(Math.abs(evalCost.costUsd - 0.1) < 1e-6);
});

test('Project hints normalize cleanly and apply custom workspacePrefixes + extraNoisePatterns', () => {
  const cfg = normalizeConfig({
    version: 1,
    environments: [
      {
        id: 'dev',
        name: 'Dev',
        baseUrl: 'http://localhost:3000',
        projects: [
          {
            id: 'p1',
            name: 'custom-proj',
            publicKey: 'pk-test',
            secretKey: 'sk-test',
            hints: {
              workspacePrefixes: ['D:/custom/*/work/'],
              extraNoisePatterns: ['^CustomWrapper$'],
            },
          },
        ],
      },
    ],
  });
  assert.deepEqual(cfg.environments[0].projects[0].hints.workspacePrefixes, ['D:/custom/*/work/']);
  assert.equal(
    shortenWorkspacePath('D:\\custom\\tenant1\\work\\out\\a.png', cfg.environments[0].projects[0].hints.workspacePrefixes),
    'out/a.png',
  );
  const conv = parseTraceToConversation(
    [
      { id: 'r', traceId: 't-h', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-04T00:00:00Z', input: 'hi' },
      { id: 'n1', parentObservationId: 'r', traceId: 't-h', type: 'SPAN', name: 'CustomWrapper', startTime: '2026-12-04T00:00:01Z' },
    ],
    { hints: cfg.environments[0].projects[0].hints },
  );
  assert.equal(conv.rawTree.children[0].isNoise, true);
});

test('Running/incomplete trace without root span reconstructs orphan forest & general-purpose subagents', () => {
  const obs = [
    // All top-level nodes point to missing root `missing-root-1` (e.g. trace still running!)
    { id: 'n0', parentObservationId: 'missing-root-1', traceId: 't-run-1', type: 'SPAN', name: '__start__', startTime: '2026-12-04T04:00:00Z' },
    { id: 'mr1', parentObservationId: 'missing-root-1', traceId: 't-run-1', sessionId: 'sess-run-1', type: 'SPAN', name: 'model_request', startTime: '2026-12-04T04:00:01Z', latency: 2 },
    {
      id: 'g1',
      parentObservationId: 'mr1',
      traceId: 't-run-1',
      type: 'GENERATION',
      name: 'ChatOpenAI',
      providedModelName: 'gpt-demo',
      startTime: '2026-12-04T04:00:01.1Z',
      latency: 1.9,
      usageDetails: { input: 1000, output: 100, total: 1100 },
      input: JSON.stringify([{ role: 'user', content: '打开blender，按图片建模\n\n<mcp>\n{"name":"blender"}\n</mcp>' }]),
      output: JSON.stringify({ role: 'assistant', content: '', tool_calls: [{ id: 'tc-sub', name: 'task', args: { subname: '建模专家', sublabel: '测量尺寸' } }] }),
    },
    { id: 'tw1', parentObservationId: 'missing-root-1', traceId: 't-run-1', type: 'SPAN', name: 'tools', startTime: '2026-12-04T04:00:03Z', latency: 8 },
    { id: 'task1', parentObservationId: 'tw1', traceId: 't-run-1', type: 'TOOL', name: 'task', startTime: '2026-12-04T04:00:03.1Z', latency: 7.8, output: 'done' },
    // Nested DeepAgents subagent named `general-purpose` (not matching /LangGraph|agent/)
    { id: 'subroot', parentObservationId: 'task1', traceId: 't-run-1', type: 'SPAN', name: 'general-purpose', startTime: '2026-12-04T04:00:03.2Z', latency: 7.5 },
    { id: 'submr', parentObservationId: 'subroot', traceId: 't-run-1', type: 'SPAN', name: 'model_request', startTime: '2026-12-04T04:00:04Z', latency: 3 },
    {
      id: 'subg1',
      parentObservationId: 'submr',
      traceId: 't-run-1',
      type: 'GENERATION',
      name: 'ChatAnthropic',
      providedModelName: 'deepseek-flash',
      startTime: '2026-12-04T04:00:04.1Z',
      latency: 2.8,
      usageDetails: { input: 500, output: 80, total: 580 },
      input: JSON.stringify([{ role: 'user', content: '测量尺寸' }]),
      output: JSON.stringify({ role: 'assistant', content: '尺寸测量完成' }),
    },
  ];
  const conv = parseTraceToConversation(obs);
  assert.equal(conv.isSyntheticRoot, true);
  assert.equal(conv.orphanCount, 3);
  assert.equal(conv.opening.displayText, '打开blender，按图片建模');
  assert.equal(conv.opening.contextBlocks[0].kind, 'mcp_context');
  assert.equal(conv.steps.length, 1);
  assert.equal(conv.steps[0].tools.length, 1);
  assert.equal(conv.steps[0].tools[0].subagentConversation.steps.length, 1);
  assert.equal(conv.steps[0].tools[0].subagentConversation.steps[0].generation.text, '尺寸测量完成');

  // Standalone single-LLM trace whose root observation IS a GENERATION itself
  const soloConv = parseTraceToConversation([
    {
      id: 'solo-g',
      traceId: 't-solo-1',
      isRootObservation: true,
      type: 'GENERATION',
      name: 'ChatOpenAI',
      providedModelName: 'gpt-demo',
      startTime: '2026-12-04T05:00:00Z',
      latency: 1.2,
      usageDetails: { input: 200, output: 40, total: 240 },
      input: JSON.stringify([{ role: 'user', content: '起个标题' }]),
      output: JSON.stringify({ role: 'assistant', content: '现代客厅方案' }),
    },
  ]);
  assert.equal(soloConv.steps.length, 1);
  assert.equal(soloConv.steps[0].generation.text, '现代客厅方案');
});

test('LangGraph Command unwrapping, Desktop generate_image urls, read_image image_url, ai_search_v2 & attachment-only opening', () => {
  // Attachment-only opening must NOT fall back to raw XML
  const attachOnly = parseOpeningMessage({
    messages: [{ role: 'user', content: '<files>\n{"path":"/tmp/a.png","mime":"image/png"}\n</files>\n\n<date>\n当前日期：2026-12-04\n</date>' }],
  });
  assert.equal(attachOnly.displayText, '（仅发送附件 / 场景指令）');
  assert.equal(attachOnly.attachedFiles.length, 1);
  assert.equal(attachOnly.dateText, '2026-12-04');

  const conv = parseTraceToConversation([
    { id: 'r', traceId: 't-cmd-1', isRootObservation: true, type: 'SPAN', name: 'LangGraph', startTime: '2026-12-04T06:00:00Z', input: 'test' },
    {
      id: 't-search',
      parentObservationId: 'r',
      traceId: 't-cmd-1',
      type: 'TOOL',
      name: 'tool_search',
      startTime: '2026-12-04T06:00:01Z',
      output: JSON.stringify({
        lg_name: 'Command',
        update: {
          promoted: { names: ['sketchup__eval_ruby', 'sketchup__export_scene'] },
          messages: [{ lc: 1, type: 'constructor', id: ['langchain_core', 'messages', 'ToolMessage'], kwargs: { status: 'success', content: '已加载 2 个工具' } }],
        },
      }),
    },
    {
      id: 't-gen',
      parentObservationId: 'r',
      traceId: 't-cmd-1',
      type: 'TOOL',
      name: 'generate_image',
      startTime: '2026-12-04T06:00:02Z',
      output: JSON.stringify({
        lc: 1,
        type: 'constructor',
        id: ['langchain_core', 'messages', 'ToolMessage'],
        kwargs: {
          status: 'success',
          content: JSON.stringify({ type: 'text', text: JSON.stringify({ summary: '已生成 1 张', urls: ['https://cdn.example.com/desk_gen.png'] }) }),
        },
      }),
    },
    {
      id: 't-read-img',
      parentObservationId: 'r',
      traceId: 't-cmd-1',
      type: 'TOOL',
      name: 'read_image',
      startTime: '2026-12-04T06:00:03Z',
      output: JSON.stringify({
        content: [
          { type: 'text', text: '图片 URL：https://cdn.example.com/read_img.png' },
          { type: 'image_url', image_url: { url: 'https://cdn.example.com/read_img.png' } },
        ],
      }),
    },
    {
      id: 't-ais',
      parentObservationId: 'r',
      traceId: 't-cmd-1',
      type: 'TOOL',
      name: 'ai_search_v2',
      startTime: '2026-12-04T06:00:04Z',
      output: JSON.stringify({
        type: 'text',
        text: JSON.stringify({ total: 2, items: [{ title: '案例1', imageUrl: 'https://cdn.example.com/ref1.jpg' }] }),
      }),
    },
  ]);

  const [ts, tg, tr, ta] = conv.steps[0].tools;
  assert.equal(ts.outputText, '已加载 2 个工具');
  assert.ok(ts.summary.includes('sketchup__eval_ruby'));
  assert.equal(tg.media.length, 1);
  assert.equal(tg.media[0].url, 'https://cdn.example.com/desk_gen.png');
  assert.equal(tr.semanticKind, 'file_read');
  assert.equal(tr.media.length, 1);
  assert.equal(tr.media[0].url, 'https://cdn.example.com/read_img.png');
  assert.equal(ta.semanticKind, 'search');
  assert.equal(ta.media.length, 1);
  assert.equal(ta.media[0].tagKind, 'search');
});

test('Opening input images cross-link to read_file media (uploadedImages + <files> Windows paths, no duplicates)', () => {
  // 1. design_image style: root input only passes local path, Step 1 read_file captures langfuseMedia
  const conv = parseTraceToConversation([
    {
      id: 'r1',
      traceId: 't-open-img-1',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-04T06:00:00Z',
      input: JSON.stringify({
        messages: [
          {
            role: 'user',
            content:
              '用户需求：生成一张夜景。\n本轮输入图片：\n- 图1（sample_building.jpeg）：`"/home/user/workspace/uploads/sample_building.jpeg"`\n<scene tool="智能生图">\nentry: image\ndrawMode: pro\n</scene>',
          },
        ],
      }),
    },
    {
      id: 'g1',
      parentObservationId: 'r1',
      traceId: 't-open-img-1',
      type: 'GENERATION',
      name: 'ReasoningChatOpenAI',
      model: 'google/gemini-4-neon',
      startTime: '2026-12-04T06:00:01Z',
      output: JSON.stringify({
        tool_calls: [{ id: 'tc1', name: 'read_file', args: { file_path: '/home/user/workspace/uploads/sample_building.jpeg' } }],
      }),
    },
    {
      id: 't1',
      parentObservationId: 'r1',
      traceId: 't-open-img-1',
      type: 'TOOL',
      name: 'read_file',
      startTime: '2026-12-04T06:00:02Z',
      metadata: { tool_call_id: 'tc1' },
      input: JSON.stringify({ file_path: '/home/user/workspace/uploads/sample_building.jpeg' }),
      output: JSON.stringify({
        content: [
          { type: 'image_url', image_url: { url: '@@@langfuseMedia:type=image/jpeg|id=media-input-123|source=base64_data_uri@@@' } },
        ],
      }),
    },
    {
      id: 't2',
      parentObservationId: 'r1',
      traceId: 't-open-img-1',
      type: 'TOOL',
      name: 'generate_image',
      startTime: '2026-12-04T06:00:10Z',
      output: JSON.stringify({
        artifact: {
          category: 'gen',
          images: [{ url: 'https://cdn.example.com/out_night.png', path: 'work/t1/out_night.png' }],
        },
      }),
    },
  ]);

  assert.equal(conv.opening.uploadedImages.length, 1);
  assert.equal(conv.opening.uploadedImages[0].mediaId, 'media-input-123');
  assert.equal(conv.opening.media.length, 1);
  assert.equal(conv.opening.media[0].mediaId, 'media-input-123');
  assert.equal(conv.opening.media[0].tag, '输入原图');
  assert.equal(conv.opening.media[0].tagKind, 'input');
  // No duplicate entry in allMedia; input image promoted to index 0 with 输入原图 tag
  assert.equal(conv.allMedia.length, 2);
  assert.equal(conv.allMedia[0].mediaId, 'media-input-123');
  assert.equal(conv.allMedia[0].tag, '输入原图');
  const pair = pickDefaultComparePair(conv.allMedia);
  assert.equal(pair.leftIdx, 0);
  assert.equal(pair.rightIdx, 1);

  // 2. Desktop <files> Windows backslash path matched against read_file forward-slash path
  const deskConv = parseTraceToConversation([
    {
      id: 'dr1',
      traceId: 't-open-img-2',
      isRootObservation: true,
      type: 'SPAN',
      name: 'LangGraph',
      startTime: '2026-12-04T06:00:00Z',
      input: JSON.stringify({
        messages: [
          {
            role: 'user',
            content: '按图建模\n<files>\n{"path":"C:\\\\Users\\\\demo\\\\uploads\\\\ref_room.png","mime":"image/png"}\n</files>',
          },
        ],
      }),
    },
    {
      id: 'dt1',
      parentObservationId: 'dr1',
      traceId: 't-open-img-2',
      type: 'TOOL',
      name: 'read_file',
      startTime: '2026-12-04T06:00:01Z',
      input: JSON.stringify({ file_path: 'C:/Users/demo/uploads/ref_room.png' }),
      output: JSON.stringify({
        content: '@@@langfuseMedia:type=image/png|id=media-desk-456|source=base64_data_uri@@@',
      }),
    },
  ]);

  assert.equal(deskConv.opening.attachedFiles.length, 1);
  assert.equal(deskConv.opening.attachedFiles[0].mediaId, 'media-desk-456');
  assert.equal(deskConv.opening.media.length, 1);
  assert.equal(deskConv.opening.media[0].mediaId, 'media-desk-456');
});

test('Recursive Python literal parser, ask_user resume {question,selected,text}, and Anthropic image.source.url in get_file_content', () => {
  const pyParsed = parsePythonDictFallback(
    "{'questions': [{'question': '风格方向？', 'options': ['现代简约', '法式复古'], 'multi': False}], 'file_paths': ['https://cdn.example.com/chart_1.jpg'], 'limit': None}",
  );
  assert.ok(Array.isArray(pyParsed.questions));
  assert.equal(pyParsed.questions[0].question, '风格方向？');
  assert.deepEqual(pyParsed.questions[0].options, ['现代简约', '法式复古']);
  assert.equal(pyParsed.questions[0].multi, false);
  assert.deepEqual(pyParsed.file_paths, ['https://cdn.example.com/chart_1.jpg']);
  assert.equal(pyParsed.limit, null);

  // Resume with {question, selected, text} must NOT leak raw JSON
  const resOpen = parseOpeningMessage({
    graph: null,
    update: null,
    resume: [
      { question: '桌子用途？', selected: ['餐桌 1.6m'], text: null },
      { question: '材质偏好？', selected: ['原木色'], text: '预算控制' },
    ],
  });
  assert.equal(resOpen.role, 'resume');
  assert.equal(resOpen.displayText, '桌子用途？：餐桌 1.6m\n材质偏好？：原木色；预算控制');
  assert.ok(!resOpen.displayText.includes('{"question"'));

  // get_file_content returning Anthropic image block `{type:'image', source:{type:'url', url}}`
  const conv = parseTraceToConversation([
    { id: 'r', traceId: 't-anth-1', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-04T07:00:00Z', input: '查规范图' },
    {
      id: 't-ask',
      parentObservationId: 'r',
      traceId: 't-anth-1',
      type: 'TOOL',
      name: 'ask_user',
      startTime: '2026-12-04T07:00:01Z',
      input: "{'questions': [{'question': '风格方向？', 'options': ['现代', '极简']}]}",
      output: JSON.stringify({ content: '用户已回答' }),
    },
    {
      id: 't-gfc',
      parentObservationId: 'r',
      traceId: 't-anth-1',
      type: 'TOOL',
      name: 'get_file_content',
      startTime: '2026-12-04T07:00:02Z',
      input: "{'file_paths': ['https://cdn.example.com/std_table_p30.jpg', 'https://cdn.example.com/std_table_p31.jpg']}",
      output: JSON.stringify({
        content: [
          { type: 'image', source: { type: 'url', url: 'https://cdn.example.com/std_table_p30.jpg' } },
          { type: 'image', source: { type: 'url', url: 'https://cdn.example.com/std_table_p31.jpg' } },
        ],
      }),
    },
  ]);

  const [tAsk, tGfc] = conv.steps[0].tools;
  assert.equal(tAsk.structuredView?.kind, 'ask_user');
  assert.equal(tAsk.structuredView.questions.length, 1);
  assert.equal(tGfc.semanticKind, 'file_read');
  assert.ok(tGfc.summary.includes('std_table_p30.jpg'));
  assert.equal(tGfc.media.length, 2);
  assert.equal(tGfc.badge.text, '👁 视觉加载 (2图)');
});

test('Soft tool JSON failures, trace-level root/wrapper errors with 0 steps, and CAD/Desktop MCP plugins', () => {
  // 1. Root ERROR with 0 generations/tools must expose traceError and errorCount = 1
  const aborted = parseTraceToConversation([
    {
      id: 'ab-root',
      traceId: 't-ab-1',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      level: 'ERROR',
      statusMessage: 'user_stopped: 用户停止',
      startTime: '2026-12-04T07:00:00Z',
      latency: 12.1,
      input: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    },
    {
      id: 'ab-m',
      parentObservationId: 'ab-root',
      traceId: 't-ab-1',
      type: 'CHAIN',
      name: 'model',
      level: 'ERROR',
      statusMessage: 'user_stopped: 用户停止',
      startTime: '2026-12-04T07:00:01Z',
    },
  ]);
  assert.equal(aborted.steps.length, 0);
  assert.ok(aborted.traceError);
  assert.equal(aborted.traceError.statusMessage, 'user_stopped: 用户停止');
  // ab-root and ab-m are two distinct ERROR observations (R8 #9 counts every unique error obsId)
  assert.equal(aborted.metrics.errorCount, 2);
  const singleRootErr = parseTraceToConversation([
    {
      id: 'ab-only-root',
      traceId: 't-ab-only',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      level: 'ERROR',
      statusMessage: 'user_stopped: 用户停止',
      startTime: '2026-12-04T07:00:00Z',
    },
  ]);
  assert.equal(singleRootErr.metrics.errorCount, 1);

  // 2. Soft JSON business errors + CAD / Computer-Use / SketchUp MCP enrichment
  const conv = parseTraceToConversation([
    { id: 'r2', traceId: 't-soft-1', isRootObservation: true, type: 'SPAN', name: 'LangGraph', startTime: '2026-12-04T07:00:00Z', input: 'test' },
    {
      id: 't-gen-fail',
      parentObservationId: 'r2',
      traceId: 't-soft-1',
      type: 'TOOL',
      name: 'generate_image',
      startTime: '2026-12-04T07:00:01Z',
      input: JSON.stringify({ image_name: '夜景图' }),
      output: JSON.stringify({
        status: 'success',
        content: JSON.stringify({
          success: false,
          count: 0,
          images: [],
          reason: "接口异常：{'error': {'errorMsg': '描述中包含敏感词'}}",
        }),
      }),
    },
    {
      id: 't-task-fail',
      parentObservationId: 'r2',
      traceId: 't-soft-1',
      type: 'TOOL',
      name: 'get_image_by_taskid',
      startTime: '2026-12-04T07:00:02Z',
      input: JSON.stringify({ task_id: '8334899' }),
      output: JSON.stringify({
        status: 'success',
        content: JSON.stringify({
          kind: 'draw_generation_result',
          task_id: '8334899',
          status: 'query_error',
          error_kind: 'generation_failed',
          error: '绘图端已返回任务失败',
          actual_params: { params: { baseImageUrl: 'https://cdn.example.com/base_plan.png' } },
          result: [],
        }),
      }),
    },
    {
      id: 't-cad',
      parentObservationId: 'r2',
      traceId: 't-soft-1',
      type: 'TOOL',
      name: 'demo-cad__cad_edit_entities',
      startTime: '2026-12-04T07:00:03Z',
      input: JSON.stringify({}),
      output: JSON.stringify({ content: 'ok' }),
    },
    {
      id: 't-su',
      parentObservationId: 'r2',
      traceId: 't-soft-1',
      type: 'TOOL',
      name: 'sketchup__eval_ruby',
      startTime: '2026-12-04T07:00:04Z',
      input: JSON.stringify({ code: 'Sketchup.active_model.entities.count' }),
      output: JSON.stringify({ content: '42' }),
    },
  ]);

  const [tGen, tTask, tCad, tSu] = conv.steps[0].tools;
  assert.equal(tGen.status, 'error');
  assert.equal(tGen.errorReason, '描述中包含敏感词');
  assert.equal(tGen.badge.text, '❌ 生图失败');
  assert.equal(tTask.status, 'error');
  assert.equal(tTask.badge.text, '❌ 生图任务失败');
  assert.equal(tTask.media.length, 1);
  assert.equal(tTask.media[0].tag, '底图参考');
  assert.equal(tCad.mcpServer, 'CAD');
  assert.equal(tCad.summary, '编辑 CAD 图元');
  assert.equal(tSu.codePreview?.lang, 'ruby');
  assert.equal(tSu.codePreview?.label, 'Ruby 脚本');
  assert.equal(conv.metrics.errorCount, 2);
});

test('Parallel Desktop read_file calls with null metadata.tool_call_id preserve exact own file_path & link all 5 opening images without duplicates', () => {
  const files = [
    { path: 'C:\\Users\\demo\\uploads\\img1.jpg', name: 'img1.jpg', mid: 'mid-1' },
    { path: 'C:\\Users\\demo\\Desktop\\img2.png', name: 'img2.png', mid: 'mid-2' },
    { path: 'C:\\Users\\demo\\Desktop\\img3.png', name: 'img3.png', mid: 'mid-3' },
    { path: 'C:\\Users\\demo\\Desktop\\img4.png', name: 'img4.png', mid: 'mid-4' },
    { path: 'D:\\temp\\img5.png', name: 'img5.png', mid: 'mid-5' },
  ];
  const filesBlock = files.map((f) => JSON.stringify({ path: f.path, type: 'image', name: f.name })).join('\n');
  // Simulate out-of-order parallel tool completion (order: 2, 4, 1, 5, 3) with NO metadata.tool_call_id
  const completionOrder = [1, 3, 0, 4, 2];
  const obs = [
    {
      id: 'root',
      traceId: 't-par-5',
      isRootObservation: true,
      type: 'SPAN',
      name: 'LangGraph',
      startTime: '2026-12-04T08:00:00Z',
      input: JSON.stringify({
        messages: [{ role: 'user', content: `参考5张图\n\n<files>\n${filesBlock}\n</files>` }],
      }),
    },
    {
      id: 'g1',
      parentObservationId: 'root',
      traceId: 't-par-5',
      type: 'GENERATION',
      name: 'ChatOpenAI',
      model: 'gpt-6.2-astra',
      startTime: '2026-12-04T08:00:01Z',
      output: JSON.stringify({
        tool_calls: files.map((f, idx) => ({ id: `call_${idx + 1}`, name: 'read_file', args: { file_path: f.path } })),
      }),
    },
  ];
  completionOrder.forEach((fi, seq) => {
    const f = files[fi];
    obs.push({
      id: `tools-wrap-${seq}`,
      parentObservationId: 'root',
      traceId: 't-par-5',
      type: 'SPAN',
      name: 'tools',
      startTime: `2026-12-04T08:00:0${seq + 2}Z`,
      // Parent SPAN:tools echoes the same mediaId token (must deduplicate cleanly without duplicating into allMedia)
      output: JSON.stringify({ content: `@@@langfuseMedia:type=image/png|id=${f.mid}|source=base64_data_uri@@@` }),
    });
    obs.push({
      id: `rf-${seq}`,
      parentObservationId: `tools-wrap-${seq}`,
      traceId: 't-par-5',
      type: 'TOOL',
      name: 'read_file',
      metadata: {}, // null metadata.tool_call_id just like LangChain.js!
      startTime: `2026-12-04T08:00:0${seq + 2}Z`,
      input: JSON.stringify({ file_path: f.path }),
      output: JSON.stringify({
        lc: 1,
        type: 'constructor',
        id: ['langchain_core', 'messages', 'ToolMessage'],
        kwargs: {
          status: 'success',
          content: [{ type: 'image', mimeType: 'image/png', data: `@@@langfuseMedia:type=image/png|id=${f.mid}|source=base64_data_uri@@@` }],
        },
      }),
    });
  });

  const conv = parseTraceToConversation(obs);
  assert.equal(conv.opening.attachedFiles.length, 5);
  assert.equal(conv.opening.media.length, 5);
  // Every single attachedFile must map to its EXACT own mediaId (not mismatched!)
  for (let i = 0; i < 5; i++) {
    assert.equal(conv.opening.attachedFiles[i].mediaId, files[i].mid);
    assert.equal(conv.opening.media[i].mediaId, files[i].mid);
  }
  // No duplicate resized copies from parent SPAN:tools!
  assert.equal(conv.allMedia.length, 5);
  for (const t of conv.steps[0].tools) {
    assert.equal(t.media.length, 1);
  }
});

test('resolveMediaBatch retries transient network/5xx failures automatically and skips retries on 404/401', async () => {
  const attempts = new Map();
  const fakeFetch = async (url) => {
    const id = decodeURIComponent(url.split('/').pop());
    const n = (attempts.get(id) || 0) + 1;
    attempts.set(id, n);
    if (id === 'flaky-net' && n < 2) {
      throw new TypeError('Failed to fetch');
    }
    if (id === 'flaky-502' && n < 3) {
      return { ok: false, status: 502, text: async () => 'Bad Gateway' };
    }
    if (id === 'missing-404') {
      return { ok: false, status: 404, text: async () => JSON.stringify({ message: 'Not found' }) };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ url: `https://cdn.example.com/${id}.png`, contentType: 'image/png' }),
    };
  };

  const res = await resolveMediaBatch({
    baseUrl: 'http://langfuse.example.com',
    publicKey: 'pk-test',
    secretKey: 'sk-test',
    mediaIds: ['flaky-net', 'flaky-502', 'missing-404'],
    maxRetries: 2,
    retryDelaysMs: [1, 1],
    fetchImpl: fakeFetch,
  });

  assert.equal(res['flaky-net'].url, 'https://cdn.example.com/flaky-net.png');
  assert.equal(res['flaky-net'].error, null);
  assert.equal(attempts.get('flaky-net'), 2);

  assert.equal(res['flaky-502'].url, 'https://cdn.example.com/flaky-502.png');
  assert.equal(res['flaky-502'].error, null);
  assert.equal(attempts.get('flaky-502'), 3);

  assert.equal(res['missing-404'].url, '');
  assert.match(res['missing-404'].error, /404/);
  assert.equal(attempts.get('missing-404'), 1); // Did NOT retry permanent 404!
});

test('mediaMeta: generic config normalization, host/tag filtering, exact URL workflow match & cross-env mismatch protection', async () => {
  const cfg = normalizeMediaMetaConfig({
    enabled: true,
    baseUrl: 'https://inspector.example.com/api/',
    urlHosts: ['cdn.example.com'],
    excludePathPatterns: ['/uploads/', '/look_'],
    tagKinds: ['gen', 'deliver'],
    stripQueryParams: true,
    strictUrlMatch: true,
    concurrency: 2,
    primaryEndpoint: '/inspect?url={url}&task_id={taskId}',
    taskEndpoint: '/tasks/{taskId}',
    metaEndpoint: '/meta?url={url}',
    fields: {
      workflowName: ['workflow_name'],
      sceneName: ['generation_info.input_info_json.scene_label'],
      checkpoint: ['checkpoint'],
      taskId: ['generation_info.input_info_json.task_id'],
      taskItems: ['generation_info.task_info', 'items'],
      taskItemUrl: ['image_url', 'url'],
      taskItemWorkflow: ['workflow_name'],
    },
  });

  // Eligibility checks
  assert.equal(isEligibleForMediaMeta({ url: 'https://cdn.example.com/a.png?v=123', tagKind: 'gen' }, cfg), true);
  assert.equal(isEligibleForMediaMeta({ url: 'https://cdn.example.com/a.png', tagKind: 'input' }, cfg), false);
  assert.equal(isEligibleForMediaMeta({ url: 'https://cdn.example.com/uploads/u1.png', tagKind: 'gen' }, cfg), false);
  assert.equal(isEligibleForMediaMeta({ url: 'https://other.example.com/a.png', tagKind: 'gen' }, cfg), false);

  const calledUrls = [];
  const fakeFetch = async (url) => {
    calledUrls.push(url);
    const u = new URL(url);
    if (u.pathname === '/api/inspect') {
      const target = u.searchParams.get('url');
      if (target === 'https://cdn.example.com/prod-1.png') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            generation_info: {
              input_info_json: { task_id: 9001, scene_label: 'style-agent' },
              task_info: [],
            },
          }),
        };
      }
      if (target === 'https://cdn.example.com/test-2.png') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            generation_info: {
              input_info_json: { task_id: 1002, scene_label: 'enhance-mode' },
              task_info: [],
            },
          }),
        };
      }
    }
    if (u.pathname === '/api/tasks/9001') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            { image_url: 'https://cdn.example.com/prod-other.png', workflow_name: 'other-wf.api.json' },
            { image_url: 'https://cdn.example.com/prod-1.png', workflow_name: 'render-v3-prod.api.json' },
          ],
        }),
      };
    }
    if (u.pathname === '/api/tasks/1002') {
      // Simulated cross-env collision: task 1002 in prod belongs to a totally different image URL!
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            { image_url: 'https://cdn.example.com/unrelated-old-prod.png', workflow_name: 'WRONG-upscale-v1.api.json' },
          ],
        }),
      };
    }
    if (u.pathname === '/api/meta') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ checkpoint: 'flux-kontext-fp8', has_workflow: true }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const results = await resolveMediaMetaBatch({
    items: [
      { url: 'https://cdn.example.com/prod-1.png?v=999', tagKind: 'gen' },
      { url: 'https://cdn.example.com/test-2.png', tagKind: 'gen' },
      { url: 'https://cdn.example.com/ignored-input.png', tagKind: 'input' },
    ],
    config: cfg,
    fetchImpl: fakeFetch,
  });

  // PROD image matched exact URL -> shows exact workflow_name (without .api.json suffix in short label)
  const r1 = results['https://cdn.example.com/prod-1.png'];
  assert.equal(r1.workflowName, 'render-v3-prod.api.json');
  assert.equal(r1.displayKind, 'workflow');
  assert.equal(r1.displayShort, 'render-v3-prod');
  assert.equal(r1.urlMismatch, false);

  // TEST image collided with prod taskId -> MUST reject WRONG-upscale-v1 and fall back to scene + checkpoint!
  const r2 = results['https://cdn.example.com/test-2.png'];
  assert.equal(r2.workflowName, null);
  assert.equal(r2.urlMismatch, true);
  assert.equal(r2.sceneName, 'enhance-mode');
  assert.equal(r2.checkpoint, 'flux-kontext-fp8');
  assert.equal(r2.displayKind, 'scene');
  assert.equal(r2.displayShort, 'enhance-mode · flux-kontext-fp8');

  // Input image skipped completely
  assert.equal(results['https://cdn.example.com/ignored-input.png'], undefined);

  // Disabled config performs zero network calls
  const disabledCalls = [];
  const disabledRes = await resolveMediaMetaBatch({
    items: [{ url: 'https://cdn.example.com/prod-1.png', tagKind: 'gen' }],
    config: { ...cfg, enabled: false },
    fetchImpl: async (u) => { disabledCalls.push(u); return { ok: true, json: async () => ({}) }; },
  });
  assert.deepEqual(disabledRes, {});
  assert.equal(disabledCalls.length, 0);

  // normalizeConfig preserves mediaMeta cleanly
  const normalizedRoot = normalizeConfig({
    version: 1,
    mediaMeta: cfg,
    environments: [{ id: 'e1', name: 'E1', baseUrl: 'http://lf.example.com', projects: [] }],
  });
  assert.equal(normalizedRoot.mediaMeta?.enabled, true);
  assert.equal(normalizedRoot.mediaMeta?.baseUrl, 'https://inspector.example.com/api');
});

test('parseLangfuseUrl supports Session trace peek, classic traces peek, and v4 observations peek', () => {
  // Langfuse v4 Session detail + trace peek (?peek=<traceId>, no traceId= param)
  const sPeek = parseLangfuseUrl(
    'http://lf.example.com/project/proj_1/sessions/sess_abc?viewId=__langfuse_with_io__&peek=trace_peek_123&timestamp=2026-12-04T09%3A32%3A52Z',
  );
  assert.equal(sPeek.projectId, 'proj_1');
  assert.equal(sPeek.section, 'sessions');
  assert.equal(sPeek.sessionId, 'sess_abc');
  assert.equal(sPeek.traceId, 'trace_peek_123');
  assert.equal(sPeek.observationId, null);

  // Classic Traces table peek (?peek=<traceId> without traceId= param)
  const cPeek = parseLangfuseUrl(
    'http://lf.example.com/project/proj_1/traces?peek=trace_classic_456&timestamp=2026-12-04T09%3A00%3A00Z',
  );
  assert.equal(cPeek.traceId, 'trace_classic_456');
  assert.equal(cPeek.observationId, null);

  // Langfuse v4 Events/Observations table peek (?peek=obs&observation=obs&traceId=trace)
  const oPeek = parseLangfuseUrl(
    'http://lf.example.com/project/proj_1/observations?peek=obs_1&observation=obs_1&traceId=trace_v4_789',
  );
  assert.equal(oPeek.section, 'observations');
  assert.equal(oPeek.traceId, 'trace_v4_789');
  assert.equal(oPeek.observationId, 'obs_1');
});

test('probeTraceExists returns true only when observations exist for traceId', async () => {
  const seenUrls = [];
  const fakeFetch = async (url) => {
    seenUrls.push(String(url));
    const hasHit = String(url).includes('traceId=t-found');
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: hasHit ? [{ id: 'obs-1', traceId: 't-found' }] : [] }),
    };
  };
  assert.equal(
    await probeTraceExists({ baseUrl: 'http://lf.example.com', publicKey: 'pk', secretKey: 'sk', traceId: 't-found', fetchImpl: fakeFetch }),
    true,
  );
  assert.equal(
    await probeTraceExists({ baseUrl: 'http://lf.example.com', publicKey: 'pk', secretKey: 'sk', traceId: 't-miss', fetchImpl: fakeFetch }),
    false,
  );
  assert.ok(seenUrls[0].includes('limit=1') && seenUrls[0].includes('fields=core'));
});

test('checkGithubUpdate picks newer manifest version over older GitHub Release tag', async () => {
  const fakeFetch = async (url) => {
    const s = String(url);
    if (s.includes('manifest.json')) {
      return { ok: true, json: async () => ({ version: '1.9.4' }) };
    }
    if (s.includes('/releases/latest')) {
      return { ok: true, json: async () => ({ tag_name: 'v1.5.0', html_url: 'https://github.com/u/r/releases/v1.5.0' }) };
    }
    if (s.includes('/commits/')) {
      return { ok: true, json: async () => ({ sha: 'abcdef1234567890', commit: { message: 'fix: v1.9.4' } }) };
    }
    return { ok: false };
  };
  const res = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.3',
    fetchImpl: fakeFetch,
  });
  assert.equal(res.remoteVersion, '1.9.4');
  assert.equal(res.hasUpdate, true);
});

test('exportConversationToMarkdown passes traceMeta.providerHint to per-step cost calculation', () => {
  const pricing = normalizePricingConfig({
    currency: 'CNY',
    usdToCny: 7,
    points: { label: '点数', unitPriceCny: 0.05, defaultMultiplier: 2 },
    models: [
      { provider: 'provider-a', model: 'shared-model', inputPer1k: 0.01, outputPer1k: 0.02 },
      { provider: 'provider-b', model: 'shared-model', inputPer1k: 0.1, outputPer1k: 0.2 },
    ],
  });
  const conv = {
    traceId: 'tr-exp-1',
    turnId: 'sess#1',
    traceMeta: { providerHint: 'provider-b' },
    opening: { roleLabel: 'Main', displayText: 'hello' },
    metrics: {
      totalLatency: 2,
      llmLatency: 2,
      toolLatency: 0,
      generationCount: 1,
      toolCount: 0,
      noiseCount: 0,
      tokens: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 2000, cacheHitRate: 0 },
    },
    steps: [
      {
        stepIndex: 1,
        generation: {
          id: 'g1',
          model: 'shared-model',
          latency: 2,
          usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 2000 },
          text: 'hi',
          thinking: [],
        },
        tools: [],
      },
    ],
  };
  const md = exportConversationToMarkdown([conv], { pricing, costDisplayMode: 'cny' });
  // provider-b cost = 0.1 + 0.2 = ¥0.30 (provider-a would be ¥0.03)
  assert.ok(md.includes('¥0.30'), `expected provider-b step cost ¥0.30 in export, got:\n${md}`);
});

test('v1.9.5 markdown.js: no infinite loop on empty headings / multi-word fences, safe URLs without formatting mangling', () => {
  const tricky = [
    '# ',
    '##   ',
    '```python title="demo" linenums="1"',
    'x = 1',
    '```',
    'See [**bold**](https://example.com/**foo**/__bar__/~baz~) and [bad](javascript:alert(1)).',
  ].join('\n');
  const html = renderMarkdown(tricky);
  assert.ok(html.includes('x = 1'), 'multi-word fenced code block renders cleanly');
  assert.ok(
    html.includes('href="https://example.com/**foo**/__bar__/~baz~"'),
    'URL tokens inside markdown link must not be mangled by bold/italic/strike rules',
  );
  assert.ok(html.includes('<strong>bold</strong>'), 'inline formatting inside link label still renders');
  assert.ok(!html.includes('<a href="javascript:'), 'javascript: links must not render as anchor tags');
});

test('v1.9.5 storage.js: strict http(s) URL normalization, baseUrl-scoped findProjectById, case-insensitive enabled entryModes', () => {
  assert.equal(normalizeBaseUrl('javascript:alert(1)'), '');
  assert.equal(normalizeBaseUrl('data:text/html,hi'), '');
  assert.equal(normalizeBaseUrl('http://intranet.local:3000/sub/'), 'http://intranet.local:3000/sub');

  const cfg = normalizeConfig({
    activeEnvId: 'e1',
    environments: [
      {
        id: 'e1',
        name: 'Env1',
        baseUrl: 'http://lf1.example.local:3000',
        projects: [
          { id: 'p_only_e1', name: 'A', publicKey: 'pk1', secretKey: 'sk1', enabled: false, entryModes: ['Image'] },
          { id: 'p_en_e1', name: 'B', publicKey: 'pk2', secretKey: 'sk2', enabled: true, entryModes: ['Design'] },
        ],
      },
      {
        id: 'e2',
        name: 'Env2',
        baseUrl: 'https://lf2.example.com',
        projects: [{ id: 'p_e2', name: 'C', publicKey: 'pk3', secretKey: 'sk3', enabled: true }],
      },
    ],
  });
  // Explicit baseUrl must NOT fall back to another env
  assert.equal(findProjectById(cfg, 'p_only_e1', 'https://lf2.example.com'), null);
  assert.equal(findProjectById(cfg, 'p_only_e1', 'http://lf1.example.local:3000')?.project?.id, 'p_only_e1');
  // entryModes are lowercased and disabled projects are NOT matched (falls back to enabled project)
  assert.equal(findProjectForEntryMode(cfg.environments[0], 'IMAGE')?.id, 'p_en_e1');
  assert.equal(findProjectForEntryMode(cfg.environments[0], 'DESIGN')?.id, 'p_en_e1');
  assert.equal(findProjectForEntryMode({ projects: [{ id: 'p_off', enabled: false, entryModes: ['image'] }] }, 'image'), null);
});

test('v1.9.5 url_builder.js: subpath Langfuse URLs, /observations/<id>, custom chatPathTemplate & preferredProjectId', () => {
  const subLf = parseLangfuseUrl('https://portal.example.com/langfuse/project/p_sub/traces/tr_sub_1?observation=obs_9');
  assert.equal(subLf.baseUrl, 'https://portal.example.com/langfuse');
  assert.equal(subLf.projectId, 'p_sub');
  assert.equal(subLf.traceId, 'tr_sub_1');
  assert.equal(subLf.observationId, 'obs_9');

  const obsPath = parseLangfuseUrl('http://lf.local:3000/project/p1/observations/obs_direct?traceId=tr_direct');
  assert.equal(obsPath.section, 'observations');
  assert.equal(obsPath.observationId, 'obs_direct');
  assert.equal(obsPath.traceId, 'tr_direct');

  const customSites = [{ origin: 'https://app.example.com', chatPathTemplate: '/conversation/{chatId}' }];
  const parsedCustom = parseChatSiteUrl('https://app.example.com/conversation/abc%2D123-xyz', customSites);
  assert.equal(parsedCustom?.kind, 'chat');
  assert.equal(parsedCustom?.chatId, 'abc-123-xyz');

  const params = buildViewerParams({ traceId: 'tr1', preferredProjectId: 'p_pref' });
  assert.ok(params.includes('preferredProjectId=p_pref'));
  assert.equal(buildLangfuseSessionUrl('javascript:alert(1)', 'p1', 's1'), '');
});

test('v1.9.5 media_meta.js: rejects embedded userinfo URLs and enforces eligibility inside fetchSingleMediaMeta', async () => {
  assert.equal(cleanMediaMetaUrl('https://user:pass@cdn.example.com/img.png'), '');
  assert.equal(cleanMediaMetaUrl('https://cdn.example.com/img.png?sig=1', true), 'https://cdn.example.com/img.png');

  let called = false;
  const cfg = normalizeMediaMetaConfig({
    enabled: true,
    baseUrl: 'http://meta.example.local',
    metaEndpoint: '/api/meta?url={url}',
    allowedImageHosts: ['cdn.example.com'],
    eligibleTagKinds: ['gen'],
  });
  const skipped = await fetchSingleMediaMeta(
    { url: 'https://other-host.example.com/a.png', tagKind: 'gen' },
    cfg,
    {
      fetchImpl: async () => {
        called = true;
        return { ok: true, json: async () => ({}) };
      },
    },
  );
  assert.equal(called, false);
  assert.equal(skipped, null);
});

test('v1.9.5 langfuse_client.js: fetchSessionRootTraces filters root observations & throws on malformed payload', async () => {
  const seenUrls = [];
  const { roots, truncated } = await fetchSessionRootTraces({
    baseUrl: 'http://lf.local:3000',
    publicKey: 'pk',
    secretKey: 'sk',
    sessionId: 'sess-1',
    fetchImpl: async (u) => {
      seenUrls.push(String(u));
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'r1', traceId: 't1', startTime: '2026-12-05T00:00:00Z' }], meta: {} }) };
    },
  });
  assert.equal(roots.length, 1);
  assert.equal(truncated, false);
  assert.ok(seenUrls[0].includes('isRootObservation'));

  await assert.rejects(
    () =>
      fetchSessionRootTraces({
        baseUrl: 'http://lf.local:3000',
        publicKey: 'pk',
        secretKey: 'sk',
        sessionId: 'sess-bad',
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ oops: true }) }),
      }),
    /缺少 data 数组/,
  );
});

test('v1.9.5 pricing.js: honors explicit 0 unit price, rejects unsupported currency, falls back to Langfuse cost when tokens=0, unifies mixed currencies', () => {
  assert.throws(() => parsePricingJsonText(JSON.stringify({ currency: 'EUR', models: [{ model: 'm1', inputPer1k: 1, outputPer1k: 1 }] })), /仅支持 CNY 或 USD/);

  const zeroCachePricing = normalizePricingConfig({
    currency: 'CNY',
    usdToCny: 7,
    models: [{ provider: 'p1', model: 'm-zero', inputPer1k: 0.02, outputPer1k: 0.04, cacheReadPer1k: 0 }],
  });
  const costZeroCache = calculateGenerationCost(
    { provider: 'p1', model: 'm-zero', usage: { input: 1000, cacheRead: 5000, output: 0 } },
    zeroCachePricing,
  );
  assert.equal(costZeroCache.breakdown.cacheRead, 0, 'explicit cacheReadPer1k=0 must not fall back to inputPer1k');

  const zeroTokWithLf = calculateGenerationCost(
    { provider: 'p1', model: 'm-zero', usage: { input: 0, output: 0 }, langfuseCost: 0.05 },
    zeroCachePricing,
  );
  assert.equal(zeroTokWithLf.source, 'langfuse');
  assert.ok(Math.abs(zeroTokWithLf.costUsd - 0.05) < 1e-9);

  // Mixed CNY local step + USD Langfuse native step must produce unified summary currency
  const mixedConv = {
    traceId: 'tr-mix',
    opening: { roleLabel: 'Main' },
    steps: [
      { stepIndex: 1, generation: { provider: 'p1', model: 'm-zero', usage: { input: 1000, output: 0 } }, tools: [] },
      { stepIndex: 2, generation: { provider: 'other', model: 'unlisted', usage: { input: 100, output: 100 }, langfuseCost: 0.1 }, tools: [] },
    ],
  };
  const agg = calculateConversationsCost([mixedConv], zeroCachePricing);
  assert.equal(agg.currency, 'CNY');
  // 0.02 CNY + 0.1 USD * 7 = 0.72 CNY
  assert.ok(Math.abs(agg.totalCostCny - 0.72) < 1e-9);
  assert.ok(Math.abs(agg.totalCost - 0.72) < 1e-9);
});

test('v1.9.5 trace_parser.js: cyclic observations, orphan attachment, OpenAI function.arguments, parallel tool isolation, formatDuration rounding', () => {
  assert.equal(formatDuration(119.8), '2m 0s');
  assert.equal(formatDuration(59.96), '1m 0s');

  // OpenAI function.arguments parsing
  const genOut = parseGenerationOutput({
    role: 'assistant',
    tool_calls: [{ id: 'oa1', type: 'function', function: { name: 'execute', arguments: '{"command":"echo ok"}' } }],
  });
  assert.equal(genOut.toolCalls.length, 1);
  assert.equal(genOut.toolCalls[0].name, 'execute');
  assert.equal(genOut.toolCalls[0].args.command, 'echo ok');

  // Cyclic parent pointers + unreachable orphan branch must not hang and must preserve orphan step
  const cyclicAndOrphan = [
    { id: 'root', traceId: 'tr-cyc', isRootObservation: true, parentObservationId: null, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T01:00:00Z', latency: 5, input: '{"messages":[{"role":"user","content":"hi"}]}' },
    { id: 'c1', traceId: 'tr-cyc', parentObservationId: 'c2', type: 'CHAIN', name: 'cycleA', startTime: '2026-12-05T01:00:01Z', latency: 1 },
    { id: 'c2', traceId: 'tr-cyc', parentObservationId: 'c1', type: 'CHAIN', name: 'cycleB', startTime: '2026-12-05T01:00:01.1Z', latency: 1 },
    { id: 'g_cyc', traceId: 'tr-cyc', parentObservationId: 'c1', type: 'GENERATION', name: 'ChatModel', startTime: '2026-12-05T01:00:01.2Z', latency: 1, output: JSON.stringify({ role: 'assistant', content: 'recovered from cycle' }) },
    { id: 'g_ok', traceId: 'tr-cyc', parentObservationId: 'root', type: 'GENERATION', name: 'ChatModel', startTime: '2026-12-05T01:00:02Z', latency: 1, output: JSON.stringify({ role: 'assistant', content: 'done' }) },
  ];
  const conv = parseTraceToConversation(cyclicAndOrphan);
  assert.ok(conv && conv.steps.length >= 2, 'orphan cycle branch must be attached to root without infinite loop');
  assert.equal(conv.finalAnswer, 'done');

  // Parallel tools inside one CHAIN:tools must not leak sibling media across tools
  const parallelTrace = [
    { id: 'r', traceId: 'tr-par', isRootObservation: true, parentObservationId: null, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T02:00:00Z', latency: 5, input: '{"messages":[{"role":"user","content":"parallel"}]}' },
    {
      id: 'g',
      traceId: 'tr-par',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T02:00:01Z',
      latency: 1,
      output: JSON.stringify({
        role: 'assistant',
        tool_calls: [
          { id: 'call_a', name: 'read_file', args: { file_path: 'a.png' } },
          { id: 'call_b', name: 'read_file', args: { file_path: 'b.txt' } },
        ],
      }),
    },
    {
      id: 'tw',
      traceId: 'tr-par',
      parentObservationId: 'r',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-05T02:00:02Z',
      latency: 1,
      output: JSON.stringify({
        messages: [
          { role: 'tool', tool_call_id: 'call_a', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_only_a|source=base64_data_uri@@@' }] },
          { role: 'tool', tool_call_id: 'call_b', content: 'plain text file' },
        ],
      }),
    },
    { id: 'ta', traceId: 'tr-par', parentObservationId: 'tw', type: 'TOOL', name: 'read_file', metadata: { tool_call_id: 'call_a' }, startTime: '2026-12-05T02:00:02.1Z', latency: 0.2, output: JSON.stringify({ content: 'Binary file', status: 'error', tool_call_id: 'call_a' }) },
    { id: 'tb', traceId: 'tr-par', parentObservationId: 'tw', type: 'TOOL', name: 'read_file', metadata: { tool_call_id: 'call_b' }, startTime: '2026-12-05T02:00:02.2Z', latency: 0.2, output: JSON.stringify({ content: 'plain text file', status: 'success', tool_call_id: 'call_b' }) },
  ];
  const pConv = parseTraceToConversation(parallelTrace);
  assert.equal(pConv.steps[0].tools[0].media.length, 1);
  assert.equal(pConv.steps[0].tools[0].media[0].mediaId, 'med_only_a');
  assert.equal(pConv.steps[0].tools[1].media.length, 0, 'sibling tool must not receive call_a media');
});

test('v1.9.5 exporter.js & updater.js: recursive subagent export, dynamic fences, HTML safety, branch ZIP match', async () => {
  const conv = {
    traceId: 'tr-sub-exp',
    opening: { roleLabel: 'Main', displayText: 'run subagent' },
    finalAnswer: 'Final summary line',
    metrics: {
      totalLatency: 3,
      llmLatency: 2,
      toolLatency: 1,
      generationCount: 1,
      toolCount: 1,
      noiseCount: 0,
      tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 150, cacheHitRate: 0 },
    },
    steps: [
      {
        stepIndex: 1,
        generation: { model: 'm1', latency: 1, usage: { input: 100, output: 50, cacheRead: 0, total: 150 }, thinking: [], text: 'Calling sub' },
        tools: [
          {
            name: 'task',
            summary: 'sub',
            status: 'success',
            latency: 1,
            args: {},
            outputText: 'contains ``` triple ticks',
            media: [],
            subagentConversation: {
              steps: [
                {
                  stepIndex: 1,
                  generation: { model: 'm-sub', latency: 0.5, usage: { input: 10, output: 10, cacheRead: 0, total: 20 }, thinking: [], text: 'Subagent internal finding' },
                  tools: [],
                },
              ],
            },
          },
        ],
      },
    ],
    allMedia: [
      { stepIndex: '<img src=x>', label: 'ok-img', url: 'https://cdn.example.com/ok.png' },
      { stepIndex: 2, label: 'bad-proto', url: 'javascript:alert(1)' },
    ],
  };
  const md = exportConversationToMarkdown([conv], { sessionId: 's-sub' });
  assert.ok(md.includes('Subagent internal finding'), 'markdown export includes nested subagentConversation');
  assert.ok(md.includes('Final summary line'), 'markdown export includes finalAnswer');
  assert.ok(md.includes('````'), 'markdown export widens fence when content contains triple backticks');

  const html = exportConversationToHtml([conv], { sessionId: 's-sub', langfuseUrl: 'javascript:alert(1)' });
  assert.ok(html.includes('Subagent internal finding'), 'HTML export includes nested subagentConversation');
  assert.ok(html.includes('&lt;img src=x&gt;'), 'HTML export escapes item.stepIndex');
  assert.ok(!html.includes('href="javascript:alert') && !html.includes('src="javascript:alert'), 'HTML export blocks javascript: URLs');

  // updater.js: newer manifest on main must use main ZIP, NOT older release zipball_url
  const upd = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.4',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('manifest.json')) return { ok: true, status: 200, json: async () => ({ version: '1.9.5' }) };
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.5.0', zipball_url: 'https://api.github.com/repos/u/r/zipball/v1.5.0' }) };
      if (s.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha: '111222333', commit: { message: 'v1.9.5' } }) };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(upd.remoteVersion, '1.9.5');
  assert.equal(upd.versionSource, 'manifest');
  assert.equal(upd.downloadZipUrl, 'https://github.com/u/r/archive/111222333.zip');
});

test('v1.9.5 R2 fixes: pricing v1->v2 migration, provider ambiguity stop, custom symbol, canonical baseUrl & disabled-only config', () => {
  // Legacy v1 normalized storage with 0 optional prices migrates 0 -> null (falls back to input/output)
  const migrated = normalizePricingConfig(
    {
      version: 1,
      currency: 'CNY',
      symbol: '元',
      models: [{ provider: 'p1', model: 'm1', inputPer1k: 2, outputPer1k: 4, cacheReadPer1k: 0, cacheWritePer1k: 0, reasoningPer1k: 0 }],
    },
    { migrateLegacyZeroOptionals: true },
  );
  assert.equal(migrated.version, 2);
  assert.equal(migrated.models[0].cacheReadPer1k, null);
  const migCost = calculateGenerationCost({ provider: 'p1', model: 'm1', usage: { input: 0, cacheRead: 1000, output: 0 } }, migrated);
  assert.equal(migCost.costCny, 2, 'migrated legacy v1 cacheRead=0 must fall back to inputPer1k=2');
  const aggSym = calculateConversationsCost(
    [{ traceId: 't1', opening: { roleLabel: 'Main' }, steps: [{ stepIndex: 1, generation: { provider: 'p1', model: 'm1', usage: { input: 1000, output: 0 } }, tools: [] }] }],
    migrated,
  );
  assert.equal(aggSym.symbol, '元', 'summary preserves custom cfg.symbol when currencies match');

  // Provider ambiguity stops cross-provider fallback to another provider's rule
  const ambigPricing = normalizePricingConfig({
    currency: 'CNY',
    models: [
      { provider: 'provP', model: 'a/m', inputPer1k: 1, outputPer1k: 2 },
      { provider: 'provP', model: 'b/m', inputPer1k: 5, outputPer1k: 10 },
      { provider: 'provQ', model: 'm', inputPer1k: 99, outputPer1k: 99 },
    ],
  });
  assert.equal(resolveModelPrice(ambigPricing, { provider: 'provP', model: 'm' }).matchedBy, 'unmatched');

  // Canonical host/port normalization & disabled-only config populated check
  assert.equal(normalizeBaseUrl('http://LF.Example.Local:80/langfuse/'), 'http://lf.example.local/langfuse');
  assert.equal(normalizeBaseUrl('http://lf.local:3000/?foo=1'), '');
  const disabledOnlyCfg = parseConfigJsonText(
    JSON.stringify({
      environments: [
        { id: 'e1', name: 'E1', baseUrl: 'http://lf.local:3000', projects: [{ id: 'p1', name: 'P1', publicKey: 'pk', secretKey: 'sk', enabled: false }] },
      ],
    }),
  );
  assert.equal(isConfigPopulated(disabledOnlyCfg), true);
  assert.throws(() => buildViewerParams({ baseUrl: 'javascript:alert(1)', traceId: 't1' }), /无效的 Langfuse Base URL/);
  assert.equal(buildChatPageUrl([{ origin: 'https://chat.example.com', chatPathTemplate: '/p/{projectId}/c/{chatId}' }], 'c1'), '');
  assert.equal(
    buildChatPageUrl([{ origin: 'https://chat.example.com', chatPathTemplate: '/p/{projectId}/c/{chatId}' }], 'c1', { projectId: 'p9' }),
    'https://chat.example.com/p/p9/c/c1',
  );
});

test('v1.9.5 R2 fixes: markdown 4-tick fence & apostrophe URL, media_meta/media protocol guard, updater release ZIP, trace_parser dual cycles & usage & finalAnswer', async () => {
  // 4-backtick fence containing 3-backtick line must NOT close early; apostrophe URL must not mangle
  const mdHtml = renderMarkdown('````md\nline1\n```\nline2\n````\n[link](https://example.com/a\'b)');
  assert.ok(mdHtml.includes('line1\n```\nline2'), '4-backtick fence keeps inner 3-backtick line intact');
  assert.ok(mdHtml.includes('href="https://example.com/a&#39;b"'), 'apostrophe in URL is not turned into # fragment');

  // media_meta rejects data: baseUrl
  const badMetaCfg = normalizeMediaMetaConfig({ enabled: true, baseUrl: 'data:text/plain,abc', primaryEndpoint: '/x' });
  assert.equal(badMetaCfg.baseUrl, '');

  // resolveMediaBatch rejects data: URLs returned by Langfuse media endpoint
  const badMediaRes = await resolveMediaBatch({
    baseUrl: 'http://lf.local:3000',
    publicKey: 'pk',
    secretKey: 'sk',
    mediaIds: ['m_data'],
    maxRetries: 0,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ url: 'data:image/png;base64,AAAA' }) }),
  });
  assert.equal(badMediaRes.m_data.url, '');
  assert.ok(/非法协议/.test(badMediaRes.m_data.error));

  // updater: Release 1.9.5 > branch 1.9.4 even when commitChanged=true must download Release ZIP
  const updRel = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.4',
    lastSeenSha: 'oldsha',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('manifest.json')) return { ok: true, status: 200, json: async () => ({ version: '1.9.4' }) };
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.9.5', zipball_url: 'https://api.github.com/repos/u/r/zipball/v1.9.5' }) };
      if (s.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha: 'newsha', commit: { message: 'chore' } }) };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(updRel.remoteVersion, '1.9.5');
  assert.equal(updRel.downloadZipUrl, 'https://api.github.com/repos/u/r/zipball/v1.9.5');

  // trace_parser: 2 disjoint cycles both attached, inclusive cached_tokens with separate output_reasoning,
  // completed without errors is NOT traceError, and previous-turn assistant before latest user is NOT finalAnswer!
  const tr = [
    null,
    {
      id: 'root',
      traceId: 'tr-r2',
      isRootObservation: true,
      parentObservationId: null,
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-05T03:00:00Z',
      latency: 5,
      level: 'DEFAULT',
      statusMessage: 'completed without errors',
      input: JSON.stringify({ messages: [{ role: 'user', content: 'turn 2' }] }),
      output: JSON.stringify({
        messages: [
          { role: 'assistant', content: 'old turn 1 answer' },
          { role: 'user', content: 'turn 2' },
          { role: 'tool', tool_call_id: 'c1', content: 'tool result only' },
        ],
      }),
    },
    { id: 'cy1a', traceId: 'tr-r2', parentObservationId: 'cy1b', type: 'CHAIN', name: 'c1a', startTime: '2026-12-05T03:00:01Z', latency: 1 },
    { id: 'cy1b', traceId: 'tr-r2', parentObservationId: 'cy1a', type: 'GENERATION', name: 'G1', startTime: '2026-12-05T03:00:01.1Z', latency: 1, usageDetails: { input: 100, cached_tokens: 20, output: 50, output_reasoning: 10, total: 160 }, output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'tc_x', name: 'execute', args: { command: 'ls' } }] }) },
    { id: 'cy2a', traceId: 'tr-r2', parentObservationId: 'cy2b', type: 'CHAIN', name: 'c2a', startTime: '2026-12-05T03:00:02Z', latency: 1 },
    { id: 'cy2b', traceId: 'tr-r2', parentObservationId: 'cy2a', type: 'GENERATION', name: 'G2', startTime: '2026-12-05T03:00:02.1Z', latency: 1, output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'tc_y', name: 'execute', args: { command: 'pwd' } }] }) },
  ];
  const conv = parseTraceToConversation(tr);
  assert.equal(conv.steps.length, 2, 'both disjoint cycles must be recovered as steps');
  assert.equal(conv.steps[0].generation.usage.input, 80, 'input=100 minus cached_tokens=20 when total=160');
  assert.equal(conv.steps[0].generation.usage.output, 50, 'output=50 stays 50 when output_reasoning=10 is separate');
  assert.equal(conv.traceError, null, '"completed without errors" must not trigger traceError');
  assert.equal(conv.finalAnswer, '', 'previous turn assistant before latest user must not become finalAnswer');
});

test('v1.9.5 Round 3 core fixes: pricing effective sig, storage explicit empty baseUrl, url_builder home route & allowTraceFallback, media_meta preflight, updater SHA zip, trace_parser edge cases', async () => {
  // 1. pricing: two rules with identical effective fallback prices (cacheRead omitted vs cacheRead === inputPer1k) collapse cleanly; custom symbol preserved on USD native cost
  const effPricing = normalizePricingConfig({
    currency: 'USD',
    symbol: 'US$',
    usdToCny: 7,
    points: { defaultMultiplier: 2 },
    models: [
      { provider: 'pA', model: 'same-m', inputPer1k: 0.01, outputPer1k: 0.02 },
      { provider: 'pB', model: 'same-m', inputPer1k: 0.01, outputPer1k: 0.02, cacheReadPer1k: 0.01, cacheWritePer1k: 0.01, reasoningPer1k: 0.02, profitMultiplier: 2 },
    ],
  });
  const resEff = resolveModelPrice(effPricing, { provider: '', model: 'same-m' });
  assert.equal(resEff.matchedBy, 'model', 'identical effective prices across providers must match unambiguously');
  const nativeUsd = calculateGenerationCost({ model: 'unknown-m', usage: { input: 100, output: 50 }, langfuseCost: 0.12 }, effPricing);
  assert.equal(nativeUsd.source, 'langfuse');
  assert.equal(nativeUsd.symbol, 'US$', 'native Langfuse USD cost preserves custom USD symbol');

  // 2. storage: findProjectById treats explicit empty baseUrl as invalid (null), while omitted (undefined/null) searches all envs
  const cfg = normalizeConfig({
    environments: [{ id: 'e1', name: 'E1', baseUrl: 'http://lf.local:3000', projects: [{ id: 'p1', name: 'P1', publicKey: 'pk', secretKey: 'sk', enabled: true }] }],
  });
  assert.equal(findProjectById(cfg, 'p1', ''), null, 'explicit empty baseUrl must return null');
  assert.equal(findProjectById(cfg, 'p1', '   '), null, 'explicit whitespace baseUrl must return null');
  assert.ok(findProjectById(cfg, 'p1', null), 'null baseUrl omits env filter');
  assert.ok(findProjectById(cfg, 'p1'), 'undefined baseUrl omits env filter');

  // 3. url_builder: built-in home route /chat/regulation checked BEFORE custom /chat/{chatId}, and buildViewerParams rejects explicit empty baseUrl & forwards allowTraceFallback
  const customSites = [{ origin: 'https://chat.example.com', chatPathTemplate: '/chat/{chatId}' }];
  const homeCtx = parseChatSiteUrl('https://chat.example.com/chat/regulation', customSites);
  assert.equal(homeCtx?.kind, 'home', '/chat/regulation must resolve as home even when chatPathTemplate is /chat/{chatId}');
  assert.throws(() => buildViewerParams({ baseUrl: '', traceId: 't1' }), /无效/);
  assert.throws(() => buildViewerParams({ baseUrl: '   ', traceId: 't1' }), /无效/);
  const fbParams = buildViewerParams({ sessionId: '11111111-1111-1111-1111-111111111111', allowTraceFallback: true });
  assert.ok(fbParams.includes('allowTraceFallback=1'));

  // 4. media_meta: malformed endpoint with enabled config performs 0 fetch calls
  let fetchCount = 0;
  const badRes = await fetchSingleMediaMeta(
    { url: 'https://cdn.example.com/x.png', tagKind: 'gen' },
    {
      enabled: true,
      baseUrl: 'http://meta.local',
      primaryEndpoint: 'javascript:alert(1)',
      urlHosts: ['cdn.example.com'],
      tagKinds: ['gen'],
    },
    {
      fetchImpl: async () => {
        fetchCount++;
        return { ok: true, json: async () => ({}) };
      },
    },
  );
  assert.equal(fetchCount, 0, 'malformed meta endpoint must fail before calling fetchImpl');
  assert.equal(badRes.hasData, false);
  assert.ok(badRes.error);

  // 5. updater: commit-only update (same version, newer SHA) pins downloadZipUrl to exact commit archive
  const shaUpd = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    lastSeenSha: 'oldsha111',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('manifest.json')) return { ok: true, status: 200, json: async () => ({ version: '1.9.5' }) };
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.9.5', zipball_url: 'https://api.github.com/repos/u/r/zipball/v1.9.5' }) };
      if (s.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha: 'newsha999', commit: { message: 'fix bug' } }) };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(shaUpd.hasUpdate, true);
  assert.equal(shaUpd.downloadZipUrl, 'https://github.com/u/r/archive/newsha999.zip');

  // 6. trace_parser: GENERATION -> TOOL -> GENERATION (nested generation), keyless tool before G1, input_cache_read: null, pending tool_use not finalAnswer, Chinese 无异常 not traceError
  const r3Obs = [
    {
      id: 'root',
      traceId: 'tr-r3',
      isRootObservation: true,
      parentObservationId: null,
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-05T04:00:00Z',
      latency: 10,
      level: 'DEFAULT',
      statusMessage: '任务完成，无异常',
      input: JSON.stringify({ messages: [{ role: 'user', content: 'draw' }] }),
    },
    // Keyless resumed tool occurring BEFORE first generation G1 -> must become standalone step, NOT attach to G1/G2
    {
      id: 't_pre',
      traceId: 'tr-r3',
      parentObservationId: 'root',
      type: 'TOOL',
      name: 'execute',
      startTime: '2026-12-05T04:00:00.5Z',
      latency: 0.5,
      output: JSON.stringify({ content: 'resumed ok', status: 'success' }),
    },
    // G1 with nested child tool and nested child generation (GENERATION -> TOOL -> GENERATION) + input_cache_read: null
    {
      id: 'g1',
      traceId: 'tr-r3',
      parentObservationId: 'root',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T04:00:01Z',
      latency: 1,
      usageDetails: { input: 100, input_cache_read: null, cached_tokens: 25, output: 30, total: 130 },
      output: JSON.stringify({
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me call a tool' },
          { type: 'tool_use', id: 'tu_1', name: 'execute', input: { command: 'ls' } },
        ],
      }),
    },
    {
      id: 't_nested',
      traceId: 'tr-r3',
      parentObservationId: 'g1',
      type: 'TOOL',
      name: 'execute',
      metadata: { tool_call_id: 'tu_1' },
      startTime: '2026-12-05T04:00:02Z',
      latency: 1,
      output: JSON.stringify({ content: 'ok', status: 'success', tool_call_id: 'tu_1' }),
    },
    {
      id: 'g2_pending',
      traceId: 'tr-r3',
      parentObservationId: 't_nested',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T04:00:03Z',
      latency: 1,
      output: JSON.stringify({
        role: 'assistant',
        content: [
          { type: 'text', text: 'Calling another tool...' },
          { type: 'tool_use', id: 'tu_pending', name: 'read_file', input: { file_path: 'a.png' } },
        ],
      }),
    },
  ];
  const r3Conv = parseTraceToConversation(r3Obs);
  assert.equal(r3Conv.traceError, null, 'Chinese "无异常" must not trigger traceError');
  assert.equal(r3Conv.steps[0].generation, null, 'keyless tool before G1 must form standalone step 1');
  assert.equal(r3Conv.steps[0].tools[0].id, 't_pre');
  assert.equal(r3Conv.steps[1].generation.id, 'g1');
  assert.equal(r3Conv.steps[1].generation.usage.cacheRead, 25, 'null input_cache_read must fall back to cached_tokens');
  assert.equal(r3Conv.steps[1].generation.usage.input, 75);
  assert.equal(r3Conv.steps[1].tools[0].id, 't_nested', 'nested tool under G1 must still be captured');
  assert.equal(r3Conv.finalAnswer, '', 'last step with pending tool_use must not become finalAnswer');
});

test('v1.9.5 Round 4 core fixes: deep subagent cost, root TOOL, keyless tool arg sync, parent media guards, finalAnswer stop, SHA-bound manifest, EUR native cost rejection', async () => {
  // 1. Deep nested subagent (depth 5) still gets parsed and billed
  const deepObs = [
    { id: 'r', traceId: 'tr-deep', isRootObservation: true, type: 'SPAN', name: 'LangGraph', startTime: '2026-12-05T05:00:00Z' },
    { id: 't1', traceId: 'tr-deep', parentObservationId: 'r', type: 'TOOL', name: 'task', startTime: '2026-12-05T05:00:01Z' },
    { id: 't2', traceId: 'tr-deep', parentObservationId: 't1', type: 'TOOL', name: 'task', startTime: '2026-12-05T05:00:02Z' },
    { id: 't3', traceId: 'tr-deep', parentObservationId: 't2', type: 'TOOL', name: 'task', startTime: '2026-12-05T05:00:03Z' },
    { id: 't4', traceId: 'tr-deep', parentObservationId: 't3', type: 'TOOL', name: 'task', startTime: '2026-12-05T05:00:04Z' },
    { id: 't5', traceId: 'tr-deep', parentObservationId: 't4', type: 'TOOL', name: 'task', startTime: '2026-12-05T05:00:05Z' },
    { id: 'g_deep', traceId: 'tr-deep', parentObservationId: 't5', type: 'GENERATION', name: 'ChatModel', startTime: '2026-12-05T05:00:06Z', totalCost: 1, output: JSON.stringify({ role: 'assistant', content: 'deep ok' }) },
  ];
  const deepConv = parseTraceToConversation(deepObs);
  const deepCost = calculateConversationsCost([deepConv], null);
  assert.equal(deepCost.hasCost, true);
  assert.ok(Math.abs(deepCost.totalCostUsd - 1) < 1e-9, 'depth 5 generation must be included in cost summary');

  // 2. Single root TOOL observation becomes a step with toolCount=1
  const rootToolConv = parseTraceToConversation([
    { id: 'rt1', traceId: 'tr-rt', isRootObservation: true, type: 'TOOL', name: 'execute', startTime: '2026-12-05T05:01:00Z', output: JSON.stringify({ content: 'hello', status: 'success' }) },
  ]);
  assert.equal(rootToolConv.steps.length, 1);
  assert.equal(rootToolConv.metrics.toolCount, 1);

  // 3. Root GENERATION with direct keyless child TOOL attaches to Step 1 and inherits args
  const rootGenConv = parseTraceToConversation([
    { id: 'rg1', traceId: 'tr-rg', isRootObservation: true, type: 'GENERATION', name: 'ChatModel', startTime: '2026-12-05T05:02:00Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'lookup', args: { n: 1 } }] }) },
    { id: 'rt_child', traceId: 'tr-rg', parentObservationId: 'rg1', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T05:02:01Z', output: JSON.stringify({ content: 'ok', status: 'success' }) },
  ]);
  assert.equal(rootGenConv.steps.length, 1);
  assert.equal(rootGenConv.steps[0].tools.length, 1);
  assert.equal(rootGenConv.steps[0].tools[0].args.n, 1);

  // 4. Same-name keyless tools: tool1 has own input {n:2}, tool2 has no own input -> tool1={n:2}, tool2={n:1}
  const sameNameConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-sn', isRootObservation: true, type: 'SPAN', name: 'LangGraph', startTime: '2026-12-05T05:03:00Z' },
    { id: 'g', traceId: 'tr-sn', parentObservationId: 'r', type: 'GENERATION', name: 'ChatModel', startTime: '2026-12-05T05:03:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'ca', name: 'lookup', args: { n: 1 } }, { id: 'cb', name: 'lookup', args: { n: 2 } }] }) },
    { id: 'ta', traceId: 'tr-sn', parentObservationId: 'r', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T05:03:02Z', input: JSON.stringify({ n: 2 }), output: JSON.stringify({ content: 'r2', status: 'success' }) },
    { id: 'tb', traceId: 'tr-sn', parentObservationId: 'r', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T05:03:03Z', output: JSON.stringify({ content: 'r1', status: 'success' }) },
  ]);
  assert.equal(sameNameConv.steps[0].tools[0].args.n, 2);
  assert.equal(sameNameConv.steps[0].tools[1].args.n, 1, 'second keyless tool must receive unconsumed {n:1}, not duplicate {n:2}');

  // 5. Parent tools wrapper message with mismatched tool name or user role must NOT leak media to sibling tool
  const leakConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-lk', isRootObservation: true, type: 'SPAN', name: 'LangGraph', startTime: '2026-12-05T05:04:00Z' },
    { id: 'tw', traceId: 'tr-lk', parentObservationId: 'r', type: 'CHAIN', name: 'tools', startTime: '2026-12-05T05:04:01Z', output: JSON.stringify({ messages: [{ role: 'tool', name: 'render', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=wrong_tool_img|source=base64_data_uri@@@' }] }] }) },
    { id: 'tl', traceId: 'tr-lk', parentObservationId: 'tw', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T05:04:02Z', output: JSON.stringify({ content: 'plain', status: 'success' }) },
  ]);
  assert.equal(leakConv.steps[0].tools[0].media.length, 0, 'media from named tool "render" must not attach to "lookup"');

  // 6. finalAnswer stops at trailing assistant with pending tool_calls AND recognizes content block type="tool_call"
  const faConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'tr-fa',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      statusMessage: '执行成功，未检测到异常',
      startTime: '2026-12-05T05:05:00Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: '查库存' },
          { role: 'assistant', content: '开始查询' },
          { role: 'assistant', content: '正在查', tool_calls: [{ id: 'c1', name: 'lookup', args: {} }] },
        ],
      }),
    },
    {
      id: 'g1',
      traceId: 'tr-fa',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T05:05:01Z',
      output: JSON.stringify({
        role: 'assistant',
        content: [
          { type: 'text', text: '我先查' },
          { type: 'tool_call', name: 'lookup', args: {} },
        ],
      }),
    },
  ]);
  assert.equal(faConv.traceError, null, '"未检测到异常" must not trigger traceError');
  assert.equal(faConv.finalAnswer, '', 'pending tool_call block & trailing tool_calls must yield empty finalAnswer');

  // 7. updater: manifest fetched from exact commit SHA B; when manifest fetch fails on commit-only advance, remoteVersion is null & versionUnknown is true
  const fetchedUrls = [];
  const updFailManifest = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    lastSeenSha: 'shaA',
    fetchImpl: async (u) => {
      const s = String(u);
      fetchedUrls.push(s);
      if (s.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha: 'shaB', commit: { message: 'fix' } }) };
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.9.5', zipball_url: 'https://api.github.com/repos/u/r/zipball/v1.9.5' }) };
      return { ok: false, status: 500 };
    },
  });
  assert.ok(fetchedUrls.some((u) => u.includes('/shaB/manifest.json')), 'manifest.json must be fetched from exact commit SHA B');
  assert.equal(updFailManifest.downloadZipUrl, 'https://github.com/u/r/archive/shaB.zip');
  assert.equal(updFailManifest.remoteVersion, null);
  assert.equal(updFailManifest.remoteVersionResolved, null);
  assert.equal(updFailManifest.versionUnknown, true);

  // 8. pricing: explicit EUR native Langfuse cost is NOT converted as USD
  const eurCost = calculateGenerationCost({ model: 'unlisted', usage: { input: 100, output: 50 }, langfuseCost: 1, langfuseCostCurrency: 'EUR' }, { currency: 'CNY', usdToCny: 7, models: [] });
  assert.equal(eurCost.hasCost, false);
  assert.equal(eurCost.source, 'unsupported_currency');
  assert.equal(eurCost.costUsd, 0);
  assert.equal(eurCost.costCny, 0);
});

test('v1.9.5 Round 5 fixes: depth>32 cost, noise wrapper children, parent-gen/empty-input tools, media guards, finalAnswer, updater SHA-only zip, storage origin & serial revision, mixed currency export', async () => {
  // 1. storage.js: normalizeOriginUrl accepts document URLs with path/query/hash while rejecting userinfo/non-HTTP(S)
  assert.equal(normalizeOriginUrl('https://chat.example.com/chat/c/abc?scene=image#top'), 'https://chat.example.com');
  assert.equal(normalizeOriginUrl('http://10.0.0.5:8080/app?x=1'), 'http://10.0.0.5:8080');
  assert.equal(normalizeOriginUrl('https://user:pass@chat.example.com/chat'), '');
  assert.equal(normalizeOriginUrl('javascript:alert(1)'), '');

  // 2. storage.js: duplicate env.id deduplicated in normalizeConfig and rejected on JSON import
  const normDup = normalizeConfig({
    environments: [
      { id: 'dup', name: 'Env A', baseUrl: 'http://a.local:3000', projects: [] },
      { id: 'dup', name: 'Env B', baseUrl: 'http://b.local:3000', projects: [] },
    ],
  });
  assert.equal(normDup.environments[0].id, 'dup');
  assert.notEqual(normDup.environments[1].id, 'dup');
  assert.throws(
    () =>
      parseConfigJsonText(
        JSON.stringify({
          environments: [
            { id: 'same', name: 'A', baseUrl: 'http://a.local:3000', projects: [{ id: 'p1', publicKey: 'pk1', secretKey: 'sk1' }] },
            { id: 'same', name: 'B', baseUrl: 'http://b.local:3000', projects: [{ id: 'p2', publicKey: 'pk2', secretKey: 'sk2' }] },
          ],
        }),
      ),
    /重复的环境 ID/,
  );

  // 3. storage.js: concurrent saveConfigWithRevision calls serialize & return strictly distinct monotonic revisions
  const mockStore = { lf_agent_trace_ext_config_rev_v1: 7 };
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: {
      local: {
        get: (keys) =>
          new Promise((resolve) => {
            setTimeout(() => {
              const out = {};
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (k in mockStore) out[k] = mockStore[k];
              }
              resolve(out);
            }, 5);
          }),
        set: (obj) =>
          new Promise((resolve) => {
            setTimeout(() => {
              Object.assign(mockStore, obj);
              resolve();
            }, 5);
          }),
      },
    },
    runtime: {},
  };
  try {
    const [rA, rB] = await Promise.all([
      saveConfigWithRevision({ environments: [{ id: 'a', name: 'A', baseUrl: 'http://a.local:3000', projects: [] }] }),
      saveConfigWithRevision({ environments: [{ id: 'b', name: 'B', baseUrl: 'http://b.local:3000', projects: [] }] }),
    ]);
    assert.deepEqual([rA.revision, rB.revision], [8, 9]);
  } finally {
    globalThis.chrome = prevChrome;
  }

  // 4. Deep subagent (>32 levels) + custom extraNoisePatterns wrapper still preserve billable GENERATION
  const deepObs = [{ id: 'root', traceId: 'tr-d35', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:00:00Z' }];
  let parentId = 'root';
  for (let i = 1; i <= 35; i++) {
    const id = `t${i}`;
    deepObs.push({ id, traceId: 'tr-d35', parentObservationId: parentId, type: 'TOOL', name: `wrap_${i}`, startTime: `2026-12-05T06:00:${String(i).padStart(2, '0')}Z` });
    parentId = id;
  }
  deepObs.push({
    id: 'deep-g',
    traceId: 'tr-d35',
    parentObservationId: parentId,
    type: 'GENERATION',
    name: 'LLM',
    model: 'unlisted-deep',
    startTime: '2026-12-05T06:01:00Z',
    totalCost: 1,
    usageDetails: { input: 100, output: 50, total: 150 },
    output: JSON.stringify({ role: 'assistant', content: 'deep ok' }),
  });
  const deepConv = parseTraceToConversation(deepObs);
  const deepCost = calculateConversationsCost([deepConv], { currency: 'CNY', usdToCny: 7, models: [] });
  assert.ok(Math.abs(deepCost.totalCostUsd - 1) < 1e-9, 'depth 35 nested GENERATION must be billed');

  const noiseChildConv = parseTraceToConversation(
    [
      { id: 'r', traceId: 'tr-nc', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:02:00Z' },
      { id: 'nw', traceId: 'tr-nc', parentObservationId: 'r', type: 'SPAN', name: 'telemetry-wrapper', startTime: '2026-12-05T06:02:01Z' },
      { id: 'g', traceId: 'tr-nc', parentObservationId: 'nw', type: 'GENERATION', name: 'LLM', model: 'm1', startTime: '2026-12-05T06:02:02Z', totalCost: 1, usageDetails: { input: 10, output: 10, total: 20 }, output: JSON.stringify({ role: 'assistant', content: 'hi' }) },
    ],
    { hints: { extraNoisePatterns: ['telemetry-wrapper'] } },
  );
  assert.equal(noiseChildConv.steps.length, 1);
  const noiseChildCost = calculateConversationsCost([noiseChildConv], { currency: 'CNY', usdToCny: 7, models: [] });
  assert.ok(Math.abs(noiseChildCost.totalCostUsd - 1) < 1e-9, 'GENERATION inside extraNoisePatterns wrapper must be preserved & billed');

  // 5. Parallel generations: direct child TOOL of G1 attaches to G1 ({n:1}) even when G2 starts between G1 and T
  const parGenConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-pg', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:03:00Z' },
    { id: 'g1', traceId: 'tr-pg', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T06:03:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'lookup', args: { n: 1 } }] }) },
    { id: 'g2', traceId: 'tr-pg', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T06:03:02Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c2', name: 'lookup', args: { n: 2 } }] }) },
    { id: 't1', traceId: 'tr-pg', parentObservationId: 'g1', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T06:03:03Z', output: JSON.stringify({ content: 'ok', status: 'success' }) },
  ]);
  assert.equal(parGenConv.steps[0].tools.length, 1);
  assert.equal(parGenConv.steps[0].tools[0].args.n, 1, 'direct child TOOL of G1 must bind to G1 and get {n:1}');
  assert.equal(parGenConv.steps[1].tools.length, 0);

  // 6. Explicit empty input `{}` vs absent input + multi-candidate ambiguity guard
  const emptyInConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-ei', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:04:00Z' },
    { id: 'g', traceId: 'tr-ei', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T06:04:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'ca', name: 'lookup', args: { n: 1 } }, { id: 'cb', name: 'lookup', args: {} }] }) },
    { id: 't1', traceId: 'tr-ei', parentObservationId: 'r', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T06:04:02Z', input: {}, output: 'ok1' },
    { id: 't2', traceId: 'tr-ei', parentObservationId: 'r', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T06:04:03Z', output: 'ok2' },
  ]);
  assert.deepEqual(emptyInConv.steps[0].tools[0].args, {}, 'explicit input:{} must stay {}');
  assert.deepEqual(emptyInConv.steps[0].tools[1].args, { n: 1 }, 'absent input tool must claim remaining {n:1}');

  const ambigConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-am', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:04:10Z' },
    { id: 'g', traceId: 'tr-am', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T06:04:11Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'ca', name: 'lookup', args: { n: 1 } }, { id: 'cb', name: 'lookup', args: { n: 2 } }] }) },
    { id: 't1', traceId: 'tr-am', parentObservationId: 'r', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T06:04:12Z', output: 'ok1' },
    { id: 't2', traceId: 'tr-am', parentObservationId: 'r', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T06:04:13Z', output: 'ok2' },
  ]);
  assert.deepEqual(ambigConv.steps[0].tools[0].args, {}, 'ambiguous distinct keyless candidates must remain unknown');
  assert.deepEqual(ambigConv.steps[0].tools[1].args, {});

  // 7. Media guards: single user message parent rejected, SPAN:tools root direct child tool, nested model->tools->G, URL-only opening lookup, subagent input upgraded by T2
  const singleUserParentConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-su', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:05:00Z' },
    { id: 'tw', traceId: 'tr-su', parentObservationId: 'r', type: 'SPAN', name: 'tools', startTime: '2026-12-05T06:05:01Z', output: JSON.stringify({ role: 'user', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=user_only_img|source=base64_data_uri@@@' }] }) },
    { id: 'tl', traceId: 'tr-su', parentObservationId: 'tw', type: 'TOOL', name: 'lookup', startTime: '2026-12-05T06:05:02Z', output: 'plain' },
  ]);
  assert.equal(singleUserParentConv.steps[0].tools[0].media.length, 0, 'single role:user message in parent output must NOT leak into tool media');

  const rootToolsConv = parseTraceToConversation([
    { id: 'rt', traceId: 'tr-rt', isRootObservation: true, type: 'SPAN', name: 'tools', startTime: '2026-12-05T06:05:10Z', output: JSON.stringify({ messages: [{ role: 'tool', tool_call_id: 'callA', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=root_tools_img|source=base64_data_uri@@@' }] }] }) },
    { id: 'ta', traceId: 'tr-rt', parentObservationId: 'rt', type: 'TOOL', name: 'read_file', metadata: { tool_call_id: 'callA' }, startTime: '2026-12-05T06:05:11Z', output: 'ok' },
  ]);
  assert.equal(rootToolsConv.steps[0].tools[0].media[0]?.mediaId, 'root_tools_img');

  const nestedMwConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-nmw', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:05:20Z' },
    { id: 'mw', traceId: 'tr-nmw', parentObservationId: 'r', type: 'CHAIN', name: 'model', startTime: '2026-12-05T06:05:21Z' },
    { id: 'tw', traceId: 'tr-nmw', parentObservationId: 'mw', type: 'SPAN', name: 'tools', startTime: '2026-12-05T06:05:22Z', output: JSON.stringify({ messages: [{ role: 'tool', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=nested_mw_img|source=base64_data_uri@@@' }] }] }) },
    { id: 'g', traceId: 'tr-nmw', parentObservationId: 'tw', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T06:05:23Z', output: JSON.stringify({ role: 'assistant', content: 'done' }) },
  ]);
  assert.ok(nestedMwConv.allMedia.some((m) => m.mediaId === 'nested_mw_img'), 'nested model->tools->G wrapper media must be preserved');

  const subUpgradeConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-subm', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:06:00Z' },
    { id: 't1', traceId: 'tr-subm', parentObservationId: 'r', type: 'TOOL', name: 'delegate', startTime: '2026-12-05T06:06:01Z', output: 'delegated' },
    { id: 'sg1', traceId: 'tr-subm', parentObservationId: 't1', type: 'GENERATION', name: 'SubLLM', startTime: '2026-12-05T06:06:05Z', input: JSON.stringify([{ role: 'user', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=shared_M|source=base64_data_uri@@@' }] }]), output: JSON.stringify({ role: 'assistant', content: 'checked' }) },
    { id: 't2', traceId: 'tr-subm', parentObservationId: 'r', type: 'TOOL', name: 'generate_image', startTime: '2026-12-05T06:06:03Z', input: JSON.stringify({ file_path: 'outputs/m.png' }), output: JSON.stringify({ content: '@@@langfuseMedia:type=image/png|id=shared_M|source=base64_data_uri@@@' }) },
  ]);
  const galleryM = subUpgradeConv.allMedia.find((m) => m.mediaId === 'shared_M');
  assert.ok(galleryM);
  assert.equal(galleryM.pathHint, 'outputs/m.png', 'outer producer tool T2 must upgrade subagent input entry in gallery');
  assert.equal(subUpgradeConv.steps[0].tools[0].subagentConversation.opening.media[0].stepIndex, 0, 'subagent opening input keeps stepIndex 0');

  // 7b. URL-only opening attachment matches real mediaId entry collected by tool (before synthesizing url: fallback ID)
  const urlOnlyOpeningConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'tr-uo',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T06:06:10Z',
      input: JSON.stringify({
        messages: [
          {
            role: 'user',
            content: '用户需求：改图\n本轮输入图片：\n- 图1（sketch.png）：`"https://cdn.example.com/u/sketch.png"`',
          },
        ],
      }),
    },
    {
      id: 't1',
      traceId: 'tr-uo',
      parentObservationId: 'r',
      type: 'TOOL',
      name: 'read_image',
      startTime: '2026-12-05T06:06:11Z',
      output: JSON.stringify({
        artifact: {
          kind: 'image',
          images: [{ name: 'sketch.png', mediaId: 'real_id_A', url: 'https://cdn.example.com/u/sketch.png' }],
        },
      }),
    },
  ]);
  // Check findMatchingMediaForRef + linkOpeningInputMedia directly even when opening had URL without explicit mediaId
  const urlOnlyUploaded = urlOnlyOpeningConv.opening.uploadedImages[0];
  assert.ok(urlOnlyUploaded && urlOnlyUploaded.url === 'https://cdn.example.com/u/sketch.png');

  // 8. finalAnswer: root output.messages pending tool_calls overrides earlier clean generation; pre-indexed stub does not distort chronological last generation
  const rootPendingConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'tr-rp',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      level: 'DEFAULT',
      statusMessage: 'completed without exception',
      startTime: '2026-12-05T06:07:00Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: '查库存' },
          { role: 'assistant', content: '开始查询' },
          { role: 'assistant', content: '正在查', tool_calls: [{ id: 'c1', name: 'lookup', args: {} }] },
        ],
      }),
    },
    { id: 'g1', traceId: 'tr-rp', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T06:07:01Z', output: JSON.stringify({ role: 'assistant', content: '开始查询' }) },
  ]);
  assert.equal(rootPendingConv.finalAnswer, '', 'root output.messages pending tool_calls must take precedence over earlier clean G1');
  assert.equal(rootPendingConv.traceError, null, '"completed without exception" must not produce traceError');

  const earlyToolConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-et', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:08:00Z' },
    { id: 'tb', traceId: 'tr-et', parentObservationId: 'r', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'callB' }, startTime: '2026-12-05T06:08:01Z', output: 'resB' },
    { id: 'g1', traceId: 'tr-et', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T06:08:02Z', output: JSON.stringify({ role: 'assistant', content: '中间说明' }) },
    { id: 'g2', traceId: 'tr-et', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T06:08:03Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'callB', name: 'lookup', args: {} }] }) },
  ]);
  assert.equal(earlyToolConv.finalAnswer, '', 'pre-indexed G2 stub must not make G1 look like the latest generation');

  // 9. updater: commit API 403 + no newer Release -> downloadZipUrl is null (never floating refs/heads/main.zip)
  const updNoSha = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('/commits/')) return { ok: false, status: 403 };
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.9.5', zipball_url: 'https://api.github.com/repos/u/r/zipball/v1.9.5' }) };
      if (s.includes('/main/manifest.json')) return { ok: true, status: 200, json: async () => ({ version: '1.9.6' }) };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(updNoSha.remoteVersion, '1.9.6');
  assert.equal(updNoSha.downloadZipUrl, null, 'must never fall back to floating refs/heads/main.zip');
  assert.equal(updNoSha.downloadTargetUnavailable, true);

  // 10. exporter + pricing: mixed USD + EUR trace notes excluded currency and marks EUR model as 未换算 (never $0.00)
  const mixedConv = parseTraceToConversation([
    { id: 'r', traceId: 'tr-mix', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T06:09:00Z' },
    { id: 'ga', traceId: 'tr-mix', parentObservationId: 'r', type: 'GENERATION', name: 'A', model: 'model-a', startTime: '2026-12-05T06:09:01Z', totalCost: 1, metadata: { currency: 'USD' }, usageDetails: { input: 100, output: 50, total: 150 }, output: JSON.stringify({ role: 'assistant', content: 'a' }) },
    { id: 'gb', traceId: 'tr-mix', parentObservationId: 'r', type: 'GENERATION', name: 'B', model: 'model-b', startTime: '2026-12-05T06:09:02Z', totalCost: 1, metadata: { currency: 'EUR' }, usageDetails: { input: 100, output: 50, total: 150 }, output: JSON.stringify({ role: 'assistant', content: 'b' }) },
    { id: 'gc1', traceId: 'tr-mix', parentObservationId: 'r', type: 'GENERATION', name: 'C1', model: 'model-c', startTime: '2026-12-05T06:09:03Z', totalCost: 2, metadata: { currency: 'USD' }, usageDetails: { input: 100, output: 50, total: 150 }, output: JSON.stringify({ role: 'assistant', content: 'c1' }) },
    { id: 'gc2', traceId: 'tr-mix', parentObservationId: 'r', type: 'GENERATION', name: 'C2', model: 'model-c', startTime: '2026-12-05T06:09:04Z', totalCost: 3, metadata: { currency: 'EUR' }, usageDetails: { input: 100, output: 50, total: 150 }, output: JSON.stringify({ role: 'assistant', content: 'c2' }) },
  ]);
  const mixMd = exportConversationToMarkdown([mixedConv], { pricing: { currency: 'CNY', usdToCny: 7, models: [] } });
  assert.ok(mixMd.includes('已排除不支持的原生币种 EUR'), 'summary must explicitly disclose excluded unsupported currency');
  assert.ok(mixMd.includes('未换算 (EUR)'), 'EUR-only model row must show 未换算 (EUR) instead of $0.00');
  assert.ok(mixMd.includes('部分小计，不含 EUR'), 'mixed-currency model row must be labeled as partial subtotal');
});

test('v1.9.5 Round 6 fixes: root output formats, chronological pre-indexed steps, explicit empty call args, ancestor tools wrapper, media-only sub-scope, release updater, blank env ID, subagent metric rollup, unpriced disclosure, chatPathTemplate guard', async () => {
  // 1. Single-message & direct-array root output with pending tool_calls must keep finalAnswer empty
  const singleMsgRoot = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r6-1a',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T10:00:00Z',
      output: JSON.stringify({ role: 'assistant', content: '正在查询', tool_calls: [{ id: 'c1', name: 'lookup', args: {} }] }),
    },
    { id: 'g1', traceId: 'r6-1a', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T10:00:01Z', output: JSON.stringify({ role: 'assistant', content: '早期回复' }) },
  ]);
  assert.equal(singleMsgRoot.finalAnswer, '', 'single-message root output with pending tool_calls must not fall back to earlier G1');

  const arrayRoot = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r6-1b',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T10:00:00Z',
      output: JSON.stringify([
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c2', name: 'lookup', args: {} }] },
      ]),
    },
    { id: 'g1', traceId: 'r6-1b', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T10:00:01Z', output: JSON.stringify({ role: 'assistant', content: '早期回复' }) },
  ]);
  assert.equal(arrayRoot.finalAnswer, '', 'array root output with pending tool_calls must not fall back to earlier G1');

  // 2. Early T(B) -> G1 -> G2 preserves chronological step numbering [G1=Step1, G2=Step2] and backfills T(B) media stepIndex=2
  const chronoConv = parseTraceToConversation([
    { id: 'r', traceId: 'r6-2', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T10:01:00Z' },
    {
      id: 'tb',
      traceId: 'r6-2',
      parentObservationId: 'r',
      type: 'TOOL',
      name: 'read_file',
      metadata: { tool_call_id: 'callB' },
      startTime: '2026-12-05T10:01:01Z',
      output: JSON.stringify({ content: '@@@langfuseMedia:type=image/png|id=img_b|source=base64_data_uri@@@' }),
    },
    {
      id: 'g1',
      traceId: 'r6-2',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM1',
      startTime: '2026-12-05T10:01:02Z',
      input: JSON.stringify([{ role: 'user', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=open_img|source=base64_data_uri@@@' }] }]),
      output: JSON.stringify({ role: 'assistant', content: 'step 1' }),
    },
    {
      id: 'g2',
      traceId: 'r6-2',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM2',
      startTime: '2026-12-05T10:01:03Z',
      output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'callB', name: 'read_file', args: { file_path: 'b.png' } }] }),
    },
  ]);
  assert.equal(chronoConv.steps.length, 2);
  assert.equal(chronoConv.steps[0].generation.id, 'g1');
  assert.equal(chronoConv.steps[0].stepIndex, 1);
  assert.equal(chronoConv.steps[1].generation.id, 'g2');
  assert.equal(chronoConv.steps[1].stepIndex, 2);
  assert.equal(chronoConv.steps[1].tools[0].id, 'tb');
  assert.equal(chronoConv.allMedia.find((m) => m.mediaId === 'img_b')?.stepIndex, 2);
  assert.ok(chronoConv.opening.media.some((m) => m.mediaId === 'open_img'), 'G1 stays Step 1 so opening media recovery still works');

  // 3. Exact tool_call with explicit function.arguments="{}" wins when T.input is empty, while conflicting T.input:{n:2} is preserved
  const exactEmptyArgsConv = parseTraceToConversation([
    { id: 'r', traceId: 'r6-3', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T10:02:00Z' },
    {
      id: 'g',
      traceId: 'r6-3',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T10:02:01Z',
      output: JSON.stringify({
        role: 'assistant',
        tool_calls: [
          { id: 'callEmpty', type: 'function', function: { name: 'lookup', arguments: '{}' } },
          { id: 'callOmitted', type: 'function', function: { name: 'lookup' } },
        ],
      }),
    },
    { id: 't1', traceId: 'r6-3', parentObservationId: 'r', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'callEmpty' }, startTime: '2026-12-05T10:02:02Z', input: null, output: 'ok' },
    { id: 't2', traceId: 'r6-3', parentObservationId: 'r', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'callOmitted' }, startTime: '2026-12-05T10:02:03Z', input: { n: 2 }, output: 'ok' },
  ]);
  assert.deepEqual(exactEmptyArgsConv.steps[0].tools[0].args, {}, 'explicit "{}" call args must win when T.input is absent');
  assert.deepEqual(exactEmptyArgsConv.steps[0].tools[1].args, { n: 2 }, 'omitted call arguments may fall back to T.input');

  // 4. Ancestor tools wrapper across intermediate SPAN: root -> SPAN tools -> SPAN worker -> TOOL lookup(call A)
  const ancestorToolsConv = parseTraceToConversation([
    { id: 'r', traceId: 'r6-4', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T10:03:00Z' },
    {
      id: 'tw',
      traceId: 'r6-4',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T10:03:01Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', tool_call_id: 'callA', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=anc_m|source=base64_data_uri@@@' }] },
        ],
      }),
    },
    { id: 'wk', traceId: 'r6-4', parentObservationId: 'tw', type: 'SPAN', name: 'worker', startTime: '2026-12-05T10:03:02Z' },
    { id: 'tl', traceId: 'r6-4', parentObservationId: 'wk', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'callA' }, startTime: '2026-12-05T10:03:03Z', output: 'done' },
  ]);
  assert.equal(ancestorToolsConv.steps[0].tools[0].media[0]?.mediaId, 'anc_m', 'tool inside intermediate worker SPAN must inherit media from ancestor tools wrapper');

  // 5. Media-only sub-scope merges allMedia into parent even with 0 steps and no finalAnswer
  const mediaOnlySubConv = parseTraceToConversation([
    { id: 'r', traceId: 'r6-5', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T10:04:00Z' },
    { id: 'task', traceId: 'r6-5', parentObservationId: 'r', type: 'TOOL', name: 'task', startTime: '2026-12-05T10:04:01Z', output: 'ok' },
    { id: 'sub', traceId: 'r6-5', parentObservationId: 'task', type: 'SPAN', name: 'sub_runner', startTime: '2026-12-05T10:04:02Z' },
    {
      id: 'subtw',
      traceId: 'r6-5',
      parentObservationId: 'sub',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T10:04:03Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=sub_only_m|source=base64_data_uri@@@' }] },
        ],
      }),
    },
  ]);
  assert.ok(mediaOnlySubConv.allMedia.some((m) => m.mediaId === 'sub_only_m'), 'media-only sub-scope must merge into top-level allMedia');

  // 6. updater: commit API 403 + newer Release v1.9.6 + branch manifest 1.9.6 selects Release ZIP directly
  const updRel = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('/commits/')) return { ok: false, status: 403 };
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.9.6', html_url: 'https://github.com/u/r/releases/tag/v1.9.6', zipball_url: 'https://api.github.com/repos/u/r/zipball/v1.9.6' }) };
      if (s.includes('/main/manifest.json')) return { ok: true, status: 200, json: async () => ({ version: '1.9.6' }) };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(updRel.hasUpdate, true);
  assert.equal(updRel.remoteVersion, '1.9.6');
  assert.equal(updRel.versionSource, 'release');
  assert.equal(updRel.downloadZipUrl, 'https://api.github.com/repos/u/r/zipball/v1.9.6');
  assert.equal(updRel.downloadTargetUnavailable, false);

  // 7. storage: blank Env 0 ID does not hijack explicit Env 1 id='env-1' / activeEnvId='env-1'
  const normEnvCfg = normalizeConfig({
    activeEnvId: 'env-1',
    environments: [
      { id: '', name: 'Blank Env', baseUrl: 'http://blank.local', projects: [] },
      { id: 'env-1', name: 'Explicit Env 1', baseUrl: 'http://real.local', projects: [] },
    ],
  });
  assert.notEqual(normEnvCfg.environments[0].id, 'env-1');
  assert.equal(normEnvCfg.environments[1].id, 'env-1');
  assert.equal(normEnvCfg.activeEnvId, 'env-1');
  assert.equal(normEnvCfg.environments.find((e) => e.id === normEnvCfg.activeEnvId)?.name, 'Explicit Env 1');

  // 8. Subagent token & call count rollup into Trace-level metrics & export summary
  const rollupConv = parseTraceToConversation([
    { id: 'r', traceId: 'r6-8', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T10:05:00Z', latency: 5 },
    { id: 'task', traceId: 'r6-8', parentObservationId: 'r', type: 'TOOL', name: 'task', startTime: '2026-12-05T10:05:01Z', latency: 4, output: 'ok' },
    {
      id: 'sg',
      traceId: 'r6-8',
      parentObservationId: 'task',
      type: 'GENERATION',
      name: 'SubLLM',
      model: 'sub-model',
      startTime: '2026-12-05T10:05:02Z',
      latency: 3,
      totalCost: 1,
      usageDetails: { input: 100, output: 0, total: 100 },
      output: JSON.stringify({ role: 'assistant', content: 'sub done' }),
    },
  ]);
  assert.equal(rollupConv.metrics.tokens.total, 100);
  assert.equal(rollupConv.metrics.generationCount, 1);
  assert.equal(rollupConv.metrics.totalLatency, 5, 'wall-clock latency must not be double-counted');
  const rollupMd = exportConversationToMarkdown([rollupConv], { pricing: { currency: 'CNY', usdToCny: 7, models: [] } });
  assert.ok(rollupMd.includes('100') && rollupMd.includes('1 次 LLM 推理'), 'exported MD summary must include rolled-up subagent tokens & generation count');

  // 9. Exporter & pricing: unpriced model B is disclosed as 无价目 / 未计价 while explicit 0-price model stays $0.00
  const unpricedConv = parseTraceToConversation([
    { id: 'r', traceId: 'r6-9', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T10:06:00Z' },
    { id: 'ga', traceId: 'r6-9', parentObservationId: 'r', type: 'GENERATION', name: 'A', model: 'priced-a', startTime: '2026-12-05T10:06:01Z', totalCost: 1, usageDetails: { input: 100, output: 0, total: 100 }, output: JSON.stringify({ role: 'assistant', content: 'a' }) },
    { id: 'gb', traceId: 'r6-9', parentObservationId: 'r', type: 'GENERATION', name: 'B', model: 'unpriced-b', startTime: '2026-12-05T10:06:02Z', usageDetails: { input: 100, output: 0, total: 100 }, output: JSON.stringify({ role: 'assistant', content: 'b' }) },
    { id: 'gz', traceId: 'r6-9', parentObservationId: 'r', type: 'GENERATION', name: 'Z', model: 'free-z', startTime: '2026-12-05T10:06:03Z', usageDetails: { input: 100, output: 0, total: 100 }, output: JSON.stringify({ role: 'assistant', content: 'z' }) },
  ]);
  const pricingWithFree = {
    currency: 'CNY',
    usdToCny: 7,
    models: [{ model: 'free-z', inputPer1m: 0, outputPer1m: 0 }],
  };
  const unpricedCost = calculateConversationsCost([unpricedConv], pricingWithFree);
  assert.equal(unpricedCost.unmatchedCalls, 1);
  assert.equal(unpricedCost.byModel.find((m) => m.model === 'unpriced-b')?.unmatchedCalls, 1);
  assert.equal(unpricedCost.byModel.find((m) => m.model === 'free-z')?.unmatchedCalls, 0);
  const unpricedMd = exportConversationToMarkdown([unpricedConv], { pricing: pricingWithFree });
  assert.ok(unpricedMd.includes('无价目 / 未计价'), 'unpriced model must not display $0.00');
  assert.ok(unpricedMd.includes('缺少单价且无原生费用：unpriced-b'), 'summary must disclose unpriced model');
  const freeRow = unpricedMd.split('\n').find((l) => l.includes('`free-z`'));
  assert.ok(freeRow && !freeRow.includes('无价目'), 'explicit 0-price model must remain priced at 0');

  // 10. url_builder: buildChatPageUrl rejects custom chatPathTemplate missing {chatId}
  assert.equal(
    buildChatPageUrl([{ origin: 'https://chat.example.com', chatPathTemplate: '/room/default' }], 'chat-1234567890ab'),
    '',
    'custom chatPathTemplate without {chatId} must return empty string',
  );
  assert.equal(
    buildChatPageUrl([{ origin: 'https://chat.example.com', chatPathTemplate: '/room/{chatId}' }], 'chat-1234567890ab'),
    'https://chat.example.com/room/chat-1234567890ab',
  );
});

test('v1.9.5 Round 7 fixes: unowned wrapper media salvage, exact-ID over near weak fallback, roleless pending calls, direct root string answer, duplicate call_0 parent binding, first-gen opening recovery, explicit 0 native cost, priceless model skip, historical dup env IDs, nested error dedup & signalCount rollup, release_only updater & atomic snapshot', async () => {
  // 1. Unowned tool-role result media M2 salvaged from tools wrapper with TOOL child (only A has TOOL obs)
  const unownedWrapConv = parseTraceToConversation([
    { id: 'r', traceId: 'r7-1', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T11:00:00Z' },
    {
      id: 'tw',
      traceId: 'r7-1',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T11:00:01Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', tool_call_id: 'callA', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=m1|source=base64_data_uri@@@' }] },
          { role: 'tool', tool_call_id: 'callB', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=m2|source=base64_data_uri@@@' }] },
        ],
      }),
    },
    { id: 'ta', traceId: 'r7-1', parentObservationId: 'tw', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'callA' }, startTime: '2026-12-05T11:00:02Z', output: 'ok' },
  ]);
  assert.deepEqual(unownedWrapConv.steps[0].tools[0].media.map((m) => m.mediaId), ['m1'], 'TOOL A gets only M1');
  assert.ok(unownedWrapConv.allMedia.some((m) => m.mediaId === 'm1'));
  assert.ok(unownedWrapConv.allMedia.some((m) => m.mediaId === 'm2'), 'unowned M2 must be salvaged into allMedia');

  // 2. Outer exact tool_call_id beats nearer single-message weak fallback
  const exactOverWeakConv = parseTraceToConversation([
    { id: 'r', traceId: 'r7-2', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T11:01:00Z' },
    {
      id: 'tw',
      traceId: 'r7-2',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T11:01:01Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', tool_call_id: 'callA', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=img_Y|source=base64_data_uri@@@' }] },
        ],
      }),
    },
    {
      id: 'wk',
      traceId: 'r7-2',
      parentObservationId: 'tw',
      type: 'SPAN',
      name: 'worker',
      startTime: '2026-12-05T11:01:02Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=img_X|source=base64_data_uri@@@' }] },
        ],
      }),
    },
    { id: 'ta', traceId: 'r7-2', parentObservationId: 'wk', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'callA' }, startTime: '2026-12-05T11:01:03Z', output: 'ok' },
  ]);
  assert.equal(exactOverWeakConv.steps[0].tools[0].media[0]?.mediaId, 'img_Y', 'outer exact call_id Y must beat nearer keyless fallback X');

  // 3. Role-less root message with pending tool_calls yields empty finalAnswer
  const rolelessRootConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r7-3',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T11:02:00Z',
      output: JSON.stringify({ content: '正在查', tool_calls: [{ id: 'A', name: 'lookup', args: {} }] }),
    },
    { id: 'g1', traceId: 'r7-3', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T11:02:01Z', output: JSON.stringify({ role: 'assistant', content: '开始查询' }) },
  ]);
  assert.equal(rolelessRootConv.finalAnswer, '', 'role-less pending tool_calls root message must keep finalAnswer empty');

  // 4. Explicit non-empty plain-text root SPAN output wins even after earlier G1 tool_calls
  const rootPlainTextConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r7-4',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T11:03:00Z',
      output: '查询完成，共 3 条',
    },
    { id: 'g1', traceId: 'r7-4', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T11:03:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'A', name: 'lookup', args: {} }] }) },
    { id: 'ta', traceId: 'r7-4', parentObservationId: 'r', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'A' }, startTime: '2026-12-05T11:03:02Z', output: '3 rows' },
  ]);
  assert.equal(rootPlainTextConv.finalAnswer, '查询完成，共 3 条', 'explicit plain-text root output must not be masked by earlier G1 pending tool calls');

  // 5. Duplicate tool_call_id "call_0" across G1 & G2: T1 with parentObservationId=G1 binds to G1 with {n:1}
  const dupCallIdConv = parseTraceToConversation([
    { id: 'r', traceId: 'r7-5', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T11:04:00Z' },
    { id: 'g1', traceId: 'r7-5', parentObservationId: 'r', type: 'GENERATION', name: 'LLM1', startTime: '2026-12-05T11:04:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 1 } }] }) },
    { id: 'g2', traceId: 'r7-5', parentObservationId: 'r', type: 'GENERATION', name: 'LLM2', startTime: '2026-12-05T11:04:02Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 2 } }] }) },
    { id: 't1', traceId: 'r7-5', parentObservationId: 'g1', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'call_0' }, startTime: '2026-12-05T11:04:03Z', output: 'ok' },
  ]);
  assert.equal(dupCallIdConv.steps[0].tools.length, 1);
  assert.deepEqual(dupCallIdConv.steps[0].tools[0].args, { n: 1 }, 'parent-linked T1 must bind to G1 with {n:1} despite G2 reusing call_0');
  assert.equal(dupCallIdConv.steps[1].tools.length, 0);

  // 6. Standalone TOOL before first GENERATION still recovers opening.media from first GENERATION (Step 2)
  const preToolOpeningConv = parseTraceToConversation([
    { id: 'r', traceId: 'r7-6', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T11:05:00Z', input: '文字需求' },
    { id: 't0', traceId: 'r7-6', parentObservationId: 'r', type: 'TOOL', name: 'init_env', startTime: '2026-12-05T11:05:01Z', output: 'ready' },
    {
      id: 'g1',
      traceId: 'r7-6',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM1',
      startTime: '2026-12-05T11:05:02Z',
      input: JSON.stringify([{ role: 'user', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=first_gen_open|source=base64_data_uri@@@' }] }]),
      output: JSON.stringify({ role: 'assistant', content: 'done' }),
    },
  ]);
  assert.equal(preToolOpeningConv.steps[0].stepIndex, 1);
  assert.equal(preToolOpeningConv.steps[1].stepIndex, 2);
  assert.ok(preToolOpeningConv.opening.media.some((m) => m.mediaId === 'first_gen_open'), 'first generation must still recover opening.media even at Step 2');

  // 7. Explicit 0 native cost (`costDetails: { total: 0 }`) is priced at 0 (NOT unmatched)
  const zeroNativeConv = parseTraceToConversation([
    { id: 'r', traceId: 'r7-7', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T11:06:00Z' },
    {
      id: 'g',
      traceId: 'r7-7',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      model: 'zero-native-model',
      metadata: { currency: 'USD' },
      usageDetails: { input: 100, output: 0, total: 100 },
      costDetails: { total: 0 },
      startTime: '2026-12-05T11:06:01Z',
      output: JSON.stringify({ role: 'assistant', content: 'free' }),
    },
  ]);
  const zeroNativeCost = calculateConversationsCost([zeroNativeConv], { currency: 'CNY', usdToCny: 7, models: [] });
  assert.equal(zeroNativeCost.hasCost, true, 'explicit 0 native cost in USD must have hasCost=true');
  assert.equal(zeroNativeCost.unmatchedCalls, 0);
  assert.equal(zeroNativeCost.totalCostUsd, 0);

  // 8. Price-less model row `{"models":[{"model":"B"}]}` is skipped and cannot override real native $1 cost
  const pricelessCfg = normalizePricingConfig({ currency: 'USD', usdToCny: 7, models: [{ model: 'model-b' }] });
  assert.equal(pricelessCfg.models.length, 0, 'price-less model row must be skipped during normalization');
  const nativeBConv = parseTraceToConversation([
    { id: 'r', traceId: 'r7-8', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T11:07:00Z' },
    { id: 'g', traceId: 'r7-8', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', model: 'model-b', totalCost: 1, usageDetails: { input: 100, output: 0, total: 100 }, startTime: '2026-12-05T11:07:01Z', output: JSON.stringify({ role: 'assistant', content: 'ok' }) },
  ]);
  const nativeBCost = calculateConversationsCost([nativeBConv], { currency: 'USD', usdToCny: 7, models: [{ model: 'model-b' }] });
  assert.equal(nativeBCost.hasCost, true);
  assert.ok(Math.abs(nativeBCost.totalCostUsd - 1) < 1e-9, 'price-less row must not overwrite native $1 cost with $0');

  // 9. Historical duplicate env IDs (`qa`, `qa`, `qa-2` with `activeEnvId: "qa-2"`) preserve `qa-2` on third env
  const histDupCfg = normalizeConfig({
    activeEnvId: 'qa-2',
    environments: [
      { id: 'qa', name: 'QA 1', baseUrl: 'http://qa1.local', projects: [] },
      { id: 'qa', name: 'QA 2', baseUrl: 'http://qa2.local', projects: [] },
      { id: 'qa-2', name: 'Prod', baseUrl: 'http://prod.local', projects: [] },
    ],
  });
  assert.deepEqual(histDupCfg.environments.map((e) => e.id), ['qa', 'qa-3', 'qa-2']);
  assert.equal(histDupCfg.activeEnvId, 'qa-2');
  assert.equal(histDupCfg.environments.find((e) => e.id === histDupCfg.activeEnvId)?.name, 'Prod');

  // 10. Nested ERROR root TOOL with successful child GENERATION counts error once & rolls up signalCount
  const nestedErrConv = parseTraceToConversation([
    { id: 'rt', traceId: 'r7-10', isRootObservation: true, type: 'TOOL', name: 'task', level: 'ERROR', statusMessage: 'failed', startTime: '2026-12-05T11:08:00Z' },
    { id: 'sg', traceId: 'r7-10', parentObservationId: 'rt', type: 'GENERATION', name: 'SubLLM', startTime: '2026-12-05T11:08:01Z', output: JSON.stringify({ role: 'assistant', content: 'ok' }) },
  ]);
  assert.equal(nestedErrConv.metrics.errorCount, 1, 'shared ERROR root TOOL/subRoot must be counted once, not twice');
  assert.equal(nestedErrConv.metrics.generationCount, 1);
  assert.equal(nestedErrConv.metrics.toolCount, 1);
  assert.equal(nestedErrConv.metrics.signalCount, 2, 'signalCount must roll up sub-scope signals consistently');
  assert.equal(nestedErrConv.localMetrics.signalCount, 1);

  // 11. updater: older Release v1.9.4 only (commit + manifest failed) marks versionUnknown=true & branchVersionUnknown=true
  const updOldRelOnly = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.9.4', zipball_url: 'https://api.github.com/repos/u/r/zipball/v1.9.4' }) };
      return { ok: false, status: 403 };
    },
  });
  assert.equal(updOldRelOnly.hasUpdate, false);
  assert.equal(updOldRelOnly.versionUnknown, true, 'older Release alone cannot prove configured branch is up-to-date');
  assert.equal(updOldRelOnly.branchVersionUnknown, true);
  assert.equal(updOldRelOnly.versionSource, 'release_only');

  // 12. url_builder: buildViewerParams includes envId
  assert.ok(buildViewerParams({ envId: 'env-b', baseUrl: 'http://lf.local:3000', traceId: 't1' }).includes('envId=env-b'));

  // 13. storage: loadConfigSnapshot returns paired config + revision from single storage get
  const origChrome = globalThis.chrome;
  try {
    const store = {};
    globalThis.chrome = {
      storage: {
        local: {
          get: async (keys) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (obj) => { Object.assign(store, obj); },
        },
      },
    };
    const { revision: r1 } = await saveConfigWithRevision({ activeEnvId: 'e1', environments: [{ id: 'e1', name: 'E1', baseUrl: 'http://e1.local', projects: [] }] });
    const snap = await loadConfigSnapshot();
    assert.equal(snap.revision, r1);
    assert.equal(snap.config.activeEnvId, 'e1');
  } finally {
    globalThis.chrome = origChrome;
  }
});

test('v1.9.5 Round 8 fixes: partial pricing, strict cost parsing, per-step callId reserve, ambiguous duplicate ID, per-wrapper salvage & step, TOOL subRoot finalAnswer, roleless model msg, error obs dedup, complete-key project ranking, storage bootstrap/conflict, updater unknown commit/release', async () => {
  // 1. Partial pricing row (outputPer1k only) must NOT fabricate $0 for input tokens or mask native cost
  const partialPrice = parsePricingJsonText(JSON.stringify({
    currency: 'USD',
    models: [{ model: 'B', outputPer1k: 2 }],
  }));
  assert.equal(partialPrice.models[0].inputPer1k, null, 'missing inputPer1k stays null');
  assert.equal(partialPrice.models[0].outputPer1k, 2);
  const partialFallbackNative = calculateGenerationCost(
    { model: 'B', usage: { input: 100, output: 0 }, hasNativeCost: true, langfuseCost: 1, langfuseCostCurrency: 'USD' },
    partialPrice,
  );
  assert.equal(partialFallbackNative.source, 'langfuse');
  assert.equal(partialFallbackNative.hasCost, true);
  assert.equal(partialFallbackNative.costUsd, 1);
  const partialNoNative = calculateGenerationCost(
    { model: 'B', usage: { input: 100, output: 0 }, hasNativeCost: false },
    partialPrice,
  );
  assert.equal(partialNoNative.hasCost, false);
  assert.equal(partialNoNative.matchedBy, 'unmatched');
  // Explicit 0 inputPer1k still prices locally at $0
  const explicitFreeIn = parsePricingJsonText(JSON.stringify({
    currency: 'USD',
    models: [{ model: 'B', inputPer1k: 0, outputPer1k: 2 }],
  }));
  const freeInCost = calculateGenerationCost(
    { model: 'B', usage: { input: 100, output: 0 }, hasNativeCost: true, langfuseCost: 1, langfuseCostCurrency: 'USD' },
    explicitFreeIn,
  );
  assert.equal(freeInCost.source, 'local_pricing');
  assert.equal(freeInCost.costUsd, 0);

  // 2. Invalid/blank cost & boolean unit prices must NOT masquerade as explicit 0
  assert.throws(
    () => parsePricingJsonText(JSON.stringify({ currency: 'USD', models: [{ model: 'X', inputPer1k: false }] })),
    /未解析到有效的 models 单价行/,
    'boolean false unit price must be rejected, not coerced to 0',
  );
  const blankNativeConv = parseTraceToConversation([
    { id: 'r', traceId: 'r8-2', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T12:00:00Z' },
    {
      id: 'g1',
      traceId: 'r8-2',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      model: 'M-unlisted',
      startTime: '2026-12-05T12:00:01Z',
      usageDetails: { input: 100, output: 50 },
      calculatedTotalCost: '   ',
      costDetails: { total: 1 },
      output: JSON.stringify({ role: 'assistant', content: 'ok' }),
    },
  ]);
  const blankGen = blankNativeConv.steps[0].generation;
  assert.equal(blankGen.hasNativeCost, true);
  assert.equal(blankGen.langfuseCost, 1, 'blank calculatedTotalCost must fall through to costDetails.total=1');

  // 3. Per-step callId reservation: T1(call_0) under G1 must NOT block keyless T2 under G2 (which also declared call_0)
  const dupReserveConv = parseTraceToConversation([
    { id: 'r', traceId: 'r8-3', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T12:01:00Z' },
    {
      id: 'g1',
      traceId: 'r8-3',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G1',
      startTime: '2026-12-05T12:01:01Z',
      output: JSON.stringify({ role: 'assistant', content: '', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 1 } }] }),
    },
    {
      id: 't1',
      traceId: 'r8-3',
      parentObservationId: 'g1',
      type: 'TOOL',
      name: 'lookup',
      metadata: { tool_call_id: 'call_0' },
      startTime: '2026-12-05T12:01:02Z',
      output: 'r1',
    },
    {
      id: 'g2',
      traceId: 'r8-3',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G2',
      startTime: '2026-12-05T12:01:03Z',
      output: JSON.stringify({ role: 'assistant', content: '', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 2 } }] }),
    },
    {
      id: 't2',
      traceId: 'r8-3',
      parentObservationId: 'g2',
      type: 'TOOL',
      name: 'lookup',
      startTime: '2026-12-05T12:01:04Z',
      output: 'r2',
    },
  ]);
  assert.deepEqual(dupReserveConv.steps[0].tools[0].args, { n: 1 });
  assert.deepEqual(dupReserveConv.steps[1].tools[0].args, { n: 2 }, 'T2 under G2 must recover {n:2}');

  // 4. Duplicate call_0 before G1 & G2: disambiguate via tool name / own args; keep standalone when still ambiguous
  const disambigConv = parseTraceToConversation([
    { id: 'r', traceId: 'r8-4a', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T12:02:00Z' },
    {
      id: 't',
      traceId: 'r8-4a',
      parentObservationId: 'r',
      type: 'TOOL',
      name: 'lookup',
      metadata: { tool_call_id: 'call_0' },
      input: JSON.stringify({ n: 1 }),
      startTime: '2026-12-05T12:02:01Z',
      output: 'ok',
    },
    {
      id: 'g1',
      traceId: 'r8-4a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G1',
      startTime: '2026-12-05T12:02:02Z',
      output: JSON.stringify({ role: 'assistant', content: '', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 1 } }] }),
    },
    {
      id: 'g2',
      traceId: 'r8-4a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G2',
      startTime: '2026-12-05T12:02:03Z',
      output: JSON.stringify({ role: 'assistant', content: '', tool_calls: [{ id: 'call_0', name: 'save', args: { n: 2 } }] }),
    },
  ]);
  assert.equal(disambigConv.steps[0].generation.id, 'g1');
  assert.equal(disambigConv.steps[0].tools.length, 1, 'T must bind to matching G1(lookup), never future G2(save)');
  assert.deepEqual(disambigConv.steps[0].tools[0].args, { n: 1 });
  assert.equal(disambigConv.steps[1].tools.length, 0);

  const ambigConv = parseTraceToConversation([
    { id: 'r', traceId: 'r8-4b', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T12:02:10Z' },
    {
      id: 't',
      traceId: 'r8-4b',
      parentObservationId: 'r',
      type: 'TOOL',
      name: 'lookup',
      metadata: { tool_call_id: 'call_0' },
      input: JSON.stringify({ n: 99 }),
      startTime: '2026-12-05T12:02:11Z',
      output: 'ok',
    },
    {
      id: 'g1',
      traceId: 'r8-4b',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G1',
      startTime: '2026-12-05T12:02:12Z',
      output: JSON.stringify({ role: 'assistant', content: '', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 1 } }] }),
    },
    {
      id: 'g2',
      traceId: 'r8-4b',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G2',
      startTime: '2026-12-05T12:02:13Z',
      output: JSON.stringify({ role: 'assistant', content: '', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 2 } }] }),
    },
  ]);
  assert.equal(ambigConv.steps[0].generation, null, 'still-ambiguous early T stays standalone');
  assert.deepEqual(ambigConv.steps[0].tools[0].args, { n: 99 }, 'own args preserved without silent overwrite');

  // 5 & 6. Per-wrapper salvage (sibling keyless tool + cross-wrapper same call_id) AND exact wrapper step attribution
  const wrapSalvageConv = parseTraceToConversation([
    { id: 'r', traceId: 'r8-5', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T12:03:00Z' },
    {
      id: 'g1',
      traceId: 'r8-5',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G1',
      startTime: '2026-12-05T12:03:01Z',
      output: JSON.stringify({ role: 'assistant', content: 'step 1', tool_calls: [{ id: 'c1', name: 'lookup', args: {} }] }),
    },
    {
      id: 'w1',
      traceId: 'r8-5',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T12:03:02Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', name: 'lookup', content: '@@@langfuseMedia:type=image|id=m1_full|source=bytes@@@' },
          { role: 'tool', name: 'render', content: '@@@langfuseMedia:type=image|id=m2_unowned|source=bytes@@@' },
        ],
      }),
    },
    {
      id: 't_lookup',
      traceId: 'r8-5',
      parentObservationId: 'w1',
      type: 'TOOL',
      name: 'lookup',
      startTime: '2026-12-05T12:03:03Z',
      output: '@@@langfuseMedia:type=image|id=m1_full|source=bytes@@@',
    },
    {
      id: 'g2',
      traceId: 'r8-5',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G2',
      startTime: '2026-12-05T12:03:04Z',
      output: JSON.stringify({ role: 'assistant', content: 'done text only' }),
    },
  ]);
  const mIds = wrapSalvageConv.allMedia.map((m) => m.mediaId);
  assert.equal(mIds.filter((id) => id === 'm1_full').length, 1, 'identical mediaId in wrapper message must deduplicate cleanly');
  assert.ok(mIds.includes('m2_unowned'), 'sibling keyless render result M2 must be salvaged');
  assert.equal(
    wrapSalvageConv.allMedia.find((m) => m.mediaId === 'm2_unowned')?.stepIndex,
    1,
    'salvaged M2 from Step 1 wrapper must be attributed to Step 1, NOT trailing Step 2!',
  );
  const htmlNoStep = exportConversationToHtml(
    [{
      traceId: 't-ns',
      opening: { roleLabel: 'Main' },
      steps: [],
      metrics: { totalLatency: 1, llmLatency: 0, toolLatency: 0, tokens: { input: 0, output: 0, cacheRead: 0, total: 0, cacheHitRate: 0 }, generationCount: 0, toolCount: 0, noiseCount: 0, errorCount: 0 },
      allMedia: [{ stepIndex: 0, label: 'tools 输出图片', url: 'https://cdn.example.com/u.png' }],
    }],
    { sessionId: 's-ns' },
  );
  assert.ok(!htmlNoStep.includes('Step 0'), 'unknown stepIndex 0 must omit Step prefix in HTML gallery');
  assert.ok(htmlNoStep.includes('tools 输出图片'));

  // Cross-wrapper reused call_id: W1 TOOL(call_x) must NOT suppress W2 unowned message(call_x)
  const crossWrapConv = parseTraceToConversation([
    { id: 'r', traceId: 'r8-5b', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T12:03:10Z' },
    {
      id: 'w1',
      traceId: 'r8-5b',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T12:03:11Z',
      output: JSON.stringify({ messages: [{ role: 'tool', tool_call_id: 'call_x', content: '@@@langfuseMedia:type=image|id=w1_real|source=bytes@@@' }] }),
    },
    {
      id: 't1',
      traceId: 'r8-5b',
      parentObservationId: 'w1',
      type: 'TOOL',
      name: 'a',
      metadata: { tool_call_id: 'call_x' },
      startTime: '2026-12-05T12:03:12Z',
      output: '@@@langfuseMedia:type=image|id=w1_real|source=bytes@@@',
    },
    {
      id: 'w2',
      traceId: 'r8-5b',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T12:03:13Z',
      output: JSON.stringify({ messages: [{ role: 'tool', tool_call_id: 'call_x', content: '@@@langfuseMedia:type=image|id=w2_only|source=bytes@@@' }] }),
    },
    {
      id: 't2',
      traceId: 'r8-5b',
      parentObservationId: 'w2',
      type: 'TOOL',
      name: 'b',
      metadata: { tool_call_id: 'call_y' },
      startTime: '2026-12-05T12:03:14Z',
      output: 'text only',
    },
  ]);
  assert.equal(crossWrapConv.allMedia.filter((m) => m.mediaId === 'w1_real').length, 1);
  assert.ok(crossWrapConv.allMedia.some((m) => m.mediaId === 'w2_only'), 'W2 unowned call_x must not be blocked by W1');

  // 7. Root TOOL with plain string output + child GENERATION adopts child finalAnswer and NEVER leaks raw tool string
  const rootToolSubConv = parseTraceToConversation([
    { id: 'rt', traceId: 'r8-7', isRootObservation: true, type: 'TOOL', name: 'agent_tool', startTime: '2026-12-05T12:04:00Z', output: '工具返回 3 行' },
    { id: 'sg', traceId: 'r8-7', parentObservationId: 'rt', type: 'GENERATION', name: 'SubLLM', startTime: '2026-12-05T12:04:01Z', output: JSON.stringify({ role: 'assistant', content: '最终结论' }) },
  ]);
  assert.equal(rootToolSubConv.steps[0].tools[0].subagentConversation.finalAnswer, '最终结论');
  assert.equal(rootToolSubConv.finalAnswer, '最终结论', 'root TOOL adopts sole subagent finalAnswer and must never leak raw tool output');

  // 8. Roleless model messages: completed `{content, tool_calls:[]}` AND pending `content:[text, tool_use]`
  const rolelessCompleted = parseTraceToConversation([
    { id: 'r', traceId: 'r8-8a', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T12:05:00Z', output: JSON.stringify({ content: '查询完成', tool_calls: [] }) },
    { id: 'g1', traceId: 'r8-8a', parentObservationId: 'r', type: 'GENERATION', name: 'G1', startTime: '2026-12-05T12:05:01Z', output: JSON.stringify({ role: 'assistant', content: '开始查询' }) },
  ]);
  assert.equal(rolelessCompleted.finalAnswer, '查询完成');
  const rolelessToolUse = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r8-8b',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T12:05:10Z',
      output: JSON.stringify({ content: [{ type: 'text', text: '准备查询' }, { type: 'tool_use', id: 'u1', name: 'search', input: {} }] }),
    },
    { id: 'g1', traceId: 'r8-8b', parentObservationId: 'r', type: 'GENERATION', name: 'G1', startTime: '2026-12-05T12:05:11Z', output: JSON.stringify({ role: 'assistant', content: '旧回复' }) },
  ]);
  assert.equal(rolelessToolUse.finalAnswer, '', 'roleless content with tool_use block must decide empty finalAnswer');

  // 9. Distinct ERROR observations (Root SPAN + child GENERATION, and two sibling ERROR wrappers) all counted uniquely
  const dualErrConv = parseTraceToConversation([
    { id: 'r', traceId: 'r8-9a', isRootObservation: true, type: 'SPAN', name: 'Root', level: 'ERROR', statusMessage: 'root err', startTime: '2026-12-05T12:06:00Z' },
    { id: 'g', traceId: 'r8-9a', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', level: 'ERROR', statusMessage: 'llm err', startTime: '2026-12-05T12:06:01Z' },
  ]);
  assert.equal(dualErrConv.metrics.errorCount, 2, 'Root SPAN R and child GENERATION G are 2 distinct error observations');
  const twoWrapperErrConv = parseTraceToConversation([
    { id: 'r', traceId: 'r8-9b', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T12:06:10Z' },
    { id: 'w1', traceId: 'r8-9b', parentObservationId: 'r', type: 'SPAN', name: 'W1', level: 'ERROR', statusMessage: 'e1', startTime: '2026-12-05T12:06:11Z' },
    { id: 'w2', traceId: 'r8-9b', parentObservationId: 'r', type: 'SPAN', name: 'W2', level: 'ERROR', statusMessage: 'e2', startTime: '2026-12-05T12:06:12Z' },
  ]);
  assert.equal(twoWrapperErrConv.metrics.errorCount, 2, 'two distinct ERROR wrapper spans must both be counted');

  // 10. findProjectById prefers complete-key entries over incomplete placeholders across same-baseUrl environments
  const rankedCfg = normalizeConfig({
    activeEnvId: 'e1',
    environments: [
      { id: 'e1', name: 'E1', baseUrl: 'http://lf.local:3000', projects: [{ id: 'P', name: 'Incomplete', publicKey: 'pk-only', secretKey: '', enabled: true }] },
      { id: 'e2', name: 'E2', baseUrl: 'http://lf.local:3000', projects: [{ id: 'P', name: 'CompleteDisabled', publicKey: 'pk-ok', secretKey: 'sk-ok', enabled: false }] },
    ],
  });
  const pickedProj = findProjectById(rankedCfg, 'P', 'http://lf.local:3000');
  assert.equal(pickedProj?.env?.id, 'e2');
  assert.equal(pickedProj?.project?.name, 'CompleteDisabled');

  // 11. updater: same branch manifest with failed commit + release APIs + existing lastSeenSha marks commitStatusUnknown/versionUnknown=true
  const updCommitFail = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    lastSeenSha: 'sha1',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('manifest.json')) return { ok: true, status: 200, json: async () => ({ version: '1.9.5' }) };
      return { ok: false, status: 500 };
    },
  });
  assert.equal(updCommitFail.hasUpdate, false);
  assert.equal(updCommitFail.branchVersionUnknown, false);
  assert.equal(updCommitFail.commitStatusUnknown, true);
  assert.equal(updCommitFail.releaseStatusUnknown, true);
  assert.equal(updCommitFail.versionUnknown, true, 'must NOT report up-to-date when commit & release APIs failed');

  // 12. storage: saveConfigWithRevision rejects stale expectedRevision with CONFIG_CONFLICT, and bootstrapLocalIfMissing persists once
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  try {
    const store = {};
    let localJsonBody = JSON.stringify({
      activeEnvId: 'e1',
      environments: [{ id: 'e1', name: 'E1', baseUrl: 'http://e1.local', projects: [{ id: 'pX', name: 'X', publicKey: 'pk-x', secretKey: 'sk-x', enabled: true }] }],
    });
    globalThis.chrome = {
      runtime: { getURL: (f) => `chrome-extension://test/${f}` },
      storage: {
        local: {
          get: async (keys) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (obj) => { Object.assign(store, obj); },
        },
      },
    };
    globalThis.fetch = async () => ({ ok: true, text: async () => localJsonBody });
    const boot1 = await loadConfigSnapshot({ bootstrapLocalIfMissing: true });
    assert.equal(boot1.config.environments[0].projects[0].id, 'pX');
    assert.equal(boot1.revision, 2, 'bootstrapping local JSON persists atomically and advances revision');
    // Editing local JSON on disk afterwards does NOT silently mutate revision 2
    localJsonBody = JSON.stringify({
      activeEnvId: 'e1',
      environments: [{ id: 'e1', name: 'E1', baseUrl: 'http://e1.local', projects: [{ id: 'pY', name: 'Y', publicKey: 'pk-y', secretKey: 'sk-y', enabled: true }] }],
    });
    const boot2 = await loadConfigSnapshot({ bootstrapLocalIfMissing: true });
    assert.equal(boot2.config.environments[0].projects[0].id, 'pX');
    assert.equal(boot2.revision, 2);
    // Optimistic concurrency conflict check
    const saveOk = await saveConfigWithRevision(boot2.config, { expectedRevision: 2 });
    assert.equal(saveOk.revision, 3);
    await assert.rejects(
      () => saveConfigWithRevision(boot2.config, { expectedRevision: 2 }),
      (err) => err?.code === 'CONFIG_CONFLICT',
    );
  } finally {
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
  }
});

test('v1.9.5 Round 9 fixes: legacy v1 input/output=0 migration, total-only tokens, legacy native cost, duplicate call_0 args, nested/keyless wrapper salvage, authoritative media upgrade, TOOL->SPAN:tools finalAnswer, trailing user & structural type=message, ERROR+visual_loaded errorCount, storage & url_builder', () => {
  // 1. Legacy v1 pricing migration converts inputPer1k=0 / outputPer1k=0 to null so missing prices fall back to native cost; v2 explicit 0 stays valid
  const v1Migrated = normalizePricingConfig(
    {
      version: 1,
      currency: 'CNY',
      models: [{ provider: 'p1', model: 'm-legacy', inputPer1k: 0, outputPer1k: 2, cacheReadPer1k: 0, cacheWritePer1k: 0, reasoningPer1k: 0 }],
    },
    { migrateLegacyZeroOptionals: true },
  );
  assert.equal(v1Migrated.version, 2);
  assert.equal(v1Migrated.models[0].inputPer1k, null, 'legacy v1 inputPer1k=0 must migrate to null');
  assert.equal(v1Migrated.models[0].outputPer1k, 2);
  const v1Cost = calculateGenerationCost(
    { provider: 'p1', model: 'm-legacy', usage: { input: 1000, output: 0 }, langfuseCost: 1, hasNativeCost: true },
    v1Migrated,
  );
  assert.equal(v1Cost.source, 'langfuse', 'partial legacy v1 rule must fall back to native cost instead of billing $0');
  assert.equal(v1Cost.costUsd, 1);
  const v2Zero = normalizePricingConfig({
    version: 2,
    currency: 'CNY',
    models: [{ provider: 'p1', model: 'm-free', inputPer1k: 0, outputPer1k: 0 }],
  });
  assert.equal(v2Zero.models[0].inputPer1k, 0, 'explicit v2 inputPer1k=0 must stay 0');
  const v2ZeroCost = calculateGenerationCost({ provider: 'p1', model: 'm-free', usage: { input: 1000, output: 500 } }, v2Zero);
  assert.equal(v2ZeroCost.source, 'local_pricing');
  assert.equal(v2ZeroCost.costCny, 0);

  // 2. Total-only token generation (input/output/cache/reasoning all 0, total > 0) must NOT be billed as $0 local_pricing
  const pricedCfg = normalizePricingConfig({
    version: 2,
    currency: 'USD',
    models: [{ provider: 'p1', model: 'm-priced', inputPer1k: 1, outputPer1k: 2 }],
  });
  const totalOnlyNoNative = calculateGenerationCost(
    { provider: 'p1', model: 'm-priced', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 100 } },
    pricedCfg,
  );
  assert.equal(totalOnlyNoNative.hasCost, false, 'total-only tokens without native cost must stay unmatched');
  assert.equal(totalOnlyNoNative.source, 'none');
  assert.equal(totalOnlyNoNative.matchedBy, 'unmatched');
  const totalOnlyWithNative = calculateGenerationCost(
    { provider: 'p1', model: 'm-priced', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 100 }, langfuseCost: 0.42, hasNativeCost: true },
    pricedCfg,
  );
  assert.equal(totalOnlyWithNative.hasCost, true);
  assert.equal(totalOnlyWithNative.source, 'langfuse');
  assert.equal(totalOnlyWithNative.costUsd, 0.42);

  // 3. Legacy parsed generation object without hasNativeCost prefers positive langfuseCost before zero langfuseCostDetails.total
  const legacyObjCost = calculateGenerationCost(
    { model: 'unlisted', usage: { input: 100, output: 50 }, langfuseCost: 1, langfuseCostDetails: { total: 0 } },
    null,
  );
  assert.equal(legacyObjCost.hasCost, true);
  assert.equal(legacyObjCost.source, 'langfuse');
  assert.equal(legacyObjCost.costUsd, 1, 'positive legacy langfuseCost must win over zero costDetails.total');

  // 4. Duplicate call_0 disambiguation uses tool name + own args before chronological fallback; conflicting own args stay standalone
  const dupCallConv = parseTraceToConversation([
    { id: 'r', traceId: 'r9-4', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T14:00:00Z' },
    {
      id: 'g1',
      traceId: 'r9-4',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T14:00:01Z',
      output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 1 } }] }),
    },
    {
      id: 'g2',
      traceId: 'r9-4',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T14:00:02Z',
      output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 2 } }] }),
    },
    {
      id: 't_match_g1',
      traceId: 'r9-4',
      parentObservationId: 'r',
      type: 'TOOL',
      name: 'lookup',
      metadata: { tool_call_id: 'call_0' },
      startTime: '2026-12-05T14:00:03Z',
      input: JSON.stringify({ n: 1 }),
      output: JSON.stringify({ content: 'res1', status: 'success', tool_call_id: 'call_0' }),
    },
    {
      id: 't_conflict',
      traceId: 'r9-4',
      parentObservationId: 'r',
      type: 'TOOL',
      name: 'lookup',
      metadata: { tool_call_id: 'call_0' },
      startTime: '2026-12-05T14:00:04Z',
      input: JSON.stringify({ n: 99 }),
      output: JSON.stringify({ content: 'res99', status: 'success', tool_call_id: 'call_0' }),
    },
  ]);
  assert.equal(dupCallConv.steps[0].generation.id, 'g1');
  assert.equal(dupCallConv.steps[0].tools.length, 1, 't_match_g1 with matching {n:1} must bind to g1');
  assert.equal(dupCallConv.steps[0].tools[0].id, 't_match_g1');
  assert.equal(dupCallConv.steps[0].tools[0].args.n, 1);
  assert.equal(dupCallConv.steps[1].generation.id, 'g2');
  assert.equal(dupCallConv.steps[1].tools.length, 0, 'conflicting {n:99} must NOT attach to g2');
  assert.equal(dupCallConv.steps[2].generation, null, 'conflicting {n:99} stays standalone step');
  assert.equal(dupCallConv.steps[2].tools[0].id, 't_conflict');
  assert.equal(dupCallConv.steps[2].tools[0].args.n, 99);

  // 5. Nested outer/inner wrapper salvage & keyless same-name 2-message/1-tool salvage
  const nestedWrapConv = parseTraceToConversation([
    { id: 'r', traceId: 'r9-5a', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T14:01:00Z' },
    {
      id: 'outer_w',
      traceId: 'r9-5a',
      parentObservationId: 'r',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-05T14:01:01Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', name: 'render', tool_call_id: 'call_0', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_outer_m2|source=base64_data_uri@@@' }] },
        ],
      }),
    },
    { id: 'inner_w', traceId: 'r9-5a', parentObservationId: 'outer_w', type: 'CHAIN', name: 'tools', startTime: '2026-12-05T14:01:02Z' },
    {
      id: 't_in',
      traceId: 'r9-5a',
      parentObservationId: 'inner_w',
      type: 'TOOL',
      name: 'lookup',
      metadata: { tool_call_id: 'call_0' },
      startTime: '2026-12-05T14:01:03Z',
      output: JSON.stringify({ content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_inner_m1|source=base64_data_uri@@@' }], tool_call_id: 'call_0' }),
    },
  ]);
  const nestedIds = new Set(nestedWrapConv.allMedia.map((m) => m.mediaId));
  assert.ok(nestedIds.has('med_inner_m1'), 'inner tool own media kept');
  assert.ok(nestedIds.has('med_outer_m2'), 'outer wrapper render/call_0 media must be salvaged (not falsely suppressed by inner lookup/call_0)');

  const keyless2of1Conv = parseTraceToConversation([
    { id: 'r', traceId: 'r9-5b', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T14:02:00Z' },
    {
      id: 'w',
      traceId: 'r9-5b',
      parentObservationId: 'r',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-05T14:02:01Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', name: 'lookup', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_k1|source=base64_data_uri@@@' }] },
          { role: 'tool', name: 'lookup', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_k2|source=base64_data_uri@@@' }] },
        ],
      }),
    },
    {
      id: 't1',
      traceId: 'r9-5b',
      parentObservationId: 'w',
      type: 'TOOL',
      name: 'lookup',
      startTime: '2026-12-05T14:02:02Z',
      output: JSON.stringify({ content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_k1|source=base64_data_uri@@@' }] }),
    },
  ]);
  const kIds = new Set(keyless2of1Conv.allMedia.map((m) => m.mediaId));
  assert.ok(kIds.has('med_k1') && kIds.has('med_k2'), 'second keyless lookup message M2 must be salvaged when wrapper has 2 messages and only 1 TOOL');

  // 6. Authoritative wrapper salvage upgrades speculative generation_input gallery attribution without losing G2.newMedia;
  //    and media_wrapper nested under G1 prefers owning G1 over later parallel G2
  const authMediaConv = parseTraceToConversation([
    { id: 'r', traceId: 'r9-6', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T14:03:00Z' },
    {
      id: 'g1',
      traceId: 'r9-6',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T14:03:01Z',
      output: JSON.stringify({
        role: 'assistant',
        tool_calls: [
          { id: 'c_a', name: 'lookup', args: {} },
          { id: 'c_w', name: 'render', args: {} },
        ],
      }),
    },
    {
      id: 'w_render',
      traceId: 'r9-6',
      parentObservationId: 'r',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-05T14:03:02Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', name: 'lookup', tool_call_id: 'c_a', content: 'ok' },
          { role: 'tool', name: 'render', tool_call_id: 'c_w', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_upg|source=base64_data_uri@@@' }] },
        ],
      }),
    },
    {
      id: 't_a',
      traceId: 'r9-6',
      parentObservationId: 'w_render',
      type: 'TOOL',
      name: 'lookup',
      metadata: { tool_call_id: 'c_a' },
      startTime: '2026-12-05T14:03:02.1Z',
      output: JSON.stringify({ content: 'ok', status: 'success', tool_call_id: 'c_a' }),
    },
    {
      id: 'g2',
      traceId: 'r9-6',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T14:03:03Z',
      input: JSON.stringify({
        messages: [
          { role: 'tool', tool_call_id: 'c_w', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_upg|source=base64_data_uri@@@' }] },
        ],
      }),
      output: JSON.stringify({ role: 'assistant', content: 'seen image' }),
    },
    // media_wrapper explicitly parented under g1 whose timestamp is AFTER g2
    {
      id: 'w_under_g1',
      traceId: 'r9-6',
      parentObservationId: 'g1',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-05T14:03:04Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', name: 'render', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_g1_child|source=base64_data_uri@@@' }] },
        ],
      }),
    },
  ]);
  const upgGallery = authMediaConv.allMedia.find((m) => m.mediaId === 'med_upg');
  assert.ok(upgGallery, 'med_upg must appear in allMedia');
  assert.notEqual(upgGallery.source, 'generation_input', 'authoritative wrapper salvage must clear generation_input source');
  assert.equal(upgGallery.stepIndex, 1, 'authoritative wrapper salvage must upgrade med_upg to Step 1');
  assert.equal(upgGallery.obsId, 'w_render');
  assert.ok(authMediaConv.steps[1].generation.newMedia.some((m) => m.mediaId === 'med_upg'), 'G2.newMedia remains visible on Step 2');
  const g1ChildGallery = authMediaConv.allMedia.find((m) => m.mediaId === 'med_g1_child');
  assert.equal(g1ChildGallery?.stepIndex, 1, 'media_wrapper nested under G1 must attribute to Step 1 even after G2 started');

  // 7. TOOL -> sole SPAN:tools("工具返回 3 行") -> GENERATION("最终结论") keeps subagent finalAnswer as "最终结论"
  const subToolsWrapConv = parseTraceToConversation([
    { id: 'r', traceId: 'r9-7', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T14:04:00Z' },
    { id: 't_sub', traceId: 'r9-7', parentObservationId: 'r', type: 'TOOL', name: 'task', startTime: '2026-12-05T14:04:01Z', output: JSON.stringify({ content: 'done', status: 'success' }) },
    { id: 'sp_tools', traceId: 'r9-7', parentObservationId: 't_sub', type: 'SPAN', name: 'tools', startTime: '2026-12-05T14:04:02Z', output: '工具返回 3 行' },
    { id: 'g_sub', traceId: 'r9-7', parentObservationId: 'sp_tools', type: 'GENERATION', name: 'ChatModel', startTime: '2026-12-05T14:04:03Z', output: JSON.stringify({ role: 'assistant', content: '最终结论' }) },
  ]);
  assert.equal(subToolsWrapConv.steps[0].tools[0].subagentConversation?.finalAnswer, '最终结论', 'SPAN:tools output must not override subagent generation finalAnswer');

  // 8. Trailing user turn [user A, assistant A, user B] & structural { type: "message", content: [text, tool_use] } yield empty finalAnswer
  const trailingUserConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r9-8a',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-05T14:05:00Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: '问题 A' },
          { role: 'assistant', content: '答案 A' },
          { role: 'user', content: '问题 B' },
        ],
      }),
    },
    {
      id: 'g1',
      traceId: 'r9-8a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      startTime: '2026-12-05T14:05:01Z',
      input: JSON.stringify({ messages: [{ role: 'user', content: '问题 A' }] }),
      output: JSON.stringify({ role: 'assistant', content: '答案 A' }),
    },
  ]);
  assert.equal(trailingUserConv.finalAnswer, '', 'trailing user turn B after assistant A must NOT fall back to stale answer A');

  const structMsgConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r9-8b',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-05T14:05:10Z',
      output: JSON.stringify({
        messages: [
          { type: 'message', content: [{ type: 'text', text: '旧回复' }] },
          { type: 'message', content: [{ type: 'text', text: '准备调工具' }, { type: 'tool_use', id: 'tu1', name: 'lookup', input: {} }] },
        ],
      }),
    },
  ]);
  assert.equal(structMsgConv.finalAnswer, '', 'structural type="message" with pending tool_use must NOT become finalAnswer');

  // 9. Explicit level="ERROR" TOOL with visual_loaded still increments metrics.errorCount
  const errVisualConv = parseTraceToConversation([
    { id: 'r', traceId: 'r9-9', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T14:06:00Z' },
    { id: 'w', traceId: 'r9-9', parentObservationId: 'r', type: 'CHAIN', name: 'tools', startTime: '2026-12-05T14:06:01Z', output: JSON.stringify({ messages: [{ role: 'tool', tool_call_id: 'cv1', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_v1|source=base64_data_uri@@@' }] }] }) },
    { id: 'tv', traceId: 'r9-9', parentObservationId: 'w', type: 'TOOL', name: 'read_file', level: 'ERROR', metadata: { tool_call_id: 'cv1' }, startTime: '2026-12-05T14:06:02Z', output: JSON.stringify({ content: 'Binary file exceeds maximum preview size', status: 'error', tool_call_id: 'cv1' }) },
  ]);
  assert.equal(errVisualConv.steps[0].tools[0].status, 'visual_loaded');
  assert.equal(errVisualConv.metrics.errorCount, 1, 'TOOL with explicit level=ERROR and visual_loaded must still increment errorCount');

  // 10. storage.js & url_builder.js: findProjectForEntryMode requires complete keys, findProjectById prefers valid baseUrl env, validateRawConfigUrls rejects bad non-empty URLs, buildViewerParams forwards configVersion
  const incompleteModeEnv = {
    id: 'e1',
    baseUrl: 'http://lf.local:3000',
    projects: [
      { id: 'p_empty', name: 'Placeholder', publicKey: '', secretKey: '', enabled: true, entryModes: ['design'] },
      { id: 'p_ready', name: 'Ready', publicKey: 'pk-r', secretKey: 'sk-r', enabled: true, entryModes: ['other'] },
    ],
  };
  assert.equal(findProjectForEntryMode(incompleteModeEnv, 'design')?.id, 'p_ready', 'must skip enabled project with missing keys');

  const emptyActiveCfg = normalizeConfig({
    activeEnvId: 'e_empty',
    environments: [
      { id: 'e_empty', name: 'EmptyActive', baseUrl: '', projects: [{ id: 'P', name: 'NoBase', publicKey: 'pk1', secretKey: 'sk1', enabled: true }] },
      { id: 'e_valid', name: 'ValidEnv', baseUrl: 'http://lf.local:3000', projects: [{ id: 'P', name: 'HasBase', publicKey: 'pk2', secretKey: 'sk2', enabled: true }] },
    ],
  });
  assert.equal(findProjectById(emptyActiveCfg, 'P')?.env?.id, 'e_valid', 'omitted baseUrl must prefer env with valid baseUrl over empty-base active env');

  assert.throws(
    () => validateRawConfigUrls({ environments: [{ id: 'e1', name: 'Test', baseUrl: 'lf.internal:3000' }] }),
    /地址格式无效/,
  );
  assert.throws(
    () => validateRawConfigUrls({ chatSites: [{ origin: 'chat.internal' }] }),
    /站点地址格式无效/,
  );
  assert.doesNotThrow(() =>
    validateRawConfigUrls({
      environments: [{ id: 'e1', name: 'Test', baseUrl: '' }, { id: 'e2', name: 'Ok', baseUrl: 'http://lf.internal:3000' }],
      chatSites: [{ origin: '' }, { origin: 'https://chat.internal' }],
    }),
  );
  assert.ok(buildViewerParams({ traceId: 't1', configVersion: 7 }).includes('configVersion=7'));
});

test('v1.9.5 Round 10 fixes: legacy all-zero row identity, partial/missing usage & exporter wording, call_0/parent conflict, multi-media claimed/roleless salvage, per-message salvage step, repeated user & trailing system finalAnswer, TOOL->SPAN:tools history boundary, nested gen zero latency, apiBaseUrl/JSON validation & initial missing-SHA updater', async () => {
  // 1. Legacy v1 all-zero row retains provider/model identity (legacyZeroPending) and blocks borrowing provider B's price
  const migTwoProv = normalizePricingConfig(
    {
      version: 1,
      currency: 'USD',
      models: [
        { provider: 'A', model: 'M', inputPer1k: 0, outputPer1k: 0, cacheReadPer1k: 0, cacheWritePer1k: 0, reasoningPer1k: 0 },
        { provider: 'B', model: 'M', inputPer1k: 2, outputPer1k: 4 },
      ],
    },
    { migrateLegacyZeroOptionals: true },
  );
  // Persisted/re-normalized v2 preserves legacyZeroPending
  const reNorm = normalizePricingConfig(migTwoProv);
  assert.equal(reNorm.models.find((r) => r.provider === 'A' && r.model === 'M')?.legacyZeroPending, true);
  const costProvA = calculateGenerationCost(
    { provider: 'A', model: 'M', usage: { input: 100, output: 0 }, langfuseCost: 1, hasNativeCost: true },
    reNorm,
  );
  assert.equal(costProvA.source, 'langfuse', 'provider A legacy all-zero row must NOT borrow provider B price');
  assert.equal(costProvA.costUsd, 1);
  const costProvANoNative = calculateGenerationCost(
    { provider: 'A', model: 'M', usage: { input: 100, output: 0 }, hasNativeCost: false },
    reNorm,
  );
  assert.equal(costProvANoNative.hasCost, false);
  const costProvB = calculateGenerationCost(
    { provider: 'B', model: 'M', usage: { input: 100, output: 0 } },
    reNorm,
  );
  assert.equal(costProvB.source, 'local_pricing');
  assert.ok(Math.abs(costProvB.costUsd - 0.2) < 1e-9);

  // 2. Partial token buckets (`input:10, total:100`) & completely missing usage defer to native cost or report "用量明细不足"
  const usdPrice = normalizePricingConfig({
    version: 2,
    currency: 'USD',
    models: [{ provider: 'p1', model: 'B', inputPer1k: 1, outputPer1k: 1 }],
  });
  const partialUsageConv = parseTraceToConversation([
    { id: 'r', traceId: 'r10-2a', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T15:00:00Z' },
    {
      id: 'g_part',
      traceId: 'r10-2a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      model: 'B',
      startTime: '2026-12-05T15:00:01Z',
      usageDetails: { input: 10, total: 100 },
      calculatedTotalCost: 1,
      output: JSON.stringify({ role: 'assistant', content: 'hi' }),
    },
    {
      id: 'g_missing_usage',
      traceId: 'r10-2a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'ChatModel',
      model: 'B',
      startTime: '2026-12-05T15:00:02Z',
      output: JSON.stringify({ role: 'assistant', content: 'done' }),
    },
  ]);
  const cPart = calculateGenerationCost(partialUsageConv.steps[0].generation, usdPrice);
  assert.equal(cPart.source, 'langfuse', 'partial buckets (10 < total 100) must fall back to native 1 USD');
  assert.equal(cPart.costUsd, 1);
  const cMissing = calculateGenerationCost(partialUsageConv.steps[1].generation, usdPrice);
  assert.equal(cMissing.hasCost, false, 'missing usage with no native cost must NOT increment pricedCalls as $0');
  assert.equal(cMissing.unpricedReason, 'insufficient_usage');
  const mdPart = exportConversationToMarkdown([partialUsageConv], { pricing: usdPrice });
  assert.ok(mdPart.includes('用量明细不足'), 'exporter must distinguish insufficient usage from missing price');
  assert.ok(!mdPart.includes('以下模型缺少单价且无原生费用'), 'exporter must NOT mislabel insufficient usage as missing price');

  // 3. Call ID narrowed to G1 with contradicting own args `{n:3}` stays standalone; explicit parent G1 keeps child T without sibling G2 steal
  const conflictConv = parseTraceToConversation([
    { id: 'r', traceId: 'r10-3a', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T15:01:00Z' },
    { id: 'g1', traceId: 'r10-3a', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T15:01:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 1 } }] }) },
    { id: 'g2', traceId: 'r10-3a', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T15:01:02Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_0', name: 'render', args: { n: 2 } }] }) },
    { id: 't_bad', traceId: 'r10-3a', parentObservationId: 'r', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'call_0' }, startTime: '2026-12-05T15:01:03Z', input: JSON.stringify({ n: 3 }), output: 'ok' },
  ]);
  assert.equal(conflictConv.steps[0].tools.length, 0);
  assert.equal(conflictConv.steps[1].tools.length, 0);
  assert.equal(conflictConv.steps[2].generation, null);
  assert.equal(conflictConv.steps[2].tools[0].args.n, 3, 'contradicting own args {n:3} must NOT be overwritten by G1 {n:1}');

  const parentOwnsConv = parseTraceToConversation([
    { id: 'r', traceId: 'r10-3b', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T15:01:10Z' },
    { id: 'g1', traceId: 'r10-3b', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T15:01:11Z', output: JSON.stringify({ role: 'assistant', content: 'working' }) },
    { id: 'g2', traceId: 'r10-3b', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T15:01:12Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_0', name: 'lookup', args: { n: 2 } }] }) },
    { id: 't_child', traceId: 'r10-3b', parentObservationId: 'g1', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'call_0' }, startTime: '2026-12-05T15:01:13Z', input: JSON.stringify({ n: 3 }), output: 'ok' },
  ]);
  assert.equal(parentOwnsConv.steps[0].generation.id, 'g1');
  assert.equal(parentOwnsConv.steps[0].tools[0].id, 't_child', 'explicit child TOOL stays under parent G1');
  assert.equal(parentOwnsConv.steps[0].tools[0].args.n, 3, 'parent G1 child TOOL preserves own args {n:3}');
  assert.equal(parentOwnsConv.steps[1].tools.length, 0, 'sibling G2 must NOT steal G1 child TOOL');

  // 4. Claimed wrapper message containing [M1, M2] still salvages M2 (both keyed & keyless), plus roleless keyless {name, content}
  const extraInClaimedConv = parseTraceToConversation([
    { id: 'r', traceId: 'r10-4', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T15:02:00Z' },
    {
      id: 'w',
      traceId: 'r10-4',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T15:02:01Z',
      output: JSON.stringify({
        messages: [
          {
            role: 'tool',
            name: 'render',
            tool_call_id: 'c1',
            content: [
              { type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_m1|source=base64_data_uri@@@' },
              { type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_m2|source=base64_data_uri@@@' },
            ],
          },
          {
            name: 'render',
            content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_roleless_m3|source=base64_data_uri@@@' }],
          },
        ],
      }),
    },
    {
      id: 't1',
      traceId: 'r10-4',
      parentObservationId: 'w',
      type: 'TOOL',
      name: 'render',
      metadata: { tool_call_id: 'c1' },
      startTime: '2026-12-05T15:02:02Z',
      output: JSON.stringify({ content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_m1|source=base64_data_uri@@@' }], tool_call_id: 'c1' }),
    },
  ]);
  const mIds4 = new Set(extraInClaimedConv.allMedia.map((m) => m.mediaId));
  assert.ok(mIds4.has('med_m1') && mIds4.has('med_m2') && mIds4.has('med_roleless_m3'), 'M2 in claimed message and roleless keyless M3 must both be salvaged');

  // 5. Same wrapper with G1(call a) + G2(call b) attributes salvaged image B strictly to Step 2
  const perMsgStepConv = parseTraceToConversation([
    { id: 'r', traceId: 'r10-5', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T15:03:00Z' },
    { id: 'g1', traceId: 'r10-5', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T15:03:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'a', name: 'lookup', args: {} }] }) },
    { id: 'g2', traceId: 'r10-5', parentObservationId: 'r', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T15:03:02Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'b', name: 'render', args: {} }] }) },
    {
      id: 'w',
      traceId: 'r10-5',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T15:03:03Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', name: 'lookup', tool_call_id: 'a', content: 'ok' },
          { role: 'tool', name: 'render', tool_call_id: 'b', content: [{ type: 'image', base64: '@@@langfuseMedia:type=image/png|id=med_b_step2|source=base64_data_uri@@@' }] },
        ],
      }),
    },
    { id: 'ta', traceId: 'r10-5', parentObservationId: 'w', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'a' }, startTime: '2026-12-05T15:03:04Z', output: JSON.stringify({ content: 'ok', tool_call_id: 'a' }) },
  ]);
  assert.equal(perMsgStepConv.allMedia.find((m) => m.mediaId === 'med_b_step2')?.stepIndex, 2, 'salvaged message b must attribute to Step 2 (G2)');

  // 6. Repeated user text "继续" & trailing system message after user B must NOT fall back to previous turn answer
  const repeatUserConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r10-6a',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-05T15:04:00Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: '继续' },
          { role: 'assistant', content: '答案一' },
          { role: 'user', content: '继续' },
        ],
      }),
    },
    {
      id: 'g1',
      traceId: 'r10-6a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T15:04:01Z',
      input: JSON.stringify({ messages: [{ role: 'user', content: '继续' }] }),
      output: JSON.stringify({ role: 'assistant', content: '答案一' }),
    },
  ]);
  assert.equal(repeatUserConv.finalAnswer, '', 'repeated user text "继续" in new turn must NOT inherit prior "答案一"');

  const trailingSysConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r10-6b',
      isRootObservation: true,
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-05T15:04:10Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: 'A' },
          { role: 'assistant', content: '答案A' },
          { role: 'user', content: 'B' },
          { role: 'system', content: '上下文更新' },
        ],
      }),
    },
    {
      id: 'g1',
      traceId: 'r10-6b',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T15:04:11Z',
      input: JSON.stringify({ messages: [{ role: 'user', content: 'A' }] }),
      output: JSON.stringify({ role: 'assistant', content: '答案A' }),
    },
  ]);
  assert.equal(trailingSysConv.finalAnswer, '', 'trailing system message after user B must NOT bypass turn boundary guard');

  // 7. TOOL -> SPAN:tools(output: [user, assistant(tool_calls), tool]) -> GENERATION("最终结论") keeps subagent finalAnswer === "最终结论"
  const toolsHistConv = parseTraceToConversation([
    { id: 'r', traceId: 'r10-7', isRootObservation: true, type: 'CHAIN', name: 'LangGraph', startTime: '2026-12-05T15:05:00Z' },
    { id: 't_sub', traceId: 'r10-7', parentObservationId: 'r', type: 'TOOL', name: 'task', startTime: '2026-12-05T15:05:01Z', output: 'done' },
    {
      id: 'sp_tools',
      traceId: 'r10-7',
      parentObservationId: 't_sub',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T15:05:02Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: 'A' },
          { role: 'assistant', content: '发起查询', tool_calls: [{ id: 'c1', name: 'q', args: {} }] },
          { role: 'tool', tool_call_id: 'c1', content: '查询结果' },
        ],
      }),
    },
    { id: 'g_sub', traceId: 'r10-7', parentObservationId: 'sp_tools', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T15:05:03Z', output: JSON.stringify({ role: 'assistant', content: '最终结论' }) },
  ]);
  assert.equal(toolsHistConv.steps[0].tools[0].subagentConversation?.finalAnswer, '最终结论', 'trailing tool boundary inside SPAN:tools must NOT scan back into old assistant tool_calls');

  // 8. Nested GENERATION with explicit latency=0 must NOT inherit parent GENERATION's 10s latency
  const nestedZeroLatConv = parseTraceToConversation([
    { id: 'r', traceId: 'r10-8', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T15:06:00Z', latency: 10 },
    { id: 'g1', traceId: 'r10-8', parentObservationId: 'r', type: 'GENERATION', name: 'G1', startTime: '2026-12-05T15:06:00Z', latency: 10, output: JSON.stringify({ role: 'assistant', content: 'a' }) },
    { id: 'g2', traceId: 'r10-8', parentObservationId: 'g1', type: 'GENERATION', name: 'G2', startTime: '2026-12-05T15:06:05Z', endTime: '2026-12-05T15:06:05Z', latency: 0, output: JSON.stringify({ role: 'assistant', content: 'b' }) },
  ]);
  assert.equal(nestedZeroLatConv.steps[1].generation.latency, 0);
  assert.equal(nestedZeroLatConv.metrics.llmLatency, 10, 'nested G2 latency=0 must NOT double-count parent G1 latency');

  // 9. storage.js validates apiBaseUrl and rejects invalid non-empty URLs inside parseConfigJsonText
  assert.throws(
    () => validateRawConfigUrls({ chatSites: [{ origin: 'https://chat.internal', apiBaseUrl: 'api.internal:3000' }] }),
    /后端地址格式无效/,
  );
  assert.throws(
    () =>
      parseConfigJsonText(
        JSON.stringify({
          environments: [
            { id: 'e1', name: 'Ok', baseUrl: 'http://ok.internal:3000', projects: [{ id: 'p1', name: 'P1', publicKey: 'pk', secretKey: 'sk', enabled: true }] },
            { id: 'e2', name: 'Bad', baseUrl: 'bad.internal:3000', projects: [] },
          ],
        }),
      ),
    /地址格式无效/,
  );

  // 10. updater.js: initial check (no lastSeenSha) with 403 commit API + same manifest + 404 release marks commitStatusUnknown & versionUnknown = true
  const updInitNoSha = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    lastSeenSha: '',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('manifest.json')) return { ok: true, status: 200, json: async () => ({ version: '1.9.5' }) };
      if (s.includes('/commits/')) return { ok: false, status: 403 };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(updInitNoSha.hasUpdate, false);
  assert.equal(updInitNoSha.commitStatusUnknown, true, 'initial check without SHA must still mark commitStatusUnknown=true');
  assert.equal(updInitNoSha.versionUnknown, true, 'must NOT report up-to-date when initial commit API failed');
});

test('v1.9.5 Round 11 fixes: pricing round-trip & inconsistent total, strict tool args, distinct wrapper media & dup call_id, finalAnswer idExactMatch/empty-assistant/roleless-tool, business SPAN latency, string chatSites, downgrade updater, slotIdx=0', async () => {
  // 1. Migrated v2 pricing with legacyZeroPending survives JSON export -> parsePricingJsonText round-trip
  const migratedPricing = normalizePricingConfig(
    {
      currency: 'USD',
      models: [
        { provider: 'A', model: 'M', inputPer1k: 0, outputPer1k: 0, cacheReadPer1k: 0, cacheWritePer1k: 0, reasoningPer1k: 0 },
        { provider: 'B', model: 'M', inputPer1k: 2, outputPer1k: 4 },
      ],
    },
    { migrateLegacyZeroOptionals: true },
  );
  const reimportedPricing = parsePricingJsonText(JSON.stringify(migratedPricing));
  const rowA = reimportedPricing.models.find((m) => m.provider === 'A' && m.model === 'M');
  assert.ok(rowA && rowA.legacyZeroPending === true, 'valid v2 legacyZeroPending row must survive JSON re-import');
  const costA = calculateGenerationCost(
    { model: 'M', provider: 'A', usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 100 }, langfuseCost: 1, hasNativeCost: true },
    reimportedPricing,
  );
  assert.equal(costA.source, 'langfuse', 'A/M must keep native 1 USD instead of borrowing B/M');
  assert.equal(costA.costUsd, 1);

  // 2. Inconsistent inclusive total (total < bucketSum, e.g. input:100, cached_tokens:60, total:120) keeps native cost or insufficient_usage
  const incTotalConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r11-2',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T16:00:00Z',
    },
    {
      id: 'g1',
      traceId: 'r11-2',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      providedModelName: 'M',
      startTime: '2026-12-05T16:00:01Z',
      usageDetails: { input: 100, cached_tokens: 60, total: 120 },
      calculatedTotalCost: 1,
      output: JSON.stringify({ role: 'assistant', content: 'ok' }),
    },
    {
      id: 'g2',
      traceId: 'r11-2',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      providedModelName: 'M',
      startTime: '2026-12-05T16:00:02Z',
      usageDetails: { input: 0, output: 0, total: 0 },
      output: JSON.stringify({ role: 'assistant', content: 'zero' }),
    },
  ]);
  assert.equal(incTotalConv.steps[0].generation.usage.hasInconsistentTotal, true);
  assert.equal(incTotalConv.steps[1].generation.usage.hasInconsistentTotal, false);
  const simplePricing = normalizePricingConfig({
    version: 2,
    currency: 'USD',
    models: [{ provider: 'B', model: 'M', inputPer1k: 1, cacheReadPer1k: 1, outputPer1k: 1 }],
  });
  const incCostWithNative = calculateGenerationCost(incTotalConv.steps[0].generation, simplePricing);
  assert.equal(incCostWithNative.source, 'langfuse', 'inconsistent total must preserve native 1 USD');
  assert.equal(incCostWithNative.costUsd, 1);
  const incCostNoNative = calculateGenerationCost({ ...incTotalConv.steps[0].generation, langfuseCost: null, hasNativeCost: false, langfuseCostDetails: null }, simplePricing);
  assert.equal(incCostNoNative.unpricedReason, 'insufficient_usage', 'inconsistent total without native cost must report insufficient_usage');
  const explicitZeroCost = calculateGenerationCost(incTotalConv.steps[1].generation, simplePricing);
  assert.equal(explicitZeroCost.source, 'local_pricing', 'consistent explicit zero usage remains locally billed');
  assert.equal(explicitZeroCost.costUsd, 0);

  // 3. Direct child TOOL of G AND singleton sibling TOOL with conflicting own args preserve TOOL's own input
  const childConflictConv = parseTraceToConversation([
    { id: 'r', traceId: 'r11-3a', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T16:01:00Z' },
    {
      id: 'g1',
      traceId: 'r11-3a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T16:01:01Z',
      output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'lookup', args: { n: 1 } }] }),
    },
    { id: 't1', traceId: 'r11-3a', parentObservationId: 'g1', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'c1' }, startTime: '2026-12-05T16:01:02Z', input: { n: 3 }, output: 'ok' },
  ]);
  assert.equal(childConflictConv.steps.length, 1, 'direct child TOOL keeps parent G step');
  assert.deepEqual(childConflictConv.steps[0].tools[0].args, { n: 3 }, 'direct child TOOL preserves own recorded input {n:3}');

  const sibConflictConv = parseTraceToConversation([
    { id: 'r', traceId: 'r11-3b', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T16:01:10Z' },
    {
      id: 'g1',
      traceId: 'r11-3b',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T16:01:11Z',
      output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'lookup', args: { n: 1 } }] }),
    },
    { id: 't1', traceId: 'r11-3b', parentObservationId: 'r', type: 'TOOL', name: 'lookup', metadata: { tool_call_id: 'c1' }, startTime: '2026-12-05T16:01:12Z', input: { n: 3 }, output: 'ok' },
  ]);
  assert.equal(sibConflictConv.steps.length, 2, 'sibling TOOL with conflicting own args stays standalone step');
  assert.deepEqual(sibConflictConv.steps[1].tools[0].args, { n: 3 }, 'sibling TOOL preserves own recorded input {n:3}');

  // 4. render(c1) own preview M1 + wrapper message delivery M2 (1 vs 1, distinct IDs) keeps BOTH M1 and M2
  const distinctMediaConv = parseTraceToConversation([
    { id: 'r', traceId: 'r11-4', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T16:02:00Z' },
    {
      id: 'g1',
      traceId: 'r11-4',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T16:02:01Z',
      output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'render', args: {} }] }),
    },
    {
      id: 'tw',
      traceId: 'r11-4',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T16:02:02Z',
      output: JSON.stringify({
        messages: [{ role: 'tool', name: 'render', tool_call_id: 'c1', content: '@@@langfuseMedia:type=image/png|id=M2|source=bytes@@@' }],
      }),
    },
    { id: 't1', traceId: 'r11-4', parentObservationId: 'tw', type: 'TOOL', name: 'render', metadata: { tool_call_id: 'c1' }, startTime: '2026-12-05T16:02:02.1Z', output: '@@@langfuseMedia:type=image/png|id=M1|source=bytes@@@' },
  ]);
  const r11mIds = distinctMediaConv.allMedia.map((m) => m.mediaId);
  assert.ok(r11mIds.includes('M1'), 'own preview M1 preserved');
  assert.ok(r11mIds.includes('M2'), 'distinct delivery M2 from wrapper message MUST NOT be dropped as resized duplicate');

  // 5. Duplicate (render, c1) sibling TOOLs T1({n:1}), T2({n:2}) under one wrapper must not cross-claim both messages
  const dupToolMsgConv = parseTraceToConversation([
    { id: 'r', traceId: 'r11-5', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T16:03:00Z' },
    {
      id: 'g1',
      traceId: 'r11-5',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G1',
      startTime: '2026-12-05T16:03:01Z',
      output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'render', args: { n: 1 } }] }),
    },
    {
      id: 'g2',
      traceId: 'r11-5',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'G2',
      startTime: '2026-12-05T16:03:02Z',
      output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'render', args: { n: 2 } }] }),
    },
    {
      id: 'tw',
      traceId: 'r11-5',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T16:03:03Z',
      output: JSON.stringify({
        messages: [
          { role: 'tool', name: 'render', tool_call_id: 'c1', content: '@@@langfuseMedia:type=image/png|id=dup_m1|source=bytes@@@' },
          { role: 'tool', name: 'render', tool_call_id: 'c1', content: '@@@langfuseMedia:type=image/png|id=dup_m2|source=bytes@@@' },
        ],
      }),
    },
    { id: 't1', traceId: 'r11-5', parentObservationId: 'tw', type: 'TOOL', name: 'render', metadata: { tool_call_id: 'c1' }, startTime: '2026-12-05T16:03:03.1Z', input: { n: 1 }, output: 'ok' },
    { id: 't2', traceId: 'r11-5', parentObservationId: 'tw', type: 'TOOL', name: 'render', metadata: { tool_call_id: 'c1' }, startTime: '2026-12-05T16:03:03.2Z', input: { n: 2 }, output: 'ok' },
  ]);
  assert.equal(dupToolMsgConv.steps[0].tools[0].media.length, 0, 'T1 must NOT greedily claim ambiguous duplicate-callId messages');
  assert.equal(dupToolMsgConv.steps[1].tools[0].media.length, 0, 'T2 must NOT greedily claim ambiguous duplicate-callId messages');
  const salvagedM1 = dupToolMsgConv.allMedia.find((m) => m.mediaId === 'dup_m1');
  const salvagedM2 = dupToolMsgConv.allMedia.find((m) => m.mediaId === 'dup_m2');
  assert.ok(salvagedM1 && salvagedM2, 'both ambiguous wrapper images must be salvaged');
  assert.equal(salvagedM1.stepIndex, 0, 'ambiguous salvaged image omits stepIndex');
  assert.equal(salvagedM2.stepIndex, 0, 'ambiguous salvaged image omits stepIndex');

  // 6. finalAnswer: repeated genuine answer with idExactMatch preserved; trailing empty assistant "" blocks prior turn leak
  const repeatedGenuineConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r11-6a',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T16:04:00Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', id: 'u1', content: 'A' },
          { role: 'assistant', content: '收到' },
          { role: 'user', id: 'u2', content: 'B' },
        ],
      }),
    },
    {
      id: 'g1',
      traceId: 'r11-6a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T16:04:01Z',
      input: JSON.stringify([
        { role: 'user', id: 'u1', content: 'A' },
        { role: 'assistant', content: '收到' },
        { role: 'user', id: 'u2', content: 'B' },
      ]),
      output: JSON.stringify({ role: 'assistant', content: '收到' }),
    },
  ]);
  assert.equal(repeatedGenuineConv.finalAnswer, '收到', 'exact user message id match must preserve genuine repeated answer');

  const trailingEmptyAstConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r11-6b',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T16:04:10Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', id: 'u1', content: 'A' },
          { role: 'assistant', content: '答案A' },
          { role: 'user', id: 'u2', content: 'B' },
          { role: 'assistant', content: '' },
        ],
      }),
    },
    {
      id: 'g1',
      traceId: 'r11-6b',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T16:04:11Z',
      input: JSON.stringify([{ role: 'user', id: 'u1', content: 'A' }]),
      output: JSON.stringify({ role: 'assistant', content: '答案A' }),
    },
  ]);
  assert.equal(trailingEmptyAstConv.finalAnswer, '', 'trailing empty assistant message must NOT bypass turn-boundary guard and leak 答案A');

  // 7. Roleless keyless tool result inside SPAN:tools stops reverse scan so child generation answer wins
  const rolelessToolsBoundaryConv = parseTraceToConversation([
    { id: 'r', traceId: 'r11-7', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T16:05:00Z' },
    { id: 't_sub', traceId: 'r11-7', parentObservationId: 'r', type: 'TOOL', name: 'subagent', startTime: '2026-12-05T16:05:01Z' },
    {
      id: 'sp_tools',
      traceId: 'r11-7',
      parentObservationId: 't_sub',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T16:05:02Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: 'A' },
          { role: 'assistant', content: '准备查询' },
          { name: 'lookup', content: '查询结果' },
        ],
      }),
    },
    { id: 'g_sub', traceId: 'r11-7', parentObservationId: 'sp_tools', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T16:05:03Z', output: JSON.stringify({ role: 'assistant', content: '最终结论' }) },
  ]);
  assert.equal(rolelessToolsBoundaryConv.steps[0].tools[0].subagentConversation?.finalAnswer, '最终结论', 'roleless keyless tool result must act as boundary');

  // 8. Shared business SPAN:batch (10s) with 2 child GENERATIONs lacking latency must NOT inherit 10s each (llmLatency stays 0)
  const sharedBatchConv = parseTraceToConversation([
    { id: 'r', traceId: 'r11-8', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T16:06:00Z', latency: 10 },
    { id: 'batch', traceId: 'r11-8', parentObservationId: 'r', type: 'SPAN', name: 'batch', startTime: '2026-12-05T16:06:00Z', latency: 10 },
    { id: 'g1', traceId: 'r11-8', parentObservationId: 'batch', type: 'GENERATION', name: 'G1', startTime: '2026-12-05T16:06:01Z', output: JSON.stringify({ role: 'assistant', content: 'a' }) },
    { id: 'g2', traceId: 'r11-8', parentObservationId: 'batch', type: 'GENERATION', name: 'G2', startTime: '2026-12-05T16:06:05Z', output: JSON.stringify({ role: 'assistant', content: 'b' }) },
  ]);
  assert.equal(sharedBatchConv.steps[0].generation.latency, null);
  assert.equal(sharedBatchConv.steps[1].generation.latency, null);
  assert.equal(sharedBatchConv.metrics.llmLatencyKnown, false);
  assert.equal(sharedBatchConv.metrics.llmLatency, 0, 'business SPAN:batch must NOT be double-counted across child generations');

  // 9. String shorthand chatSites validated identically to normalizeChatSites
  assert.throws(
    () => validateRawConfigUrls({ chatSites: ['chat.internal:3000'] }),
    /站点地址格式无效/,
  );
  assert.throws(
    () => parseConfigJsonText(JSON.stringify({ chatSites: ['chat.internal'], environments: [] })),
    /站点地址格式无效/,
  );
  const validStrSiteCfg = parseConfigJsonText(
    JSON.stringify({
      chatSites: ['http://chat.internal:3000'],
      environments: [
        { id: 'e1', name: 'Ok', baseUrl: 'http://lf.internal:3000', projects: [{ id: 'p1', name: 'P1', publicKey: 'pk', secretKey: 'sk', enabled: true }] },
      ],
    }),
  );
  assert.equal(validStrSiteCfg.chatSites.length, 1);
  assert.equal(validStrSiteCfg.chatSites[0].origin, 'http://chat.internal:3000');

  // 10. Updater excludes downgrade branch commit (manifest 1.9.4 < current 1.9.5) from hasUpdate & downloadZipUrl
  const updDowngrade = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    lastSeenSha: 'oldsha1234567890',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha: 'newsha9999999999', commit: { message: 'old branch commit' } }) };
      if (s.includes('manifest.json')) return { ok: true, status: 200, json: async () => ({ version: '1.9.4' }) };
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.9.5', html_url: 'https://github.com/u/r/releases/tag/v1.9.5' }) };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(updDowngrade.commitChanged, true);
  assert.equal(updDowngrade.hasUpdate, false, 'downgrade branch manifest (1.9.4 < 1.9.5) must NOT trigger hasUpdate');
  assert.equal(updDowngrade.downloadZipUrl, null, 'downgrade branch manifest must NOT advertise downgrade ZIP URL');

  // 11. buildViewerParams preserves projectSlotIdx including 0
  const paramsSlot0 = new URLSearchParams(buildViewerParams({ envId: 'e1', projectId: 'p1', projectSlotIdx: 0, sessionId: 's1' }));
  assert.equal(paramsSlot0.get('projectSlotIdx'), '0', 'projectSlotIdx=0 must serialize cleanly');
  const paramsSlot2 = new URLSearchParams(buildViewerParams({ envId: 'e1', projectId: 'p1', projectSlotIdx: 2, traceId: 't1' }));
  assert.equal(paramsSlot2.get('projectSlotIdx'), '2');
  const paramsNoSlot = new URLSearchParams(buildViewerParams({ envId: 'e1', projectId: 'p1', projectSlotIdx: null, traceId: 't1' }));
  assert.equal(paramsNoSlot.has('projectSlotIdx'), false);
});

test('v1.9.5 Round 12 fixes: ambiguous dual-bucket total, single-msg duplicate call_id, direct tools wrapper media, no-ID full/sliding history finalAnswer, root TOOL finalAnswer, root model_request 10s latency & unknown export, 404 manifest Release preference', async () => {
  // 1. Ambiguous inclusive buckets (input:100, output:100, cached:20, reasoning:20, total:220) -> native cost / insufficient_usage
  const ambigConv = parseTraceToConversation([
    { id: 'r', traceId: 'r12-1', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T17:00:00Z' },
    {
      id: 'g1',
      traceId: 'r12-1',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      providedModelName: 'M',
      startTime: '2026-12-05T17:00:01Z',
      usageDetails: { input: 100, output: 100, cached_tokens: 20, reasoning_tokens: 20, total: 220 },
      calculatedTotalCost: 1,
      output: JSON.stringify({ role: 'assistant', content: 'ok' }),
    },
  ]);
  assert.equal(ambigConv.steps[0].generation.usage.hasInconsistentTotal, true);
  const p12 = normalizePricingConfig({
    version: 2,
    currency: 'USD',
    models: [{ provider: 'P', model: 'M', inputPer1k: 1, cacheReadPer1k: 1, outputPer1k: 10, reasoningPer1k: 10 }],
  });
  const ambigCostNative = calculateGenerationCost(ambigConv.steps[0].generation, p12);
  assert.equal(ambigCostNative.source, 'langfuse');
  assert.equal(ambigCostNative.costUsd, 1, 'ambiguous 2-vector total must keep native 1 USD');
  const ambigCostNoNative = calculateGenerationCost({ ...ambigConv.steps[0].generation, langfuseCost: null, hasNativeCost: false, langfuseCostDetails: null }, p12);
  assert.equal(ambigCostNoNative.unpricedReason, 'insufficient_usage');

  // 2. Single wrapper message with 2 duplicate (render, c1) sibling TOOLs must NOT be claimed by T1/T2; salvaged with stepIndex 0
  const singleMsgDupConv = parseTraceToConversation([
    { id: 'r', traceId: 'r12-2', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T17:01:00Z' },
    { id: 'g1', traceId: 'r12-2', parentObservationId: 'r', type: 'GENERATION', name: 'G1', startTime: '2026-12-05T17:01:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'render', args: { n: 1 } }] }) },
    { id: 'g2', traceId: 'r12-2', parentObservationId: 'r', type: 'GENERATION', name: 'G2', startTime: '2026-12-05T17:01:02Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'render', args: { n: 2 } }] }) },
    {
      id: 'tw',
      traceId: 'r12-2',
      parentObservationId: 'r',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T17:01:03Z',
      output: JSON.stringify({ messages: [{ role: 'tool', name: 'render', tool_call_id: 'c1', content: '@@@langfuseMedia:type=image/png|id=M2_only|source=bytes@@@' }] }),
    },
    { id: 't1', traceId: 'r12-2', parentObservationId: 'tw', type: 'TOOL', name: 'render', metadata: { tool_call_id: 'c1' }, startTime: '2026-12-05T17:01:03.1Z', input: { n: 1 }, output: 'ok' },
    { id: 't2', traceId: 'r12-2', parentObservationId: 'tw', type: 'TOOL', name: 'render', metadata: { tool_call_id: 'c1' }, startTime: '2026-12-05T17:01:03.2Z', input: { n: 2 }, output: 'ok' },
  ]);
  assert.equal(singleMsgDupConv.steps[0].tools[0].media.length, 0);
  assert.equal(singleMsgDupConv.steps[1].tools[0].media.length, 0);
  const salvagedOnly = singleMsgDupConv.allMedia.find((m) => m.mediaId === 'M2_only');
  assert.ok(salvagedOnly, 'unclaimed single message must still be salvaged into allMedia');
  assert.equal(salvagedOnly.stepIndex, 0, 'ambiguous duplicate-callId salvage omits stepIndex');

  // 3. Direct non-message media output on SPAN:tools that ALSO has a child TOOL with own preview M1 keeps BOTH M1 and M2
  const directWrapConv = parseTraceToConversation([
    { id: 'r', traceId: 'r12-3', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T17:02:00Z' },
    { id: 'g1', traceId: 'r12-3', parentObservationId: 'r', type: 'GENERATION', name: 'G1', startTime: '2026-12-05T17:02:01Z', output: JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'c1', name: 'render', args: {} }] }) },
    { id: 'tw', traceId: 'r12-3', parentObservationId: 'r', type: 'SPAN', name: 'tools', startTime: '2026-12-05T17:02:02Z', output: '@@@langfuseMedia:type=image/png|id=M2_direct|source=bytes@@@' },
    { id: 't1', traceId: 'r12-3', parentObservationId: 'tw', type: 'TOOL', name: 'render', metadata: { tool_call_id: 'c1' }, startTime: '2026-12-05T17:02:02.1Z', output: '@@@langfuseMedia:type=image/png|id=M1_preview|source=bytes@@@' },
  ]);
  assert.ok(directWrapConv.allMedia.some((m) => m.mediaId === 'M1_preview'));
  assert.ok(directWrapConv.allMedia.some((m) => m.mediaId === 'M2_direct'), 'direct wrapper token M2 must be salvaged even when child TOOL has M1');

  // 4. No-ID full history exact match (repeated "收到") AND unambiguous sliding-window match both preserve finalAnswer
  const noIdFullHistConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r12-4a',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T17:03:00Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: 'A' },
          { role: 'assistant', content: '收到' },
          { role: 'user', content: 'B' },
        ],
      }),
    },
    {
      id: 'g1',
      traceId: 'r12-4a',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T17:03:01Z',
      input: JSON.stringify([
        { role: 'user', content: 'A' },
        { role: 'assistant', content: '收到' },
        { role: 'user', content: 'B' },
      ]),
      output: JSON.stringify({ role: 'assistant', content: '收到' }),
    },
  ]);
  assert.equal(noIdFullHistConv.finalAnswer, '收到', 'exact no-ID full history match preserves genuine repeated answer');

  const slidingWinConv = parseTraceToConversation([
    {
      id: 'r',
      traceId: 'r12-4b',
      isRootObservation: true,
      type: 'SPAN',
      name: 'Root',
      startTime: '2026-12-05T17:03:10Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: 'A' },
          { role: 'assistant', content: '答A' },
          { role: 'user', content: 'B' },
        ],
      }),
    },
    {
      id: 'g1',
      traceId: 'r12-4b',
      parentObservationId: 'r',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-05T17:03:11Z',
      input: JSON.stringify([{ role: 'user', content: 'B' }]),
      output: JSON.stringify({ role: 'assistant', content: '答B' }),
    },
  ]);
  assert.equal(slidingWinConv.finalAnswer, '答B', 'unambiguous sliding-window suffix on unique user turn B preserves finalAnswer');

  // 5. Root TOOL -> SPAN:tools -> GENERATION propagates validated finalAnswer to top-level finalAnswer
  const rootToolNestedConv = parseTraceToConversation([
    { id: 'rt', traceId: 'r12-5', isRootObservation: true, type: 'TOOL', name: 'agent_tool', startTime: '2026-12-05T17:04:00Z' },
    {
      id: 'tw',
      traceId: 'r12-5',
      parentObservationId: 'rt',
      type: 'SPAN',
      name: 'tools',
      startTime: '2026-12-05T17:04:01Z',
      output: JSON.stringify({
        messages: [
          { role: 'user', content: 'A' },
          { role: 'assistant', content: '准备查询' },
          { name: 'lookup', content: '查询结果' },
        ],
      }),
    },
    { id: 'g', traceId: 'r12-5', parentObservationId: 'tw', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T17:04:02Z', output: JSON.stringify({ role: 'assistant', content: '最终结论' }) },
  ]);
  assert.equal(rootToolNestedConv.finalAnswer, '最终结论', 'root TOOL adopts sole subagent validated finalAnswer');

  // 6. Root SPAN:model_request (10s) with 1 direct child GENERATION inherits 10s; unknown latency exports as 未知
  const rootModelReqConv = parseTraceToConversation([
    { id: 'mr', traceId: 'r12-6', isRootObservation: true, type: 'SPAN', name: 'model_request', startTime: '2026-12-05T17:05:00Z', latency: 10 },
    { id: 'g', traceId: 'r12-6', parentObservationId: 'mr', type: 'GENERATION', name: 'LLM', startTime: '2026-12-05T17:05:00.1Z', output: JSON.stringify({ role: 'assistant', content: 'done' }) },
  ]);
  assert.equal(rootModelReqConv.steps[0].generation.latency, 10, '1-to-1 root SPAN:model_request passes 10s latency to sole child generation');
  assert.equal(rootModelReqConv.metrics.llmLatency, 10);
  const unknownBatchConv = parseTraceToConversation([
    { id: 'r', traceId: 'r12-6b', isRootObservation: true, type: 'SPAN', name: 'Root', startTime: '2026-12-05T17:05:10Z', latency: 10 },
    { id: 'batch', traceId: 'r12-6b', parentObservationId: 'r', type: 'SPAN', name: 'batch', startTime: '2026-12-05T17:05:10Z', latency: 10 },
    { id: 'g1', traceId: 'r12-6b', parentObservationId: 'batch', type: 'GENERATION', name: 'G1', startTime: '2026-12-05T17:05:11Z', output: JSON.stringify({ role: 'assistant', content: 'a' }) },
    { id: 'g2', traceId: 'r12-6b', parentObservationId: 'batch', type: 'GENERATION', name: 'G2', startTime: '2026-12-05T17:05:12Z', output: JSON.stringify({ role: 'assistant', content: 'b' }) },
  ]);
  const mdUnknownLat = exportConversationToMarkdown(unknownBatchConv);
  assert.ok(mdUnknownLat.includes('(未知)') && mdUnknownLat.includes('LLM 未知'), 'unknown generation latency exports as 未知 instead of 0.00s');

  // 7. Updater prefers newer Release (1.9.6) when branch commit manifest returns 404, and refuses 404 commit without newer Release
  const updRelOver404 = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    lastSeenSha: 'oldsha1234567890',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha: 'badsha9999999999', commit: { message: 'moved manifest' } }) };
      if (s.includes('manifest.json')) return { ok: false, status: 404 };
      if (s.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.9.6', html_url: 'https://github.com/u/r/releases/tag/v1.9.6', zipball_url: 'https://api.github.com/repos/u/r/zipball/v1.9.6' }) };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(updRelOver404.hasUpdate, true);
  assert.equal(updRelOver404.versionSource, 'release');
  assert.equal(updRelOver404.remoteVersion, '1.9.6');
  assert.equal(updRelOver404.downloadZipUrl, 'https://api.github.com/repos/u/r/zipball/v1.9.6');

  const upd404NoRel = await checkGithubUpdate({
    githubRepo: 'u/r',
    currentVersion: '1.9.5',
    lastSeenSha: 'oldsha1234567890',
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha: 'badsha9999999999', commit: { message: 'moved manifest' } }) };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(upd404NoRel.commitChanged, true);
  assert.equal(upd404NoRel.hasUpdate, false, 'commit with 404 manifest and no newer Release must NOT be advertised as installable update');
  assert.equal(upd404NoRel.downloadZipUrl, null);
});

test('v1.9.6 inline EVALUATOR, deferred deliver, root deduplication, turn_workspace/previous_deliverables XML & multi-JSON execute scripts', async () => {
  // 1. fetchSessionRootTraces & fetchRecentRootTraces prefer primary CHAIN root over sibling EVALUATOR root sharing traceId
  const sessionRows = [
    // Reverse-chronological order from Langfuse v4: EVALUATOR arrives BEFORE CHAIN:LangGraph!
    {
      id: 'ev-r2',
      traceId: 'trace-inline-1',
      sessionId: 'sess-inline-1',
      type: 'EVALUATOR',
      name: 'quality_verifier',
      isRootObservation: true,
      startTime: '2026-12-07T06:20:00Z',
      endTime: '2026-12-07T06:20:50Z',
      latency: 50,
      metadata: { verify_round: 2, turnId: 'sess-inline-1#1' },
      input: JSON.stringify({ chat_id: 'sess-inline-1', turn_num: 1, verify_round: 2 }),
      output: JSON.stringify({ pass: true, decision: 'PASS', tier: 'A', score: 78, stage1_score: 100, stage2_score: 78, feedback: '光影自然达标' }),
    },
    {
      id: 'ev-r1',
      traceId: 'trace-inline-1',
      sessionId: 'sess-inline-1',
      type: 'EVALUATOR',
      name: 'quality_verifier',
      isRootObservation: true,
      startTime: '2026-12-07T06:17:00Z',
      endTime: '2026-12-07T06:17:45Z',
      latency: 45,
      metadata: { verify_round: 1, turnId: 'sess-inline-1#1' },
      input: JSON.stringify({ chat_id: 'sess-inline-1', turn_num: 1, verify_round: 1 }),
      output: JSON.stringify({ pass: false, decision: 'RETRY_AESTHETIC', tier: 'B', score: 61, stage1_score: 100, stage2_score: 61, feedback: '偏平' }),
    },
    {
      id: 'lg-root-1',
      traceId: 'trace-inline-1',
      sessionId: 'sess-inline-1',
      type: 'CHAIN',
      name: 'LangGraph',
      isRootObservation: true,
      startTime: '2026-12-07T06:14:00Z',
      endTime: '2026-12-07T06:21:00Z',
      latency: 420,
      metadata: { is_langchain_root: true, turnId: 'sess-inline-1#1' },
      input: {
        messages: [
          {
            role: 'user',
            content:
              '做成写实黄昏效果图\n\n<scene>\nentry: image\ndrawMode: pro\n</scene>\n\n<turn_workspace>\n当前轮次：第 1 轮\n本轮执行模式：pro\n本轮生图配额上限：10 次\n</turn_workspace>',
          },
        ],
      },
    },
    {
      id: 'ev-only',
      traceId: 'trace-eval-only',
      sessionId: 'sess-inline-1',
      type: 'EVALUATOR',
      name: 'quality_verifier',
      isRootObservation: true,
      startTime: '2026-12-07T06:25:00Z',
      endTime: '2026-12-07T06:25:30Z',
      latency: 30,
      metadata: { verify_round: 1, turnId: 'sess-inline-1#2' },
      output: JSON.stringify({ pass: true, decision: 'PASS', tier: 'S', score: 100, feedback: '通过' }),
    },
  ];

  const sessRes = await fetchSessionRootTraces({
    baseUrl: 'http://langfuse.example.com',
    publicKey: 'pk-test',
    secretKey: 'sk-test',
    sessionId: 'sess-inline-1',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: sessionRows, meta: { cursor: null } }),
    }),
  });
  assert.equal(sessRes.roots.length, 2, 'must deduplicate sibling EVALUATOR roots into 1 entry per traceId');
  const primaryRoot = sessRes.roots.find((r) => r.traceId === 'trace-inline-1');
  assert.equal(primaryRoot.id, 'lg-root-1', 'CHAIN:LangGraph must outrank sibling EVALUATOR spans');
  assert.equal(primaryRoot._siblingEvaluators.length, 2, 'sibling evaluators preserved in chronological order');
  assert.equal(primaryRoot._siblingEvaluators[0].metadata.verify_round, 1);
  assert.equal(primaryRoot._siblingEvaluators[1].metadata.verify_round, 2);

  const turns = groupSessionTracesByTurn(sessRes.roots);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].traces[0].name, 'LangGraph');
  assert.equal(turns[0].traces[0].roleLabel, '主控 Agent (PRO)');
  assert.equal(turns[0].traces[0].preview, '做成写实黄昏效果图', '<turn_workspace> must not leak into preview');
  assert.equal(turns[0].traces[0].inlineVerdicts.length, 2);
  assert.equal(turns[0].traces[0].inlineVerdicts[1].decision, 'PASS');
  // Standalone EVALUATOR root summarizes cleanly instead of raw JSON
  assert.equal(turns[1].traces[0].role, 'verifier');
  assert.ok(turns[1].traces[0].preview.includes('PASS'));
  assert.ok(turns[1].traces[0].preview.includes('100分'));

  const recentRoots = await fetchRecentRootTraces({
    baseUrl: 'http://langfuse.example.com',
    publicKey: 'pk-test',
    secretKey: 'sk-test',
    limit: 2,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: sessionRows, meta: { cursor: null } }),
    }),
  });
  assert.equal(recentRoots.length, 2);
  assert.equal(recentRoots.find((r) => r.traceId === 'trace-inline-1').id, 'lg-root-1');

  // 2. Opening parser folds <turn_workspace> & <previous_deliverables> and infers drawMode fallback
  const opened = parseOpeningMessage(
    '在左边加一只小猫\n\n<turn_workspace>\n当前轮次：第 5 轮\n本轮执行模式：flash\n本轮生图配额上限：1 次\n</turn_workspace>\n\n<previous_deliverables>\n- 第 4 轮成品（a.png）：`/home/user/workspace/outputs/a.png`\n- 第 3 轮成品（b.png）：`/home/user/workspace/outputs/b.png`\n</previous_deliverables>',
  );
  assert.equal(opened.displayText, '在左边加一只小猫');
  assert.equal(opened.scene?.drawMode, 'flash');
  assert.equal(opened.roleLabel, '主控 Agent (FLASH)');
  assert.ok(opened.contextBlocks.some((b) => b.kind === 'turn_workspace' && b.title.includes('FLASH')));
  assert.ok(opened.contextBlocks.some((b) => b.kind === 'previous_deliverables' && b.title.includes('2 项')));

  // 3. shortenWorkspacePath strips generic dot-hidden session UUID directories & relative extraPrefixes
  assert.equal(
    shortenWorkspacePath('/home/user/workspace/.agent-work/40bc1820-3c68-4389-808e-281f973cb2cb/work/t1/out.png'),
    'work/t1/out.png',
  );
  assert.equal(
    shortenWorkspacePath('.agent-work/40bc1820-3c68-4389-808e-281f973cb2cb/work/t1/look.jpg'),
    'work/t1/look.jpg',
  );
  assert.equal(
    shortenWorkspacePath('/home/user/workspace/custom_ns/proj1/work/a.png', ['custom_ns/*/']),
    'work/a.png',
  );

  // 4. Full inline EVALUATOR + intercepted deliver_deferred + multi-JSON execute + read_file media tagging + latency accounting
  const fullObs = [
    // Deliberately put EVALUATOR first with isRootObservation=true to verify buildTree still picks CHAIN:LangGraph!
    {
      id: 'ev-1',
      parentObservationId: 'missing-middleware-span-1',
      traceId: 'tr-inline-full',
      type: 'EVALUATOR',
      name: 'quality_verifier',
      isRootObservation: true,
      startTime: '2026-12-07T06:01:01.000Z',
      endTime: '2026-12-07T06:01:30.000Z',
      latency: 29,
      metadata: { verify_round: 1, elapsed_ms: 29000, s1_fast_chain: 'prov/model-a', s2_chain: 'prov/model-a' },
      input: JSON.stringify({ turn_num: 1, verify_round: 1 }),
      output: JSON.stringify({
        pass: false,
        decision: 'RETRY_DEFECT',
        tier: 'C',
        score: 75,
        stage1_score: 75,
        stage2_score: null,
        feedback: 'Stage 1 核验发现修补区色差明显',
        issues: [
          { dim: 'A4', score: 1, role: 'req', location: '底部地面', fact: '色差明显', fix: '统一色调' },
          { dim: 'E1', score: 0, role: 'imp', location: '修补边缘', fact: '矩形硬切边', fix: '羽化融合' },
        ],
        rewrite_hints: ['[A4] 底部地面: 统一色调'],
        source: 'verdict.json',
        diag: { l0_ms: 500, stage1_ms: 24000, stage2_ms: 0, total_ms: 25000, stage1_model: 'prov/model-a', stage2_model: null },
      }),
    },
    {
      id: 'root-lg',
      traceId: 'tr-inline-full',
      type: 'CHAIN',
      name: 'LangGraph',
      isRootObservation: true,
      startTime: '2026-12-07T06:00:00.000Z',
      endTime: '2026-12-07T06:03:20.000Z',
      latency: 200,
      metadata: { is_langchain_root: true, turnId: 'chat-inline#1' },
      input: {
        messages: [
          {
            role: 'user',
            content:
              '去掉底部水印\n\n<files>\n{"path":"/home/user/workspace/uploads/base.png","type":"image","name":"base.png"}\n</files>\n\n<turn_workspace>\n当前轮次：第 1 轮\n本轮执行模式：pro\n</turn_workspace>',
          },
        ],
      },
      output: { messages: [{ role: 'assistant', content: '已完成去水印并交付成品。' }] },
    },
    // Step 1: read_file(uploads/base.png) -> visual_loaded + upgraded to 输入原图
    { id: 'm1', parentObservationId: 'root-lg', traceId: 'tr-inline-full', type: 'CHAIN', name: 'model', startTime: '2026-12-07T06:00:01.000Z', latency: 5 },
    {
      id: 'g1',
      parentObservationId: 'm1',
      traceId: 'tr-inline-full',
      type: 'GENERATION',
      name: 'LLM',
      model: 'test-model',
      startTime: '2026-12-07T06:00:01.100Z',
      endTime: '2026-12-07T06:00:06.100Z',
      latency: 5,
      output: JSON.stringify({
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c-rf1', name: 'read_file', args: { file_path: '/home/user/workspace/uploads/base.png' } }],
      }),
    },
    {
      id: 'tw1',
      parentObservationId: 'root-lg',
      traceId: 'tr-inline-full',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-07T06:00:06.200Z',
      endTime: '2026-12-07T06:00:07.200Z',
      latency: 1,
      output: JSON.stringify({
        messages: [
          {
            role: 'tool',
            name: 'read_file',
            tool_call_id: 'c-rf1',
            content: [
              { type: 'text', text: '[图片已缩放]' },
              { type: 'image_url', image_url: { url: '@@@langfuseMedia:type=image/jpeg|id=mid-base|source=base64_data_uri@@@' } },
            ],
          },
        ],
      }),
    },
    {
      id: 't-rf1',
      parentObservationId: 'tw1',
      traceId: 'tr-inline-full',
      type: 'TOOL',
      name: 'read_file',
      startTime: '2026-12-07T06:00:06.300Z',
      endTime: '2026-12-07T06:00:07.300Z',
      latency: 1,
      metadata: { tool_call_id: 'c-rf1' },
      input: "{'file_path': '/home/user/workspace/uploads/base.png'}",
      output: JSON.stringify({ content: "Error: File '/home/user/workspace/uploads/base.png': Binary file exceeds maximum preview size of 512000 bytes", tool_call_id: 'c-rf1' }),
    },
    // Step 2: chained execute (goal.py set && gen.py image) + chained (psr.py structure && imgkit.py look)
    { id: 'm2', parentObservationId: 'root-lg', traceId: 'tr-inline-full', type: 'CHAIN', name: 'model', startTime: '2026-12-07T06:00:10.000Z', latency: 10 },
    {
      id: 'g2',
      parentObservationId: 'm2',
      traceId: 'tr-inline-full',
      type: 'GENERATION',
      name: 'LLM',
      model: 'test-model',
      startTime: '2026-12-07T06:00:10.100Z',
      endTime: '2026-12-07T06:00:20.100Z',
      latency: 10,
      output: JSON.stringify({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c-ex1', name: 'execute', args: { description: '设目标并生图', command: 'python3 goal.py set && python3 gen.py image' } },
          { id: 'c-ex2', name: 'execute', args: { description: '结构对齐与拼图', command: 'python3 psr.py structure && python3 imgkit.py look' } },
        ],
      }),
    },
    { id: 'tw2a', parentObservationId: 'root-lg', traceId: 'tr-inline-full', type: 'CHAIN', name: 'tools', startTime: '2026-12-07T06:00:20.200Z', endTime: '2026-12-07T06:00:50.200Z', latency: 30 },
    {
      id: 't-ex1',
      parentObservationId: 'tw2a',
      traceId: 'tr-inline-full',
      type: 'TOOL',
      name: 'execute',
      startTime: '2026-12-07T06:00:20.200Z',
      endTime: '2026-12-07T06:00:50.200Z',
      latency: 30,
      metadata: { tool_call_id: 'c-ex1' },
      output: JSON.stringify({
        content:
          '{"ok": true, "saved": "goal.json", "deliverable": "无水印效果图", "do": ["无痕去水印"], "keep": ["原地面材质"]}\n' +
          '{"ok": true, "status": "done", "task_id": 9001, "output": "work/t1/v1.png", "quota": {"used": 1, "limit": 10, "remaining": 9}}\n[Command succeeded with exit code 0]',
        tool_call_id: 'c-ex1',
      }),
    },
    { id: 'tw2b', parentObservationId: 'root-lg', traceId: 'tr-inline-full', type: 'CHAIN', name: 'tools', startTime: '2026-12-07T06:00:51.000Z', endTime: '2026-12-07T06:00:55.000Z', latency: 4 },
    {
      id: 't-ex2',
      parentObservationId: 'tw2b',
      traceId: 'tr-inline-full',
      type: 'TOOL',
      name: 'execute',
      startTime: '2026-12-07T06:00:51.000Z',
      endTime: '2026-12-07T06:00:55.000Z',
      latency: 4,
      metadata: { tool_call_id: 'c-ex2' },
      output: JSON.stringify({
        content:
          '{"recall": 0.89, "precision": 0.85, "scale": 1.0, "dx": 0, "dy": 0, "aligned_recall": 0.89, "hints": []}\n' +
          '{"out": "work/t1/look_compare.jpg", "size": [3000, 1200]}\n[Command succeeded with exit code 0]',
        tool_call_id: 'c-ex2',
      }),
    },
    // Step 3: first deliver -> intercepted by middleware (childless CHAIN:tools with deliver_deferred + ev-1!)
    { id: 'm3', parentObservationId: 'root-lg', traceId: 'tr-inline-full', type: 'CHAIN', name: 'model', startTime: '2026-12-07T06:00:56.000Z', latency: 4 },
    {
      id: 'g3',
      parentObservationId: 'm3',
      traceId: 'tr-inline-full',
      type: 'GENERATION',
      name: 'LLM',
      model: 'test-model',
      startTime: '2026-12-07T06:00:56.100Z',
      endTime: '2026-12-07T06:01:00.100Z',
      latency: 4,
      output: JSON.stringify({
        role: 'assistant',
        content: '提交首版成品',
        tool_calls: [{ id: 'c-del1', name: 'deliver', args: { items: [{ path: 'work/t1/v1.png' }] } }],
      }),
    },
    {
      id: 'tw-deferred',
      parentObservationId: 'root-lg',
      traceId: 'tr-inline-full',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-07T06:01:00.500Z',
      endTime: '2026-12-07T06:01:30.500Z',
      latency: 30,
      input: JSON.stringify([{ name: 'deliver', args: { items: [{ path: 'work/t1/v1.png' }] }, id: 'c-del1', type: 'tool_call' }]),
      output: JSON.stringify({
        messages: [
          {
            type: 'tool',
            name: 'deliver',
            tool_call_id: 'c-del1',
            content:
              '[校验器退回意见（第 1 轮验收未通过）]\n- 决策码：RETRY_DEFECT（档位：C，综合分：75，Stage1=75）\n- 总体意见：修补区色差明显\n- 当前本轮剩余生图配额：9/10 次。',
            artifact: { kind: 'deliver_deferred', delta: '待精修重交' },
            status: 'success',
          },
        ],
      }),
    },
    // Step 4: second deliver -> passes Round 2 evaluator (ev-2) and calls inner TOOL:deliver
    { id: 'm4', parentObservationId: 'root-lg', traceId: 'tr-inline-full', type: 'CHAIN', name: 'model', startTime: '2026-12-07T06:01:35.000Z', latency: 6 },
    {
      id: 'g4',
      parentObservationId: 'm4',
      traceId: 'tr-inline-full',
      type: 'GENERATION',
      name: 'LLM',
      model: 'test-model',
      startTime: '2026-12-07T06:01:35.100Z',
      endTime: '2026-12-07T06:01:41.100Z',
      latency: 6,
      output: JSON.stringify({
        role: 'assistant',
        content: '重新交付定稿',
        tool_calls: [{ id: 'c-del2', name: 'deliver', args: { items: [{ path: 'work/t1/v2.png' }] } }],
      }),
    },
    {
      id: 'tw-pass',
      parentObservationId: 'root-lg',
      traceId: 'tr-inline-full',
      type: 'CHAIN',
      name: 'tools',
      startTime: '2026-12-07T06:01:41.500Z',
      endTime: '2026-12-07T06:02:22.000Z',
      latency: 40.5,
    },
    {
      id: 'ev-2',
      parentObservationId: 'missing-middleware-span-2',
      traceId: 'tr-inline-full',
      type: 'EVALUATOR',
      name: 'quality_verifier',
      isRootObservation: true,
      startTime: '2026-12-07T06:01:41.700Z',
      endTime: '2026-12-07T06:02:21.700Z',
      latency: 40,
      metadata: { verify_round: 2, elapsed_ms: 40000, s1_fast_chain: 'prov/model-a', s2_chain: 'prov/model-b' },
      input: JSON.stringify({ turn_num: 1, verify_round: 2 }),
      output: JSON.stringify({
        pass: true,
        decision: 'PASS',
        tier: 'A',
        score: 82,
        stage1_score: 100,
        stage2_score: 82,
        feedback: '整体自然协调，达到交付标准',
        issues: [],
        rewrite_hints: ['可微调细节锐度'],
        source: 'verdict.json',
        diag: {
          l0_ms: 400,
          stage1_ms: 20000,
          stage2_ms: 19000,
          total_ms: 39400,
          stage1_model: 'prov/model-a',
          stage2_model: 'prov/model-b',
          escalated_to_flagship: true,
          anchor_slot: 'int_day',
          s2_subscores: { lighting: 21, material: 20, environment: 20, harmony: 21 },
        },
      }),
    },
    {
      id: 't-del2',
      parentObservationId: 'tw-pass',
      traceId: 'tr-inline-full',
      type: 'TOOL',
      name: 'deliver',
      startTime: '2026-12-07T06:02:21.750Z',
      endTime: '2026-12-07T06:02:22.050Z',
      latency: 0.3,
      metadata: { tool_call_id: 'c-del2' },
      input: "{'items': [{'path': 'work/t1/v2.png'}]}",
      output: JSON.stringify({
        content: '已把 1 项成品交付给用户。',
        tool_call_id: 'c-del2',
        artifact: {
          kind: 'delivery_receipt',
          schemaVersion: 2,
          artifacts: [
            {
              path: '/home/user/workspace/outputs/v1_final.png',
              title: 'v1_final.png',
              kind: 'png',
              size: 123456,
              url: 'https://cdn.example.com/outputs/v1_final.png',
            },
          ],
        },
      }),
    },
  ];

  const conv = parseTraceToConversation(fullObs);
  assert.equal(conv.rootObsId, 'root-lg', 'CHAIN:LangGraph must win over earlier EVALUATOR root');
  assert.equal(conv.verdicts.length, 2);
  assert.equal(conv.verdicts[0].verifyRound, 1);
  assert.equal(conv.verdicts[0].decision, 'RETRY_DEFECT');
  assert.equal(conv.verdicts[0].stage1.scoredItems.length, 2);
  assert.equal(conv.verdicts[0].stage1.isIssuesOnly, true);
  assert.equal(conv.verdicts[1].verifyRound, 2);
  assert.equal(conv.verdicts[1].decision, 'PASS');
  assert.equal(conv.verdicts[1].stage1.isSummaryOnly, true);
  assert.equal(conv.verdicts[1].stage2.triggered, true);
  assert.deepEqual(conv.verdicts[1].stage2.subscores, { lighting: 21, material: 20, environment: 20, harmony: 21 });
  assert.equal(conv.verdict.verifyRound, 2, 'conv.verdict aliases latest verdict');

  // Step 1 read_file opening image promoted to 输入原图
  assert.equal(conv.allMedia[0].tagKind, 'input');
  assert.ok(conv.allMedia[0].label.startsWith('[输入原图]'), 'linked uploads image label must upgrade from [视觉看图] to [输入原图]');

  // Step 2 chained execute tools preserve goal_plan, quota badge, and structure_check
  assert.ok(conv.steps[1].tools[0].badge.text.includes('配额 1/10'));
  assert.equal(conv.steps[1].tools[0].structuredView.kind, 'goal_plan');
  assert.equal(conv.steps[1].tools[0].structuredView.deliverable, '无水印效果图');
  assert.ok(conv.steps[1].tools[1].badge.text.includes('对齐 89%'));
  assert.equal(conv.steps[1].tools[1].structuredView.kind, 'structure_check');

  // Step 3 intercepted childless CHAIN:tools synthesized as deliver_deferred linked to Round 1 evaluator!
  assert.equal(conv.steps[2].tools.length, 1);
  const deferredTool = conv.steps[2].tools[0];
  assert.equal(deferredTool.name, 'deliver');
  assert.equal(deferredTool.status, 'deferred');
  assert.equal(deferredTool.semanticKind, 'deliver_deferred');
  assert.equal(deferredTool.structuredView.kind, 'deliver_deferred');
  assert.equal(deferredTool.structuredView.round, 1);
  assert.equal(deferredTool.evaluatorVerdict?.verifyRound, 1);
  assert.equal(conv.metrics.errorCount, 0, 'deferred quality-gate retry must NOT be counted as tool crash error');

  // Step 4 inner TOOL:deliver linked to Round 2 evaluator!
  assert.equal(conv.steps[3].tools[0].name, 'deliver');
  assert.equal(conv.steps[3].tools[0].evaluatorVerdict?.verifyRound, 2);

  // Latency breakdown sums cleanly to totalLatency without double-counting embedded evaluator latency
  const m = conv.metrics;
  assert.equal(m.evaluatorCount, 2);
  assert.equal(m.evaluatorLatency, 69);
  const sumBar = m.llmLatency + m.executeLatency + m.otherToolLatency + m.evaluatorLatency + m.overheadLatency;
  assert.ok(Math.abs(sumBar - m.totalLatency) < 0.01, `expected latency breakdown sum (${sumBar}) === totalLatency (${m.totalLatency})`);

  // Markdown export includes both verifier rounds, issues table, Stage 2 subscores, and deferred icon
  const md = exportConversationToMarkdown([conv]);
  assert.ok(md.includes('Verifier 验收结果（第 1 轮）'));
  assert.ok(md.includes('Verifier 验收结果（第 2 轮）'));
  assert.ok(md.includes('Stage 1 扣分问题明细'));
  assert.ok(md.includes('Stage 2 写实审美专审'));
  assert.ok(md.includes('🔁 **deliver**'));
  assert.ok(md.includes('验收 1m 9s (2 轮)'));

  // 5. Missing CHAIN:LangGraph root + present EVALUATOR(isRootObservation=true) still builds synthetic root & keeps evaluator!
  const missingRootConv = parseTraceToConversation([
    {
      id: 'orphan-g1',
      parentObservationId: 'unflushed-root',
      traceId: 'tr-missing-root-eval',
      type: 'GENERATION',
      name: 'LLM',
      startTime: '2026-12-07T07:00:01Z',
      endTime: '2026-12-07T07:00:05Z',
      latency: 4,
      input: JSON.stringify([{ role: 'user', content: '渲染效果图\n<turn_workspace>\n本轮执行模式：pro\n</turn_workspace>' }]),
      output: JSON.stringify({ role: 'assistant', content: '正在生成' }),
    },
    {
      id: 'orphan-ev',
      parentObservationId: 'unflushed-mw',
      traceId: 'tr-missing-root-eval',
      type: 'EVALUATOR',
      name: 'quality_verifier',
      isRootObservation: true,
      startTime: '2026-12-07T07:00:06Z',
      endTime: '2026-12-07T07:00:36Z',
      latency: 30,
      metadata: { verify_round: 1 },
      output: JSON.stringify({ pass: true, decision: 'PASS', tier: 'A', score: 74 }),
    },
  ]);
  assert.equal(missingRootConv.isSyntheticRoot, true);
  assert.equal(missingRootConv.opening.displayText, '渲染效果图');
  assert.equal(missingRootConv.steps.length, 1);
  assert.equal(missingRootConv.verdicts.length, 1);
  assert.equal(missingRootConv.verdicts[0].decision, 'PASS');
  assert.ok(normalizeEvaluatorObservation({ id: 'e', type: 'EVALUATOR', output: '{"pass":true}' })?.pass === true);
});

test('v1.9.7: extractUsage aggregates Langfuse v4 tiered/modality usageDetails without double counting', () => {
  const pricing = normalizePricingConfig({
    currency: 'CNY',
    usdToCny: 7,
    unit: 'per_1k',
    points: { label: '点数', unitPriceCny: 0.02, defaultMultiplier: 2 },
    models: [
      {
        provider: 'vendor-a',
        model: 'vendor-a/model-flex',
        inputPer1k: 0.02,
        outputPer1k: 0.1,
        cacheReadPer1k: 0.001,
        cacheWritePer1k: 0,
        profitMultiplier: 2,
      },
    ],
  });

  // 1. Flex-tier Langfuse v4 breakdown where base input=0/output=0 and tokens live in *_flex* keys
  const flexConv = parseTraceToConversation([
    {
      id: 'flex-root',
      traceId: 'tr-flex',
      type: 'CHAIN',
      name: 'LangGraph',
      startTime: '2026-12-08T03:00:00Z',
      endTime: '2026-12-08T03:00:10Z',
      latency: 10,
      input: JSON.stringify([{ role: 'user', content: '画一张测试图' }]),
    },
    {
      id: 'flex-g1',
      parentObservationId: 'flex-root',
      traceId: 'tr-flex',
      type: 'GENERATION',
      name: 'ReasoningChatOpenAI',
      model: 'vendor-a/model-flex',
      startTime: '2026-12-08T03:00:01Z',
      endTime: '2026-12-08T03:00:05Z',
      latency: 4,
      inputUsage: 17098,
      outputUsage: 1637,
      totalUsage: 18735,
      totalCost: 0,
      usageDetails: {
        input: 0,
        output: 0,
        total: 18735,
        input_audio: 0,
        input_flex: 4254,
        input_flex_cache_read: 12844,
        input_flex_cache_creation: 0,
        output_audio: 0,
        output_flex: 845,
        output_flex_reasoning: 792,
      },
      input: JSON.stringify([{ role: 'user', content: '画一张测试图' }]),
      output: JSON.stringify({ role: 'assistant', content: '已完成' }),
    },
    // 2. Priority tier + additive multimodal audio (base + extra === total)
    {
      id: 'flex-g2',
      parentObservationId: 'flex-root',
      traceId: 'tr-flex',
      type: 'GENERATION',
      name: 'ChatOpenAI',
      model: 'vendor-a/model-flex',
      startTime: '2026-12-08T03:00:05Z',
      endTime: '2026-12-08T03:00:07Z',
      latency: 2,
      usageDetails: {
        input: 1000,
        input_audio: 500,
        input_priority_cache_read: 2000,
        output: 200,
        output_audio: 100,
        output_priority_reasoning: 50,
        total: 3850,
      },
      output: JSON.stringify({ role: 'assistant', content: 'ok' }),
    },
    // 3. Inclusive modality sub-breakdown (base input+output already === total -> must NOT double count!)
    {
      id: 'flex-g3',
      parentObservationId: 'flex-root',
      traceId: 'tr-flex',
      type: 'GENERATION',
      name: 'ChatOpenAI',
      model: 'vendor-a/model-flex',
      startTime: '2026-12-08T03:00:07Z',
      endTime: '2026-12-08T03:00:09Z',
      latency: 2,
      usageDetails: {
        input: 1000,
        input_text: 700,
        input_image: 300,
        output: 200,
        output_text: 200,
        total: 1200,
      },
      output: JSON.stringify({ role: 'assistant', content: 'done' }),
    },
  ]);

  const u1 = flexConv.steps[0].generation.usage;
  assert.equal(u1.input, 4254);
  assert.equal(u1.cacheRead, 12844);
  assert.equal(u1.output, 845);
  assert.equal(u1.reasoning, 792);
  assert.equal(u1.total, 18735);
  assert.equal(u1.hasInconsistentTotal, false);

  const c1 = calculateGenerationCost(flexConv.steps[0].generation, pricing);
  assert.equal(c1.matchedBy, 'model');
  assert.ok(c1.costCny > 0.25 && c1.costCny < 0.27, `expected ~0.2616 CNY, got ${c1.costCny}`);
  assert.ok(c1.points > 0, 'flex-tier generation must produce non-zero points');

  const u2 = flexConv.steps[1].generation.usage;
  assert.equal(u2.input, 1500);
  assert.equal(u2.cacheRead, 2000);
  assert.equal(u2.output, 300);
  assert.equal(u2.reasoning, 50);
  assert.equal(u2.total, 3850);
  assert.equal(u2.hasInconsistentTotal, false);

  const u3 = flexConv.steps[2].generation.usage;
  assert.equal(u3.input, 1000, 'inclusive input_text/input_image must not be double counted');
  assert.equal(u3.output, 200, 'inclusive output_text must not be double counted');
  assert.equal(u3.total, 1200);
  assert.equal(u3.hasInconsistentTotal, false);
});

test('compare_slider: clamps pointer positions, aligns stage AR to left baseline, and reports padding axis', () => {
  assert.equal(clampSliderPos(-15), 0);
  assert.equal(clampSliderPos(135), 100);
  assert.equal(clampSliderPos(42.5), 42.5);
  assert.equal(clampSliderPos(NaN), 50);

  assert.equal(computeSliderPosFromClientX(150, { left: 100, width: 200 }), 25);
  assert.equal(computeSliderPosFromClientX(50, { left: 100, width: 200 }), 0);
  assert.equal(computeSliderPosFromClientX(350, { left: 100, width: 200 }), 100);
  assert.equal(computeSliderPosFromClientX(150, { left: 100, width: 0 }), 50);

  assert.deepEqual(normalizeImageDims({ naturalWidth: 1024, naturalHeight: 768 }), { width: 1024, height: 768 });
  assert.equal(normalizeImageDims({ width: 0, height: 100 }), null);

  // Stage AR follows baseline (left) image, falls back to right image while left is loading, then default 16:9
  assert.ok(Math.abs(computeCompareStageAspectRatio({ width: 1200, height: 900 }, { width: 1600, height: 900 }) - 4 / 3) < 1e-6);
  assert.ok(Math.abs(computeCompareStageAspectRatio(null, { width: 900, height: 1200 }) - 0.75) < 1e-6);
  assert.ok(Math.abs(computeCompareStageAspectRatio(null, null) - DEFAULT_COMPARE_ASPECT_RATIO) < 1e-6);
  assert.equal(computeCompareStageAspectRatio({ width: 10000, height: 10 }), 6);
  assert.equal(computeCompareStageAspectRatio({ width: 10, height: 10000 }), 0.15);

  const sameSize = describeComparePadding({ width: 1024, height: 768 }, { width: 1024, height: 768 });
  assert.equal(sameSize.sameDimensions, true);
  assert.equal(sameSize.sameAspectRatio, true);
  assert.equal(sameSize.padAxis, 'none');

  const sameArUpscaled = describeComparePadding({ width: 1024, height: 768 }, { width: 2048, height: 1536 });
  assert.equal(sameArUpscaled.sameDimensions, false);
  assert.equal(sameArUpscaled.sameAspectRatio, true);
  assert.equal(sameArUpscaled.padAxis, 'none');

  // Left wider than right -> right image is centered with left/right padding
  const horizPad = describeComparePadding({ width: 1600, height: 900 }, { width: 1200, height: 900 });
  assert.equal(horizPad.sameAspectRatio, false);
  assert.equal(horizPad.padAxis, 'horizontal');
  assert.match(horizPad.summary, /左右补边/);

  // Left taller than right -> right image is centered with top/bottom padding
  const vertPad = describeComparePadding({ width: 1200, height: 900 }, { width: 1600, height: 900 });
  assert.equal(vertPad.sameAspectRatio, false);
  assert.equal(vertPad.padAxis, 'vertical');
  assert.match(vertPad.summary, /上下补边/);
});

test('formatLocalDateTime & groupSessionTracesByTurn earliest startTime', () => {
  assert.equal(formatLocalDateTime(''), '');
  assert.equal(formatLocalDateTime(null), '');
  assert.equal(formatLocalDateTime('not-a-date'), '');

  const localSample = new Date(2026, 11, 11, 9, 5, 3);
  assert.equal(formatLocalDateTime(localSample), '2026-12-11 09:05:03');
  assert.equal(formatLocalDateTime(localSample, { withYear: false }), '12-11 09:05:03');

  const turns = groupSessionTracesByTurn([
    {
      id: 'root-a',
      traceId: 't-a',
      name: 'LangGraph',
      startTime: '',
      latency: 1,
      metadata: { turn_id: 'turn-1', turn_num: 1 },
      input: { messages: [{ role: 'user', content: 'first' }] },
    },
    {
      id: 'root-b',
      traceId: 't-b',
      name: 'LangGraph',
      startTime: '2026-12-11T15:32:18Z',
      latency: 2,
      metadata: { turn_id: 'turn-1', turn_num: 1 },
      input: { messages: [{ role: 'user', content: 'second' }] },
    },
  ]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].startTime, '2026-12-11T15:32:18Z');
});

test('buildRawDisplayTree nests parallel tools under calling generation and preserves raw tree when showNoise=true', () => {
  const rawTree = {
    id: 'root',
    type: 'CHAIN',
    name: 'LangGraph',
    latency: 142,
    isNoise: false,
    children: [
      {
        id: 'w-model-1',
        type: 'CHAIN',
        name: 'model',
        latency: 0,
        isNoise: true,
        children: [
          { id: 'gen-1', type: 'GENERATION', name: 'ReasoningChatOpenAI', model: 'gemini-4-neon', latency: 10.1, isNoise: false, children: [] },
        ],
      },
      {
        id: 'w-tools-1',
        type: 'CHAIN',
        name: 'tools',
        latency: 0,
        isNoise: true,
        children: [
          { id: 'tool-1', type: 'TOOL', name: 'read_file', latency: 0.35, isNoise: false, children: [] },
          { id: 'tool-2', type: 'TOOL', name: 'read_file', latency: 1.19, isNoise: false, children: [] },
          { id: 'tool-3', type: 'TOOL', name: 'read_file', latency: 1.19, isNoise: false, children: [] },
        ],
      },
      {
        id: 'w-model-2',
        type: 'CHAIN',
        name: 'model',
        latency: 0,
        isNoise: true,
        children: [
          { id: 'gen-2', type: 'GENERATION', name: 'ReasoningChatOpenAI', model: 'gemini-4-neon', latency: 30.6, isNoise: false, children: [] },
        ],
      },
      {
        id: 'w-tools-2',
        type: 'CHAIN',
        name: 'tools',
        latency: 0,
        isNoise: true,
        children: [
          {
            id: 'tool-sub',
            type: 'TOOL',
            name: 'task',
            latency: 15,
            isNoise: false,
            children: [
              { id: 'sub-gen', type: 'GENERATION', name: 'SubModel', latency: 4, isNoise: false, children: [] },
              { id: 'sub-tool', type: 'TOOL', name: 'execute', latency: 2, isNoise: false, children: [] },
            ],
          },
        ],
      },
      { id: 'leaf-noise', type: 'SPAN', name: 'before_model', latency: 0, isNoise: true, children: [] },
    ],
  };

  const conv = {
    steps: [
      {
        generation: { id: 'gen-1' },
        tools: [
          { id: 'tool-1', name: 'read_file', summary: '读取技能 skills/goal/SKILL.md', pathHint: '/home/user/workspace/skills/goal/SKILL.md', badge: { text: '技能文档', tone: 'blue' } },
          { id: 'tool-2', name: 'read_file', pathHint: '/home/user/workspace/uploads/room2.jpg' },
          { id: 'tool-3', name: 'read_file', summary: 'read_file · style.md' },
        ],
      },
      {
        generation: { id: 'gen-2' },
        tools: [
          {
            id: 'tool-sub',
            name: 'task',
            summary: '生成前后对比图并核对空间结构对齐',
            pathHint: '/home/user/workspace/work/t1/compare_v1.jpg',
            subagentConversation: {
              steps: [{ generation: { id: 'sub-gen' }, tools: [{ id: 'sub-tool', name: 'execute', summary: 'python render.py' }] }],
            },
          },
        ],
      },
    ],
  };

  assert.equal(formatToolSemanticDetail(conv.steps[0].tools[0]), '读取技能 skills/goal/SKILL.md');
  assert.equal(formatToolSemanticDetail(conv.steps[0].tools[1]), 'uploads/room2.jpg');
  assert.equal(formatToolSemanticDetail(conv.steps[1].tools[0]), '生成前后对比图并核对空间结构对齐');
  assert.equal(formatStepOutlineTitle({ tools: [{ name: 'read_file' }, { name: 'read_file' }, { name: 'read_file' }] }), 'read_file ×3');
  assert.equal(formatStepOutlineTitle({ tools: [{ name: 'read_file' }, { name: 'execute' }] }), 'read_file, execute');
  assert.equal(formatStepOutlineTitle({ tools: [], generation: { text: 'done' } }), '回复正文');

  const cleanRoots = buildRawDisplayTree(rawTree, { showNoise: false, conv });
  assert.equal(cleanRoots.length, 1);
  const root = cleanRoots[0];
  assert.equal(root.id, 'root');
  assert.deepEqual(root.children.map((n) => n.id), ['gen-1', 'gen-2']);
  assert.deepEqual(root.children[0].children.map((n) => n.id), ['tool-1', 'tool-2', 'tool-3']);
  assert.equal(root.children[0].children[0].detail, '读取技能 skills/goal/SKILL.md');
  assert.deepEqual(root.children[0].children[0].badge, { text: '技能文档', tone: 'blue' });
  assert.equal(root.children[0].children[1].detail, 'uploads/room2.jpg');
  assert.equal(root.children[0].children[2].detail, 'style.md');
  assert.deepEqual(root.children[1].children.map((n) => n.id), ['tool-sub']);
  assert.equal(root.children[1].children[0].detail, '生成前后对比图并核对空间结构对齐');
  assert.deepEqual(root.children[1].children[0].children.map((n) => n.id), ['sub-gen']);
  assert.deepEqual(root.children[1].children[0].children[0].children.map((n) => n.id), ['sub-tool']);
  assert.equal(root.children[1].children[0].children[0].children[0].detail, 'python render.py');

  // With showNoise=true, preserve unmodified raw wrapper hierarchy
  const rawRoots = buildRawDisplayTree(rawTree, { showNoise: true, conv });
  assert.equal(rawRoots.length, 1);
  assert.deepEqual(rawRoots[0].children.map((n) => n.id), ['w-model-1', 'w-tools-1', 'w-model-2', 'w-tools-2', 'leaf-noise']);
  assert.deepEqual(rawRoots[0].children[0].children.map((n) => n.id), ['gen-1']);
  assert.deepEqual(rawRoots[0].children[1].children.map((n) => n.id), ['tool-1', 'tool-2', 'tool-3']);
  // Original rawTree must not be mutated
  assert.equal(rawTree.children[0].children[0].children.length, 0);
});

test('parseMarkdownDocument extracts read_file line range, strips line gutters, and parses YAML frontmatter', () => {
  const skillRaw = [
    '📖 lines 1-29 of 29 📖',
    '---',
    'name: goal',
    'description: 任务目标说明：写下交付什么。',
    '---',
    '',
    '# 任务目标说明',
    '',
    '```bash',
    'python3 scripts/goal.py show',
    '```',
  ].join('\n');

  const parsed = parseMarkdownDocument(skillRaw);
  assert.equal(parsed.lineRange, 'lines 1-29 of 29');
  assert.deepEqual(parsed.frontmatter, [
    { key: 'name', value: 'goal' },
    { key: 'description', value: '任务目标说明：写下交付什么。' },
  ]);
  assert.ok(parsed.body.startsWith('# 任务目标说明'));
  const html = renderMarkdown(parsed.body);
  assert.match(html, /<h2 class="md-h md-h1">任务目标说明<\/h2>/);
  assert.match(html, /<pre class="md-pre">/);

  // Numbered gutter format (e.g. `1→...`)
  const guttered = '1→---\n2→name: gen\n3→---\n4→## Heading\n5→- item 1';
  const p2 = parseMarkdownDocument(guttered);
  assert.deepEqual(p2.frontmatter, [{ key: 'name', value: 'gen' }]);
  assert.equal(p2.body, '## Heading\n- item 1');

  // Plain Markdown starting with horizontal rule (not frontmatter) must stay intact
  const hrDoc = '---\n\n# Plain Title\n\n1. first\n2. second';
  const p3 = parseMarkdownDocument(hrDoc);
  assert.equal(p3.frontmatter.length, 0);
  assert.equal(p3.body, hrDoc);
});

test('v1.9.9: media_retry backoff, paced retry queue (concurrency/runNow/cancel/isAlive) & resolveMediaBatch 408/429 retry', async () => {
  // 1. Backoff & jitter bounds
  assert.deepEqual(IMG_AUTO_RETRY_DELAYS_MS, [700, 1800, 3500]);
  assert.deepEqual(LIGHTBOX_AUTO_RETRY_DELAYS_MS, [600, 1600]);
  assert.equal(computeRetryDelayMs(0, [1000, 2000], { jitterRatio: 0 }), 1000);
  assert.equal(computeRetryDelayMs(5, [1000, 2000], { jitterRatio: 0 }), 2000);
  assert.equal(computeRetryDelayMs(0, [1000], { jitterRatio: 0.2, randFn: () => 0 }), 800);
  assert.equal(computeRetryDelayMs(0, [1000], { jitterRatio: 0.2, randFn: () => 0.5 }), 1000);
  assert.equal(computeRetryDelayMs(0, [1000], { jitterRatio: 0.2, randFn: () => 1 }), 1200);
  assert.equal(computeRetryDelayMs(0, [0], { jitterRatio: 0.2 }), 0);

  // 2. Paced retry queue enforces max concurrency
  const q = createPacedRetryQueue({ concurrency: 2 });
  let inFlight = 0;
  let maxInFlight = 0;
  let completed = 0;
  const donePromises = [];
  for (let i = 0; i < 6; i++) {
    donePromises.push(
      new Promise((resolve) => {
        q.enqueue({
          delayMs: 0,
          task: async () => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 15));
            inFlight--;
            completed++;
            resolve();
          },
        });
      }),
    );
  }
  await Promise.all(donePromises);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(completed, 6);
  assert.equal(maxInFlight, 2, 'concurrency must never exceed configured limit');
  assert.deepEqual(q.stats(), { delayed: 0, queued: 0, active: 0 });

  // 3. runNow() bypasses long delay, cancel() & isAlive() skip stale entries, cancelAll() clears pending
  const timers = new Map();
  let nextTimerId = 1;
  const manualQ = createPacedRetryQueue({
    concurrency: 1,
    scheduleTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    cancelTimer: (id) => {
      timers.delete(id);
    },
  });
  const ran = [];
  const hRunNow = manualQ.enqueue({ delayMs: 99999, task: () => ran.push('now') });
  const hCancelled = manualQ.enqueue({ delayMs: 99999, task: () => ran.push('cancelled') });
  let alive = true;
  manualQ.enqueue({ delayMs: 500, isAlive: () => alive, task: () => ran.push('stale') });
  manualQ.enqueue({ delayMs: 99999, task: () => ran.push('cleared') });

  assert.equal(manualQ.stats().delayed, 4);
  hCancelled.cancel();
  assert.equal(manualQ.stats().delayed, 3);
  hRunNow.runNow();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ran, ['now']);

  // Trigger stale timer after marking dead -> must not run
  alive = false;
  for (const [id, entry] of Array.from(timers.entries())) {
    if (entry.ms === 500) {
      timers.delete(id);
      entry.fn();
    }
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ran, ['now']);

  manualQ.cancelAll();
  assert.equal(timers.size, 0);
  assert.deepEqual(manualQ.stats(), { delayed: 0, queued: 0, active: 0 });

  // 4. resolveMediaBatch default maxRetries=3 retries HTTP 408 & 429 across 4 attempts, skips 403
  const counts = new Map();
  const res = await resolveMediaBatch({
    baseUrl: 'http://langfuse.example.com',
    publicKey: 'pk-test',
    secretKey: 'sk-test',
    mediaIds: ['timeout-408', 'rate-429', 'denied-403'],
    retryDelaysMs: [1, 1, 1],
    fetchImpl: async (url) => {
      const id = decodeURIComponent(url.split('/').pop());
      const n = (counts.get(id) || 0) + 1;
      counts.set(id, n);
      if (id === 'timeout-408' && n < 4) return { ok: false, status: 408, text: async () => 'Request Timeout' };
      if (id === 'rate-429' && n < 3) return { ok: false, status: 429, text: async () => 'Too Many Requests' };
      if (id === 'denied-403') return { ok: false, status: 403, text: async () => 'Forbidden' };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ url: `https://cdn.example.com/${id}.png`, contentType: 'image/png' }),
      };
    },
  });
  assert.equal(res['timeout-408'].url, 'https://cdn.example.com/timeout-408.png');
  assert.equal(counts.get('timeout-408'), 4, 'default maxRetries=3 must allow 4th attempt to succeed');
  assert.equal(res['rate-429'].url, 'https://cdn.example.com/rate-429.png');
  assert.equal(counts.get('rate-429'), 3);
  assert.equal(res['denied-403'].url, '');
  assert.equal(counts.get('denied-403'), 1, 'permanent 403 must not retry');
});
