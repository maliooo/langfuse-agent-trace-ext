/**
 * Clean default configuration scaffold (no hardcoded secrets, keys, or private hosts).
 * Load real configuration at runtime via:
 *   1. JSON upload / paste in Options or Popup (saved to chrome.storage.local), OR
 *   2. Optional gitignored `config.local.json` placed in the unpacked extension root folder.
 */

export const STORAGE_KEY = 'lf_agent_trace_ext_config_v1';
export const UPDATE_META_KEY = 'lf_agent_trace_ext_update_meta_v1';
export const LOCAL_CONFIG_FILENAME = 'config.local.json';
export const DEFAULT_GITHUB_REPO = 'maliooo/langfuse-agent-trace-ext';

export const DEFAULT_CONFIG = {
  version: 1,
  activeEnvId: 'default-env',
  githubRepo: DEFAULT_GITHUB_REPO,
  chatSites: [],
  preferences: {
    defaultOpenMode: 'tab', // 'tab' | 'sidepanel'
    defaultLangfuseJump: 'peek', // 'peek' | 'trace' | 'session'
    showPerTurnButtons: true,
    showSidebarHoverButtons: true,
    showLangfuseOverlayButton: true,
    autoRefreshRunning: false,
    autoRefreshIntervalSec: 5,
    theme: 'light', // 'light' | 'dark'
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
