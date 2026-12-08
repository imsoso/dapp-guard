# Day 5 真实线上站点人工误报复核、检测调优与 30 秒实录交付归档

> **对应规格**：[docs/prd-tech-spec.md](./prd-tech-spec.md) 第 6.1（Day 5）、6.2、6.3 节
> **执行版本**：`dapp-guard` (`preflight`) `v1.0.1`
> **复核日期**：2026-12-08

---

## 1. 实测目标站点清单（3 个主流 Web3 DApp + 2 个标杆出海 SaaS + 1 个 WAF 对照样本）

| 序号 | 站点名称 | 类型 | 目标 URL | 主动探活 RPC 配置 | 最终视口状态 (Desktop / Mobile) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | **Uniswap Swap App** | `web3-dapp` | `https://app.uniswap.org/swap` | `https://ethereum-rpc.publicnode.com` (`0x1`) | `ok` / `ok` |
| 2 | **Aave V3 Markets** | `web3-dapp` | `https://app.aave.com` | `https://ethereum-rpc.publicnode.com` (`0x1`) | `ok` / `ok` |
| 3 | **Balancer Pools** | `web3-dapp` | `https://balancer.fi/pools` | `https://ethereum-rpc.publicnode.com` (`0x1`) | `ok` / `ok` |
| 4 | **Vercel** | `saas` | `https://vercel.com` | N/A | `ok` / `ok` |
| 5 | **Linear** | `saas` | `https://linear.app` | N/A | `ok` / `ok` |
| 对照 | **Lido Staking** *(WAF 样本)* | `web3-dapp` | `https://stake.lido.fi` | `https://ethereum-rpc.publicnode.com` (`0x1`) | `blocked` / `blocked` (`cf-mitigated: challenge` → `INCONCLUSIVE`) |

---

## 2. 首轮实测发现的线上误报/边界问题与检测调优记录

首轮未调优基线在 5 个线上站点共上报 **25 条 P0/P1**，经截图与 DOM 祖先链逐条取证，定位出 **22 条误报** 及 **3 项运行时硬化点**，均已落地通用几何/协议规则并补充回归单测（`tests/day5-hardening.test.ts`）：

1. **祖先链可见性、交互态与 `0px` 裁剪容器穿透过滤（消除 Uniswap 19 条 `cta_occluded` 误报）**
   - **根因**：现代 React / Tailwind / Tamagui DApp 常将未展开的钱包侧边抽屉、悬浮下拉箭头、收起的 K 线时间切换栏（`1H/1D/1W/1M/1Y`）预挂载在 DOM 中，在外层祖先节点设置 `opacity: 0`、`pointer-events: none`、`inert`、`aria-hidden="true"` 或 `width: 0; overflow: hidden`，而按钮自身 `getComputedStyle(btn).opacity` 仍为 `1`。`elementFromPoint` 穿透透明层命中背景容器后被误判为按钮被遮挡。
   - **调优**：在 `src/detectors/layout.ts` 与 `src/detectors/web3.ts` 中沿祖先链（含 `ShadowRoot.host`）向上核算有效可见裁剪矩形与交互态；命中 `disabled`、`aria-disabled="true"`、`pointer-events: none`、祖先 `opacity <= 0.05`、`inert`、`aria-hidden="true"` 或经祖先 `overflow: hidden|clip|scroll|auto` 裁剪后可见宽高 `< 8px` 的节点统一归入 `skippedCtas`。
2. **首屏截图先于屏下 `scrollIntoView` + 装饰性产品演示插画过滤（消除 Linear 3 条 `cta_occluded` 误报）**
   - **根因**：① 先对屏下 `y = 6719` 按钮执行 `scrollIntoView` 再回滚截图会触发着陆页滚动渐隐观察器；② Linear 首页屏下产品功能演示插画（`.b-30Va_illustration`）采用左右分栏代码块覆盖模拟工单行的装饰性排版。
   - **调优**：拆分为两阶段采样——先在 `scrollY = 0` 完成首屏几何检测与原图/红框截图，再执行限额屏下采样；非显式 `criticalSelectors` 的启发式扫描自动跳过 `role="presentation" | "img"` 及 `illustration / mockup / demo-stage` 装饰容器；同时增加慢 WebFont 场景下的原生 CDP `Page.captureScreenshot` 兜底，确保 100% 保留首屏截图。
