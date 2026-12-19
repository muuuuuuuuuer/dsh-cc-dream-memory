# 实验条件、账本和复算

[返回报告](README.md) · [完整统计](results/summary.json) · [逐条交付与评分](results/cases.jsonl) · [本机原始记录](../runs/flash-lab/)

## 只复算，不发送请求

在插件仓库根目录，Node 24.14.1，依赖已安装。本机原始记录放在 Git 忽略的 `eval/runs/flash-lab/`。离线分析仅读取本次实验的数据并重新生成 `eval/flash-lab/results/`。只需使用提示词或编解码功能时，直接取 [portable.mjs](results/portable.mjs)，无需插件依赖或 API Key。

```powershell
node eval/flash-lab/analyze.mjs
node --test eval/flash-lab/*.test.mjs
node eval/flash-lab/stats.mjs held replay budget codebudget transfer
```

最后一条是原始阶段统计。跨会话更正由 analyze 单独处理，`stats.mjs persist` 会显示修正前的值。完整插件验收 `npm run verify` 的[本机日志](../runs/flash-lab/verify.log)记录 121 个测试文件、848 项通过、0 失败、0 跳过。实验另有五项离线预检和三项审计测试，后者依赖本机原始记录。

每个阶段的 frozen.json 在请求前保存任务摘要、顺序、源码摘要、参数和预算。attempts.ndjson 在每次请求发出前记录一次。模型的可见输出、实际工具参数和回执、用量、结束原因和有写入任务的终态由同名轨迹记录。未保存 API Key 或模型的私有推理文本。示例可查看 [lookup0-1-D](../runs/flash-lab/held/lookup0-1-D.json) 和 [persist3-3-A](../runs/flash-lab/persist/persist3-3-A.json)。中断的开发轨迹另以 interrupted 前缀保留。

[分析入口](analyze.mjs)重建任务并检查题目哈希、首轮输入及接力输入、系统策略、工具 schema 同组一致性、重复数、完整请求时间线、每步缓存和 Token 恒等式。原始 API 请求内容只由可见题面、策略、获准材料和本轮上下文构造，评分字段和隐藏测试没有传给模型。仅存储哈希不提供独立的第三方见证。开发中驱动和评分器有版本变化，复算保留差异说明。

## 样本与隔离

- 基于插件工作副本 0.37.1，HEAD 为 `0c91f02`，含原有未提交改动。原版策略取自 [opening.js](../../src/opening.js)，前缀与 HTTP 驱动取自 [model.mjs](../adversarial-037/model.mjs)。没有把 Codex 宿主的系统指令交给外部模型。
- 开发题优先使用 [037 旧回归](../adversarial-037/questions.json)中的 02、03、05、08 题两份档案、[真实维护工单](../real-tasks/cases.py)的限定子任务和历史提交。开发集包含 `bd9a60b`、`55a0351`、`4db835d`、`a121850`、`fd03c3f` 的约束。前三题考命令与归档复写，第四题选最小修复，第五题预算推演。没有完整复刻提交或执行任何安装命令。旧版安装题可能有其他可行锁定方式，开发评分只认目标命令。
- 独立主测使用 [新场景](problems.mjs)、[新项目档案](cases.mjs)和 [6 道正则修复](repair.mjs)。前三道修复取材于真实提交 `04734bb`、`3df673c`、`ac40664`，条件和测试经整理，其余为新编题。它们未送入提示词设计或修订环节。模型是否在训练时见过公开代码未知。旧回归补测另用 01、04、06、07、09、10 两版档案，属于公开的合成历史材料。
- 开发和主测均未读取真实用户会话做远程测试。宿主会话、项目事件和并发编辑者由 [sandbox](../adversarial-037/archive.mjs) 模拟。真实插件工具和存储每条轨迹独立临时创建，结束后清理。查档、并发和旧回归同时提供普通档案只读工具与插件工具，不能据此估计插件相对于无插件的净收益。跨会话补测仅用真实 memory_read、memory_update、memory_search，两次会话共用本条轨迹的隔离存储，接收方没有写工具。
- 其他题通过相同插件策略接入模型，不向模型提供无关工具。所有题按同一份结构化源数据生成两种表达。保留原始先后顺序和所有干扰信息。没有用模型裁判，也没有用评分键生成语言。Flash 的修订输入只有开发阶段的策略和结果摘要。研究者和评测设计者没有双盲，任务族数量有限。
- 2026-12-17 20:45:56 UTC 冻结 [选择结果](../runs/flash-lab/selection.json)，20:48:34 UTC 发出首条主测请求。所有正式组共用协议源码 SHA-256 `6e180651f93a1a96eddabb99e77eb8a88cd9a1a9ed4920cf012e42d1aeba212f`。既有真实缺陷的修复题在选型过程中编写，未接入选型；开发、留出和事后补测分表呈现。
- Chat Completions 的模型统一为 `deepseek-flash`，thinking 开启，reasoning_effort 为 high，未传 temperature、top_p 或 seed。每题各轮循环轮换出场次序，并发完成顺序会变化。主测每会话最多 6 次模型请求、24 次工具调用、单次输出 8,192、会话合计输出 12,288 Token。无工具题一次；交接为两个独立会话。并发上限按每个正式运行进程 24，开发 16。开发单次上限 6,144。加预算实验只针对无工具题，单次及总上限 32,768。无自动重试。缓存命中和实际执行时间无法逐组锁定。
- 逐项验收使用首尾 trim 后精确文本、可执行隐藏断言或插件实际状态。交接首段上限 360 个 Unicode 码点，实际递交截到上限，超长视为失败。事件行格式另记 wireValid。跨会话存储检查读取、实际写回、其他文件不变、来源和值配对、确认和接收方读取及答案。自然语言配对审计按本题固定编号和数值检验，不能用来证明任意文本语义等价。
- 主测和所有补测都没有回流选型。簇重采样以 48 个任务 ID 为单位、每簇保留三个重复和四个条件。统计由 [stats.mjs](stats.mjs) 和 [analyze.mjs](analyze.mjs) 生成。没有把 144 条当成 144 个独立任务。

