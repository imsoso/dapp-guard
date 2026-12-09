# Web3 DApp / SaaS 上线前自动化巡检器 — MVP 开发文档（PRD + 技术方案）

> **代号（暂定）**：`preflight`（Web3 & SaaS Pre-Launch Inspector）
> **文档版本**：v1.0.2（上线前硬化同步版，含 Day 5 实测调优与安全评审勘误，见第 7 节）
> **目标周期**：5 天稳健落地可运行、可录屏传播、可交付离线体检报告的 CLI 版本

---

## 1. 产品目标与核心用户场景（1 页纸）

### 1.1 一句话定位
面向 **Web3 DApp 与出海 SaaS 团队** 的轻量级上线前（Staging）/ 发版后（Production）自动化巡检 CLI：一条命令并行完成**桌面端 vs 移动端首屏破版对比、死链与运行时报错捕获、Web3 节点/钱包入口只读探活**，在常态 **10–16 秒**（硬上限 25 秒）内产出全脱敏的单文件离线 HTML 对比报告与 AI 修复建议。

### 1.2 解决什么问题（与通用工具的差异化）
| 对比维度 | 通用视觉回归（Percy / Argos） | 传统性能/可用性（Lighthouse / Uptime） | 本产品（`preflight` MVP） |
| :--- | :--- | :--- | :--- |
| **接入成本** | 高：需绑 CI、维护基线截图、处理动态像素抖动 | 低：单 URL 可测 | **极低**：零基线，支持同源隔离的 Staging 鉴权，给 URL 即跑即出报告 |
| **响应破版定位** | 只给像素 diff，不区分“正常文案变化”和“按钮被遮挡” | 不检测布局溢出与遮挡 | **防误报 DOM 几何规则**（剔除裁剪容器与离线抽屉的溢出、5 点穿透遮挡采样、裂图、白屏） |
| **Web3 语义理解** | 无 | 无（RPC 持续失败但 HTML 仍返回 200） | **原生支持**：被动 JSON-RPC（含 Batch）Fallback 识别 + 多端点并行限时探活 + 钱包弹窗只读触发 |
| **输出可读性** | 面向工程师的 Diff 面板 | 面向性能的指标打分 | **面向决策者与社媒传播**：中英双语、首屏并排红框对比图 + 确定性放行裁决 + AI 修复建议 |

### 1.3 商业与引流目标
1. **短期引流（内容获客）**：产出高反差的「桌面端 `1440×900` vs 移动端 `390×844` 首屏红框破版对比 + Web3 RPC/弹窗异常清单」报告（`--lang en` 发 X、`--lang zh` 发掘金），使用内置双端口离线高仿真靶场录制成 **30 秒演示视频**，作为「Web3 工具开发 & AI 自动化定制」接单名片。
2. **中期变现（服务化）**：打包为「上线前 5 分钟体检」按次收费服务（单次交付脱敏离线 HTML 报告 + 修复清单），或面向中小团队交付私有化部署脚本（接入发布前 CI 门禁 / 飞书 / Telegram 告警）。

### 1.4 核心用户场景
- **场景 A（Web3 发版前 Staging/主网门禁）**：Swap / Staking / Mint 站点发版前执行一条命令，常态 10–16 秒（硬上限 25 秒）内确认页面核心 RPC 调用无持续失败或 `chainId` 错配、移动端核心交互未被遮挡、钱包弹窗可正常唤起且无崩溃。
- **场景 B（出海 SaaS 营销页验收）**：新落地页或 Pricing 页面上线前，一键排查移动端横向滚动条溢出、站内路由/文档死链（区分真实 404 与外链反爬 403/999）、首屏裂图及 SPA Hydration 白屏。
- **场景 C（接单前置“轻量体检钩子”）**：在低并发限速下对潜在客户公开站点生成脱敏诊断摘要，带着实锤红框截图沟通定制优化需求。

### 1.5 MVP 功能边界（严格控 Scope）
- **MVP 必做（In Scope）**：
  1. 同源严格隔离的 Staging 鉴权（Basic Auth / 同源路由注入 Header / `storageState`）与 Cloudflare/WAF 挑战页特征识别（兼容 HTTP 200 挑战页，命中标记 `blocked`，保留未拦截视口数据）。
  2. 多视口（默认 Desktop `1440×900` / Mobile `390×844`）首屏渲染、破版检测（横向溢出、5 点采样关键按钮遮挡、图片裂图、导航崩溃/白屏/超时）及首屏红框编号截图。
  3. 死链扫描（支持提取视口自动回退、同源 `2s` 超时重试，区分 `404/5xx` 确认死链与 `403/429/999` 反爬未验证）、Console Error / Uncaught PageError 与失败网络请求捕获。
  4. Web3 只读专项探活：HTTP JSON-RPC（含 Batch）被动拦截（区分持续失败与 Fallback 恢复）+ 配置 RPC 多端点并行白名单探活（含 `expectedChainId`、`401/403`、`-32005` 分级）+ 兼容响应式条件渲染的跨视口钱包点击探活。
  5. URL（含子域 Key / UUID / Hex）与自由文本双层密钥脱敏 + AI 兄弟子域/裸主机名 `<TARGET_HOST>` 脱敏 + 确定性类别封顶计分/放行裁决，输出单文件 `report.html`、`report.md`、`report.json`。
- **明确不做（Out of Scope）**：
  - 不做多租户 Web SaaS 后台、用户账号体系与计费系统。
  - 不做通用 CI/CD 像素级历史基线图库管理。
  - MVP 不做 WebSocket（`wss://`）JSON-RPC 帧级请求-响应配对与延迟统计（仅统计 WS 连接级错误，帧级解析放入后续迭代 Post-MVP）。
  - **绝对安全红线**：不接触私钥、助记词，主动探活仅允许只读白名单方法，不发起任何签名或链上写操作；遇到 CAPTCHA / Turnstile 挑战页直接报告 `blocked`，绝不绕过。

---

## 2. 系统架构、并行流水线与耗时预算

### 2.1 系统架构与数据流图

各视口内严格遵循 **「加载稳定 → WAF 特征判定 → DOM 几何检测 → 首屏原图与红框截图 → 最后执行钱包点击探活」** 的时序；自定义鉴权 Header 仅通过 `context.route` 对目标同源请求注入。

```mermaid
flowchart TD
    A["输入源: CLI 参数 / targets.json / .env"] --> B["Config Loader & Zod Validator ($ENV_VAR 解析)"]
    B --> C["Shared Browser Pool (进程级冷启动一次)"]
    C --> D["Target Orchestrator (采集上限 19s + AI 上限 6s = 25s)"]

    subgraph Collection["阶段一: 三路并行采集与探活 (Budget <= 19.0s)"]
        direction TB
        D --> V1["Desktop Context (1440x900 + 同源隔离 Auth)"]
        D --> V2["Mobile Context (390x844 + 同源隔离 Auth)"]
        D --> R1["独立探活: 多端点 Promise.all 并行主动 RPC\n(单次 2.5s / 全端点总上限 7.5s)"]

        V1 --> W1{"WAF 挑战页 / 导航错误?"}
        V2 --> W2{"WAF 挑战页 / 导航错误?"}

        W1 -- "正常 ok" --> E1["DOM几何检测 + 首屏原图/红框截图\n(截图完成后执行钱包弹窗探活)"]
        V2_NOTE[" "] ~~~ E2
        W2 -- "正常 ok" --> E2["DOM几何检测 + 首屏原图/红框截图\n(截图完成后执行钱包弹窗探活)"]
        W1 -- "blocked / timeout / error" --> B1["记录视口异常状态"]
        W2 -- "blocked / timeout / error" --> B2["记录视口异常状态"]

        E1 --> L1["从首个 ok 视口提取链接 (Desktop 优先, 失败退 Mobile)\n→ 死链探针 (同源 2s 可重试, 跨源裸请求 4s, 总预算 4.5s)"]
        E2 -. "回退源" .-> L1
    end

    E1 --> G["Partial/Full Result 聚合 & 双层脱敏 (redactUrl + redactText)"]
    E2 --> G
    B1 --> G
    B2 --> G
    L1 --> G
    R1 --> G

    G --> H["确定性 Scorer 引擎\n(Severity总表 + 类别扣分封顶 + Verdict计算)"]
    H --> I{"启用 AI 诊断? (独立预算 6.0s)"}
    I -- "是 (白名单 + <TARGET_HOST> 脱敏后截断)" --> J["AI Diagnostic Engine (5.5s AbortTimeout)"]
    I -- "否 / 超时自动降级" --> K["Bilingual Report Builder (en / zh)"]
    J --> K

    K --> O1["单文件 report.html (<600KB, 首屏并排对比)"]
    K --> O2["report.md & report.json (全脱敏)"]
    K --> O3["终端汇总表 (✔/✖/⚠) & Exit Code (0/1/2)"]
```

