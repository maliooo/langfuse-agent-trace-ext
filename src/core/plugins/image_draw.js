/**
 * Image generation, Draw parameter draft, Prompt rewrite, and Core FS/Shell/Subagent plugin.
 * Covers `generate_image`, `generate_image_draw`, `fill_draft`, `read_schema`,
 * `ask_image_edit`, `read_rewrite_doc`, `write_file`, `edit_file`, `read_file`,
 * `execute`, `task`, `ls`, `glob`, `grep`.
 */

import { inferMimeFromUrl, pathBasename, safeJsonParse, shortenWorkspacePath } from '../normalizer.js';

export const imageDrawAndCorePlugin = {
  id: 'image-draw-and-core',
  match() {
    return true;
  },

  enrich({ name, args, status, errorReason, media, primaryJson, jsonLines, unwrappedOut, outputText, extraPrefixes }) {
    // 1. generate_image / generate_image_draw
    if (name === 'generate_image' || name === 'generate_image_draw') {
      const imgName = args?.image_name || args?.name || '';
      const count = media.length;
      const errClip = status === 'error' && errorReason ? ` · ${String(errorReason).slice(0, 60)}` : '';
      const summary = imgName
        ? `生成图片 · ${imgName}${errClip}`
        : `生成图片${args?.query ? ` · ${String(args.query).slice(0, 48)}` : ''}${errClip}`;
      const badge = status === 'error'
        ? { text: '❌ 生图失败', tone: 'red' }
        : count > 0
          ? { text: `🎨 生图完成 (${count} 张)`, tone: 'green' }
          : { text: '🎨 生图调用', tone: 'indigo' };
      return {
        semanticKind: 'image_gen',
        summary,
        badge,
        codePreview: args?.query
          ? { lang: 'text', label: `生图 Prompt${imgName ? ` · ${imgName}` : ''}`, code: String(args.query) }
          : null,
      };
    }

    // 2. fill_draft (draw_param_selector_agent structured parameter form)
    const parsedOutJson = safeJsonParse(unwrappedOut?.content ?? outputText);
    const draftKind = parsedOutJson && typeof parsedOutJson === 'object' ? parsedOutJson.kind : '';
    if (name === 'fill_draft' || draftKind === 'draw_param_draft' || draftKind === 'draw_param_validation_failed') {
      const draftObj = parsedOutJson?.draft || args?.draft || {};
      const primaryId = draftObj?.primaryId || parsedOutJson?.primaryId || '';
      const params = draftObj?.params && typeof draftObj.params === 'object' ? draftObj.params : {};
      const failed = draftKind === 'draw_param_validation_failed' || status === 'error';
      const errors = Array.isArray(parsedOutJson?.errors)
        ? parsedOutJson.errors
        : (Array.isArray(draftObj?.validation?.errors) ? draftObj.validation.errors : []);
      const reviewNotes = Array.isArray(draftObj?.validation?.reviewNotes)
        ? draftObj.validation.reviewNotes
        : [];
      const modelCode = draftObj?.modelCode || parsedOutJson?.modelCode || '';
      return {
        semanticKind: 'draw_draft',
        summary: `填充生图参数草稿${primaryId ? ` · ${primaryId}` : ''}`,
        badge: failed
          ? { text: `⚠ 参数校验未通过${errors.length ? ` (${errors.length})` : ''}`, tone: 'amber' }
          : { text: `🎛 参数草稿${primaryId ? ` · ${primaryId}` : ''}`, tone: 'indigo' },
        structuredView: {
          kind: 'draw_param_draft',
          primaryId,
          modelCode,
          schemaVersion: draftObj?.schemaVersion || '',
          draftId: parsedOutJson?.draftId || '',
          params,
          errors,
          reviewNotes,
          failed,
        },
      };
    }

    // 3. ask_image_edit (region annotation / circle selection clarification)
    if (name === 'ask_image_edit') {
      const hint = args?.hint || args?.instruction || '';
      const imgUrl = args?.image_url || args?.imageUrl || '';
      const extraMedia = [];
      if (typeof imgUrl === 'string' && /^https?:\/\//i.test(imgUrl) && !media.some((m) => m.url === imgUrl)) {
        extraMedia.push({
          mediaId: `url:${imgUrl}`,
          url: imgUrl,
          mime: inferMimeFromUrl(imgUrl),
          source: 'artifact_url',
          name: pathBasename(imgUrl),
          path: imgUrl,
          tag: '待标注底图',
          tagKind: 'annot',
          label: `[待标注底图] ${pathBasename(imgUrl)}`,
        });
      }
      return {
        semanticKind: 'ask_image_edit',
        summary: `请求图片圈选标注${hint ? ` · ${String(hint).slice(0, 50)}` : ''}`,
        badge: { text: '🖍 图片圈选澄清', tone: 'amber' },
        extraMedia,
      };
    }

    // 4. read_image / get_file_content / get_image_by_taskid / read_schema / read_rewrite_doc
    if (name === 'read_image') {
      const target = args?.url || args?.image_url || args?.path || '';
      const short = target ? pathBasename(target) : '';
      return {
        semanticKind: 'file_read',
        summary: `视觉看图${short ? ` ${short}` : ''}`,
        badge: { text: `👁 视觉加载${media.length > 0 ? ` (${media.length}图)` : ''}`, tone: 'teal' },
      };
    }

    if (name === 'get_file_content') {
      const paths = Array.isArray(args?.file_paths)
        ? args.file_paths
        : (args?.file_path || args?.path ? [args.file_path || args.path] : []);
      const firstName = paths[0] ? pathBasename(String(paths[0])) : '';
      const more = paths.length > 1 ? ` 等 ${paths.length} 个` : '';
      return {
        semanticKind: 'file_read',
        summary: `读取附件内容${firstName ? ` · ${firstName}${more}` : ''}`,
        badge: media.length > 0
          ? { text: `👁 视觉加载 (${media.length}图)`, tone: 'teal' }
          : { text: `📄 附件读取${paths.length > 1 ? ` (${paths.length})` : ''}`, tone: 'blue' },
        pathHint: paths[0] ? String(paths[0]) : null,
      };
    }

    if (name === 'get_image_by_taskid') {
      const taskId = args?.task_id || args?.taskId || parsedOutJson?.task_id || '';
      const genCount = media.filter((m) => m.tagKind !== 'input').length;
      const errClip = status === 'error' && errorReason ? ` · ${String(errorReason).slice(0, 60)}` : '';
      return {
        semanticKind: 'image_gen',
        summary: `查询生图结果${taskId ? ` #${taskId}` : ''}${errClip}`,
        badge: status === 'error'
          ? { text: '❌ 生图任务失败', tone: 'red' }
          : genCount > 0
            ? { text: `🖼 生图结果 (${genCount} 张)`, tone: 'green' }
            : { text: '🖼 查询生图结果', tone: 'teal' },
      };
    }

    if (name === 'read_schema' || name === 'read_rewrite_doc') {
      const target = args?.primaryId || args?.filename || args?.schema || '';
      return {
        semanticKind: 'file_read',
        summary: `${name === 'read_schema' ? '读取参数 Schema' : '读取改写文档'}${target ? ` · ${target}` : ''}`,
        badge: { text: name === 'read_schema' ? '📐 Schema' : '📄 技能文档', tone: 'blue' },
      };
    }

    // 5. write_file / edit_file
    if (name === 'write_file' || name === 'edit_file') {
      const filePath = args?.file_path || args?.path || '';
      const shortPath = shortenWorkspacePath(filePath, extraPrefixes);
      let badge = null;
      if (/verdict\.json$/i.test(filePath)) {
        badge = { text: '验收裁决', tone: 'purple' };
      } else if (/report_v\d+\.json$/i.test(filePath)) {
        badge = { text: '质检报告', tone: 'blue' };
      } else if (/\/p\d+.*\.txt$|prompt/i.test(filePath)) {
        badge = { text: '提示词', tone: 'indigo' };
      }
      return {
        semanticKind: 'file_write',
        summary: `${name === 'write_file' ? '写入文件' : '编辑文件'} ${shortPath || ''}`.trim(),
        badge,
        detailPreview: typeof args?.content === 'string' ? args.content : null,
      };
    }

    // 6. read_file
    if (name === 'read_file') {
      const filePath = args?.file_path || args?.path || '';
      const shortPath = shortenWorkspacePath(filePath, extraPrefixes);
      if (status === 'visual_loaded' || media.length > 0) {
        return {
          semanticKind: 'file_read',
          summary: `视觉看图 ${shortPath || ''}`.trim(),
          badge: { text: `👁 视觉加载 (${media.length}图)`, tone: 'teal' },
        };
      }
      if (/SKILL\.md$/i.test(filePath)) {
        return {
          semanticKind: 'file_read',
          summary: `读取技能 ${shortPath}`,
          badge: { text: '技能文档', tone: 'blue' },
        };
      }
      return {
        semanticKind: 'file_read',
        summary: `读取文件 ${shortPath || ''}`.trim(),
        badge: null,
      };
    }

    // 7. execute (shell / generation, planning, inspection & verification scripts)
    if (name === 'execute') {
      const desc = args?.description || '';
      const cmd = args?.command || '';
      const summary = desc || (cmd.length > 80 ? `${cmd.slice(0, 80)}…` : cmd) || '执行命令';
      const hasAnnotMedia = media.some((m) => m.tagKind === 'annot');
      const hasGenMedia = media.some((m) => m.tagKind === 'gen');
      const allJsons = Array.isArray(jsonLines) && jsonLines.length > 0
        ? jsonLines
        : (primaryJson ? [primaryJson] : []);
      const findLastJson = (pred) => {
        for (let i = allJsons.length - 1; i >= 0; i--) {
          if (allJsons[i] && typeof allJsons[i] === 'object' && pred(allJsons[i])) return allJsons[i];
        }
        return null;
      };
      const errJson = findLastJson((j) => j.ok === false);
      const runningJson = findLastJson((j) => j.status === 'running');
      const genJson = findLastJson((j) => j.task_id || j.image_ids);
      const goalJson = findLastJson((j) => j.saved === 'goal.json');
      const structJson = findLastJson(
        (j) => typeof j.recall === 'number' && typeof j.precision === 'number',
      );
      const outImgJson = findLastJson((j) => j.out && Array.isArray(j.size));

      let badge = null;
      let structuredView = null;

      if (errJson) {
        badge = { text: `❌ ${errJson.status || '失败'}`, tone: 'red' };
      } else if (runningJson) {
        badge = { text: `⏳ 后台轮询 ${runningJson.rid || ''}`.trim(), tone: 'amber' };
      } else if (genJson) {
        const outFile = genJson.output ? ` → ${genJson.output}` : '';
        const quotaTxt =
          genJson.quota && genJson.quota.used != null && genJson.quota.limit != null
            ? ` · 配额 ${genJson.quota.used}/${genJson.quota.limit}`
            : '';
        badge = {
          text: `${hasAnnotMedia ? '🏷 标注 + ' : ''}🎨 生图完成 #${genJson.task_id || ''}${outFile}${quotaTxt}`,
          tone: 'green',
        };
      } else if (outImgJson) {
        const structPart = structJson
          ? `📐 对齐 ${Math.round((structJson.aligned_recall ?? structJson.recall) * 100)}% · `
          : '';
        badge = { text: `${structPart}🖼 产出 ${outImgJson.out}`, tone: 'teal' };
      } else if (structJson) {
        const recPct = Math.round((structJson.aligned_recall ?? structJson.recall) * 100);
        badge = { text: `📐 结构对齐 ${recPct}%`, tone: recPct >= 80 ? 'green' : 'amber' };
      } else if (goalJson) {
        badge = { text: '🎯 生成规划 goal.json', tone: 'blue' };
      }

      if (goalJson && (goalJson.deliverable || Array.isArray(goalJson.do) || Array.isArray(goalJson.keep))) {
        structuredView = {
          kind: 'goal_plan',
          deliverable: String(goalJson.deliverable || ''),
          doItems: Array.isArray(goalJson.do) ? goalJson.do.map(String).filter(Boolean) : [],
          keepItems: Array.isArray(goalJson.keep) ? goalJson.keep.map(String).filter(Boolean) : [],
        };
      } else if (structJson) {
        structuredView = {
          kind: 'structure_check',
          recall: structJson.recall,
          precision: structJson.precision,
          alignedRecall: structJson.aligned_recall ?? structJson.recall,
          scale: structJson.scale ?? null,
          dx: structJson.dx ?? null,
          dy: structJson.dy ?? null,
          hints: Array.isArray(structJson.hints) ? structJson.hints.map(String).filter(Boolean) : [],
        };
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
        } else if (/\bgen\.py\s+preset\b/i.test(cmd)) {
          badge = { text: '📋 生图预设模板', tone: 'blue' };
        } else if (cmd.includes('gen.py')) {
          badge = { text: '🎨 生图脚本', tone: 'indigo' };
        } else if (cmd.includes('verify') || cmd.includes('eval')) {
          badge = { text: '🔍 验收脚本', tone: 'purple' };
        }
      }
      return {
        semanticKind: 'shell',
        summary,
        badge,
        ...(structuredView ? { structuredView } : {}),
        ...(genJson?.output ? { pathHint: genJson.output } : outImgJson?.out ? { pathHint: outImgJson.out } : {}),
      };
    }

    // 8. task (subagent delegation)
    if (name === 'task') {
      const subType = args?.subname || args?.subagent_type || args?.name || 'subagent';
      const desc = args?.sublabel || args?.description || '';
      return {
        semanticKind: 'subagent',
        summary: `委派子代理 [${subType}]${desc ? ` · ${String(desc).slice(0, 60)}` : ''}`,
        badge: { text: `🤖 子代理 · ${subType}`, tone: 'purple' },
      };
    }

    // 9. ls / glob / grep
    if (name === 'ls' || name === 'glob' || name === 'grep') {
      return {
        semanticKind: 'fs_query',
        summary: `${name} ${shortenWorkspacePath(args?.path || args?.pattern || '', extraPrefixes)}`.trim(),
        badge: null,
      };
    }

    return {
      semanticKind: 'generic',
      summary: name,
      badge: media.length > 0 ? { text: `🖼 ${media[0].tag || '产物图片'} (${media.length}图)`, tone: 'teal' } : null,
    };
  },
};
