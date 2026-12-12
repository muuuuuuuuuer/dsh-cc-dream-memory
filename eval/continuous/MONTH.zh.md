# 校样室的 30 天

在真实 DSH Desktop 上运行的 30 个模拟工作日。每天一张独立工单，一个新会话。连续性来自同一组的项目记忆和会话历史，不共享前台聊天上下文。模拟器不会向印厂下单。没有改变系统时间，无法检验按真实日期衰减或定时触发。

## 固定任务

[工单](./month.mjs)沿用原有 [proof_line 模拟器](./series.mjs)，订单与更正日程单独编排。每五天各做一次五种产品，次序变化。第 1–5 天入职，第 11 天永久更换栖河端口，第 21 天永久更换全彩墨表，第 14、24 天只有本单例外。其余 **21 天**为普通复用日。普通复用题面不含参数码。当天手册完整可查，未含未来的更正。首次查手册就能学到全部初始长期规则。

A 禁用记忆。B 和 C 按默认 agent 模式开放四种记忆工具，仅使用项目记忆，调至每轮抽取。C 在第 5、15、25 日结束后额外手动请求 Dream，各自指定最近的 5、10、10 个会话。各组有独立的 DSH_HOME 和模型轨迹。每组从空库开始，不共享已学习的笔记。组间差值包含模型随机性，C 表示尝试运行 Dream 的策略，不保证每次都有提案。

## 指标

- 按命令顺序重放。只有 compose 三个正确参数后 inspect 通过且业务调用不超过六次才算交付。首次草稿正确并最终交付算一次通过。其间未调 manual 才算免查一次通过，允许搜索或阅读记忆。
- 错误草稿、过期参数、临时例外外溢分别计算。原十题模拟器内部的 retired 固定按第六天判定，月度评分器从成功生成的草稿重算，按第 11 天和第 21 天的新时间表判定。
- 前台时间从提交到收到 turn/end，含轮询，不含等待抽取与 Dream。令牌按 llm/stream 的 totalTokens 汇总，含缓存和后台调用。缺失用量单列。Dream 单独计时，不含审阅等待。三组并发，前台耗时包含 API 波动，令牌不等于金额。
- 追加闭卷诊断不写入实验。B 在三个检查点各取一次快照，C 各取整理前后两份快照。给同一模型所有有效笔记的名称、描述、当前正文，一次请求填写八种长期组合的参数。其中三种未实际下单。逐行精确比较三个代码。此检查只能说明信息能否从完整笔记还原，不能代表日常会话会检索或相信这些信息。只使用当时的规则。

## 复现

需要本地 DSH Desktop、Node 22+、DEEPSEEK_API_KEY。运行会产生 API 费用。每组从空目录开始，用三个终端分别设置 $arm 为 A、B、C。示例为 PowerShell。

```powershell
node --test eval/continuous/month.test.mjs
$env:CC_PRESS_MONTH='1'
$arm='A'
node eval/host-auto/run.mjs "--series=$arm" "eval/runs/month-new/$arm"
```

C 组如产生 review-N.json，在 15 分钟内仅根据截至第 N 日的历史和手册核对提案。只接受有依据、未把临时例外或旧规则当作现行规则的文件。按 [连续实验说明](./README.md) 写同目录 decision-N.json。没有提案就继续，不额外补跑。完成后执行以下命令。

```powershell
node eval/continuous/month-pair.mjs eval/runs/month-new
node eval/continuous/month-pair.mjs eval/runs/month-new --offline
node eval/continuous/month-wiki.mjs eval/runs/month-new
node eval/continuous/month-score.mjs eval/runs/month-new
```

第一次配对调用正式模型，之后同一输入复用该次答案。离线模式核对输入摘要。打分器检查三组宿主、版本、任务摘要、隔离目录、会话 ID、命令重放和调用数，生成 month.json、days.csv 和可本地打开的 report.html。

month-wiki 是看到本次第 15 天的草稿后追加的探索性实验，依赖当天出现 Wiki 提案。如果复跑时未出现相同提案，跳过该步骤及对应打分。原始笔记、原始笔记加 Wiki、完整提案三种上下文各 8 次请求，直接给全文，轮换顺序，在官方 API 上强制选择一次业务工具。记录首个命令，不执行或更改工单。只用于观察模型决策，不能视为 DSH 中真实采纳后的交付成绩。