### 2.2 耗时预算精确拆解与局部超时策略（Partial Report Policy）
- **废弃 `networkidle`**：统一采用 **`domcontentloaded` + `1000ms` 渲染稳定窗口**（配置 `criticalSelectors` 时最多额外等待 `1500ms` 选择器挂载）。
- **进程级与单目标级分离**：Chromium 冷启动（`0.8–2.0s`）为进程级一次性开销，多目标复用同一 `Browser`；未装 Chromium 等本地宿主异常直接返回退出码 `1`。
- **单目标 `25.0s` = 采集探活预算 `19.0s` + AI 与落盘独立预算 `6.0s`**：

| 预算池 | 阶段 | 并行关系 | 常态耗时 | 阶段硬上限 | 超时与异常降级行为（Partial Report Policy） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **采集池**<br>`<= 19.0s` | A. 双视口导航 (`--timeout 9000`) + 稳定 `1s` + 选择器 `1.5s`；并行所有主动 RPC (`<=7.5s`) | Desktop ∥ Mobile ∥ 全部 `rpcEndpoints` 并行 | `2.5–5.0s` | `11.5s` | 视口超时记 `status: 'timeout'`（P0）；所有主动 RPC 端点 `Promise.all` 并行（单次 `2.5s` / 总上限 `7.5s`，超时记 P1），不阻塞正常视口进入阶段 B |
| **采集池** | B. 懒加载轻滚 + DOM 几何检测 + 首屏双截图 | 双视口并行 | `1.2s` | `2.5s` | 单项检测超时跳过该子项，保留已生成截图 |
| **采集池** | C. 钱包点击探活 (`2.0s`) ∥ 死链探测 (同源 `2.0s` / 跨源 `4.0s`) | 钱包探活 ∥ 死链探测 | `2.0–3.5s` | `4.5s` | 同源链接首次 `2.0s` 超时可在 `4.5s` 池内重试 1 次（`2s + 2s <= 4.5s`）；触达 `4.5s` 立即截断剩余未测链接记入 `unverified` |
| **采集池** | D. 双层脱敏 + Scorer 确定性计分 | 内存同步计算 | `< 0.05s` | `0.2s` | **采集池阶段上限合计：`11.5 + 2.5 + 4.5 + 0.2 = 18.7s <= 19.0s`** |
| **AI 池**<br>`<= 6.0s` | E. AI 白名单请求 (`5.5s`) + 报告文件写入 (`0.5s`) | 串行收尾 | `2.5–4.0s` | `6.0s` | `AbortController` 5.5 秒中断，标记 `degraded_timeout_or_error`，正常落盘完整确定性报告 |

---

## 3. 技术栈选型

推荐 **Node.js 22 LTS / 24 LTS + TypeScript 5.x + Playwright（纯 ESM 工程）**。

> [!IMPORTANT]
> **首次运行与跨平台说明**
> - Node 20 已于 2026-04 结束维护，`package.json` 要求 `engines.node >= 22.0.0`，兼容 macOS、Linux 与 Windows。
> - 首次使用需安装 Chromium 内核（约 150MB）：本地开发期运行 `pnpm preflight setup`，发包后可运行 `npx preflight setup`。未安装时运行巡检将返回退出码 `1` 并打印明确安装指令。

### 关键依赖清单（零原生 C++ 编译依赖）
| 模块 | 推荐依赖 | 选型原因与工程约束 |
| :--- | :--- | :--- |
| 浏览器自动化 | `playwright`（仅用 `chromium`） | 原生支持 `httpCredentials`、`context.route` 同源 Header 注入、`storageState` 与 JPEG 压缩截图（零原生编译负担） |
| CLI 与终端输出 | `commander` + `picocolors` + `ora` | 单目标 `check` 模式启用 `ora` 动态进度；多目标 `run` 模式自动切换为按目标归并的线性日志，防止并发 Spinner 交错 |
| 配置与输出校验 | `zod` | 强校验 `targets.json` 与 LLM 结构化输出 |
| AI 统一适配 | `openai` | 兼容 OpenAI / Gemini OpenAI-compat / OpenRouter / DeepSeek 及本地靶场 Mock LLM；模型名由环境变量或 `--model` 指定 |
| 并发控制 | `p-limit` | 控制多目标并发与死链探测并发；`tsup` 统一输出纯 ESM（`format: ['esm']`）以兼容新版 `ora` / `p-limit` |
| 构建与测试 | `tsx` + `tsup` + `vitest` | `vitest` 覆盖脱敏规则、同源 Header 隔离、只读白名单、计分器与双端口 `demo/` 靶场黄金快照 |

---

## 4. 模块设计与核心数据结构

### 4.1 目录结构
```text
preflight/
├── src/
│   ├── cli.ts                  # CLI 入口、参数冲突校验、错误引导与标准 Exit Code (0/1/2)
│   ├── config/
│   │   ├── schema.ts           # targets.json 的 Zod Schema 与默认值
│   │   └── loader.ts           # 配置加载与环境变量占位符 ($ENV_VAR) 解析
│   ├── core/
│   │   ├── runner.ts           # 同源 Auth 路由隔离、19s+6s 超时编排、视口回退与 Partial Report
│   │   └── scorer.ts           # Severity 总表映射、类别扣分封顶与确定性 Verdict
│   ├── detectors/
│   │   ├── waf.ts              # 挑战页特征识别 (兼容 HTTP 200 Turnstile)
│   │   ├── layout.ts           # 严格裁剪溢出+兜底、5点穿透ShadowDOM遮挡、裂图、白屏、红框标注
│   │   ├── runtime.ts          # PageError、Console Error、核心/第三方失败请求分流采集
│   │   ├── links.ts            # 视口回退提取、仅同源带 Auth + 2s 重试、404 死链 vs 403/999 分流
│   │   └── web3.ts             # Batch JSON-RPC 被动拦截 + 7.5s 并行白名单主动探活 + 跨视口钱包探活
│   ├── utils/
│   │   ├── redact.ts           # 子域/UUID/Hex/Query URL 脱敏 + 自由文本脱敏 + <TARGET_HOST> 掩码
│   │   └── i18n.ts             # en / zh 轻量双语词典
│   ├── ai/
│   │   ├── client.ts           # 先脱敏后截断构造 AiSafePayload、--ai-vision 门控、5.5s 超时降级
│   │   └── prompt.ts           # 双语诊断 Prompt 与 Zod 结构化输出解析
│   └── reporters/
│       ├── html.ts             # 单文件离线 HTML 生成器 (<600KB, 首屏并排对比 + 红框/原图切换)
│       ├── markdown.ts         # Markdown 报告生成器
│       └── json.ts             # 全脱敏结构化 JSON 落盘
├── demo/                       # [Day 1 必做] 双端口 (:4173 主站 + :4174 跨源403/Mock RPC/Mock LLM) 靶场
├── tests/                      # Vitest 单测 (同源Auth隔离、redact全集、白名单只读、27/100 黄金快照)
├── targets.example.json
└── package.json
```

