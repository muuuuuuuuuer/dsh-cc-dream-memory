# 第二阶段实验账本、执行入口与复算

[实验报告](README.md) · [本机原始轨迹](../runs/flash-lab2/) · [按组统计](results/summary.json) · [逐条判断](results/records.jsonl)

## 成本

2026-12-17 21:18:47 至 21:37:39 UTC 间发出 3,443 次模型请求，其中 3,439 次有用量回执。服务端均返回 `deepseek-flash` 和指纹 `73542ed2c8053d571c85d712aa4ac397`。官方[计价说明](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)将其指向 V4.1-Flash-1214。模型权重无法独立核验。[接口参数说明](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)规定 max_tokens 最大为 393216，省略则有较小的默认值。

本次使用北京时间凌晨的空闲时段费率。输入 6,974,041 Token，含缓存命中 5,541,830 和未命中 1,432,211。输出 3,228,648，包括推理 2,638,611。总计 **10,202,689 Token**。计算式为 `(5541830 × 0.02 + 1432211 × 1 + 3228648 × 4) / 1000000 = 14.4576396` 元。传输中断请求没有返回 usage，费用未知。未读取实际账户扣款。口径包含所有重试、设计、错误、工具回传、原提示和额外会话，未包含第一阶段已发生的费用、本地硬件或 Codex 编排成本。

| 阶段 | 轨迹 | 请求 | 已知 Token | 推算元 |
|---|---:|---:|---:|---:|
| seed 三档提案 | 3 | 3 | 7,175 | 0.02581 |
| dev 首轮 | 35 | 51 | 221,263 | 0.54515 |
| challenge 加难度 | 14 | 25 | 114,769 | 0.21561 |
| revise Flash 复盘 | 1 | 1 | 13,430 | 0.05028 |
| routeDev 执行策略 | 56 | 57 | 184,360 | 0.60893 |
| tables 表格和排程 | 288 | 412 | 1,730,409 | 3.50665 |
| repairs 实际历史函数 | 96 | 122 | 1,125,262 | 3.17525 |
| recovery 断线重跑 | 4 | 4 | 50,708 | 0.18874 |
| memdev 模拟目录缺失 | 8 | 225 | 359,755 | 0.29175 |
| memfix 目录修复 | 8 | 277 | 681,581 | 0.49524 |
| memory 跨会话 | 60 | 2,037 | 5,002,812 | 3.79327 |
| external 迁移 | 80 | 109 | 515,872 | 1.04650 |
| invariance 新切片复核 | 96 | 98 | 114,752 | 0.29254 |
| rescue 已有程序诊断 | 22 | 22 | 80,541 | 0.22193 |
| 合计 | 771 | 3,443 | 10,202,689 | 14.45764 |

合计包含设计和修订等非测验调用。不同任务与阶段不可混为总成功率。2,527 次工具调用指模型显式发出的函数调用。程序直接交付时的宿主执行另计。实际执行用了 16 路以内的阶段内并发，多个阶段可同时进行。耗时为会话请求链的实测墙钟和，包含网络、工具等待，不代表单独部署延迟。成本与时延应分开看。

## 选择依据和证据边界

1. [模型提案](design.mjs)以第一阶段 B 为系统策略。dev 的 7 种配置各 5 题全过，人工提高任务难度后，每组加入真实记录对账与调度。recDev 中 F 的计算工具产出了正确明细，最终输出漏掉括号；P 抄错数字，L 未交付完整数组。Flash 复盘建议保留 high，谨慎启用 max。复盘请求遗漏了 P 的标签解释，模型指出了这一点；统计全部按运行配置和程序计算，未把模型口述成绩作为证据。
2. [第二轮开发](router.mjs)比较全量输入 X、只见两条样例 Y、可因公开失败升级的 R/H，每组 14 条。通过数分别 13、12、14、14。R 没有触发升级，不能将 R 和 Y 的差异归因于重试。正式阶段固定策略和工具，在首次请求前记录每项输入与代码摘要。每轮将各组顺序循环轮换，避免固定的一组总在最后。没有按隐藏分数挑选重试。
3. [实际数据](ledger.mjs)仅向模型提供第一阶段记录的必要数值列、Git 文件统计或前两条类型样例，未把任务答案和隐藏用例加入模型上下文。旧实验是否通过是新对账任务的原始输入。负载均衡的权重来自真实用量，资源分配规则为实验设计。[历史函数](historical.mjs)用 Git 直接读取固定提交，模型生成的程序只在独立 QuickJS 实例中执行。公开样例与隐藏检查分开；未接受模型修改仓库、测试或宿主的命令。
4. [记忆](memory.mjs)针对每条链创建独立临时内存根目录及工作目录。每个会话启动新的插件运行时，传入真实的目录和工具，模拟宿主只保留会话头。读取权限、来源检查、版本判断与写入由插件代码执行。ID 追加工具只能提交本批原文。签收冲突由测试环境注入。未启用真实用户学习或 Dream。
5. [引用图和耗时](external.mjs)使用新问题，之后对原始输出做[事后复查](rescue.mjs)。复查条件只看程序面对倒序输入是否给出不同结果，不检查标准答案。补测 [invariance](invariance.mjs)提供新的逐请求切片，每组 8 份输入各 3 轮，分位数参考答案依据秩计数生成。曝光的错误模式有选择偏差，复查结果没有替代原始成绩。
6. 对照差异按同题同轮配对，按任务 ID 聚类、自助重采样 10,000 次取 2.5% 与 97.5% 位置。题型重复、任务数量少、单仓库、同指纹、多次比较，区间仅供探索。表格题有的共享底层记录。迁移和复核更换了任务口径，未证明跨项目可推广。非盲研究，没有第三方预注册。
7. 原始目录每阶段都有 manifest.json、分档 attempts.ndjson、按回合保存的可见请求与结果、按任务终态及 totals.json。分档账本在请求前记入，阶段总索引在会话完成时记入。计费使用 usage 原值。[分析脚本](analyze.mjs)检查模型、计费恒等式、阶段哈希、时戳、配对和隐藏断言。上限放开后仍有四次 ECONNRESET，保留原分并对所有传输失败独立重试。代码在各阶段间演进，当前驱动不逐字复现已修复的模拟宿主缺陷。

