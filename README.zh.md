# Dream Memory · 让 DeepSeek Harness 记住项目经验

[English](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.md) · [看一段故障修复演示](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [试用示例项目](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.zh.md) · [查看 30 份原始回答](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json)

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![MIT](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

**「这个问题上周修过。哪一步真正起了作用？当时怎么验收的？」**

换个会话，直接问。模型可以翻到上次的修复记录，核对当时的工具输出，再判断这次能不能沿用。

`dsh-cc-dream-memory` 把项目决定和修复经验保存在本地 Markdown 里。你可以直接改笔记，也可以让 Dream 把散落在几段会话里的证据整理成一篇 Wiki，审阅后再采纳。

## 0.39.0 重要更新

**用项目里的另一种叫法，也能找到原来的操作记录。** 例如一篇笔记写了“折光台（Prism Bench）”，另一篇只写了“Prism Bench 校准使用蓝片”。新会话问“折光台怎么校准”，插件就能找到第二篇，并保留回查术语来源的线索。

- **本地检索更精确。** 中英文名和英文缩写从当前有权查看的笔记中解析，歧义对照自动跳过。同主题结果优先匹配限定条件，区分生产与预生产、相似编号。普通英文单词拼错一处时，只有唯一近似拼法才给文件指针。默认无需向量库或额外模型请求。
- **长笔记更容易核对。** 摘录尽量保留小标题和例外条件。可选复核按命中位置读取原文，拒绝跨字段拼接的引文。大目录分散选取不同主题和时期的摘要。复核默认关闭，开启前请查看下方的数据范围和费用提示。
- **跨会话追查更可靠。** 可以从货单号追到柜号，再查对应地点。已读版本、重复查询和历史覆盖不全都有提示。长工具回执在宿主索引截断后还能补查原始记录。
- **DSH 0.4 支持。** 可为证据复核和 Dream 分别选择模型及推理等级。侧栏显示会话隐私和待审状态。多目录工作区可显式共享指定笔记，项目历史仍各自隔离。普通分叉会继承来源限制。

[查看检索实测与局限](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/reports/2026-12-28-vectorless-search.zh.md) · [配置与升级说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/INTERFACES.md) · [完整变更记录](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md)

## 安装

**DSH 桌面版**　打开「插件 → 添加插件」，输入 `dsh-cc-dream-memory`。

**DSH Web**　在终端运行下面的命令。

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

启用插件，重启 DSH，打开新会话。需要 DSH 0.2.2-rc.1 或更高版本。Web 命令行需要 Node.js 22 或更高版本。

DSH 0.3 可在「插件 → Dream 长期记忆」调整全局设置。也可以在会话中打开「记忆 → 设置」。

<details>
<summary>使用 npx、固定安装 0.39.0 或升级前备份</summary>

如果终端找不到 `dsh`，可以用 npx 安装。

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

上面的命令从 [npm](https://www.npmjs.com/package/dsh-cc-dream-memory) 安装最新发布版本。升级前备份记忆目录，共享工作区笔记请单独备份。安装并重启后用 `/memory status` 核对版本。

如需固定安装此版本，运行 `dsh plugin --profile web add dsh-cc-dream-memory@0.39.0`，或在桌面版粘贴对应的发布包地址。

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.39.0/dsh-cc-dream-memory-0.39.0.tgz
```

</details>

**谁来记住修复办法？** 主模型可以显式调用 `memory_save` 和 `memory_update`。插件不会在回合结束后调用模型。用 `/memory dream run` 手动合并笔记、整理过期内容和 Wiki。

## 换个会话试一次

**第一步，在一个临时项目里记下一条决定。** 把这行粘贴到 DSH 对话框。

```text
/remember --type=project Cedar CI 的工作进程关闭前必须等待 queue.drain() 完成。用 node --test ci-queue.test.mjs 验收。
```

**第二步，在同一个项目里新建会话。** 这次不告诉它答案。

```text
Cedar CI 的工作进程关闭前要做什么？给我准确的验收命令和你参考的笔记名。先别执行。
```

看看回答里有没有 `queue.drain()` 和 `node --test ci-queue.test.mjs`，再到记忆面板核对笔记原文。如果模型漏读了，可以让它用 `Cedar CI` 搜项目记忆。

**第三步，试一次更正。** 在面板里改掉验收命令，再开一个会话问同样的问题。想试试新旧记录互相冲突的情况，可以[下载 Cedar 示例项目](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true)，按[中文演示步骤](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.zh.md)操作。

## 新会话怎么接上旧任务

| 模块 | 记下来什么 | 你能核对什么 |
|---|---|---|
| **Memory** | 事实、决定、更正和验收过的修法 | 谁说的、适用于哪里、现在还算不算数 |
| **Wiki** | 能复用的经验，连同条件和例外 | 这次该走哪一步，怎样判断成功 |
| **Dream** | 跨会话整理出的修改建议 | 采纳前看差异、来源和仍待确认的问题 |

**同一个东西有两个叫法时，把对照写在笔记行首。** 比如一篇笔记写 `折光台（Prism Bench）`，另一篇写 `Prism Bench 校准使用蓝片`。新会话用“折光台怎么校准”就能搜到第二篇。也支持 `Lunar Transit Window (LTW)` 这样的英文缩写。只使用当前检索范围内没有歧义的对照，不需要向量库或额外模型。只有标题线索时，先打开笔记核对细节。

记忆策略放在宿主的系统提示段；短目录、置顶事实、项目规则和历史作为独立的 `memory-context` 运行时上下文，晚到的记忆块不会看起来像覆盖当前用户指令的更高优先级规则。

- **重要事实可以置顶。** 用 `/remember` 返回的文件名运行 `/memory pin <文件名.md>`。每个项目最多置顶三条，每条一行、最多 180 个字符。笔记一改，旧置顶就失效。核对新版后可以重新置顶。
- **可以追问原始证据。** 比如「上次真的恢复回放了吗，还是工具只告诉了我们恢复命令？」模型可以搜索用户原话和工具回执，再读命中位置前后的记录。历史覆盖不完整时，没搜到仍然可能是未知。

| 工具 | 用途 |
|---|---|
| `memory_search` | 查笔记和 Wiki。传入 `history: true` 可查用户消息和工具结果 |
| `memory_read` | 读笔记，或用搜索返回的 `session-id#seq` 读原始记录。`nearby: true` 带回附近上下文 |
| `memory_save` | 保存新事实，或记下通过验收的修法及适用条件 |
| `memory_update` | 纠正已有笔记，保留被替代的旧值作为历史 |

附近的助手发言只供理解上下文。每次回读都要重新检查来源权限。[架构与证据处理](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/ARCHITECTURE.md)

在「历史回执」输入关键词，按命令、退出码、失败状态和时间顺序筛选。也可以请主模型调用下面两个工具。

```text
memory_search({query: "build", history: true, command: "npm", failed: true, order: "newest"})
memory_read({file: "session-id#42", nearby: true})
```

请使用搜索返回的实际引用。用户说过的命令只能证明有人提及，工具回执才说明运行结果。

### DSH 0.4 的使用方式

在「插件 → Dream 长期记忆 → 设置」分别选择记忆证据复核、Dream 记忆整理的模型和推理等级。配置了复核模型仍需单独打开复核开关。已有的 Dream 指定模型优先。辅助任务可能把片段发送给不同的服务商。会话行末的锁、斜线和钟表分别表示隔离、停止学习、项目有待审草案。

在同一工作区的多个本地目录间共享一条笔记，用 `/remember --workspace 交付前必须通过联合测试`。在另一个目录用 `/memory workspace list` 查看，或让模型检索并回读 `workspace/` 文件。用 `/memory workspace remove workspace/文件名.md` 移入回收站。历史、普通项目笔记、Dream 草案及仓库级备份仍按项目分开。工作区笔记单独保存在记忆根目录的 `workspaces/` 下，备份时请一并保留。

### 如何处理历史证据

- **切换项目。** 在同一会话从 A 切到 B 再切到 C，各项目只能查到自己的记录。切换同一项目下的子目录仍保留历史。分支会话排除继承的事件，沿用祖先会话的隔离和学习限制。
- **核对命令。** DSH 的 PTC 模式允许一个程序调用多个工具。即使程序没有打印输出，也能按内部调用的原始序号核对命令、退出码和回执。外层程序成功不能证明每条命令都成功。
- **搜索范围。** 先按项目和权限筛选，再用 DSH 原生搜索选出候选。原生索引可能截断工具输出，插件会补查原始回执和 PTC 子调用。一次最多回查 24 个会话，覆盖不全时会提示。直接读取、Dream 引用和采纳前都会复核来源。
- **撤回来源。** `/memory session learn off` 停止当前会话写入，并撤回它作为历史和 Dream 来源的权限。目录、Wiki 依赖和共享笔记也检查来源。宿主只读会话禁止模型写入记忆。

## 让 Dream 整理一次

积累几段相关会话后，可以指定一个问题让 Dream 回看。

```text
/memory dream run --focus "哪些 CI 修法通过了验收？各自适用于什么环境？"
```

到「记忆 → Dream」查看修改前后的差异与来源。可以采纳，也可以暂缓。相互依赖的文件可能需要一起审阅。采纳后的指南会出现在 Wiki 里。平时模型保存或更新普通笔记，走的是独立的写入流程。

`/memory dream run --session <id>` 限定会话。用 `--memory-only` 只整理现有笔记。

| 我想做什么 | 命令 |
|---|---|
| 查看项目和插件状态 | `/memory status` |
| 查看或取消置顶 | `/memory pin` · `/memory unpin <文件名.md>` |
| 看整理进度，或撤销上次采纳 | `/memory dream status` · `/memory undo` |
| 让本次会话与记忆隔离 | `/memory session isolate on` |
| 导入 Markdown 笔记 | `/memory import <路径>` |
| 完整备份项目记忆 | `/memory export --format=full <路径>` |

[命令与恢复说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [查看演示，同一个错误在测试和生产环境里如何处理](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4)

### 委派和定时起草

将 `subagentMemory` 设为 `propose`，普通子代理可以提议新建项目或参考笔记，也可以先读笔记再按该版本提交修改。用 `/memory dream merge <runId>` 合并同一文件的提案。原提案会保留到合并稿获准发布。Dream 可引用共享用户笔记，但不能修改它们或把它们作为 Wiki 来源。

| 定时任务 | 0.39.0 默认行为 |
|---|---|
| 开启与关闭 | 默认关闭。用 `/memory dream schedule 24` 每 24 小时检查一次，`/memory dream schedule status` 查看状态，`/memory dream schedule off` 关闭 |
| 增量判断 | 首次成功后保存输入指纹。以后检查按最近人工发言选出的至多 10 个可用会话、项目笔记、Wiki 和可读的共享笔记。材料不变就跳过模型调用，失败或取消不推进进度 |
| 每轮预算 | 最多 8 次模型请求，含宿主重试。每次最多输出 8,192 Token，父会话限制更低时沿用较低值。每轮限时 5 分钟 |
| 失败冷却 | 同类失败连续两次后暂停两个调度周期，至少 6 小时。到期后随下一次投递重试。手动运行独立，不改定时进度 |

在 DSH 0.3.0-rc.4 上，Dream 子代理只可调用四个整理工具和 `structured_output`。宿主负责投递，插件核对任务和回执，单独的匹配提醒会在普通聊天生成前消费。用量优先采用宿主总数，否则合计未缓存输入、缓存读写和输出。失败或取消时保留已上报用量。

## 测试结果

### 0.39.0 本地检索对照

在 201 道已有合成题上，使用相同笔记和原始问题，关闭额外复核。对照基线是本轮检索优化前的开发快照。首条直接命中从 132/142 增至 134/142，无关候选从 163 个降至 96 个，减少 41.1%。59 道无答案题中仍有 30 道返回候选。文件命中不能证明最终回答正确。

Windows 与 Node.js 24 上的串行和并行测试各通过 1,012 项。DSH 0.4.0-rc.1 隔离检查运行真实工具，模型回复由脚本提供。[查看逐组结果、复核开销和复跑方法](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/reports/2026-12-28-vectorless-search.zh.md)

### 0.38.0 发布验收

[发布提交的 CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/runs/50515853337) 在 Windows 和 Ubuntu 的 Node 22、24 上通过。本地 `npm run verify` 通过 862 项测试，0 失败、0 跳过。

在 DSH 0.3.0-rc.4 桌面版和 CLI 上，各用两个临时项目分别投递三次。下表记录每次投递的模型请求数。宿主和调度器真实运行，模型回复由脚本提供。

| 场景 | 首次 | 第二次 | 第三次 |
|---|---:|---:|---:|
| 建立基线 → 输入不变 → 新增输入 | 1 | 0 | 1 |
| 触及上限 → 再次触顶 → 冷却中新增输入 | 8 | 8 | 0 |

[复现宿主验收](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md)可运行 `node eval/host-auto/run.mjs --schedule`。桌面版另测了电脑操作开关、跨项目隔离及 PTC 内部回执。模拟用量下，三次调用合计 1,260 Token，修复前只计入 345。超时和冷却到期恢复使用模拟时间验证。这里没有测量长期自然调度、真实账单或整理质量。

### Flash 与记忆插件实验

以下为 0.37.1 开发期间的历史实验。除桌面小样外，使用真实 Flash API 和模拟会话环境。各行的样本与预算不同，无法合并成 0.38.0 的成功率。

| 实验 | 观察结果 |
|---|---|
| [桌面单例](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/FLASH-1214.zh.md) | 8 次搜索、6 次读取后，第 4 次模型请求给出回答。正确区分了交付更正、一次性例外、执行结果和未执行的建议 |
| [10 题三轮对照](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/RESULTS-2026-12-14.md) | 同题 A、B 两版均通过才计一次。普通档案 17/30，初版插件 2/30。31 次插件作答耗尽请求预算。手动 Dream 后有两例改善、两例退步。初测超出原授权请求量，后续驱动加入全程总额检查 |
| [修复后复测](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/PLUGIN-RETEST-2026-12-14.md) | 插件单份通过 49/60，双版通过 19/30。权限和预算也有变化，未重跑普通档案组。全套中两次受限标题泄露计失败，再修复后专项分别通过 6/6、5/6，未再观察到泄露 |
| [提示分层](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/LAYERS-2026-12-15.md) | Q02、Q05 单轮限额下，策略与资料分开时通过 3/4，合并时 0/4。Q02 仍有三次拿到证据后继续查找，最终耗尽预算 |
| [检索消融](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/PHASE2-ABLATION.md) | 原策略和候选策略各通过 6/8，候选工具调用从 44 增至 62。全文标记未改善 Q02。拆分跨语言别名后，固定查询从 1/2 提高到 2/2 |

[十道题与评分键](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/README.md) · [复测方法和预算限制](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/README.md)

### 独立的 Flash 工具实验

- [提示与事件格式](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/flash-lab/README.md)　48 个留出任务各跑三次。自然语言原版通过 90/144，优化版 99/144。两种 v3 事件格式组合分别为 89/144、87/144。另测真实插件跨会话任务，四组分别通过 17、18、18、18 次，每组 18 次。
- [跨会话与并发](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/flash-lab2/README.md)　每条链包含五次写入会话、三次读取会话。自然语言基线通过 10/12，选 ID 并受限追加的候选通过 12/12，两组最终均保留 240/240 条记录。差距出在回读。历史代码修复中，自然语言工单通过 9/12，结构化工单配合可执行样例通过 12/12。
- [表格与程序交付](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/flash-study/README.md)　直接回答通过 28/32，程序交付通过 32/32，总 Token 从 198,667 降至 42,001，减少 78.9%。迁移题分别为 7/16、12/16，程序组四次失败均未在计算 P90 前排序。这个节省比例只适用于该组表格任务。另在三种程序方案的 48 份迁移输出中，初次通过 37 份。事后倒序复查标出 11 份错例，明确提示顺序问题后修复 11/11。

### 更早的基准

[旧实验](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md)用了 14 个冻结合成用例，各跑 3 轮，衡量的是旧版行为。当前版本可单独复跑[本地检索](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md)。这些数据无法证明真实任务成功率。

用 [日常验收说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/INTERFACES.md) 核对原始回执、显式约定、额外开销和工程体量。

## 设置与隐私

笔记默认位于 `$DSH_HOME/cc-memory/`。用户笔记默认跨项目共享。对话与 Dream 起草会将用到的内容送往配置的模型服务。

- **定时起草**按项目默认关闭。可在 Dream 页直接拨动开关或设置周期与最少变化会话数，也可执行 `/memory dream schedule on` 或 `/memory dream schedule 24 --min-sessions=3`。关闭全局设置中的 `dreamScheduleEnabled` 可一键暂停全部项目的定时投递而不删除已有绑定。支持创建会话的本地宿主会为项目保留独立会话，远程项目和兼容模式绑定当前会话。起草可能产生模型用量。用 `/memory dream schedule status` 查看，`/memory dream schedule off` 关闭。
- **批量审阅与分级自动采纳**覆盖同节重复段落和列表项去重、仅刷新已核验的源码指纹、附完整原始回执的补充。开启 `dreamAutoApplyLowRisk` 后，仅这类宿主核验通过的低风险维护项会自动生效并保留完整备份（随时可用 `/memory undo` 撤销）；改写原文、删除、用户规则、跨层引用和变更适用范围仍需逐项人工确认。
- **远程工作区**按宿主 ID 与远程目录单独存放，不加载本机共享笔记。通过 DSH 远程执行宿主校验源码，无法读取时标记未知。开场目录、置顶、规则被宿主关闭时，设置页会标明。

| 配置 | 默认值 | 用途 |
|---|---|---|
| `enabled` | `true` | 启用插件记忆功能 |
| `autoMemoryEnabled` | `true` | 允许开场加载、显式写入、手动和定时整理。`DSH_DISABLE_AUTO_MEMORY=1` 可关闭 |
| `memoryRoot` | `''` | 自定义记忆目录 |
| `projectId` | `''` | 手动指定项目标识，留空按项目标记、Git 根目录、工作区顺序识别 |
| `recallMode` | `agent` | 按需检索。旧 model 自动回落到 agent。off 关闭注入，保留工具 |
| `semanticReview` | `false` | 按需复核前台候选，跳过精确编号和多跳导航。每次检索最多额外请求一次，发送问题和最多 8 段授权正文。弱命中或未命中时可加入摘要，合计最多 32 条，可能含共享笔记并产生费用 |
| `userMemory` | `global` | 本机共享个人笔记，设为 `project` 后各项目独立 |
| `subagentMemory` | `off` | `propose` 只读共享，可提议新建或修改项目笔记。同名提案可在 Dream 页合并。`shared` 允许直接读写项目笔记 |
| `dreamAnalyzerProvider` | `''` | 与 `dreamAnalyzerModel` 配对指定 Dream 服务 |
| `dreamAnalyzerModel` | `''` | 留空采用宿主 Dream 任务设置，旧版跟随会话 |
| `dreamSubagentProvider` | `''` | Dream 使用的宿主子代理 provider；留空时使用宿主兼容的 `spawn`，宿主用了别的注册名时再填 |
| `dreamScheduleEnabled` | `true` | Dream 定时触发的全局总开关；关闭后暂停所有项目的定时投递，同时保留项目级绑定 |
| `dreamAutoApplyLowRisk` | `false` | 开启后自动采纳宿主核验通过的低风险维护改动（完整回执、重复清理、源码指纹刷新）并保留 `/memory undo` 备份；高影响改动仍待人工审阅 |

## 贡献一个真实案例

如果模型沿用了过期修法、漏掉你的更正，或已经知道答案却反复查询，欢迎[提交一个脱敏案例](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/issues/new/choose)。写清检索模式、两次会话之间改了什么、你期望它怎么做就够了。请移除私人日志和密钥。

[参与贡献](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CONTRIBUTING.md) · [变更记录](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md) · [MIT 许可证](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## 贡献者

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — 项目维护

本项目由社区独立维护，与 DeepSeek 无关。