### 4.2 安全、同源鉴权隔离、防误伤脱敏与 AI 白名单（P0 强制约束）

1. **Staging 鉴权 Header 同源严格隔离（防跨源凭据泄露）**
   - **严禁使用 Context 全局 `extraHTTPHeaders`**：Playwright 的 `browser.newContext({ extraHTTPHeaders })` 会将 Header 发送给页面加载的所有第三方统计、CDN 与外部 RPC 节点，造成 Staging Bypass Token 或 Bearer 令牌跨源泄露。
   - **同源路由注入实现**：统一通过 `context.route('**/*', ...)` 拦截判断——**仅当 `new URL(route.request().url()).origin === targetOrigin` 时合并注入 `auth.extraHTTPHeaders`**，跨源请求原样放行不加任何自定义 Header；`httpCredentials` 由浏览器原生按同源 HTTP 401 质询发送，不跨源泄露。
   - **死链探测凭据隔离**：`links.ts` 发起 HTTP 探测时，**仅对与 `targetOrigin` 同源的链接附加 `auth.extraHTTPHeaders` / Basic Auth**，跨源外链一律裸请求；`tests/` 必须包含“跨源子资源与跨源外链请求不含任何 `auth` Header”的自动化单测。

2. **URL 与自由文本双层防误伤脱敏（`utils/redact.ts`）**
   - **`redactUrl(rawUrl)`**：
     1. 抹除 URL 内嵌的 `username:password@`；
     2. **私有子域名厂商掩码**：针对 `*.quiknode.pro`、`*.p2pify.com`、`*.blastapi.io`、`*.chainstacklabs.com`，保留主域名并将私有子域替换为 `<REDACTED>`（如 `https://<REDACTED>.quiknode.pro/...`）；
     3. **Path 段逐段扫描**：纯字母与连字符组成的语义化路径（如 `/docs/tokenomics-and-vesting-schedule`）**一律保留**；命中以下任一特征的路径段替换为 `<REDACTED>`：
        - `/v1/`、`/v2/`、`/v3/`、`/rpc/`、`/api/` 之后长度 `>= 16` 且**同时含字母与数字**（`/(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{16,}/`）；
        - 标准 UUID 段（`/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`）；
        - 长 Hex 串（`/^(0x)?[a-fA-F0-9]{24,}$/`；*保守策略说明*：会一并将 `/tx/0x...` 等长哈希路径段脱敏为 `/<REDACTED>`，属预期安全保守行为）；
        - 任意位置长度 `>= 22` 且**同时含大写字母、小写字母与数字**的高熵混合串；
     4. **Query 参数扫描**：参数名匹配 `/(key|token|secret|auth|sig|password|jwt|access)/i` 或值命中上述 UUID/Hex/高熵特征时，替换为 `<REDACTED>`。
   - **`redactText(text)`**：覆盖 `Issue.redactedDetail`、堆栈、Console 文本，提取文本内所有 `https?://`、`wss?://` URL 调用 `redactUrl()`，并将 `Bearer <token>` 替换为 `Bearer <REDACTED>`。
   - **命令行防泄密提醒**：含私有 Key 的 RPC 或 Header 必须通过环境变量（如 `--rpc "$ETH_RPC_URL"`）或 `targets.json` 中的 `"$ENV_VAR"` 传入，避免留在终端回显与 Shell History。

3. **AI 发送字段白名单、兄弟子域掩码与流水线顺序铁律**
   - **覆盖兄弟子域与裸主机名的 `maskTargetHost(str, targetUrl)`**：Staging 常存在 `app.pr-128.staging.acme.io` 与 `api.pr-128.staging.acme.io` 等兄弟子域，且 Console 日志可能打印不带协议的裸主机名。构造 `AiSafePayload` 时：
     - 若目标 `hostname` 层级 `>= 3`（非 IP / 非公共双段后缀），提取去掉首个 label 后的上级站点后缀（如 `pr-128.staging.acme.io`），将文本中所有匹配 `([a-z0-9-]+\.)*pr-128\.staging\.acme\.io(:\d+)?`（无论是否带协议头）统一替换为 `<TARGET_HOST>`；对于 2 级域名、IP 或 `localhost`，将目标 `host` 及其子域统一替换为 `<TARGET_HOST>`。
   - **顺序铁律（先脱敏、后截断）**：`hostMaskedDetail` 必须严格按 **`redactText(raw) → maskTargetHost(..., targetUrl) → slice(0, 300)`** 的顺序生成，严禁先截断再脱敏（防止在 300 字符边界将 API Key 劈成短碎片从而绕过脱敏正则）。
   - **`--ai-vision` 原图外发知情说明**：开启 `--ai-vision` 时，首屏 JPEG 截图**不做像素级文字/域名打码，将以压缩原图发送至所配置的 LLM 接口**；文档与 CLI 启动栏显式提示“机密未公开 Staging 页面请勿开启 `--ai-vision`”。
   - 外发结构体严格锁定白名单：
     ```ts
     interface AiSafePayload {
       targetType: 'web3-dapp' | 'saas';
       lang: 'en' | 'zh';
       verdict: ReleaseVerdict;
       score: number | null;
       counts: { P0: number; P1: number; P2: number };
       issues: Array<{
         id: string;
         severity: Severity;
         category: IssueCategory;
         viewport: string;
         occurrences: number;
         title: string;
         hostMaskedDetail: string; // 已按 redactText → maskTargetHost → slice(0, 300) 处理
         selector?: string;
       }>;
     }
     ```

4. **只读探活与外部扫描合规**
   - 主动 RPC 探针锁死 `export const ALLOWED_RPC_METHODS = ['eth_chainId', 'eth_blockNumber'] as const` 并配单测；外部探测限速 `p-limit(4)` 并携带 `User-Agent: PreFlightInspector/1.0 (+readonly)`；后续若封装为对外 Web 服务须在配置层拦截内网与云元数据 DNS（防 SSRF）。

### 4.3 核心检测算法细则（防误报与防漏报版）

1. **WAF 挑战页特征识别与视口导航错误（`status: 'blocked' | 'timeout' | 'error'`）**
   - **WAF 挑战页（`status = 'blocked'`）**：无论 HTTP `200` 还是 `403/429/503`，命中 `cf-mitigated: challenge` 响应头，或 DOM 存在 `#challenge-running` / `#cf-challenge-running` / `iframe[src*="challenges.cloudflare.com/cdn-cgi/challenge-platform"]` / `iframe[src*="hcaptcha.com"]`，或 `body.innerText.trim().length < 300` 且 `<title>` 匹配 `/^(Just a moment|Attention Required|Verify you are human|Security Check)/i`，即标记 `status = 'blocked'`，保留另一正常视口数据。
   - **站点导航崩溃（`status = 'error'`）**：目标 URL 发生 DNS 失败、连接拒绝、TLS 错误或页面进程 Crash 时，标记 `status = 'error'` 并强制生成 1 条 `navigation_or_blank_failure`（**P0**），直接触发 `BLOCK`。