## 本机离线运行

从插件仓库根目录运行，Node 24.14.1。完整复算需要本机原始目录、第一阶段已存数据和匹配的 Git 历史。QuickJS 依赖只安装于 eval/flash-lab2，根项目依赖未改变。缺依赖时先运行 `npm ci --prefix eval/flash-lab2 --ignore-scripts --no-audit --no-fund`。

```powershell
node eval/flash-lab2/analyze.mjs
node --test eval/flash-lab2/test.mjs
npm run verify
```

这三条不请求模型。仓库验收日志见 [verify.log](../runs/flash-lab2/verify.log)。只用计算模块时，将 calculator.mjs、wasm.mjs、package.json、package-lock.json 放在同目录安装依赖。调用者传入 chat 函数，把 [B 只读版本](results/B-read.txt) 作为系统消息，将 q 作为用户消息，原样使用 opts 指定的模型、档位和输出设置。chat 返回 `{answer,usage}`。示例中读到的前两行将发往模型，接入实际数据应先核准其可发送范围。

```js
import { calculate } from './calculator.mjs'
const result = await calculate({
  goal: '输出一个数组，依次包含记录总数、最大 ms 和所有 ms 的和。',
  rows: [{ms: 50},{ms: 80},{ms: 15}],
  shape: x => Array.isArray(x) && x.length === 3 && x.every(Number.isSafeInteger),
  orderIndependent: true,
  effort: 'high',
  chat
})
```

示例正确结果为 `[3,80,145]`，不计入测验。默认仅执行一次。只有公开契约不满足、执行错误或启用的倒序检查失败，才升级一次。二次失败返回 ok=false，未自动采信。正式测试按真实返回值与隐藏答案判定；打包模块额外拒绝未通过契约的输出。结构检查无法证明数值正确，实际生产中仍需独立验算。QuickJS 限制内存、栈与单次执行时间。模块只面向本次规模的本地 JSON 数据，不向被测代码提供系统或网络句柄。

## 新的计费运行

以下是可选的复现实验顺序。设定新的 `FLASH2_RUN`，脚本将在 eval/runs 下创建独占阶段目录，已存在则拒绝覆盖。真实请求还需环境变量 DEEPSEEK_API_KEY。阶段名称、策略和 task hash 会先写入独立记录。更换时段应重新核实费率。当前分析脚本对非空闲时段主动报错。

```powershell
$env:FLASH2_RUN = 'flash2-replication-01'
node eval/flash-lab2/design.mjs seed --live
node eval/flash-lab2/execute.mjs dev --live
node eval/flash-lab2/execute.mjs challenge --live
node eval/flash-lab2/design.mjs revise --live
node eval/flash-lab2/router.mjs --live
node eval/flash-lab2/confirm.mjs tables --live
node eval/flash-lab2/confirm.mjs repairs --live
node eval/flash-lab2/remember.mjs memdev --live
node eval/flash-lab2/remember.mjs memfix --live
node eval/flash-lab2/remember.mjs memory --live
node eval/flash-lab2/holdout.mjs --live
node eval/flash-lab2/invariance.mjs --live
```

[retry.mjs](retry.mjs) 仅在 repairs 有传输失败时调用，[rescue.mjs](rescue.mjs) 仅在检查有标记时调用，两者均需 --live。分析脚本的完整阶段列表针对本次归档，重跑如没有这些事件应分阶段查看新输出。独立重复任务可复验工作流，远程模型与缓存结果不会逐条完全一致。
