# dsh-convo-tally

**DSH 侧栏会话记账。** 两行数字，回答一个问题：*这个对话花了多少钱？*

[![CI](https://github.com/Fireawa/dsh-convo-tally/actions/workflows/ci.yml/badge.svg)](https://github.com/Fireawa/dsh-convo-tally/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Fireawa/dsh-convo-tally)](https://github.com/Fireawa/dsh-convo-tally/releases)

![侧栏效果：重置 / 币种切换 / 账单三个按钮，本对话今日与累计金额，峰谷角标](https://raw.githubusercontent.com/Fireawa/dsh-convo-tally/main/docs/screenshot.png)

展开「账单」可以看到最近 7 天每天的花费与合计：

![账单面板：最近 7 天每天的花费、当天调用次数与合计](https://raw.githubusercontent.com/Fireawa/dsh-convo-tally/main/docs/screenshot-bill.png)

[English](README.en.md) · [更新日志](CHANGELOG.md) · [许可](#许可)

---

## 功能

- **本对话今日花费 / 累计花费** —— 只算当前这个对话，不是全局账。
- **团队合计** —— 对话里有子智能体时，额外显示「主对话 + 全部智能体」的今日与累计；账单里有成员明细（各成员自己的累计，名字取自 `subagentCatalog`）。
- **峰谷角标** —— 现在按高峰价还是谷价计费，还有多久切换。
- **人民币 / 美元切换** —— 两种货币各用官方自己那张价目表，**不做汇率折算**。
- **一键重置累计** —— 只清「累计」的显示，「今日」保持真实值；只影响这个对话。
- **「账单」按钮** —— 展开看这个对话最近 7 天每天的实际花费与合计，随币种切换。
- **金额统一两位小数**。
- 不联网、不发遥测、不读凭据。

## 安装

要求：**Node.js 20+**（见 `package.json` 的 `engines`），且已装好 DSH。

目前**只支持从 GitHub 安装**（npm 包尚未发布）。

安装最新版：

```bash
dsh plugin --profile web add github:Fireawa/dsh-convo-tally
```

锁定到某个版本（推荐，避免以后主分支变动影响你）：

```bash
dsh plugin --profile web add github:Fireawa/dsh-convo-tally#v0.4.0
```

离线安装：从 [Releases](https://github.com/Fireawa/dsh-convo-tally/releases) 下载 `dsh-convo-tally-0.4.0.tgz`，把下面路径换成实际文件位置：

```bash
dsh plugin --profile web add ./dsh-convo-tally-0.4.0.tgz
```

**升级**：把上面的版本号换成新版即可。**不需要清缓存**，历史金额也不会重算——旧数据会被自动兼容读取。

本地开发（改完立即生效）：

```bash
git clone https://github.com/Fireawa/dsh-convo-tally.git
cd dsh-convo-tally
npm install
dsh plugin --profile web add link:$PWD
```

装完**硬刷新页面**（Ctrl/Cmd+F5）。宿主侧若有改动则需重启 `dsh web`。

卸载：

```bash
dsh plugin --profile web remove dsh-convo-tally
```

## 计价规则

两处时间口径先说明白：

- **「今日」按北京时间 0 点（UTC+8）切换**，不是你的本地时区。
- **结算粒度是「每次模型调用」**：一次调用结算一次，做不到逐 token 实时跳动。

### 单价（每百万 tokens，￥ / $）

| 模型 | 档位 | 缓存命中 | 缓存未命中 | 输出 |
| --- | --- | --- | --- | --- |
| deepseek-flash | 空闲 | 0.02 / 0.003 | 1 / 0.15 | 4 / 0.6 |
| deepseek-flash | 高峰 | 0.04 / 0.006 | 2 / 0.3 | 8 / 1.2 |
| deepseek-v4-pro | 空闲 | 0.15 / 0.022 | 4.5 / 0.66 | 13.5 / 1.98 |
| deepseek-v4-pro | 高峰 | 0.3 / 0.044 | 9 / 1.32 | 27 / 3.96 |

价格取自官方中文页与英文页（2026-10 核对）。历史档位（2026-09-10 12:00 北京时间之前的 Flash、2026-08-16 16:00 UTC 之前的平价）也内置，用于给旧会话计价。

### 公式

```
花费 = (未命中输入 × 未命中价
      + 缓存命中   × 命中价
      + 缓存写入   × 命中价
      + 输出       × 输出价) / 1_000_000
```

- 宿主的 `inputTokens` 是**已扣除缓存命中**的部分，和 `cacheReadTokens` 互斥——两个桶不能相加再套一个价。
- `reasoning` token 官方单独上报且**不计费**，不进入公式。
- 官方表未单列「缓存写入」，按命中价计；实测该桶恒为 0。

### 峰谷

- 高峰：**北京时间周一至周五 9:00–12:00、14:00–18:00**。
- 其余时段、**周末**与**中国法定节假日**全天为空闲；空闲价 = 高峰价的一半。
- **按每次调用的「发起时刻」定档**，不是按现在，也不是按流结束时刻。

### 口径说明

- 金额是「tokens × 官方价目表」的**估算**，不是账单凭证；实际扣费以 DeepSeek 官方账单为准。
- **网页搜索已按次计入**：官方自 2026-11-01 00:00（北京）起对 Search 每 1000 次成功请求收 ¥5 / $0.75，本插件按「每次成功的 web_search 调用」计 1 次，费用记在**调用发起那天**，并已包含在「今日 / 累计 / 账单」里（账单底部单独标出其中网页部分）。
- **web_fetch 未计入**：本机 HTTP 抓取实现不走官方 Fetch API，官方不收费，计进来会虚高。
- **一次 web_search 带多个查询时按查询数计费**：工具会为每个不同查询各发一次请求（相同查询去重），所以 N 个不同查询 = N 次搜索。参数缺失或非法时保守按 1 次。
- **每个智能体单独记账** —— 每个智能体是一个独立会话，各有自己的「本对话」数字；侧栏的「团队合计」把主对话和它的全部 origin: subagent 后代加起来。side（旁支）/ rewind（回滚）/ 普通 fork 不计入团队。无 `sessionId` 的后台调用（标题生成、历史压缩等）不计入。

## 设计要点

### 为什么用「不可见探针」

`sidebar.footer.action` 是 **root 作用域**插槽，框架只传 `{ wide }`——侧栏自己拿不到当前会话，也就拿不到 `useProjection`。

所以本插件在**会话作用域**的 `conversation.composer.dock` 放一个不渲染任何内容的探针，它拿得到框架按当前会话绑定的投影值，写进同一 bundle 的模块级变量，侧栏读它。切换对话时探针重渲染，侧栏随即跟上。

**不能用"最近活动会话"这种启发式**：那样能显示出数字，但切到别的对话时不会变——那是本项目修过的 bug。

### 为什么两张价目表

官方中文页与英文页的单价**不是**按统一汇率对齐的：flash 的内嵌比值是 6.667，pro 是 6.818。用一张表乘汇率，换成另一种货币必然有一边偏。所以两种货币各算各的，切换只是换显示。

### 折叠语义

数字算错通常不是公式错，而是事件折叠错。这里照搬宿主官方 `tokenUsage` 投影的语义：

| 规则 | 为什么 |
| --- | --- |
| 同 turn/step 的新结算**替换**旧值 | 流式多次回报用量，累加会翻倍 |
| 同 turn/step 且分桶相同**短路** | 重放日志必须幂等 |
| 只有 `llm/retry-started` 才开新槽位 | 重试是真实的第二次请求 |
| 跳过 fork 继承前缀 | 父会话已付过，不能重复计 |
| 模型取自 `request/header` | `assistant/message` 只带 usage，不带模型 |

## 自测

```bash
npm test        # 五套离线测试：计价折叠 / 客户端渲染 / 时刻表一致性 / 折叠属性 / 团队聚合属性
npm run check   # 语法检查 + npm test
```

离线测试不需要 DSH。CI 在 Node 20 / 22 上跑同一套。

## 目录

```
lib/index.js       宿主侧：注册 convoCost 会话投影（折叠 + 双币计价）
lib/pricing.js     官方价目表、峰谷判定、花费计算（纯函数）
lib/client.js      浏览器侧：探针 + 侧栏渲染 + 两个按钮
test/              selftest / client-selftest / consistency / property / team-property
```

## 许可

[MIT](LICENSE)
