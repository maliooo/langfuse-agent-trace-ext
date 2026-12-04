/**
 * MCP host software & tool discovery plugin:
 * Recognizes `<server>__<tool>` convention (blender, sketchup, 3dsmax, multicad,
 * rhino, photoshop, computer-use, etc.), plus `tool_search` and `mcp_tools`.
 */

import { pathBasename } from '../normalizer.js';

const SERVER_META = {
  blender: { label: 'Blender', tone: 'indigo' },
  sketchup: { label: 'SketchUp', tone: 'blue' },
  '3dsmax': { label: '3ds Max', tone: 'teal' },
  multicad: { label: 'CAD', tone: 'blue' },
  cad: { label: 'CAD', tone: 'blue' },
  rhino: { label: 'Rhino', tone: 'purple' },
  photoshop: { label: 'Photoshop', tone: 'indigo' },
  'computer-use': { label: '桌面操控', tone: 'amber' },
};

const ACTION_LABELS = {
  execute_blender_code: '执行建模代码',
  get_scene_info: '查看场景信息',
  get_object_info: '查看物体详情',
  get_viewport_screenshot: '渲染视口预览',
  capture_viewport: '截取视口画面',
  export_scene: '导出 3D 模型',
  describe_node_type: '查询节点类型',
  bpy_api_lookup: '查询 Blender API',
  eval_ruby: '执行 Ruby 脚本',
  execute_maxscript: '执行 MaxScript',
  assign_material: '赋予材质',
  manage_files: '管理 CAD 文件',
  manage_entities: '操作 CAD 图元',
  draw_entities: '绘制 CAD 图元',
  cad_status: '检查 CAD 状态',
  cad_open_dxf: '打开 DXF 图纸',
  cad_inspect: '检查 CAD 图纸',
  cad_draw_entities: '绘制 CAD 图元',
  cad_edit_entities: '编辑 CAD 图元',
  cad_define_block: '定义 CAD 图块',
  cad_draw_dimension_chains: '绘制尺寸标注链',
  cad_purge_unused_layers: '清理冗余图层',
  cad_audit_delivery: '核验 CAD 交付',
  cad_save_delivery: '保存 CAD 交付文件',
  get_window_state: '获取窗口状态',
  list_windows: '列出桌面窗口',
  launch_app: '启动本地应用',
  zoom: '局部放大截屏',
  screenshot: '截取桌面画面',
  lookup_layout_knowledge: '检索户型知识库',
};

function resolveServerMeta(serverRaw) {
  const key = String(serverRaw || '').toLowerCase();
  if (SERVER_META[key]) return SERVER_META[key];
  if (/(?:^|[-_])cad$/i.test(key)) return { label: 'CAD', tone: 'blue' };
  if (/computer[-_]?use/i.test(key)) return { label: '桌面操控', tone: 'amber' };
  if (/floor[-_]?library|layout[-_]?library/i.test(key)) return { label: '户型知识库', tone: 'teal' };
  if (/blender/i.test(key)) return { label: 'Blender', tone: 'indigo' };
  if (/sketchup/i.test(key)) return { label: 'SketchUp', tone: 'blue' };
  if (/3dsmax|maxscript/i.test(key)) return { label: '3ds Max', tone: 'teal' };
  return { label: serverRaw, tone: 'indigo' };
}

export function splitMcpToolName(name) {
  const s = String(name || '');
  const idx = s.indexOf('__');
  if (idx <= 0 || idx + 2 >= s.length) return null;
  return { server: s.slice(0, idx), action: s.slice(idx + 2) };
}

function pickCodePreview(args, server) {
  if (!args || typeof args !== 'object') return null;
  const codeLang = server === 'blender' ? 'python' : server === 'sketchup' ? 'ruby' : server === '3dsmax' ? 'maxscript' : 'code';
  const codeLabel = server === 'sketchup' ? 'Ruby 脚本' : server === '3dsmax' ? 'MaxScript' : '代码脚本';
  const candidates = [
    { key: 'code', lang: codeLang, label: codeLabel },
    { key: 'script', lang: 'code', label: '执行脚本' },
    { key: 'ruby_code', lang: 'ruby', label: 'Ruby 脚本' },
    { key: 'ruby', lang: 'ruby', label: 'Ruby 脚本' },
    { key: 'maxscript', lang: 'maxscript', label: 'MaxScript' },
    { key: 'python', lang: 'python', label: 'Python 脚本' },
  ];
  for (const c of candidates) {
    if (typeof args[c.key] === 'string' && args[c.key].trim()) {
      return { lang: c.lang, label: c.label, code: args[c.key] };
    }
  }
  return null;
}

export const mcpToolsPlugin = {
  id: 'mcp-tools',
  match({ name }) {
    return name === 'tool_search' || name === 'mcp_tools' || Boolean(splitMcpToolName(name));
  },
  enrich({ name, args, unwrappedOut, media }) {
    if (name === 'mcp_tools') {
      const server = args?.server || args?.name || '';
      return {
        semanticKind: 'mcp_discovery',
        summary: `检索连接器${server ? ` · ${server}` : ''}`,
        badge: { text: '🔌 连接器检索', tone: 'blue' },
      };
    }

    if (name === 'tool_search') {
      const q = args?.query || args?.keyword || '';
      const promotedNames = Array.isArray(unwrappedOut?.update?.promoted?.names)
        ? unwrappedOut.update.promoted.names
        : [];
      const loaded = unwrappedOut?.artifact?.loaded ?? (promotedNames.length > 0 ? promotedNames.length : null);
      const loadedTxt = Number.isFinite(Number(loaded)) && loaded !== null ? `已加载 ${loaded} 个` : '动态加载工具';
      const detail = promotedNames.length > 0
        ? promotedNames.slice(0, 3).join(', ') + (promotedNames.length > 3 ? ` 等 ${promotedNames.length} 个` : '')
        : (q ? String(q).slice(0, 60) : '');
      return {
        semanticKind: 'mcp_discovery',
        summary: `加载工具${detail ? ` · ${detail}` : ''}`,
        badge: { text: `🧰 ${loadedTxt}`, tone: 'indigo' },
      };
    }

    const mcp = splitMcpToolName(name);
    if (!mcp) return null;
    const serverKey = mcp.server.toLowerCase();
    const srv = resolveServerMeta(mcp.server);
    const actionLabel = ACTION_LABELS[mcp.action] || mcp.action;

    let targetHint = '';
    if (args?.filepath || args?.file_path || args?.path) {
      targetHint = pathBasename(args.filepath || args.file_path || args.path);
    } else if (args?.object_name) {
      targetHint = String(args.object_name);
    } else if (args?.bl_idname) {
      targetHint = String(args.bl_idname);
    } else if (args?.query) {
      targetHint = String(args.query).slice(0, 50);
    }

    const summary = `${actionLabel}${targetHint ? ` · ${targetHint}` : ''}`;
    const hasViewport = media.length > 0 && /screenshot|viewport/i.test(mcp.action);
    const badge = hasViewport
      ? { text: `📷 ${srv.label} 视口 (${media.length}图)`, tone: 'teal' }
      : { text: `🧩 ${srv.label}`, tone: srv.tone };

    const codePreview = pickCodePreview(args, serverKey);

    return {
      semanticKind: 'mcp',
      mcpServer: srv.label,
      mcpAction: mcp.action,
      summary,
      badge,
      codePreview,
    };
  },
};