2. **横向溢出检测（严格双条件裁剪过滤 + 页面级兜底）**
   - 视口基准宽度取 `const vw = document.documentElement.clientWidth`。
   - **前置条件**：仅当 `const overflowPx = document.documentElement.scrollWidth - vw > 1` 时触发横向溢出（**P1**）。
   - **罪魁元素过滤**：扫描 `rect.right > vw + 1 && rect.width > 0 && rect.height > 0` 的可见节点，沿 `parentElement` 向上检查至 `document.body`：
     - 若自身或任意祖先为 `position: fixed` 且通过 `transform` 移出视口外（离线抽屉），排除；
     - 若任意祖先满足 `/(hidden|clip|scroll|auto)/.test(style.overflowX)` **且** `ancRect.right <= vw + 1`，排除。
   - **防丢弃兜底**：若 `overflowPx > 1` 但所有候选节点均被排除，**仍必生成 1 条 `layout_overflow`（P1）**（注明未能唯一定位单个可见 DOM 节点）。

3. **关键按钮（CTA）遮挡检测（5 点采样 + 递归穿透 Shadow DOM）**
   - 不可见按钮记入 `skippedCtas` 不判失败；首屏内按钮原地采样，首屏外按钮 `scrollIntoView({ block: 'center', behavior: 'instant' })` 后采样并复位 `scrollTo(0, 0)`；内缩 20% 后的 5 点穿透 `shadowRoot` 采样，**≥ 2 点（≥ 40%）或中心点**被遮挡即判 **P1**。

4. **死链扫描（视口提取回退 + 同源 `2s` 重试 + 凭据隔离）**
   - **提取视口回退**：优先从首个 `status === 'ok'` 的视口提取（Desktop 非 `ok` 则自动退用 Mobile；全部非 `ok` 则记录 `skippedReason = 'no_ok_viewport'` 并在报告标注“死链扫描未执行”）。
   - **超时重试与分级**：`p-limit(4)`，阶段总预算 `4.5s`。**同源链接**携带 `auth`、单次超时 `2000ms`，首次超时在池预算内自动重试 1 次（`2s + 2s <= 4.5s`），仍超时或返回 `404/410/5xx` 判 **P1 `dead_link`**；**跨源外链**不带 `auth`、单次超时 `4000ms` 不重试，返回 `404/410/5xx` 判 **P1 `dead_link`**，返回 `403/429/999`、跨源超时或预算截断归入 **P2 `unverified_link`**。

5. **Web3 只读探活（并行限时重试、正交分级与条件渲染兼容）**
   - **被动 HTTP JSON-RPC 拦截**：支持单对象与 **Batch 数组**请求体，按 `method` 区分“同周期持续失败无成功响应（**P0**）”与“曾失败但经 Fallback 恢复（**P2**）”。
   - **主动公开 RPC 并行探活（多端点 `Promise.all` 并行，单次 `2.5s` / 单端点总上限 `7.5s`）**：发送白名单 `eth_chainId` 与 `eth_blockNumber`，最多重试 2 次（退避 `300ms / 700ms`），外层 `AbortSignal.timeout(7500)` 硬截断：
     - `expectedChainId` 错配 → **P0**；
     - `7.5s` 超时未完成、HTTP `401 / 403`、`5xx`/DNS/连接拒绝、或非限流类 JSON-RPC `error` → **P1**；
     - **HTTP `429` 或 JSON-RPC 限流码（`-32005` / rate-limit 文案） → 一律判 P2**（与被动结果正交解耦，因主动探活仅反映巡检机 IP 视角）；成功但耗时 `> rpcLatencyWarnMs` → **P2**。
   - **跨视口钱包入口探活（兼容响应式隐藏与条件渲染）**：在各 `status === 'ok'` 的视口首屏截图完成后执行：
     - **存在性判定**：只要**至少有 1 个 `ok` 视口**找到按钮（显式 `walletTriggerSelector` 或启发式匹配）并执行了点击探活，其余 `ok` 视口无论该选择器是 CSS 隐藏还是 DOM 未挂载（如 `isMobile ? <Menu/> : <ConnectBtn/>` 条件渲染），均记为 `status: 'skipped'`；**仅当配置了显式 `walletTriggerSelector` 且所有 `ok` 视口均找不到可见按钮时，才判 P0 钱包入口缺失**（未配显式选择器且所有视口均未匹配到启发词时记全局 `skipped`）；
     - **点击后 `1500ms` 判定**：未唤起弹窗且伴随新增 `pageerror` → **P0**；未唤起弹窗（无 `pageerror`） → **P1**；弹窗成功唤起但伴随新增未捕获 `pageerror` → **P1**；弹窗成功唤起且仅伴随新增未忽略 `console.error` → **P2**。

### 4.4 集中式 Severity 判定、聚合与类别扣分封顶总表（`core/scorer.ts` 唯一依据）

> [!NOTE]
> `ViewportSnapshot.status === 'blocked'`（命中 WAF/Bot 挑战页）属于**视口采集状态**而非 `IssueCategory`，不进入 `issues` 扣分列表，直接按下方 Verdict 优先级驱动裁决并在报告顶栏独立展示。

#### 1) 全类别判定与封顶规则表
基础单条权重：**`P0 = 30 分`**，**`P1 = 10 分`**，**`P2 = 3 分`**。

| `IssueCategory` | Severity 确定性判定条件 | 聚合粒度（生成 `Issue` 条数规则） | 类别扣分上限 (`categoryCap`) |
| :--- | :--- | :--- | :--- |
| `navigation_or_blank_failure` | **P0**：① 视口导航超时（`status = 'timeout'`）；或 ② 站点导航/TLS 失败或页面进程崩溃（`status = 'error'`）；或 ③ 加载后判定疑似白屏 | 按视口（每视口最多 1 条） | `60` |
| `layout_overflow` | **P1**：`scrollWidth > clientWidth + 1`（排除合法裁剪容器与 Fixed 离线抽屉；无具体节点命中时仍兜底生成 1 条） | 按视口（每视口最多 1 条，内附 Top 3 越界元素） | `20` |
| `cta_occluded` | **P1**：可见 CTA 5 点采样遮挡率 `>= 40%` 或中心点被遮挡（不可见记 `skipped`） | 按 `(viewport, selector)` 逐条生成 | `20` |
| `broken_image` | **P1**：可见已加载 `<img>` 满足 `complete && naturalWidth === 0` | 按视口聚合为 1 条（`occurrences` 记总数） | `20` |
| `console_or_page_error` | **P1**：页面加载期未捕获 `pageerror`（若已触发白屏/崩溃 P0 则不重复计）<br>**P2**：未命中 `ignoreConsolePatterns` 的 `console.error` | 按 `(viewport, severity)` 聚合 | `20` |
| `network_failure` | **P1**：同源 `.js / .css` 核心静态资源请求失败<br>**P2**：其他非 RPC 资源请求失败（排除 `ignoreUrlPatterns`） | 按 `(viewport, severity)` 聚合 | `20` |
| `dead_link` | **P1**：HTTP `404 / 410 / 5xx` 或同源站内链接经 `2s×2` 重试后仍超时 | 全局 `global` 聚合为 1 条（`occurrences` 记总数） | `10` |
| `unverified_link` | **P2**：跨源外链返回 `403 / 429 / 999`、跨源 `4s` 超时，或因 `4.5s` 预算截断未测 | 全局 `global` 聚合为 1 条 | `3` |
| `web3_rpc_issue` | **P0**：① 被动拦截核心只读方法（`eth_chainId/blockNumber/call/getBalance`）失败且同周期无成功响应；或 ② 主动探活 `expectedChainId` 错配<br>**P1**：主动探活 `7.5s` 超时、`401/403`、`5xx`/DNS/连接拒绝，或非限流 JSON-RPC `error`<br>**P2**：① 被动调用曾失败但经 Fallback 恢复；或 ② 主/被动成功但耗时 `> rpcLatencyWarnMs`；或 ③ **主动探活命中 `429` / `-32005` 限流（一律 P2，与被动解耦）**；或 ④ WebSocket 连接级报错 | 被动按 `(method, severity)` 聚合；主动按 `(endpoint, severity)` 生成 | `30` |
| `web3_wallet_modal_issue` | **P0**：① 显式 `walletTriggerSelector` 在所有 `ok` 视口均未找到可见元素；或 ② 点击后未唤起弹窗且触发新增 `pageerror`<br>**P1**：① 点击后 `1500ms` 内未检测到弹窗（无 `pageerror`）；或 ② 弹窗成功唤起但伴随新增未捕获 `pageerror`<br>**P2**：弹窗成功唤起，仅伴随新增未忽略 `console.error` | 缺失类 P0 全局生成 1 条；其余按已执行点击的视口每视口最多 1 条 | `30` |

