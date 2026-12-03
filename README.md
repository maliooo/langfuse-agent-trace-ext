# Langfuse Agent Trace Viewer (Chrome MV3 Extension)

面向 AI Agent 研发的零构建 Chrome MV3 扩展程序：将 **Langfuse v4** 复杂晦涩的 Span 树转换为直观的 **可视化 Agent 对话回放**，并支持在任意自定义 Web 对话页与 Langfuse 页面之间一键直达与原地切换。

> **安全与隐私设计**：本公开仓库**不包含任何私有域名、内网 IP、项目 ID 或 API Key**。所有 Langfuse 连接信息、待注入的 Web 对话站点均通过你本地的 **外部 JSON 配置文件** 动态加载并仅保存在本机浏览器 `chrome.storage.local` 中。

---

## 核心特性

1. **全动态零硬编码注入**：`manifest.json` 不包含任何固定域名。导入你的 JSON 配置后，后台 Service Worker 通过 `chrome.scripting.registerContentScripts` 动态把增强脚本注入到你的 **Web 对话站点 (`chatSites`)** 和 **Langfuse 服务地址 (`environments[].baseUrl`)**。
2. **对话页一键跳 Langfuse**：在配置的对话前端页面自动识别 `chatId` / `turnId`，在顶栏、每轮消息底部和侧栏任务行提供一键直达 Langfuse Trace、全屏对话回放及 Chrome Side Panel 侧边预览。
3. **Langfuse v4 Trace → 可视化 Agent 对话模式**：
   - 适配 Langfuse v4 (`events_only`)：使用 `/api/public/v2/observations`（游标分页）与 `/api/public/media/{id}` 自动解析内联图片媒体。
   - 自动折叠 `before_agent / before_model / after_model / model / tools` 等高频中间件壳节点，同时保留工具视觉图片与执行摘要。
   - 支持同轮多 Pass 串联（主控执行 → Verifier 验收 → 退回重试），自动提炼 `verdict.json` 裁决卡。
   - 三大视图：`💬 Agent 对话流` / `🌲 原始 Span 树` / `🖼 双图并排对比画廊`。
   - 支持查看每步完整上下文（System Prompt / Tool Schemas / 历史消息）、定时自动刷新、导出 `.md` 与带图 `.html` 报告。
4. **Langfuse 页面原地无损双向切换**：在已配置的 Langfuse Trace / Session 页面右下角注入悬浮按钮，点击 **`✨ Agent 对话模式`** 滑出回放抽屉，再点击同位置 **`↩ 返回 Langfuse 原生`**（或按 `Esc` / 点遮罩）即可无损切回。
5. **插件内一键检查 GitHub 更新**：在 Popup、设置页或回放页顶栏点 **`⬆`**，直接对比本仓库最新 `manifest.json` 版本号、GitHub Release 与最新 `main` 提交，提供下载最新 ZIP、一键复制 `git pull origin main` 及 **`🔄 重载插件生效`**（重载不会清空你已导入的 JSON 配置）。

---

## 快速安装（无需构建）

1. 克隆仓库（推荐，后续可用 `git pull` 一键更新）或下载 ZIP 解压：
   ```bash
   git clone https://github.com/maliooo/langfuse-agent-trace-ext.git
   ```
2. 打开 Chrome 地址栏：`chrome://extensions/`
3. 开启右上角 **「开发者模式」**
4. 点击 **「加载已解压的扩展程序」**，选择本目录

---

## JSON 配置格式规范与加载方式

仓库提供了完整的 JSON Schema 定义 [config.schema.json](./config.schema.json) 和脱敏模板 [config.example.json](./config.example.json)。

### 三种加载方式

| 方式 | 说明 |
|---|---|
| **1. UI 上传 / 拖拽 JSON（推荐）** | 点击扩展工具栏图标或打开「设置页」，拖入你的 `.json` 配置文件即可立即生效。 |
| **2. 粘贴 JSON 文本** | 在设置页或 Popup 引导卡片中直接粘贴 JSON 内容并点「解析并应用」。 |
| **3. 本地 `config.local.json` 自动加载** | 复制 `config.example.json` 为 `config.local.json`（已被 `.gitignore` 忽略）放在插件根目录并填入真实配置；首次安装启动或点击「📂 读取本地 config.local.json」会自动加载。 |

### JSON 字段定义（Schema v1）

```json
{
  "$schema": "./config.schema.json",
  "version": 1,
  "activeEnvId": "dev-env",
  "githubRepo": "maliooo/langfuse-agent-trace-ext",
  "chatSites": [
    {
      "origin": "https://your-chat-app.example.com",
      "apiBaseUrl": "https://api.your-chat-app.example.com",
      "turnsApiPathTemplate": "/agent/v2/chats/{chatId}/turns?limit=1",
      "chatPathTemplate": "/chat/c/{chatId}"
    }
  ],
  "preferences": {
    "defaultOpenMode": "tab",
    "defaultLangfuseJump": "peek",
    "showPerTurnButtons": true,
    "showSidebarHoverButtons": true,
    "showLangfuseOverlayButton": true,
    "autoRefreshRunning": false,
    "autoRefreshIntervalSec": 5,
    "theme": "light"
  },
  "environments": [
    {
      "id": "dev-env",
      "name": "Dev Environment",
      "baseUrl": "http://your-langfuse-host:3000",
      "projects": [
        {
          "id": "YOUR_PROJECT_ID",
          "key": "image_agent",
          "name": "image-agent",
          "label": "Image Agent",
          "shortLabel": "ImageTrace",
          "entryModes": ["image"],
          "publicKey": "pk-lf-YOUR_PUBLIC_KEY",
          "secretKey": "sk-lf-YOUR_SECRET_KEY",
          "enabled": true,
          "priority": 1
        }
      ]
    }
  ]
}
```