3. **死链阶段同源优先调度与 `2s × 2` 完整重试预算判定（消除跨源慢链接挤占导致的假 `TIMEOUT` 死链）**
   - **根因**：`tiktok.com` 等跨源外链耗时 `4s` 占满并发槽后，剩余不足 `2000ms` 预算启动的同源链接被阶段总预算中断时未完成 `2s × 2` 重试即被误归入 P1 `dead_link`。
   - **调优**：`src/detectors/links.ts` 优先探测同源链接；同源超时仅在完成两次完整 `sameOriginTimeoutMs` 探测仍超时才判 P1 `dead_link`，因 `4.5s` 阶段总预算截断的一律按规范归入 P2 `unverified_link`（`BUDGET_TRUNCATED`）。
4. **主文档 HTTP `404/410/5xx` 防假放行与 `tsx` `keepNames` / CSP 安全执行硬化**
   - **调优**：非 WAF 挑战页的主文档若直接返回 HTTP `404 / 410 / >=500`，立即标记视口 `status: 'error'` 并产出 P0 `navigation_or_blank_failure`（`BLOCK`）；封装 `src/utils/page-eval.ts`（`evaluateInPage`）在 Node 侧通过 `new Function` 注入局部 `__name` 桩函数，既兼容 `tsx` (`esbuild keepNames: true`) 又避免浏览器侧 `eval` 以兼容严格站点 CSP。

---

## 3. 调优后 5 个主流线上站点 P0 / P1 逐条人工复核表

| 站点 | 总耗时 | 裁决与健康分 | 捕获的 P0 / P1 条目 | 人工复核取证结果 | 是否误报 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Uniswap Swap App**<br>`https://app.uniswap.org/swap` | `10.9s`–`15.2s` | `🚫 BLOCK`<br>`61 / 100` | **`ISS-01` (P0 `web3_rpc_issue`)**：页面被动 `eth_blockNumber`（及加载周期 `eth_chainId` / `eth_call`）向 `https://rpc.uniswap.org/rpc/1` 请求连续返回 `HTTP 401`，同周期无成功 Fallback | **真实有效（True Positive）**：经浏览器网络面板核实，无会话鉴权态下 `rpc.uniswap.org/rpc/1` 确系返回 `HTTP 401`；双视口首屏 `0` 溢出、`0` 遮挡，双视口钱包弹窗 `[data-testid='navbar-connect-wallet']` 均正常唤起 `[role="dialog"]` | **否 (TP)** |
| **2. Aave V3 Markets**<br>`https://app.aave.com` | `10.8s`–`11.5s` | `⚠️ WARN`<br>`84 / 100` | **`ISS-01` (P1 `cta_occluded`)**：Mobile (`390×844`) 视口底部浮动隐私同意卡片（`"We value your privacy"`）100%（5/5 点）遮挡市场列表筛选栏 `"Display settings"` 按钮 | **真实有效（True Positive）**：人工核对 `mobile-annotated.jpg` 首屏红框截图，移动端底部浮动隐私卡片确系完整覆盖筛选控件区（Desktop `1440×900` 因右下角浮层未触及上方筛选栏而精确判 0 遮挡）；双视口钱包弹窗均正常唤起 | **否 (TP)** |
| **3. Balancer Pools**<br>`https://balancer.fi/pools` | `11.8s`–`14.7s` | `✅ PASS`<br>`97 / 100`<br>*(含 1 条 P2 建议)* | **无 P0 / P1（0 条）** | **人工核验一致（True Negative）**：双视口 `0` 溢出、`0` 遮挡；页面禁用态按钮 `"Opens end of May 2027"` 被正确记入 `skippedCtas`；8 条链接 `0` 死链；因 BIP-928 公告页无连接钱包按钮，跨视口钱包探活正确标记 `skipped` | **无** |
| **4. Vercel**<br>`https://vercel.com` | `6.7s` | `⚠️ WARN`<br>`84 / 100` | **`ISS-01` (P1 `dead_link`)**：确认死链 1 条（导航外链 `"Domains↗"` → `https://vercel.com/domains` 返回 `HTTP 404`） | **真实有效（True Positive）**：经独立 `HEAD` 与 `GET` 请求双重人工复核，`https://vercel.com/domains` 线上确实返回 `HTTP 404`；双视口首屏 `2.0s` 加载完好（`0` 溢出、`0` 遮挡） | **否 (TP)** |
| **5. Linear**<br>`https://linear.app` | `10.7s`–`11.0s` | `✅ PASS`<br>`97 / 100`<br>*(含 1 条 P2 建议)* | **无 P0 / P1（0 条）** | **人工核验一致（True Negative）**：双视口 `0` 溢出、`0` 遮挡，16 条已检同源链接 `0` 死链，预算外未检链接准确归入 P2 `unverified_link` | **无** |
| *(附)* **Lido Staking**<br>`https://stake.lido.fi` | `3.5s` | `🛡️ INCONCLUSIVE`<br>`Score: N/A` | **无 P0 / P1（视口标记 `status: blocked`）** | **WAF 合规拦截验证通过**：命中 `HTTP 403` + `cf-mitigated: challenge`，工具未尝试任何绕过，准确输出 `INCONCLUSIVE` 与黄色终端引导框，主动 RPC 探活独立完成 | **无** |