#### 2) 零歧义计分与 Verdict 公式
1. **真实条数保持**：`counts.P0 / P1 / P2` 严格等于 `issues` 数组中对应 `severity` 的元素个数。
2. **类别扣分封顶**：每个 `category` 计算 `cappedDeduction = Math.min(sum(WEIGHT[i.severity]), CATEGORY_CAP[category])`；若全部视口均为 `blocked`，`score = null`，否则 `score = Math.max(0, 100 - sum(cappedDeduction))`。
3. **确定性 Verdict 严格优先级**：`counts.P0 > 0` → **`BLOCK`**；否则存在任意视口 `status === 'blocked'` → **`INCONCLUSIVE`**（部分视口正常时置 `partialBlock = true`）；否则 `counts.P1 > 0` → **`WARN`**；否则 → **`PASS`**（含 P2 时展示 `PASS (with N suggestions)`）。

### 4.5 核心数据结构

#### 1) 输入配置：`targets.json`
```json
{
  "defaults": {
    "lang": "en",
    "timeoutMs": 9000,
    "sameOriginLinkTimeoutMs": 2000,
    "crossOriginLinkTimeoutMs": 4000,
    "maxLinksToCheck": 30,
    "rpcLatencyWarnMs": 1500,
    "rpcLatencyFailMs": 4000,
    "viewports": [
      { "name": "desktop", "width": 1440, "height": 900, "isMobile": false },
      { "name": "mobile", "width": 390, "height": 844, "isMobile": true }
    ],
    "ignoreConsolePatterns": [
      "Download the React DevTools",
      "Third-party cookie will be blocked",
      "Failed to launch 'wc:' because the scheme does not have a registered handler"
    ],
    "ignoreUrlPatterns": [
      "google-analytics.com",
      "googletagmanager.com",
      "sentry.io"
    ]
  },
  "targets": [
    {
      "id": "staging-dex-app",
      "name": "AcmeSwap Staging",
      "url": "https://staging.example-dex.io",
      "type": "web3-dapp",
      "auth": {
        "httpCredentials": {
          "username": "staging",
          "password": "$STAGING_BASIC_AUTH_PASSWORD"
        },
        "extraHTTPHeaders": {
          "x-preflight-bypass": "$WAF_BYPASS_TOKEN"
        },
        "storageStatePath": "./auth/staging-state.json"
      },
      "criticalSelectors": [
        "[data-testid='connect-wallet-btn']",
        "button:has-text('Swap')"
      ],
      "web3": {
        "enabled": true,
        "walletTriggerSelector": "[data-testid='connect-wallet-btn']",
        "expectedWalletModalSelectors": ["[data-rk]", "w3m-modal", "[role='dialog']"],
        "rpcEndpoints": [
          { "name": "Ethereum Mainnet", "url": "$ETH_MAINNET_RPC_URL", "expectedChainId": "0x1" },
          { "name": "Arbitrum One", "url": "https://arb1.arbitrum.io/rpc", "expectedChainId": "0xa4b1" }
        ]
      }
    }
  ]
}
```

#### 2) 巡检结果 Schema（TypeScript）
```ts
export type Severity = 'P0' | 'P1' | 'P2';
export type ReleaseVerdict = 'BLOCK' | 'WARN' | 'PASS' | 'INCONCLUSIVE';
export type ViewportStatus = 'ok' | 'timeout' | 'blocked' | 'error';

export type IssueCategory =
  | 'navigation_or_blank_failure'
  | 'layout_overflow'
  | 'cta_occluded'
  | 'broken_image'
  | 'console_or_page_error'
  | 'network_failure'
  | 'dead_link'
  | 'unverified_link'
  | 'web3_rpc_issue'
  | 'web3_wallet_modal_issue';

export interface Issue {
  id: string;
  severity: Severity;
  category: IssueCategory;
  viewport: string;
  occurrences: number;
  rawPointsDeducted: number;  // 30 | 10 | 3
  title: string;
  redactedDetail: string;
  evidence?: {
    selector?: string;
    redactedUrl?: string;
    httpStatus?: number;
    latencyMs?: number;
    occlusionRatio?: string;
    inFirstFold?: boolean;
    boundingBox?: { x: number; y: number; width: number; height: number };
  };
}

export interface ViewportSnapshot {
  viewport: string;
  width: number;
  height: number;
  status: ViewportStatus;
  statusReason?: string;
  loadTimeMs: number;
  isBlank: boolean;
  horizontalOverflowPx: number;
  skippedCtas: string[];
  screenshotCleanFile?: string;
  screenshotAnnotatedFile?: string;
  walletModalScreenshotFile?: string;
}

export interface WalletViewportProbe {
  viewport: string;
  status: 'passed' | 'failed' | 'skipped';
  triggerSelector?: string;
  modalDetected: boolean;
  modalSelector?: string;
  newPageErrors: number;
  newConsoleErrors: number;
  notes: string;
}

export interface Web3ProbeResult {
  activeRpcs: Array<{
    name: string;
    redactedUrl: string;
    attempts: number;
    ok: boolean;
    timedOut: boolean;
    httpStatus?: number;
    rpcErrorCode?: number;
    chainId?: string;
    expectedChainId?: string;
    chainIdMatched?: boolean;
    blockNumber?: string;
    latencyMs: number;
    rateLimited: boolean;
    error?: string;
  }>;
  interceptedRpcGroups: Array<{
    method: string;
    endpointsRedacted: string[];
    totalCalls: number;
    failedCalls: number;
    recoveredByFallback: boolean;
    maxLatencyMs: number;
    lastErrorSummary?: string;
  }>;
  wsErrorCount: number;
  walletProbes: Record<string, WalletViewportProbe>;
}

export interface AiDiagnosis {
  enabled: boolean;
  visionIncluded: boolean;
  status: 'ok' | 'skipped' | 'degraded_timeout_or_error';
  model?: string;
  executiveSummary?: string;
  topFixes: Array<{
    relatedIssueIds: string[];
    rootCause: string;
    suggestedFix: string;
  }>;
}

export interface TargetReport {
  targetId: string;
  name: string;
  redactedUrl: string;
  type: 'web3-dapp' | 'saas';
  lang: 'en' | 'zh';
  checkedAt: string;
  durationMs: number;
  verdict: ReleaseVerdict;
  partialBlock: boolean;
  score: number | null;
  deductionSummary: {
    rawTotal: number;
    cappedTotal: number;
    byCategory: Partial<Record<IssueCategory, { raw: number; capped: number; cap: number }>>;
  };
  counts: { P0: number; P1: number; P2: number };
  viewports: Record<string, ViewportSnapshot>;
  links: {
    sourceViewport: string | null;
    skippedReason?: 'no_ok_viewport';
    checkedCount: number;
    truncatedCount: number;
    deadLinks: Array<{ redactedUrl: string; status: number | 'TIMEOUT'; text: string }>;
    unverifiedLinks: Array<{ redactedUrl: string; status: number | 'TIMEOUT' | 'BUDGET_TRUNCATED'; text: string }>;
  };
  web3?: Web3ProbeResult;
  issues: Issue[];
  aiDiagnosis: AiDiagnosis;
}

export interface InspectionReport {
  toolVersion: string;
  generatedAt: string;
  targets: TargetReport[];
}
```

