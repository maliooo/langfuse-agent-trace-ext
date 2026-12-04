/**
 * Clean default configuration scaffold (no hardcoded secrets, keys, or private hosts).
 * Load real configuration at runtime via:
 *   1. JSON upload / paste in Options or Popup (saved to chrome.storage.local), OR
 *   2. Optional gitignored `config.local.json` placed in the unpacked extension root folder.
 */

export const STORAGE_KEY = 'lf_agent_trace_ext_config_v1';
export const PRICING_STORAGE_KEY = 'lf_agent_trace_ext_pricing_v1';
export const UPDATE_META_KEY = 'lf_agent_trace_ext_update_meta_v1';
export const LOCAL_CONFIG_FILENAME = 'config.local.json';
export const LOCAL_PRICING_FILENAME = 'pricing.local.json';
export const DEFAULT_GITHUB_REPO = 'maliooo/langfuse-agent-trace-ext';

export const DEFAULT_PRICING = {
  version: 1,
  currency: 'CNY',
  symbol: '¥',
  usdToCny: 6.71,
  unit: 'per_1k',
  points: {
    label: '点数',
    unitPriceCny: 0.027,
    defaultMultiplier: 2.0,
  },
  models: [],
};

export function cloneDefaultPricing() {
  return JSON.parse(JSON.stringify(DEFAULT_PRICING));
}

export const DEFAULT_CONFIG = {
  version: 1,
  activeEnvId: 'default-env',
  githubRepo: DEFAULT_GITHUB_REPO,
  chatSites: [],
  mediaMeta: null,
  preferences: {
    defaultOpenMode: 'tab', // 'tab' | 'sidepanel'
    defaultLangfuseJump: 'peek', // 'peek' | 'trace' | 'session'
    showPerTurnButtons: true,
    showSidebarHoverButtons: true,
    showLangfuseOverlayButton: true,
    autoRefreshRunning: false,
    autoRefreshIntervalSec: 5,
    theme: 'light', // 'light' | 'dark'
    costDisplayMode: 'points', // 'points' | 'cny' | 'usd'
  },
  environments: [
    {
      id: 'default-env',
      name: '默认环境（请导入 JSON 配置）',
      baseUrl: '',
      projects: [],
    },
  ],
};

export function cloneDefaultConfig() {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}