### 误报率核算结论
- **调优后 5 个主流线上站点 P0/P1 上报总数**：**`3` 条**（`1 P0` + `2 P1`）
- **人工确认真实问题数（True Positives）**：**`3` 条**
- **人工确认误报数（False Positives）**：**`0` 条**
- **最终 P0/P1 实测误报率**：**`0.0%`（严格满足 PRD 第 6.2 节 `≤ 10%` 验收标准）**

---

## 4. 30 秒双语演示视频交付与复现指令

基于双端口完全离线靶场（`:4173/dex-demo` + `:4174` 跨源 `403` / Mock RPC `429` / Mock LLM）生成的两支社媒可直接发布高清视频素材（落盘于未追踪目录 `reports/day5-demo-videos/`）：

| 渠道用途 | 语言参数 | 文件路径（本地生成） | 编码规格 | 分镜校验 |
| :--- | :--- | :--- | :--- | :--- |
| **X / Twitter** | `--lang en` | `reports/day5-demo-videos/preflight-demo-30s-en.mp4` | `1440×900` · `30fps` · `30.00s` (`900` 帧) · H.264 `yuv420p` | `0–5s` 16px+ 终端启动 → `5–14s` 分级抓虫定格 `27/100 BLOCK` → `14–24s` 首屏并排 `#EF4444` `3px` 红框与原图切换 → `24–30s` AI 修复卡与 Web3 主/被动面板收尾 |
| **掘金 / 中文社区** | `--lang zh` | `reports/day5-demo-videos/preflight-demo-30s-zh.mp4` | `1440×900` · `30fps` · `30.00s` (`900` 帧) · H.264 `yuv420p` | 同上（全中文终端诊断表、中文 Mock LLM 修复建议与中文首屏并排报告） |

### 本地双端口离线靶场一键体验 / 复现命令
```bash
# 终端 1：启动双端口离线靶场 (:4173 主站 + :4174 跨源 403 / Mock RPC / Mock LLM)
cd projects/dapp-guard
npm run demo

# 终端 2：运行中文或英文离线巡检并自动打开单文件对比报告
DEMO_RPC_URL="http://127.0.0.1:4174/v2/demoSecretKey123456" \
PREFLIGHT_AI_API_KEY="offline-demo" \
PREFLIGHT_AI_BASE_URL="http://127.0.0.1:4174/v1" \
PREFLIGHT_AI_MODEL="mock-gpt-4o-mini" \
npm run preflight -- check http://127.0.0.1:4173/dex-demo --rpc "$DEMO_RPC_URL" --lang zh --open
```
