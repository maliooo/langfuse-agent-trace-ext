/**
 * Feature plugin registry (auto-triggered by data/content signatures, zero projectId coupling).
 */

import { parseOpeningMessage } from './opening.js';
import { mcpToolsPlugin, splitMcpToolName } from './mcp_tools.js';
import { deliverTodosPlugin } from './deliver_todos.js';
import { imageDrawAndCorePlugin } from './image_draw.js';
import {
  VERIFIER_DIM_NAMES,
  VERIFIER_CLASS_LABELS,
  VERIFIER_PLUGIN_LABELS,
  VERIFIER_STAGE2_LABELS,
  parseVerifierResponseJson,
  extractVerifierVerdict,
  normalizeEvaluatorObservation,
} from './verifier.js';

export const TOOL_PLUGINS = [
  mcpToolsPlugin,
  deliverTodosPlugin,
  imageDrawAndCorePlugin,
];

export function enrichToolWithPlugins(ctx) {
  for (const plugin of TOOL_PLUGINS) {
    if (plugin.match(ctx)) {
      const res = plugin.enrich(ctx);
      if (res) return { pluginId: plugin.id, ...res };
    }
  }
  return { pluginId: 'fallback', semanticKind: 'generic', summary: ctx.name, badge: null };
}

export {
  parseOpeningMessage,
  splitMcpToolName,
  VERIFIER_DIM_NAMES,
  VERIFIER_CLASS_LABELS,
  VERIFIER_PLUGIN_LABELS,
  VERIFIER_STAGE2_LABELS,
  parseVerifierResponseJson,
  extractVerifierVerdict,
  normalizeEvaluatorObservation,
};