#### 3) HTML 报告模板结构（离线单文件 `< 600KB`）
1. **首屏顶部 Verdict Bar**：站点名、耗时、确定性放行徽章（`🚫 BLOCK` / `⚠️ WARN` / `✅ PASS (with N suggestions)` / `🛡️ INCONCLUSIVE`）、健康分（附 `Raw vs Capped` 提示）及 P0/P1/P2 真实条数胶囊。
2. **首屏核心区：Desktop vs Mobile 首屏并排对比卡片（Above the Fold）**：左右同屏并列（异常视口若为 `blocked / error / timeout` 渲染诊断占位卡，正常侧照常显示截图）；顶栏保留 `[Show Red Annotations / Clean Original]` 切换开关。
3. **AI 诊断摘要与修复代码卡**（未启用或超时降级时自动收起）。
4. **Web3 探活面板**（分离展示被动 RPC 表现与主动探活巡检机 IP 视角，按视口展示钱包探活状态与弹窗小图）。
5. **分组异常清单**：按 `P0 → P1 → P2` 排序展示 `#ISS-xx`、视口标签、`occurrences`、单类封顶标记与脱敏详情折叠块。

---

## 5. 命令行交互设计

### 5.1 命令、参数与退出码
```bash
# 0. 首次安装 Chromium 内核（本地开发用 pnpm，发包后可用 npx）
pnpm preflight setup

# 1. 零配置单页巡检（含 Key 的 RPC 走环境变量，避免留在 Shell History）
preflight check <url> --rpc "$ETH_RPC_URL" [options]

# 2. 按配置文件批量巡检
preflight run -c targets.json [options]

# 3. 生成示例 targets.json
preflight init
```

| 参数 | 简写 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `--config <path>` | `-c` | `./targets.json` | 指定配置文件路径（`run` 模式） |
| `--out <dir>` | `-o` | `./reports/<timestamp>` | 报告与截图输出目录 |
| `--format <types>` | `-f` | `html,md,json` | 输出报告格式列表 |
| `--lang <en\|zh>` | `-l` | `en` | 终端结论、HTML 报告与 AI 诊断输出语言 |
| `--web3` / `--no-web3` | | `check` 默认开启；`run` 读配置 | 优先级：CLI 显式参数 > `target.web3.enabled` > `target.type` 默认值 |
| `--rpc <urls...>` | | 无 | 追加并行主动探活 RPC（**安全规范**：含密钥 URL 请传 `"$ENV_VAR"`） |
| `--header <k:v...>` | `-H` | 无 | `check` 模式下传入**仅同源生效**的自定义 Header（支持 `"$ENV_VAR"`） |
| `--ai` / `--no-ai` | | 检测到 `PREFLIGHT_AI_API_KEY` 开启 | 开启/关闭白名单脱敏文本 AI 摘要 |
| `--ai-vision` | | `false` | 隐式激活 `--ai` 并发送压缩首屏原图（**截图不做像素打码，机密 Staging 勿开**；与 `--no-ai` 同传报退出码 `1`） |
| `--model <name>` | | 读 `PREFLIGHT_AI_MODEL` | 指定兼容协议模型名（未配置时自动跳过 AI 并提示） |
| `--concurrency <n>` | | `2` | `run` 模式多目标并行上限 |
| `--timeout <ms>` | | `9000` | 单视口页面导航超时上限（采集池硬上限 `19s` + AI 硬上限 `6s`） |
| `--strict` | | `false` | 门禁模式：命中 `BLOCK` 或 `INCONCLUSIVE` 时返回退出码 `2` |
| `--open` | | `false` | 完成后按 `process.platform` 打开 `report.html` |

**标准退出码**：
- `0`：正常完成（未开启 `--strict` 但命中 `INCONCLUSIVE` 时返回 `0`，并在终端末尾打印高亮黄色告警框）。
- `1`：参数冲突（如 `--no-ai --ai-vision`）、配置校验失败、宿主环境错误或 Chromium 未安装（打印 `Run "pnpm preflight setup" first`）。
- `2`：开启 `--strict` 时，任意目标裁决为 `BLOCK` 或 `INCONCLUSIVE`。

### 5.2 示例终端输出（与双端口离线靶场输出 100% 物理对齐）
> 离线录屏与测试时：`DEMO_RPC_URL="http://127.0.0.1:4174/v2/demoSecretKey123456"`，`PREFLIGHT_AI_BASE_URL="http://127.0.0.1:4174/v1"`（指向靶场内置固定响应 Mock LLM）。

```text
$ preflight check http://127.0.0.1:4173/dex-demo --rpc "$DEMO_RPC_URL" --lang zh --open

⚡ PreFlight v1.0.1 — Web3 DApp / SaaS Pre-Launch Inspector
──────────────────────────────────────────────────────────────────────────
Target  : http://127.0.0.1:4173/dex-demo
Mode    : Desktop (1440×900) ∥ Mobile (390×844) ∥ Web3 Probe
AI Mode : Allowlist Text Only (<TARGET_HOST> & keys redacted)

✔ [desktop] Loaded in 0.9s (0 overflow, 0 occluded CTAs, wallet modal passed)
✖ [mobile]  Loaded in 1.1s → +48px horizontal overflow, 1 CTA occluded
✖ [runtime] Mobile threw 1 uncaught PageError during load
✖ [links]   Checked 8 links (from desktop) → 2 dead links (404)
⚠ [links]   1 cross-origin link unverified due to anti-bot (127.0.0.1:4174 → 403)
✖ [web3]    Passive RPC eth_call failed 3/3 on 127.0.0.1:4174/v2/<REDACTED> (no fallback)
⚠ [web3]    Active RPC probe (127.0.0.1:4174/v2/<REDACTED>) hit 429 from local IP
✔ [web3]    Wallet trigger: desktop passed, mobile skipped (not rendered in mobile DOM)
✔ [ai]      Executive summary generated (0.4s)

┌────────┬──────────┬────────┬────────────────────────────────────────────────────┐
│ ID     │ Severity │ Scope  │ Finding                                            │
├────────┼──────────┼────────┼────────────────────────────────────────────────────┤
│ ISS-01 │ P0 致命   │ Web3   │ 页面被动 eth_call 连续 3 次失败 (429, 无成功 Fallback)│
│ ISS-02 │ P1 破版   │ Mobile │ 加载期未捕获 PageError: Cannot read properties...   │
│ ISS-03 │ P1 破版   │ Mobile │ 横向滚动溢出 48px (.token-pair-bar 超出 clientWidth) │
│ ISS-04 │ P1 破版   │ Mobile │ 顶部公告栏 .promo-banner 遮挡 "Swap" 按钮 (60%, 3/5)  │
│ ISS-05 │ P1 破版   │ Global │ 确认死链 2 条 (/docs/tokenomics → 404 等)            │
│ ISS-06 │ P2 优化   │ Global │ 跨源外链反爬未验证 1 条 (http://127.0.0.1:4174 → 403)│
│ ISS-07 │ P2 优化   │ Web3   │ 主动探活节点返回 429 (仅反映当前巡检机 IP 限流视角)    │
└────────┴──────────┴────────┴────────────────────────────────────────────────────┘

Counts  : 1 P0, 4 P1, 2 P2  (Raw deduction: -76, Capped deduction: -73 [web3 capped at -30])
Score   : 27 / 100  │  Verdict: 🚫 BLOCK
AI 摘要 : 页面内置节点触发 429 且无备用节点导致 eth_call 完全失败；移动端公告栏遮挡 "Swap"
          按钮 60% 区域并存在 48px 横向滚动溢出，建议配置 Fallback 并修复样式后再上线。

📄 HTML Report : ./reports/20261208-1905/report.html (opening...)
📝 Markdown    : ./reports/20261208-1905/report.md
📦 Raw JSON    : ./reports/20261208-1905/report.json
```

