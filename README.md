# dsh-llm-failover

DeepSeek Harness (DSH) 独立插件：提供 **多 LLM / 多模型自动轮询故障转移**、**内容审查/道德审查拒绝临时回退**、**上游模型列表自动拉取** 以及 **可视化配置面板**。

A standalone DeepSeek Harness plugin bundle providing multi-LLM / multi-model failover polling, one-shot content-moderation refusal fallback, automatic upstream `/models` discovery, and an integrated Settings / Plugins UI panel (8 locales).

## 核心功能 / Features

1. **上游错误自动轮询切换**
   - 默认在 HTTP `429`、`500`、`403`、`502`、`503`、`504` 以及 `RATE_LIMIT` / `SERVER` / `AUTH` / `QUOTA` / `TIMEOUT` / `TRANSPORT` / `EMPTY_RESPONSE` 时自动切换下一目标。
   - 支持界面自定义增删 HTTP 状态码（400–599）与错误码。
   - 仅在尚未输出流式内容前安全切换；已取消请求（`signal.aborted`）直接透传；切换跨模型路由时自动清理不兼容的 `reasoningEffort`。
   - 支持 `failover`（顺序故障转移）与 `round-robin`（轮询）策略、冷却时间（尊重 `providerRetryAfterMs`，上限 1 小时）以及手动重置冷却。

2. **自定义轮询数量 (`maxTargets`)**
   - 用户可直接指定参与活跃轮询的目标数量（1–50），热更新即时生效。

3. **同 LLM 多模型 + 跨 LLM 混合轮询**
   - 同一个有序池内可混排不同提供方（如 OpenAI、Anthropic、Gemini、DeepSeek、自定义网关）。
   - 支持在面板点击 **同提供方新增模型**，为同一 LLM 快速配置多个模型槽位。

4. **上游模型列表自动拉取**
   - 兼容 OpenAI `/models`、Anthropic `/v1/models`、Gemini `/models`、DeepSeek `/models` 及 `deepseek-account`。
   - 支持启动时、提供方/凭证更新时、定时轮询（`modelRefreshIntervalMs`）及打开配置面板时自动拉取；支持一键手动刷新。
   - 保存配置时自动通过 `adoptUpstreamModel` 将尚未写入提供方配置列表的上游模型追加至 `models`，避免自定义路由出现 `UNKNOWN_MODEL`。

5. **内容审查 / 道德审查拒绝临时回退 (`refusalFallback`)**
   - 自动识别 `CONTENT_REFUSED`、HTTP `451`、DeepSeek `Content Exists Risk`、OpenAI/Azure/Anthropic `content_filter` / `content_policy_violation` / `refused to answer`、Gemini `PROHIBITED_CONTENT` / `SAFETY` / `BLOCKLIST` / `RECITATION`、DashScope `data_inspection_failed`、常见中文审查/风控提示词，以及用户自定义的 `customKeywords`。
   - **输出前拒绝**：直接在 `llm/stream` 拦截并单次调用配置的替代模型（即使 `targets` 为空也生效）。
   - **流式中途拒绝**（如 DeepSeek Messages 输出部分内容后以 `refusal` 结束）：同时兼容 `agent/request-finish`（DSH `0.3.0-rc.5+` / `0.4.0+`）与 `agent/request-error`（DSH `0.3.0-rc.4`），让 `agent-loop` 撤回部分内容至 `assistant/attempt`，随后单次重试至替代模型（每步最多一次防死循环）。
   - **成功后返回原模型继续**：不冷却原模型、不修改会话选中的默认模型、自动剥离跨模型 `replayState`，并在 `round-robin` 模式下回退游标，确保下一次请求回到原模型。

6. **独立可视化配置与统计面板**
   - 配置面板同时挂载在 **设置 → LLM 轮询**、**插件** 页面及 `dsh-llm-failover` 组合包详情页（支持 `en`、`zh`、`ja`、`es`、`fr`、`de`、`ru`、`pt` 8 种语言）。
   - **运行统计面板**同时提供左侧栏独立入口 **轮询统计** 与配置页内的 **运行统计** 标签页，实时统计：
     - **模型调用次数**：总请求数、总调用数、成功数、报错数、审查拒绝数，以及各 `provider/model` 维度的明细表（含故障切入 / 审查回退切入次数与最近调用时间）。
     - **轮换与故障切换次数**：`failover` 切换次数（成功 / 失败）及 `round-robin` 循环轮换次数。
     - **上游出错原因**：按分类（触发轮换 / 道德审查 / 其他错误）、HTTP 状态码与错误码聚合展示计数、占比条、最近路由及错误摘要。
     - **道德审查回退备用次数**：触发总次数、成功 / 失败次数以及当前配置的备用模型路由。
   - 支持切换记录按 **全部 / 故障切换 / 审查回退** 筛选，以及 **清空统计**（`resetStats`，保留节点冷却状态）。
   - 内置预构建 `lib/` 产物（`lib/index.js`、`lib/client.js`、`lib/typert.host.js`、`lib/typert.remote-client.js`），无需在用户机器上执行构建脚本。

## 安装方式 / Installation

兼容范围：`engines.dsh: ">=0.3.0-0 <1.0.0"`（兼容 `0.3.0-rc.4`、`0.3.0-rc.5`、`0.3.0` 及 `0.4.0-alpha.*` 等版本）。

在已安装 `dsh` CLI 的环境中执行：

```bash
dsh plugin --profile web add github:shineme/deepseek-harness
```

（或克隆到本地后通过路径安装：`dsh plugin --profile web add ./dsh-llm-failover`。）

启动后进入 **设置 → LLM 轮询**（或 **插件** 页面）即可启用并配置。

> **说明**：仓库已预构建 `lib/` 产物，通过 `dsh plugin add` 安装后直接可用；无需修改 DSH 核心代码。

## 目录结构 / Structure

```text
dsh-llm-failover/
├── package.json              # DSH bundle + client manifest (zero workspace:* deps)
├── cordis.patch.yml          # Profile layer registering llm-failover
├── locale/*.json             # 8-language plugin metadata
├── src/                      # Host service & Client UI panel TypeScript source
├── lib/                      # Prebuilt Host, Client, Typert, and type artifacts
├── tests/                    # Vitest unit, AgentLoop integration, and UI tests
├── LICENSE
└── README.md
```

## License

MIT
