# dsh-cc-dream-memory

**让 DeepSeek Harness 记住上次怎么解决这个问题。**

带来 Claude Code 式自动记忆和 Dream。用可编辑的 Markdown 保存项目记忆，审阅 Dream 从历史会话整理的经验，在 Wiki 查阅带来源的排障和发布指南。

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![downloads](https://img.shields.io/npm/dm/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE) · [English](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.md)

- **跨会话记得。** 决定、偏好和管用的修法存成 Markdown 笔记。主模型根据简短目录按需查阅，也能回查历史证据。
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

## 0.35.0 按需召回

默认 `recallMode: agent`。主模型看到用户自定义规则、简短的项目目录和可用的用户目录。每个目录最多 16 行、3,072 字节。优先展示部分用户偏好和纠正的索引行，正文按需读。即使笔记未在目录中显示，也可以用 `memory_search` 搜索。必须始终遵守的约束请放入项目的记忆规则，普通笔记可能漏读。

`memory_search({query: "错误码", history: true})` 可查本项目中符合条件的历史工具结果和决定摘录。用 `memory_read({file: "会话ID#序号"})` 复核具体证据。已撤回、隔离或其他项目的历史不可用。

显式配置 `recallMode: model` 可保留旧版自动附加和执行期补充召回。`off` 保留原有索引和工具，关闭自动选择。下方的自动召回演示对应 `model`。

[四组真实模型对照与局限](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RECALL-ARMS.zh.md)

**在「记忆 → 设置」切换检索方式。** 按需检索、自动附加、仅索引三种模式对所有工作区生效。展开开场目录预览，可以分别查看项目记忆和个人记忆。

**升级提示**　从旧版升级前请备份记忆目录。部分旧格式已不再读取，详见[版本记录](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md)。

### 执行期召回演示

这段演示基于 DSH 上的合成发布故障。staging 遇到 `HERON-503` 后，代理用已采纳的修法恢复。生产环境遇到同一错误时，召回遵守环境范围。[查看 MP4](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [复现实验](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md)

<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/execution-recall-demo.gif" alt="22 秒执行期召回演示，对比 staging 的无效重试和召回修法，并展示生产环境隔离">

## 安装

需要 DeepSeek Harness 0.2.2-rc.1 或更新版本。使用 Web 命令行时需要 Node 22 或更新版本。

如果 `dsh` 不在 PATH 中，可以用 `npx` 安装。

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

要从 npm 固定安装 0.35.0，可以使用 `dsh plugin --profile web add dsh-cc-dream-memory@0.35.0`。

桌面版打开 **插件 → 添加插件**，输入 `dsh-cc-dream-memory`，也可以粘贴下方的 0.35.0 GitHub 发布包地址。

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.35.0/dsh-cc-dream-memory-0.35.0.tgz
```

启用插件，重启 DeepSeek Harness，然后新建会话。

## 如何使用

- 用 `/remember --type=project 发布说明在 docs/releases.md` 保存一条项目记忆。在 **记忆** 里查看和编辑，聊天里可查看本轮附带的笔记。
- 用 `/memory dream run --focus "CI 故障排查与验证"` 整理指定任务。在 **Dream** 查看证据并采纳所选改动，在 **Wiki** 打开已采纳的指南。用 `/memory undo` 撤销上次采纳。
- 用 `/memory session isolate on` 关闭本会话的记忆使用、学习和记忆工具。
- 在 **记忆 → 设置 → 记忆规则** 写你自己的补充，相当于记忆版的 CLAUDE.md。内置规则始终生效，同一张卡片里可以展开查看。
- 用 `/memory export <路径> --format=full` 创建完整备份，用 `/memory import <路径>` 恢复。新备份会保存手写索引和所导出笔记涉及的会话撤回记录。可以用 `/memory import ~/.claude/projects/<项目>` 导入 Claude Code 记忆。
- 本版本只读自己写下的格式：没有迁移，也没有兼容读取；读不懂的文件会被忽略或重建。

记忆保存在本机的 `$DSH_HOME/cc-memory/`。主模型能看到目录、规则以及查到的笔记和证据。兼容模式的选择器会接收候选片段，Dream 会发送所选的会话和笔记。自动 Dream 默认关闭。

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

### Dream 跨会话问答实测

2026-12-11，在插件 0.35.0（`b273b7e`）上用 DeepSeek 官方 API（`deepseek-flash`）和真实 DSH Desktop 0.2.2-rc.5 宿主重跑。两套实验复用潮汐馆底片修复项目的 12 段合成历史、16 次脚本化业务工具执行记录和此前审阅采纳的 Dream 笔记。每题开新会话，关闭学习。

**默认模式，主模型按需检索。** 允许模型搜索和阅读记忆。采纳 Dream 后，整题全对从 **8/10 提升到 9/10**，知识点从 **38/41 提升到 40/41**，前台 Token 从 384,324 降至 270,902。唯一扣分项要求单独返回拒绝码，模型给出了包含正确代码的整段报错。

**兼容模式，重跑原来的 45 个知识点。** 使用 `recallMode: model` 自动附加资料，答题时关闭工具调用。普通记忆和 Dream 两组收到相同的历史工具证据片段，Dream 组每题还收到全部 7 篇整理后的笔记。

| 指标 | 无记忆 | 普通记忆 | 普通记忆 + Dream |
|---|---:|---:|---:|
| 整题完全正确 | 0/10 | 2/10 | **10/10** |
| 知识点正确 | 3/45 | 23/45 | **45/45** |
| 知识点正确率 | 6.7% | 51.1% | **100%** |
| 有确定答案的知识点答对 | 0/42 | 20/42 | **42/42** |
| 正确判断未知信息 | 3/3 | 3/3 | 3/3 |
| 答题阶段 Token | 24,813 | 65,241 | 67,381 |

每组只跑一轮。Token 是 10 题前台合计，含缓存读取，不含记忆抽取和 Dream 整理。两套题和工具权限不同。满分仅适用于本轮自动附加资料的实验。

[本轮方法与四组结果](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RERUN-b273b7e.zh.md) · [41 项原答](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/recall-arms-b273b7e.json) · [45 项原答](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-b273b7e.json) · [0.34.1 原始实验](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/TIDEGLASS.zh.md)

### 回归测试与其他评测

`npm test` 共 **1,122 项通过，0 项失败，1 项原有用例跳过**。回归覆盖会话隔离、笔记与 Wiki 来源、Dream 审阅和撤销、导入导出、召回及模拟 DSH 宿主集成。`npm run verify` 检查客户端产物、仓库结构、语法及串行测试。

| 评测 | 实际结果 |
|---|---|
| 搜索与开场召回 · 57 篇笔记、20 个诊断查询 | 有答案查询的搜索首条命中 **9/14 → 14/14**。两轮真实模型召回首个附件命中 **18/28 → 28/28**，无答案查询两版均为 **0/12** 附件。[方法与结果](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md) |
| Wiki 检索 · 中英混写笔记与留出题 | 23 个留出正例在用于调参前，搜索首条命中 **16/23 → 21/23**，选择器首候选命中 **17/23 → 20/23**。原确定性召回门禁均为 **40/40**，独立真实模型正例均为 **27/30**。[Wiki 检索与对照](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md#wiki-层题集2026-12-06) |
| Dream 问答 · 14 个冻结合成用例，各跑 3 轮 | 高难题普通记忆 **12/33**，Dream **32/33**。基础题均为 **9/9**。单题全链路平均 token 从 **4,211 增至 49,526**，含 Dream 与评分。[配对实验详情](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md#dream-qa) |
| 历史维护 · 6 项任务，各条件跑 2 次 | 无记忆、自动记忆、自动记忆加审阅后的 Dream，原始通过数分别为 **8/12、9/12、7/12**，功能复核均为 **10/12**。这组样本未观察到完成率提升。[范围与判分](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md#historical-maintenance) |
| 真实 DSH 宿主 · 合成工作流 | Heron 在 staging 通过失败后召回恢复并验证退出码为 0，production 未收到 staging 修法。Pollen 复测覆盖宿主重启后恢复提案、显式采纳以及新会话召回。[宿主结果与复现](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RESULTS.zh.md#执行期失败召回对照) |

检索和附件指标衡量证据送达。Dream 问答使用冻结夹具，历史维护使用节选材料回放。任务完成率以对应任务实验为准。

[评测命令与历史报告](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/README.md) · [历次 Wiki 采纳检查](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/wiki-benefit/RESULTS-0.29.0.md)

## 更多

[命令参考](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [使用手册](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/manual.zh.md) · [安全说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/SECURITY.md) · [MIT 许可证](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## 贡献者

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — 维护者。
- [Claude](https://github.com/claude) — 通过 Claude Code 提供 AI 编码协助。

这是一个独立的社区插件，与 Anthropic 或 DeepSeek 无关。Claude Code 是 Anthropic 的产品。