---

## 6. 5 天 MVP 开发排期与验收标准

### 6.1 5 天稳健排期（双端口离线靶场先行 + 确定性快照护航）

| 天数 | 上午目标 | 下午目标 | 当日可验证里程碑 |
| :--- | :--- | :--- | :--- |
| **Day 1**<br>工程底座、全场景脱敏与双端口靶场 | 1. 初始化 Node 22+ 纯 ESM + TS + Playwright + Vitest 骨架与 `preflight setup` 引导<br>2. 实现 `utils/redact.ts`（子域厂商/UUID/Hex/Query + `redactText` + 兄弟子域/裸主机名 `<TARGET_HOST>` 掩码），编写正负向单测 | 1. **[必做基建]** 搭建 `demo/` **双端口完全离线靶场**：主站 `:4173`（`dex-demo` 黄金故障页 + 轮播、离线 `transform` 抽屉、Sticky Header、移动端条件渲染移除桌面钱包按钮、HTTP 200 Turnstile 页）+ 辅助跨源服务 `:4174`（`/social` 返回 `403`、`/v2/<key>` Mock RPC `429/-32005/401/Fallback`、`/v1/chat/completions` 固定响应 Mock LLM）<br>2. 实现 `config/`（Zod + `$ENV_VAR`） | `vitest` 脱敏单测（含子域厂商与兄弟子域）100% 绿灯；双端口离线靶场断网可独立运行全链路 |
| **Day 2**<br>同源 Auth 隔离、WAF 与布局检测 | 1. 实现 `core/runner.ts`（`context.route` **仅同源注入 `extraHTTPHeaders`** + 单测验证跨源零泄露、`19s` 采集预算、Partial Report）<br>2. 实现 `detectors/waf.ts`（兼容 HTTP 200 挑战页）与视口 `error` 防假放行 | 1. 实现 `detectors/layout.ts`（`clientWidth` + 严格双条件裁剪 + Fixed 抽屉排除 + 无节点兜底 + 5 点 Shadow DOM 遮挡 + 首屏红框截图）<br>2. 实现 `detectors/runtime.ts` 并跑通靶场负向防误报单测 | 同源 Auth 隔离单测绿灯；靶场轮播、离线抽屉、Sticky Header **零误报**；视口 Crash/DNS 失败稳定判 P0 |
| **Day 3**<br>Web3 探活、死链回退与黄金计分快照 | 1. 实现 `detectors/web3.ts`（Batch JSON-RPC 被动拦截、`Promise.all` `7.5s` 并行白名单主动探活、主动 `429` 正交判 P2、跨视口条件渲染钱包 `skipped` 协同）及白名单安全单测 | 1. 实现 `detectors/links.ts`（视口提取回退、仅同源带 Auth + `2s` 超时重试 1 次、跨源裸请求 `4s`、`4.5s` 预算截断）<br>2. 实现 `core/scorer.ts` 并锁死 `dex-demo` 黄金结构快照断言（仅断言确定性字段，排除耗时/时间戳/路径） | 核心巡检引擎 100% 闭环，`Score: 27/100` 黄金结构断言离线稳定绿灯 |
| **Day 4**<br>AI 白名单、双语报告与 CLI 交互打磨 | 1. 实现 `ai/`（严格执行 `redactText → maskTargetHost → slice(0, 300)`、`--ai-vision` 冲突校验与知情提示、`5.5s` 超时降级）与 `utils/i18n.ts`（`en/zh`）<br>2. 实现 `reporters/markdown.ts` 与 `json.ts` | 1. 实现 `reporters/html.ts`（`< 600KB` 单文件首屏并排对比、红框/原图切换、`PASS (with N suggestions)`、单侧 `blocked/error` 占位卡）<br>2. 完善 `cli.ts`（`✔/✖/⚠` 符号、非 `--strict` 下 `INCONCLUSIVE` 黄色告警框） | 接入 `:4174` Mock LLM 断网一键生成完整中/英文 HTML、MD、JSON 报告 |
| **Day 5**<br>真实站点复核、调优与 30 秒录屏成片 | 1. 实测 **3 个真实 Web3 DApp + 2 个出海 SaaS 站**，逐条人工复核每条 P0/P1，微调启发式选择器与噪声过滤规则并归档复核记录 | 1. 基于双端口离线 `demo/` 靶场录制中/英文（`--lang en` / `--lang zh`）30 秒演示视频素材<br>2. 完成全量单测、脱敏与 Auth 隔离审计签收 | 交付 CLI v1.0.1 + 2 条可直接发布至 X / 掘金的 30 秒高清对比视频素材 |

### 6.2 功能、安全与准确性验收标准
- [x] **性能与超时封顶**：常规站点常态耗时 **10–16 秒**；慢站点与多 RPC 端点（`Promise.all` 并行 `<=7.5s`）严格收敛于 **采集 `19s` + AI `6s` = 总计 `25s`** 硬上限内，超时输出 Partial Report。
- [x] **可验证的准确性**：
  1. 双端口离线靶场全部负向防误报用例 `0` 误报；`dex-demo` 黄金快照稳定断言确定性字段：`verdict === 'BLOCK'`、`score === 27`、`deductionSummary.rawTotal === 76`、`deductionSummary.cappedTotal === 73`、`counts === { P0: 1, P1: 4, P2: 2 }` 及每条 Issue 的 `{ severity, category, viewport, occurrences }`（不耦合动态耗时与路径）。
  2. 任一视口发生 DNS/TLS/Crash 或非 WAF 主文档 `404/410/5xx`（`status === 'error'`）时稳定产出 P0 `BLOCK`。
  3. 5 个真实线上站点的每条 P0/P1 均经人工复核归档（见 [day5-live-audit.md](./day5-live-audit.md)），P0/P1 实测误报率 **0.0% ≤ 10%**。
- [x] **鉴权隔离、脱敏与只读红线**：
  1. **同源凭据隔离单测**：验证配置 `auth.extraHTTPHeaders` 后，页面向 `:4174` 发出的跨源子资源请求（含同源 `302` 跳跨源）与 `links.ts` 跨源探测及同源 `302` 跨源跳转请求中 **100% 不包含该 Header**。
  2. **脱敏单测**：验证 `/v2/<key>`（含无协议头裸路径）、QuickNode/Chainstack 私有子域、UUID Key、长 Hex、Query Key、堆栈 URL、Bearer/Basic Token 及 `x-api-key` / `apiKey` / `secret` / `password` 键值 **100% 打码**，语义长路径 `/docs/tokenomics-and-vesting-schedule` **0 误伤**，且 300 字符边界截断不破坏脱敏。
  3. **AI 白名单与只读单测**：验证 `AiSafePayload` 中目标域名、兄弟子域与裸主机名均替换为 `<TARGET_HOST>`（多租户托管后缀如 `*.vercel.app` / `*.pages.dev` 不误伤其他租户）；主动 RPC 仅允许发出 `eth_chainId` 与 `eth_blockNumber`。