#### 字段说明表

| 字段路径 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `version` | 是 | `1` | 配置格式版本号，固定为 `1`。 |
| `activeEnvId` | 否 | `string` | 默认激活的环境 ID（匹配 `environments[].id`）。 |
| `githubRepo` | 否 | `string` | 用于一键检查更新的 GitHub 仓库（默认 `maliooo/langfuse-agent-trace-ext`）。 |
| `chatSites` | 否 | `Array` | 需要自动注入快捷跳 Langfuse 按钮的 Web 对话前端站点列表（不配也完全不影响在 Langfuse 站点和 Popup 内使用）。 |
| `chatSites[].origin` | 是 | `string` | Web 对话站点 Origin，例如 `https://chat.example.com`。 |
| `chatSites[].apiBaseUrl` | 否 | `string` | 可选后端 API Origin，用于在 Trace 尚未落库时探测会话 `entryMode`。 |
| `chatSites[].turnsApiPathTemplate` | 否 | `string` | 探测 `entryMode` 的接口路径模板，默认 `/agent/v2/chats/{chatId}/turns?limit=1`。 |
| `chatSites[].chatPathTemplate` | 否 | `string` | 从回放页跳回原对话页的路径模板，默认 `/chat/c/{chatId}`。 |
| `environments` | 是 | `Array` | Langfuse 环境列表（支持配置多套环境，如测试 / 预发 / 线上，在 Popup 一键切换）。 |
| `environments[].id` | 是 | `string` | 环境唯一标识。 |
| `environments[].name` | 是 | `string` | 环境显示名称。 |
| `environments[].baseUrl` | 是 | `string` | Langfuse v4 服务根地址（不含末尾 `/`），扩展会自动向该域名注入「✨ Agent 对话模式」按钮。 |
| `environments[].projects[]` | 是 | `Array` | 该环境下的 Langfuse 项目列表。 |
| `projects[].id` | 否 | `string` | Langfuse Project ID；不确定时可先留空，在设置页点 **「测试连接并自动填 ID」** 自动反查。 |
| `projects[].name` | 是 | `string` | 项目名称 / slug。 |
| `projects[].label` | 否 | `string` | 界面展示的友好名称。 |
| `projects[].shortLabel` | 否 | `string` | 对话页顶栏胶囊显示的简短标签（留空则显示 `name`）。 |
| `projects[].entryModes` | 否 | `string[]` | 路由匹配规则（如 `["image"]`、`["general"]`）。 |
| `projects[].publicKey` | 是 | `string` | Langfuse Project Public Key（`pk-lf-...`）。 |
| `projects[].secretKey` | 是 | `string` | Langfuse Project Secret Key（`sk-lf-...`）。 |
| `projects[].enabled` | 否 | `boolean` | 是否启用该项目探测，默认 `true`。 |
| `projects[].priority` | 否 | `number` | 多项目同时命中或回退时的优先级（越小越优先）。 |

> **快捷单环境写法**：也可以直接导入只包含 `baseUrl` 和 `projects` 的精简 JSON，扩展会自动归一化为标准结构。

---

## 独立模型计费配置（`pricing.local.json`，可选）

如果你希望在回放页实时查看**每一步与整轮的 Token 费用（支持历史 Trace 与人民币 CNY，含 Prompt Cache 节省统计）**，可以独立维护第二份计费 JSON，与连接配置 `config.local.json` 完全解耦：

- 字段定义见 [pricing.schema.json](./pricing.schema.json)，脱敏示例见 [pricing.example.json](./pricing.example.json)。
- 支持 3 种加载方式（均在设置页「💰 模型计费单价」卡片中）：
  1. 在插件根目录放置 `pricing.local.json`（已被 `.gitignore` 与一键更新助手保护，不会提交到 GitHub 也不会在更新时被覆盖），启动或点击「📂 读取本地 pricing.local.json」自动加载；
  2. 拖拽或上传任意计费 `.json` 文件；
  3. 直接粘贴计费 JSON 对象，或直接粘贴数据库导出的 `[{ provider, model, input_per_1k, output_per_1k, cache_read_per_1k, cache_write_per_1k }]` 数组。
- 匹配优先级：精确 `(provider, model)` → `provider + 去前缀 model` → 唯一 `model` → 正则 `matchPattern` → Langfuse 原生 `totalCost` → `default` 兜底行。

---

## 插件内一键更新（GitHub 自动拉取 + 自动重载）

### 首次开启（仅需一次，免管理员权限）
- **Windows**：打开插件所在目录，双击 **`install-updater.bat`** 完成本地更新助手注册（自动注册到 Chrome / Edge / Brave 当前用户目录）。
- **macOS / Linux**：双击或终端运行 **`./install-updater.command`**。

### 日常一键更新
1. 在插件 **Popup 顶栏**、**回放页顶栏** 点击 **`⬆`**，或在 **设置页** 顶部「GitHub 一键更新」卡片中直接点击 **「⚡ 一键更新」**。
2. 本地助手会自动从 GitHub 拉取最新代码（使用 `git clone` 的目录自动 `git pull`；使用 ZIP 解压的目录自动下载最新 ZIP 覆盖代码文件，**绝不会覆盖你的 `config.local.json`**），并自动重载插件使其生效。
3. 浏览器 `chrome.storage.local` 中已导入的 JSON 配置会完整保留，无需重新导入。

> 如暂未注册本地助手，也可以继续使用内置的「⬇ 下载 ZIP / 📋 复制 `git pull` + 🔄 重载插件」手动更新。

---

## 本地开发与测试

```bash
node --test tests/core.test.mjs
```
