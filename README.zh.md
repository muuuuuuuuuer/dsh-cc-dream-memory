# Dream Memory · 让 DeepSeek Harness 记住项目经验

[English](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.md) · [看一段故障修复演示](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [试用示例项目](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.zh.md) · [查看 30 份原始回答](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json)

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![MIT](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

**「这个问题上周修过。哪一步真正起了作用？当时怎么验收的？」**

换个会话，直接问。模型可以翻到上次的修复记录，核对当时的工具输出，再判断这次能不能沿用。

`dsh-cc-dream-memory` 把项目决定和修复经验保存在本地 Markdown 里。你可以直接改笔记，也可以让 Dream 把散落在几段会话里的证据整理成一篇 Wiki，审阅后再采纳。

[<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/tideglass-q6.zh.svg" width="920" alt="潮汐馆第 6 题。普通记忆组五项均答未知。采纳 Dream 后，模型准确还原了首批 R-217 共 134 张，第二批 R-263 共 137 张，第二批验收凭证 P-96。">](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json)

*图中是[潮汐馆复测](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12-12.md)的一道题，采用自动附加模式。插件默认由主模型决定读哪些资料。*

## 安装

**DSH 桌面版**　打开「插件 → 添加插件」，输入 `dsh-cc-dream-memory`。

**DSH Web**　在终端运行下面的命令。

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

启用插件，重启 DSH，打开新会话。需要 DSH 0.2.2-rc.1 或更高版本。Web 命令行需要 Node.js 22 或更高版本。

<details>
<summary>使用 npx、安装旧版或升级前备份</summary>

如果终端找不到 `dsh`，可以用 npx 安装。

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

上面的命令从 [npm](https://www.npmjs.com/package/dsh-cc-dream-memory) 安装已发布版本。本文介绍的源码版本为 **0.36.0**。安装后用 `/memory status` 核对版本。升级前请备份记忆目录，部分旧格式可能被忽略或重建。[查看变更记录](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md)

如需复现上个发布版本，运行 `dsh plugin --profile web add dsh-cc-dream-memory@0.35.0`，或在桌面版粘贴对应的发布包地址。

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.35.0/dsh-cc-dream-memory-0.35.0.tgz
```

</details>

**谁会记住这次修好的办法？** 主模型验收过新修法后，可以调用 `memory_save` 保存，或用 `memory_update` 更新已有笔记。后台抽取只从你的话里记录决定、偏好和纠正。自动 Dream 默认关闭，日常记忆可以独立工作。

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

默认开场只给主模型规则、置顶事实和短目录。依据充分就直接用，缺少会改变决定的信息再查。遇到矛盾，可以回到原始记录。证据不足就保留未知。宿主检查权限、来源和版本，模型决定下一步做什么。

### 0.36.0 的三个变化

- **重要事实可以置顶。** 用 `/remember` 返回的文件名运行 `/memory pin <文件名.md>`。每个项目最多置顶三条，每条一行、最多 180 个字符。笔记一改，旧置顶就失效。核对新版后可以重新置顶。
- **可以追问原始证据。** 比如「上次真的恢复回放了吗，还是工具只告诉了我们恢复命令？」模型可以搜索用户原话和工具回执，再读命中位置前后的记录。历史覆盖不完整时，没搜到仍然可能是未知。
- **经验保留适用条件。** 有前提、依赖文件的笔记和 Wiki 需要读正文。Dream 整理时可以保留反例，分清命令执行成功和故障真正排除。

<details>
<summary>展开查看四个记忆工具</summary>

项目和个人目录分别最多 16 行、3,072 字节。目录没列出的笔记仍可搜索，支持中文和标识符。默认按需检索无需额外配置召回模型或向量数据库。

| 工具 | 用途 |
|---|---|
| `memory_search` | 查笔记和 Wiki。传入 `history: true` 可查用户消息和工具结果 |
| `memory_read` | 读笔记，或用搜索返回的 `session-id#seq` 读原始记录。`nearby: true` 带回附近上下文 |
| `memory_save` | 保存新事实，或记下通过验收的修法及适用条件 |
| `memory_update` | 纠正已有笔记，保留被替代的旧值作为历史 |

附近的助手发言只供理解上下文。每次回读都要重新检查来源权限。[架构与证据处理](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/ARCHITECTURE.md)

</details>

## 让 Dream 整理一次

积累几段相关会话后，可以指定一个问题让 Dream 回看。

```text
/memory dream run --focus "哪些 CI 修法通过了验收？各自适用于什么环境？"
```

到「记忆 → Dream」查看修改前后的差异与来源。可以采纳，也可以暂缓。相互依赖的文件可能需要一起审阅。采纳后的指南会出现在 Wiki 里。平时模型保存或更新普通笔记，走的是独立的写入流程。

| 我想做什么 | 命令 |
|---|---|
| 查看项目和插件状态 | `/memory status` |
| 查看或取消置顶 | `/memory pin` · `/memory unpin <文件名.md>` |
| 看整理进度，或撤销上次采纳 | `/memory dream status` · `/memory undo` |
| 让本次会话与记忆隔离 | `/memory session isolate on` |
| 导入 Claude Code 记忆 | `/memory import ~/.claude/projects/<项目目录>` |
| 完整备份项目记忆 | `/memory export --format=full <路径>` |

[命令与恢复说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [查看演示，同一个错误在测试和生产环境里如何处理](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4)

## 测试结果

两轮实验均于 2026 年 12 月 12 日在真实 DSH Desktop 0.2.2-rc.5 和 DeepSeek `deepseek-flash` 上完成。使用升版前的本地工作区代码，日志中的版本号仍为 0.35.0。工单和档案项目为合成场景。

### 模型会自己复用经验吗？默认按需检索

同一个项目，10 个模拟工作日，每天开新会话，期间审阅了两轮 Dream。**10 单全部首次通过验收**。预先选定的 5 道复用题都没给参数，只有 **1 道**没查手册。另有 3 道，模型已经从记忆读到全部正确参数，依然查了手册。

第 10 天，它把永久更换的新端口和此前的加急例外组合起来，也没沿用前一天的临时参数。[看逐日工具调用](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/continuous/press-tools-2026-12-12.json) · [此前的 30 天模拟实验](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/continuous/month-035/README.zh.md)

### Dream 整理过的笔记有多大帮助？自动附加模式

潮汐馆的 12 段历史会话包含 16 次脚本化业务工具执行。每组回答相同的 10 道题，各跑一轮。每题新开会话，关闭学习和答题工具。

| 潮汐馆复测 | 无记忆 | 普通记忆 | 普通记忆 + Dream |
|---|---:|---:|---:|
| 整题完全正确 | 0/10 | 0/10 | **10/10** |
| 知识点正确 | 3/45 | 20/45 | **45/45** |
| 有确定答案的知识点 | 0/42 | 17/42 | **42/42** |
| 正确判断未知 | 3/3 | 3/3 | 3/3 |
| 答题阶段 Token | 24,955 | 48,239 | 70,972 |

Dream 组多答对 **25 个知识点**，答题多用 **22,733 Token**。普通组每题收到全部 6 篇笔记，Dream 组每题收到此前审阅采纳后的全部 7 篇笔记。统计含缓存读取，不含抽取与 Dream 整理。满分只代表这次自动附加资料后的问答表现，默认模式下模型能否主动找到资料需要另测。

[实验方法与边界](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12-12.md) · [逐题原答](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json) · [此前的 41 项按需检索对照](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RERUN-b273b7e.zh.md)

<details>
<summary>更多评测</summary>

[搜索与召回检查](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md) · [历史 Dream 问答，14 个冻结合成用例，各跑 3 轮，以及维护任务](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md) · [复现实验](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md)

</details>

## 设置与隐私

「记忆 → 设置 → 记忆检索」对各工作区生效。可选择「按需检索」「自动附加」或「仅索引」，也可以预览新会话会看到哪些内容。

笔记保存在 `$DSH_HOME/cc-memory/` 下，每条一个 Markdown 文件，另有 `MEMORY.md` 索引。个人笔记默认在本机各项目间共享，项目决定请用 `--type=project`。对话、抽取和 Dream 可能把笔记、消息与工具输出发送给你在 DSH 中配置的模型服务，后台任务可能产生费用。[安全说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/SECURITY.md)

<details>
<summary>全部 14 项配置与默认值</summary>

| 配置 | 默认值 | 用途 |
|---|---|---|
| `enabled` | `true` | 启用插件记忆功能 |
| `autoMemoryEnabled` | `true` | 开启自动记忆。`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` 可关闭 |
| `memoryRoot` | `''` | 自定义记忆目录 |
| `projectId` | `''` | 手动指定项目标识，留空按项目标记、Git 根目录、工作区顺序识别 |
| `recallMode` | `agent` | 按需检索 `agent`，自动附加 `model`，仅索引 `off` |
| `recallWaitMs` | `2500` | 自动选择等待毫秒数，设为 0 等待完成 |
| `recallProvider` | `''` | 与 `recallModel` 配对，供自动筛选和后台抽取使用 |
| `recallModel` | `''` | 留空沿用对话模型 |
| `autoExtract` | `true` | 在后台抽取用户明确说过的长期信息 |
| `userMemory` | `global` | 本机共享个人笔记，设为 `project` 后各项目独立 |
| `subagentMemory` | `off` | 设为 `shared` 后子代理可读写项目笔记 |
| `autoDreamEnabled` | `false` | 自动启动 Dream，提案仍需审阅 |
| `dreamAnalyzerProvider` | `''` | 与 `dreamAnalyzerModel` 配对指定 Dream 服务 |
| `dreamAnalyzerModel` | `''` | Dream 使用的模型，留空沿用对话模型 |

</details>

## 贡献一个真实案例

如果模型沿用了过期修法、漏掉你的更正，或已经知道答案却反复查询，欢迎[提交一个脱敏案例](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/issues/new/choose)。写清检索模式、两次会话之间改了什么、你期望它怎么做就够了。请移除私人日志和密钥。

[参与贡献](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CONTRIBUTING.md) · [变更记录](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md) · [MIT 许可证](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## 贡献者

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — 项目维护
- [Claude](https://github.com/claude) — 通过 Claude Code 辅助编程

本项目由社区独立维护，与 Anthropic 和 DeepSeek 无关。Claude Code 是 Anthropic 的产品。