- [x] **离线可交付**：`report.html`（`< 600KB`）在断网无 Node 环境下双击即开，交互完整。

### 6.3 「X / 掘金 30 秒演示录屏」专项验证指标
1. **30 秒分镜节奏表（100% 本地双端口离线可复现，含 Mock LLM）**：
   - **0–5s（干净启动）**：终端 `16px+` 字号执行 `preflight check http://127.0.0.1:4173/dex-demo --rpc "$DEMO_RPC_URL" --lang en --open`。
   - **5–14s（分级抓虫）**：终端依次刷出 `✔`（Desktop 完好、移动端条件渲染钱包智能 `skipped`）、`✖`（Mobile +48px 溢出、Swap 按钮 60% 被遮挡、`127.0.0.1:4174/v2/<REDACTED>` 被动 RPC 持续 429 无 Fallback）、`⚠`（`:4174` 跨源 403 / 主动探活 429），定格 `Score: 27/100 │ 🚫 BLOCK`。
   - **14–24s（首屏并排反差）**：自动弹出 `report.html`，`1440×900` 录屏画布**无需滚动**同屏呈现「左 Desktop 完好 vs 右 Mobile `#EF4444` 3px 红框标注」，切换一次 `[Show Red Annotations / Clean Original]` 展示对比。
   - **24–30s（AI 修复收口）**：扫过 Web3 主/被动分离面板与 AI 修复代码卡片，收尾定格品牌/接单引导。
2. **视觉与合规硬指标**：
   - 首屏红框线宽 `≥ 3px`、角标字号 `≥ 14px`，经社媒视频流压缩后依然清晰可辨。
   - 公开视频统一基于双端口离线 `demo/` 靶场（含 `:4174` Mock LLM）录制，断网 100% 稳定复现，零第三方点名合规风险。

---

## 7. v1.0.2 实现同步勘误与已知边界记录（Errata）

在 Day 5 真实主流站点巡检调优与发布前代码评审后，以下行为细节已同步固化至代码与回归测试，作为 v1.0.1 正文的正式勘误补充：

1. **CLI 符号链接入口兼容（`src/cli.ts`）**：
   - 入口直跑判定对 `process.argv[1]` 与 `fileURLToPath(import.meta.url)` 双侧执行 `realpathSync` 解析，确保通过 `npx`、`npm link` 或全局 `bin` 多级软链调用时正常执行并透传退出码（`0 / 1 / 2`）。
2. **死链探测手动重定向、网络错误重试与状态细分（`src/detectors/links.ts`、`src/types.ts`）**：
   - **逐跳同源鉴权隔离**：禁用 `fetch` 默认 `redirect: 'follow'`，改用 `redirect: 'manual'` 逐跳追踪（上限 `5` 跳）。仅在当前跳 `origin === targetOrigin` 时携带 `auth.extraHTTPHeaders` 与 `Basic Auth`，一旦重定向至外域立即剥离为仅含只读 `User-Agent` 的裸请求。
   - **同源超时与偶发网络错误双重试**：同源链接优先于跨源外链调度；首次探测出现超时（`TIMEOUT`）**或非超时网络错误（如偶发 `ECONNRESET` / 连接失败）**时，只要 `4.5s` 池剩余预算充足均自动重试 `1` 次。连续两次失败才判 **P1 `dead_link`**（状态记 `TIMEOUT` 或 `NETWORK_ERROR`）；因阶段总预算不足未能完成第二次确认探测的统一归入 **P2 `unverified_link`**（`BUDGET_TRUNCATED`）。
   - **同源 `401 / 403 / 429 / 999` 显式归档**：不再静默丢弃，统一记入 **P2 `unverified_link`** 并保留真实 HTTP 状态码（P1 `dead_link` 仍严格限定于 `404 / 410 / 5xx`、双次超时与双次网络错误）。
   - **主文档 `404 / 410 / 5xx` 防假放行**：目标根 URL 主文档若未命中 WAF 挑战特征但直接返回 HTTP `404 / 410 / >=500`，视口标记 `status: 'error'` 并产出 **P0 `navigation_or_blank_failure`**（`BLOCK`）。
3. **`19.0s` 全局硬上限、`pageWedged` 隔离与批量容错（`src/core/runner.ts`、`src/detectors/layout.ts`）**：
   - `inspectTarget` 顶层维护共享 `collectionDeadline = startedAt + 19_000` 与级联 `AbortSignal`，贯穿视口导航、分段布局检测、截图（含慢 WebFont 下的原生 CDP `Page.captureScreenshot` 兜底）、链接提取、死链扫描、钱包探活、`passiveWeb3.flush()` 及 `context.close()`。
   - 若页面渲染主线程在布局求值阶段卡死超时，会话标记 `pageWedged = true`，保留已有局部结果并跳过该页后续链接提取与钱包点击，防止单页悬挂并发破坏截图或 DOM。
   - 视口级 `newContext`/`newPage`（如无效 `storageStatePath`）与批量 `run` 模式目标级异常均独立捕获并降级生成 P0 `BLOCK` 报告，不泄漏 `BrowserContext`，也不中断其余正常目标的报告输出。
4. **Web3 被动视口隔离、弹窗点击前基线与渐进超时（`src/detectors/web3.ts`）**：
   - 被动 JSON-RPC 拦截严格要求请求体含 `jsonrpc: "2.0"` 并过滤 `ignoreUrlPatterns`；`recoveredByFallback` 按 `(viewport, method)` 独立核算，任一视口持续失败未恢复即不被另一视口的成功响应冲抵。
   - 钱包点击前对已可见的候选弹窗节点（如首屏 Cookie / 隐私同意框）建立基线标记，点击后仅认新增或新变为可见的弹窗；探活内部按视口实时写入结果，预算耗尽时保留已完成视口结果并将超时视口显式记为 `failed`。
5. **自由文本/多租户托管域脱敏与 CLI 参数校验（`src/utils/redact.ts`、`src/cli.ts`、`src/config/schema.ts`）**：
   - `redactText` 新增键值凭据（`x-api-key`、`apiKey`、`secret`、`password`、`token` 等）与无协议头 `host/(v1|v2|v3|rpc|api)/<key>`、私有节点子域打码；`maskTargetHost` 内置 `vercel.app`、`pages.dev`、`netlify.app`、`github.io`、`workers.dev` 等多租户公共后缀表，避免跨租户过度打码。
   - `--timeout`（`1000–15000` ms，受 `19s` 总采集预算约束，移除原 `11000ms` 静默截断）与 `--concurrency`（`1–32`）均执行 `/^\d+$/` 严格整数校验。
6. **已知低频边界记录（Known Boundaries）**：
   - **同源多跳慢重定向共享单次超时**：`links.ts` 的单次尝试超时（`sameOriginLinkTimeoutMs`，默认 `2000ms`）作用于整条重定向链（最多 `5` 跳）。若目标同源路由存在 2 跳以上的慢速网关跳转且单链总耗时超过 `2000ms`，重试后仍超时会被记为 `dead_link (TIMEOUT)`；触发概率低，遇到重度多跳 SSO/网关路由时可在 `targets.json` 中调大 `sameOriginLinkTimeoutMs`（最大 `4500ms`）。
   - **本地 CLI 链接探测网络范围**：本地运行时死链探针会请求目标页面 DOM 中的 `http(s)://` 链接（含内网/本地 Staging 地址）；若后续将内核封装为对外多租户托管服务，必须在 `fetchFn` / DNS 解析层开启私网与云元数据 IP 的 SSRF 拦截。