## 成本明细

官方[模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)与[更新记录](https://api-docs.deepseek.com/zh-cn/updates/)将该别名指向 V4.1-Flash-1214。3,513 份用量回执都报告 `deepseek-flash` 和同一指纹 `73542ed2c8053d571c85d712aa4ac397`，无法独立锁定权重。请求开始时间从 2026-12-17 20:37:27 至 20:55:10 UTC，均处于北京时间 12 月 18 日凌晨的空闲时段。

**已知用量**为输入 11,035,673，包含缓存命中 8,827,837、未命中 2,207,836，输出 3,847,701，包含服务端报告的推理 Token 3,589,627。按人民币每百万 Token 的空闲价计算，`(8,827,837 × 0.02 + 2,207,836 × 1 + 3,847,701 × 4) / 1,000,000 = 17.77519674` 元。总费基于官方计价与实际 usage，非账单扣费证明。仅一条无用量的开发请求可能另收费。模型清单查询、离线单测、本机文件操作不计入生成请求。后续复跑需重新核对报价和节假日。

| 阶段 | 请求尝试 | 已知 Token | 推算元 |
|---|---:|---:|---:|
| 首次提案、截断修订和重做 | 3 | 16,675 | 0.05451 |
| 开发一 | 173 | 626,622 | 0.35382 |
| 开发二 | 272 | 958,470 | 0.83755 |
| 决选，含一次无用量中断 | 538 | 1,731,008 | 1.33574 |
| 定义长度校准 | 16 | 4,092 | 0.00401 |
| 留出主测 | 1,210 | 6,222,305 | 8.48017 |
| 旧回归 | 637 | 2,213,670 | 0.89602 |
| 数学与排程加预算 | 48 | 580,949 | 2.25688 |
| 新交接测试 | 190 | 1,098,940 | 2.06277 |
| 插件跨会话 | 403 | 1,231,416 | 0.72822 |
| 代码加预算 | 24 | 199,227 | 0.76550 |
| **合计** | **3,514** | **14,883,374** | **17.77520** |

**定义。** 用 [16 个配对控制请求](meter.mjs)比较无定义与三版定义在两种策略和两种权限下的服务器输入计数，v1、v2、v3 每次分别增加 76、73、68 Token，focus 相对原版增加 80。用校准差乘主测 C、D 的 299、302 次实际请求，定义约占 20,332 和 20,536 个输入 Token。缓存是按请求返回的，不能精确分割到某个字段。按全部命中与全部未命中两极，对应 v3 定义本身的主测合计费用约 0.00082 至 0.04087 元，已计在表内。

**编码与解码。** 源数据已经结构化，两边均由本地程序渲染。C/D 的编码累计实测 24.37/22.10 毫秒，解码回环 98.36/92.71 毫秒。A/B 的自然语言渲染累计 21.64/22.85 毫秒。这里只测编解码函数的墙钟时间，不含测例构造、深比较和网络。外部编码解码模型调用均为零。模型理解协议所用的推理 Token 已入输出，不能精确归因。不能把这套成本外推到需要先从散文抽取事实的系统。

**追加调用。** 主测 576 条轨迹共 1,210 次请求。每条首个请求以外的 634 次共用 2,385,695 Token，约 0.99451 元。其中交接接收方 71 次用 66,573 Token，约 0.16444 元。有一条发送方未交出消息。统计中已含重传上下文、工具回执、缓存读取、失败和截断，不能再次相加。

## 可选的独立复跑

默认离线使用上面两条复算命令即可。以下命令会真实计费。使用已设置的环境变量 DEEPSEEK_API_KEY，指定全新试验名。每阶段目录独占创建，不覆盖本次数据。固定候选实现用于复验，不会把新提案自动拼进正式策略。若重做研究设计，应另存协议与选型依据，重新留出新题。现有价格代码和定义校准断言仅适用于本次接口。

```powershell
$env:FLASH_TRIAL = 'replication-01'
node eval/flash-lab/design.mjs seed --live
node eval/flash-lab/run.mjs dev --live
node eval/flash-lab/feedback.mjs
node eval/flash-lab/design.mjs revise --live
# 本次 revise 截断后才运行了下一项
node eval/flash-lab/design.mjs revise2 --live
node eval/flash-lab/run.mjs tune --live
node eval/flash-lab/run.mjs select --live
node eval/flash-lab/lock.mjs --freeze
node eval/flash-lab/meter.mjs --live
foreach ($stage in 'held','replay','budget','transfer','persist','codebudget') {
    node eval/flash-lab/run.mjs $stage --live
    if ($LASTEXITCODE -ne 0) { throw "Stopped at $stage" }
}
node eval/flash-lab/analyze.mjs
Remove-Item Env:FLASH_TRIAL
```

独立复跑输出在 `eval/runs/<试验名>/` 下。线上模型、缓存、接口行为和运行时间会变化，不能保证复跑成绩相同。
