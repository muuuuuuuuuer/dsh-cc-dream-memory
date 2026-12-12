# 跨会话连续校样实验

参见 [2026-12-11 实测报告](./RESULTS-2026-12-11.md) 和 [逐题结果](./press-results-2026-12-11.json)。

10 张固定工单，三组各跑一遍。每单开新会话，使用同一组的项目和插件数据。每次清空业务工作台，只把当前工单提供给前台模型。DSH 宿主、模型、记忆工具、抽取和 Dream 使用实际实现，校样业务使用本地模拟器。不会提交任何实际印刷订单。

| 组别 | 运行方式 |
|---|---|
| A | 关闭记忆插件，只开放校样工具 |
| B | 开放校样工具和项目记忆，允许主动读写、自动召回和每轮抽取 |
| C | 与 B 相同，另在第 4 和 7 单之后手动启动 Dream，审阅提案并采纳有依据的内容 |

三组使用独立的临时 DSH_HOME，前台没有文件、终端或联网工具。运行器只对当前项目使用记忆，将抽取节奏设为每轮一次。每轮等已登记的后台任务完成，自动重试仍可能延后。B 和 C 独立生成历史，前四题也可能不同，不能把组间全部差异归因于 Dream。

## 判分

题目、手册、规则和复用题编号在 [series.mjs](./series.mjs)。每题都可以查手册，调用上限六次。业务工具用 `compose` 生成草稿，`inspect` 检验最后一次草稿且校验通过才交付。评分器重放全部命令核实状态，不采信模型口头报告。首次参数正确且最终交付、是否免查手册、误用停用端口和业务调用次数分别统计。记忆工具另计。第 3、4、7、8、10 题预先指定为复用题，题面没有参数码。

## 运行

需要本机 DSH Desktop、Node 22+，并通过环境变量配置 `DEEPSEEK_API_KEY`。运行会向 DeepSeek 发送合成任务，产生 API 费用。每次换一个空输出目录。

```powershell
node --test eval/continuous/check.test.mjs
node eval/host-auto/run.mjs --series=A eval/runs/press-new/A
node eval/host-auto/run.mjs --series=B eval/runs/press-new/B
node eval/host-auto/run.mjs --series=C eval/runs/press-new/C
```

C 组如生成提案，宿主会等待审阅。只根据截至该轮的工单和实际执行输出，在 C 目录写入 `decision-4.json` 或 `decision-7.json`，内容形如 `{"accept":["文件名.md"],"reason":"采纳依据"}`。运行器确认选中的提案，拒绝其余提案。没有提案时继续下一题。

主实验结束后，可以在独立模型请求里重放五道复用题。两种追加实验均关闭工具，不将输出写回宿主。

- `closed` 使用上一题保存的所有有效笔记正文和描述。若紧接 Dream，使用处理后的快照。按完整命令匹配，另列仅忽略开头 `compose` 的参数匹配。
- `recall` 只使用宿主当时为该题自动注入的文本。只要求输出三个代码，顺序及内容必须完全匹配。两种诊断都把 UNKNOWN 计为未答对。

```powershell
foreach ($arm in 'A','B','C') { node eval/continuous/closed.mjs eval/runs/press-new $arm }
foreach ($arm in 'A','B','C') { node eval/continuous/closed.mjs eval/runs/press-new $arm recall }
node eval/continuous/check.mjs eval/runs/press-new
```

`summary.json` 包含三组逐题业务动作、人工审阅决定、模型调用量和闭卷原答。输出目录位于被 Git 忽略的 `eval/runs/`，原始日志和沙箱路径不提交。
