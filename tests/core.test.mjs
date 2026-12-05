import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveMediaBatch,
  probeTraceExists,
} from '../src/core/langfuse_client.js';
import {
  normalizeMediaMetaConfig,
  isEligibleForMediaMeta,
  resolveMediaMetaBatch,
} from '../src/core/media_meta.js';
import {
  parseChatSiteUrl,
  buildChatPageUrl,
  parseLangfuseUrl,
  buildLangfuseSessionUrl,
  buildLangfuseTraceUrl,
  buildLangfusePeekUrl,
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
  groupSessionTracesByTurn,
  extractProviderFromMetadata,
  pickDefaultComparePair,
  formatDuration,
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
  isConfigPopulated,
  parseConfigJsonText,
  extractOriginPattern,
} from '../src/core/storage.js';
import {
  DEFAULT_GITHUB_REPO,
  normalizeGithubRepo,
  compareSemver,
  checkGithubUpdate,
} from '../src/core/updater.js';
import { renderMarkdown } from '../src/core/markdown.js';
import { exportConversationToMarkdown, exportConversationToHtml } from '../src/core/exporter.js';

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
  assert.ok(upd.downloadZipUrl.endsWith('/archive/refs/heads/main.zip'));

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
  assert.equal(conv.allMedia.length, 2);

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
          { id: 'c2', name: 'deliver', args: { items: [{ path: 'C:/Users/alice/Documents/AppProjects/agent-workspace/sess-1/交付/report.docx' }] } },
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
  assert.equal(aborted.metrics.errorCount, 1);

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
      // Parent SPAN:tools carries a resized duplicate JPEG token
      output: JSON.stringify({ content: `@@@langfuseMedia:type=image/jpeg|id=dup-${f.mid}|source=base64_data_uri@@@` }),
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
