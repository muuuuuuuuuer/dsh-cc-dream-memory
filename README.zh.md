# dsh-cc-dream-memory

**让 DeepSeek Harness 记住上次怎么解决这个问题。**

带来 Claude Code 式自动记忆和 Dream。用可编辑的 Markdown 保存项目记忆，审阅 Dream 从历史会话整理的经验，在 Wiki 查阅带来源的排障和发布指南。

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![downloads](https://img.shields.io/npm/dm/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE) · [English](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.md)

- **跨会话记得。** 决定、偏好和管用的修法存成 Markdown 笔记。新会话自动召回相关的几条，并标出每条的来源。
- **不会偷偷改。** Dream 读历史会话，提出合并和更正，由你挑选采纳；`/memory undo` 可以回滚。
- **旧记忆先提醒。** 笔记引用的文件变了，聊天会在它影响回答之前提示你。
- **Claude Code 记忆直接带过来。** `/memory import ~/.claude/projects/<项目>` 读取已有的 Claude Code 记忆文件夹。

## 约一分钟，试一次跨会话召回

DSH 桌面版打开 **插件 → 添加插件**，输入 `dsh-cc-dream-memory`。DSH Web 使用下列命令。

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

安装后，把两条有冲突的 Cedar CI 记录导入示例工作区，在新会话里问「上次怎么修的？」DSH 会找回现行修法、验证命令和事故复盘原文。[下载示例工作区](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true) · [试用步骤](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.zh.md)

可以查看 Cedar 示例在 DSH Web 和 DeepSeek Flash 上的实际运行过程。[首次召回录屏](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.mp4)

## 0.32.0 的主要更新

- **工具报错后可以步间召回。** Dream 提议保存带有失败现象、适用环境和验证步骤的修法。采纳后，新会话遇到匹配的工具报错，可以在代理执行下一步前补上修法。
- **结果反馈账本记录修法有没有奏效。** 宿主区分执行了修法和原检查复验通过。能够归因的执行失败或用户纠正会让对应笔记进入 Dream 复查。
- **Dream 模型和推理深度由你选。** 在「记忆 → 设置 → Dream 模型」配置，新开手动和自动 Dream 即可使用。开启自动 Dream 后，有证据的恢复或显式纠错可在轮末提前触发整理。
- **Dream 提案独立排队。** Wiki 与同时修改的引用笔记一起审阅。旧提案等待确认时，新运行仍可整理其他主题。
- **Dream 启动时带入更少上下文。** 宿主有 `minimal` 预设时优先使用，折叠重复的只读探查，并预加载小会话的精简记录。需要精确证据时仍可回读原始事件。[成本实验](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md#dream-成本与推理档位实验)
- **召回改进了中文问法和精确错误码。** 候选保留更完整的简介，长笔记可以送达多段互补摘录，失败兜底能识别 Wiki 与被引用笔记的关系。
- **显式纠正能更早拿到相关笔记。** 抽取开始时可带上最相关的现行笔记，无工具调用的短确认可跳过抽取。
- **召回和 Dream 的启发式可逐项关闭做对照。** 冻结夹具和回放工具逐题核对证据送达、环境隔离、结果反馈、延迟与成本。[评测与减法消融](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/opt-baseline/README.md)

[0.32.0 完整更新日志、配置和升级说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md#0320-2026-12-02)

### 执行期召回演示

这段演示基于 DSH 上的合成发布故障。staging 遇到 `HERON-503` 后，代理用已采纳的修法恢复。生产环境遇到同一错误时，召回遵守环境范围。[查看 MP4](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [复现实验](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md)

<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/execution-recall-demo.gif" alt="22 秒执行期召回演示，对比 staging 的无效重试和召回修法，并展示生产环境隔离">

## DeepSeek Harness 运行截图

在会话里打开 **记忆 → Wiki**，即可查看指南的适用条件、验证步骤和引用的笔记。[Wiki 运行截图](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-wiki-0.29.0.png) · [插件已启用并正在运行的界面](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-plugins-0.29.0.png)

## 安装

需要 DeepSeek Harness 0.2.2-rc.1 或更新版本。使用 Web 命令行时需要 Node 22 或更新版本。

如果 `dsh` 不在 PATH 中，可以用 `npx` 安装。

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

要从 npm 固定安装 0.32.0，可以使用 `dsh plugin --profile web add dsh-cc-dream-memory@0.32.0`。

桌面版打开 **插件 → 添加插件**，输入 `dsh-cc-dream-memory`，也可以粘贴下方的 0.32.0 GitHub 发布包地址。

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.32.0/dsh-cc-dream-memory-0.32.0.tgz
```

启用插件，重启 DeepSeek Harness，然后新建会话。

## 如何使用

- 用 `/remember --type=project 发布说明在 docs/releases.md` 保存一条项目记忆。在 **记忆** 里查看和编辑，聊天里可查看本轮附带的笔记。
- 用 `/memory dream run --focus "CI 故障排查与验证"` 整理指定任务。在 **Dream** 查看证据并采纳所选改动，在 **Wiki** 打开已采纳的指南。用 `/memory undo` 撤销上次采纳。
- 用 `/memory session isolate on` 关闭本会话的记忆使用、学习和记忆工具。
- 在 **记忆 → 设置 → 记忆规则** 写你自己的补充，相当于记忆版的 CLAUDE.md。内置规则始终生效，同一张卡片里可以展开查看。
- 用 `/memory export <路径> --format=full` 创建完整备份，用 `/memory import <路径>` 恢复。可以用 `/memory import ~/.claude/projects/<项目>` 导入 Claude Code 记忆。

记忆保存在本机的 `$DSH_HOME/cc-memory/`。启用模型功能时，召回会把候选片段发给所配置的模型服务，Dream 会发送所选的会话和笔记。自动 Dream 默认关闭。

### 查看 Dream 维护状态

- 在「记忆 → 设置 → Dream 模型」可以跟随会话模型，也可以为 Dream 指定 DSH 已配置的模型和该模型支持的推理深度。设置保存后用于所有项目新启动的手动和自动 Dream。
- 在 **Dream** 或 `/memory status` 查看最近结清的更正和待处理项。新值落盘、旧值归档后，插件会在启动复查前确认是否还有现行笔记在同一环境中使用旧值。
- 一轮对话选中某条记忆或 Wiki 指南时，自动召回会核对它记录的依据。依据变化或无法确认时，聊天会提示先核对。长期没用过的记忆在符合当前任务时仍可召回。
- 启用自动 Dream 后，出现有工具结果支持的恢复或显式纠错，可在该轮结束时立即启动 Dream。Dream 可以结合相关会话，提出一条包含适用条件、踩过的坑、操作步骤和验证结果的项目记忆。采纳后，相似任务可以自动召回它。

## 常见问题

**笔记存在哪？什么会离开本机？** 笔记是 `$DSH_HOME/cc-memory/` 下的纯 Markdown，一条一个文件，外加 `MEMORY.md` 索引。召回会把候选片段发给你在 DSH 里配置的模型服务，Dream 会发送它读取的会话和笔记。自动 Dream 默认关闭。

**和 Claude Code 是什么关系？** 沿用 Claude Code 自动记忆的结构：`MEMORY.md` 索引、一条笔记一个 Markdown 文件、同样的四种类型（user、feedback、project、reference）。它运行在 DeepSeek Harness 里，不在 Claude Code 里，可以导入 Claude Code 的记忆文件夹。

**「记忆规则」为什么默认是空的？** 这个框只放你自己的补充。内置规则始终发送，在同一张卡片里展开 **内置规则** 即可查看。

**某个会话不想用记忆怎么办？** 在该会话运行 `/memory session isolate on`，只对这个会话关闭召回、后台保存和记忆工具。

## 测试结果

### Dream 演示：10 道难题

在 DSH Web 里用 DeepSeek Flash 实测，场景是虚构的 Heron 部署流水线。之前 10 段会话执行过脚本化的运维命令，题目问的错误码、退出码、真正有效的修法和成功标记只出现在工具输出里。后台保存只能引用用户原话，这些事实要靠 Dream 才能进入记忆。这是为 Dream 设计的定向演示，不是中立基准，每组只跑一次。

| 指标 | 无记忆 | 自动记忆 | 记忆 + Dream + Wiki |
|---|---:|---:|---:|
| 答对题数 | 0/10 | 3/10 | **9/10** |
| 答对字段 | 0/24 | 10/24 | **23/24** |
| 召回附上记忆的题数 | 0/10 | 8/10 | 10/10 |
| 答题耗时中位数 | 1.93 s | 4.86 s | 4.35 s |

| 题 | 问什么 | 答案出处 | 无记忆 | 记忆 | + Dream + Wiki |
|---|---|---|:---:|:---:|:---:|
| 01 | 部署报 HERON-503 时真正有效的修法、加 `--retry` 有没有用、成功标记 | 工具输出 | ✗ | ✗ | ✓* |
| 02 | ci-bot 持有 HERON-409 锁时运行的命令，以及该错误的退出码 | 工具输出 | ✗ | ✗ | ✓* |
| 03 | 锁被个人持有时怎么办，被 ci-bot 持有时运行哪条命令 | 工具输出 | ✗ | ✗ | ✓* |
| 04 | 后来更正过的发布窗口，以及 production 部署目标 | 用户原话 | ✗ | ✓ | ✓ |
| 05 | 已知的 billing-webhook 502 在 staging、production 上分别算不算通过，部分通过的退出码 | 用户 + 工具 | ✗ | ✗ | ✓ |
| 06 | staging 部署目标和回滚命令 | 用户原话 | ✗ | ✓ | ✓ |
| 07 | 「production 前清空全部缓存」是否已决定，以及实测修好 503 的 purge 范围 | 用户 + 工具 | ✗ | ✓ | ✓ |
| 08 | HERON-503 里过期和期望的缓存版本 | 工具输出 | ✗ | ✗ | ✓ |
| 09 | 遇到 503 时按顺序给出修复、部署、验证三条命令 | 工具输出 | ✗ | ✗ | ✓ |
| 10 | 最近一次成功部署到 staging 的 build 号和目标 | 用户 + 工具 | ✗ | ✗ | ✗ |

\* 评分脚本按精确匹配判分。Q01–Q03 中 Dream 组给出的命令正确，只是多写了后续部署步骤或说明，脚本计错，人工复核后按答对计入。按严格精确匹配，Dream 组为 6/10、字段 20/24，另外两组不变。剩下的一题是 Dream 只记下了较早一次成功的 build，没记最近一次。Dream 运行一次用时 102 秒，记录 430,074 token，其中 398,464 为缓存命中。[逐题结果、修复记录与复现](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RESULTS.zh.md#难题组--10-道--hard)

### Dream 成本与推理档位实验

两组 Dream 实验都在 DSH Web `0.2.2-rc.5` 上用 DeepSeek Flash 跑同一套 10 道 Heron 合成题，每种设置各跑一次。费用只计 Dream，按 DeepSeek 公布的 Flash 高峰价估算，每百万 token 分别为未命中输入 $0.30、缓存命中输入 $0.006、输出 $1.20。[DeepSeek 定价](https://api-docs.deepseek.com/quick_start/pricing/)

**Dream 输入压缩。** 前后两次均使用高档推理，分别生成宿主历史和抽取快照。

| Dream 设置 | 总 token | 未命中 / 缓存命中输入 | 输出 | 耗时 | 估算费用 | 严格题数 / 字段 |
|---|---:|---:|---:|---:|---:|---:|
| 0.31.0 标准预设 | 430,074 | 14,119 / 398,464 | 17,491 | 102.3 秒 | $0.02762 | 6/10 · 20/24 |
| 0.32.0 最小预设 + 预加载精简记录 | 181,027 | 10,494 / 145,152 | 25,381 | 142.5 秒 | $0.03448 | 6/10 · 20/24 |

输入降 62.3%，总 token 降 57.9%。输出增 45.1%，耗时多了 40.1 秒，估算费用增 24.8%。人工复核从 9/10 到 8/10，后一轮漏掉一个退出码。

**固定输入比较 Dream 推理档位。** 两次共用最小预设、同一份原生会话事件和同一份 Dream 前的笔记。档位只作用于 Dream 子代理。

| Dream 推理 | 总 token | 未命中 / 缓存命中输入 | 输出 | 耗时 | 估算费用 | 严格题数 / 字段 |
|---|---:|---:|---:|---:|---:|---:|
| 高 | 133,917 | 11,195 / 103,936 | 18,786 | 100.7 秒 | $0.02653 | 5/10 · 18/24 |
| 低 | 105,965 | 20,153 / 71,808 | 14,004 | 91.5 秒 | $0.02328 | 6/10 · 18/24 |

低档少用 20.9% 的总 token 和 25.5% 的输出 token。该轮遇到子代理错误后恢复，耗时包含这次恢复。低档漏掉 Q08 的两个缓存版本字段，两档都没记住 Q10 最近一次成功的 build。

**召回选择器推理。** 另做一次配对 API 实验，两档各 38 次调用，时限 4 秒。关闭思考后，召回钩子 P50/P95 从 1455/4016 ms 降到 797/1072 ms，超时从 3/38 降到 0/38，平均输出从 139.6 降到 19.2 token。正例严格附加从 27/30 到 30/30，字段送达从 56/58 到 58/58。两档均为 0/4 负例误召，并拦截 2/2 来源漂移。这组实验评分到主代理收到的证据为止。

首轮高档缓存命中为 93.7%，关闭思考为 7.3%，两轮合计估算费用分别为 $0.00919 和 $0.01996。第二轮两档缓存命中分别为 93.7% 和 94.1%，估算费用分别为 $0.00467 和 $0.00190。上述档位均为实验参数。[Dream 详细结果](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RESULTS.zh.md#0320-dream-成本与推理档位) · [Dream 复现](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md) · [召回复现](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/opt-baseline/README.md)

### 其他测试

真实 DSH 宿主定向复测覆盖了漏写恢复、来源变动提示，以及 Dream 笔记经显式审阅采纳后在新会话中的自动召回。报告也记录了抽取和召回仍会出现的波动。[宿主实测与复现](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RESULTS.zh.md#dream-维护改动后的宿主定向复测)

0.29.0 的三组测试共用同一份抽取快照，使用 DeepSeek Flash 回答同样的 10 道合成题。

| 指标 | 普通笔记 | 普通笔记 + Dream | 普通笔记 + Dream + Wiki |
|---|---:|---:|---:|
| 答对题数 | 3/10 | 9/10 | 9/10 |
| Wiki 指南提案 / 采纳 | — | — | 2 / 0 |
| 自动召回 / 主动打开 Wiki 的题数 | — | — | 0 / 0 |
| 每题平均主动读取次数（`memory_read`） | 1.80 | 1.50 | 1.50 |
| 每题平均查询 token（召回与答题） | 7,655 | 5,647 | 6,067 |

完整评测中，两页 Wiki 均被暂缓。修复最后一项引文误判后，用同一批普通笔记定向复测，**采纳 2 页，答对 3/3**。其中两题自动召回 Wiki，三题都主动打开了指南。[逐题结果与评测范围](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/wiki-benefit/RESULTS-0.29.0.md)

0.29.0 发布 CI 在 Windows 和 Ubuntu 上使用 Node 22、24 均通过。[CI 运行结果](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/runs/46809054986)

在源码仓库根目录运行以下命令。

```sh
npm ci
npm run verify
node eval/wiki-benefit/run.mjs --stress --fake-model
```

设置 `DEEPSEEK_API_KEY` 后，运行 `node eval/wiki-benefit/run.mjs --stress` 可用真实模型复测。每次运行输出 `REPORT.md` 和 `results.json`。[复现步骤与宿主手动检查](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/wiki-benefit/README.md)

## 更多

[命令参考](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [使用手册](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/manual.zh.md) · [安全说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/SECURITY.md) · [MIT 许可证](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## 贡献者

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — 维护者。
- [Claude](https://github.com/claude) — 通过 Claude Code 提供 AI 编码协助。

这是一个独立的社区插件，与 Anthropic 或 DeepSeek 无关。Claude Code 是 Anthropic 的产品。
