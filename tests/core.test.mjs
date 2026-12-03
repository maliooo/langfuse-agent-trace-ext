import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
