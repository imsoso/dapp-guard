# DApp Guard

**面向 Web3 DApp 和 SaaS 网站的上线前、部署后巡检命令行工具。** 一次检查响应式布局、死链、运行时错误和只读 Web3 连接，生成本地报告。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) ![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-brightgreen)

[English](README.md) | 简体中文

![离线演示](docs/assets/demo.gif)

## 能做什么

- 比较桌面与移动端视口，发现横向溢出、按钮遮挡、裂图和疑似白屏。
- 捕获控制台与页面错误、失败的网络请求，并区分死链和未验证链接。
- 被动观察 HTTP JSON-RPC，主动检查配置的端点和钱包弹窗；不签名、不发送交易。
- 生成离线 HTML、Markdown、JSON 报告；可选 AI 诊断使用白名单数据。
- 单目标采集预算 19 秒，AI 和输出预算 6 秒；超时保留部分结果。

## 截图

离线演示页包含人为设置的故障，红框标出检测到的元素。

| 桌面端 | 移动端 |
| --- | --- |
| ![桌面端截图](docs/assets/desktop-annotated.jpg) | ![移动端截图](docs/assets/mobile-annotated.jpg) |

## 快速开始

需要 Node.js 22 及以上版本，以及 Google Chrome 或 Playwright Chromium。通过 npm 安装：

```bash
npm install -g dapp-guard
preflight setup
preflight check https://example.com --no-ai --lang zh
```

开发或体验离线演示时可从源码运行：

```bash
git clone https://github.com/imsoso/dapp-guard.git
cd dapp-guard
npm install
npm run preflight -- setup  # 按需安装 Chromium
npm run preflight -- check https://example.com --no-ai --lang zh
```

报告保存在本地。运行 `npm run preflight -- check --help` 查看参数。离线体验可在另一个终端运行 `npm run demo`，再检查 `http://127.0.0.1:4173/dex-demo`。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run preflight -- setup` | 安装 Playwright Chromium。 |
| `npm run preflight -- check <url> --no-ai` | 不使用 AI，检查单个网址。 |
| `npm run preflight -- check <url> --web3 --rpc <url>` | 启用 Web3 检查及 RPC 探测；私有地址通过环境变量传入。 |
| `npm run preflight -- init` | 创建目标配置。 |
| `npm run preflight -- run -c targets.json --strict` | 批量巡检；BLOCK 或 INCONCLUSIVE 时返回非零退出码。 |

`--lang zh` 输出中文，`--format html,md,json` 选择报告格式，`--open` 打开报告。配置示例见 [targets.example.json](targets.example.json)。

## 工作原理

```mermaid
flowchart LR
  A[网址或目标配置] --> B[隔离的桌面与移动浏览器]
  B --> C[布局、运行时与链接检测]
  B --> D[只读 Web3 探测]
  C --> E[脱敏与确定性评分]
  D --> E
  E --> F[HTML、Markdown、JSON 报告]
  E --> G[可选 AI 诊断]
```

浏览器采集由 Playwright 完成，评分器确定巡检结论，AI 仅提供可选解释与建议。功能边界和历史记录见 [技术规格](docs/prd-tech-spec.md) 与 [真实站点复核](docs/day5-live-audit.md)。

## 安全与边界

主动 RPC 仅调用 `eth_chainId` 和 `eth_blockNumber`。遇到 WAF 挑战直接报告阻断，不尝试绕过；鉴权凭据仅发送至同源。链接从运行机器发起请求，可以访问本地或内网地址；封装成托管服务前需增加网络限制。WebSocket 的 JSON-RPC 帧级分析不在 MVP 范围内。

文本在写入报告和发送 AI 前会脱敏；`--ai-vision` 会将截图发送到配置的模型服务，截图没有逐像素打码。涉及保密页面时，请在接受该披露风险后再启用。

## 开发

```bash
npm install
npm run typecheck
npm test
npm run build
```

项目结构见 [贡献指南](CONTRIBUTING.md)。退出码 `0` 表示命令完成，`1` 表示配置或执行错误，`2` 表示启用 `--strict` 时结果为 BLOCK 或 INCONCLUSIVE。

## 许可证

[MIT](LICENSE)
