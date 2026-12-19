# Dream Memory · 让 DeepSeek Harness 记住项目经验

[English](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.md) · [看一段故障修复演示](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [试用示例项目](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.zh.md) · [查看 30 份原始回答](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json)

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![MIT](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

**「这个问题上周修过。哪一步真正起了作用？当时怎么验收的？」**

换个会话，直接问。模型可以翻到上次的修复记录，核对当时的工具输出，再判断这次能不能沿用。

`dsh-cc-dream-memory` 把项目决定和修复经验保存在本地 Markdown 里。你可以直接改笔记，也可以让 Dream 把散落在几段会话里的证据整理成一篇 Wiki，审阅后再采纳。

跨会话查原始工具回执和置顶笔记。需要整理时手动运行 `/memory dream run`，审阅差异后再采纳。

## 安装

**DSH 桌面版**　打开「插件 → 添加插件」，输入 `dsh-cc-dream-memory`。

**DSH Web**　在终端运行下面的命令。

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

启用插件，重启 DSH，打开新会话。需要 DSH 0.2.2-rc.1 或更高版本。Web 命令行需要 Node.js 22 或更高版本。

DSH 0.3 可在「插件 → Dream 长期记忆」调整全局设置。也可以在会话中打开「记忆 → 设置」。

<details>
<summary>使用 npx、安装旧版或升级前备份</summary>

如果终端找不到 `dsh`，可以用 npx 安装。

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

上面的命令从 [npm](https://www.npmjs.com/package/dsh-cc-dream-memory) 安装已发布版本。本文介绍的源码版本为 **0.38.0**。安装后用 `/memory status` 核对版本。升级前请备份记忆目录，部分旧格式可能被忽略或重建。[查看变更记录](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md)

如需复现上个发布版本，运行 `dsh plugin --profile web add dsh-cc-dream-memory@0.37.0`，或在桌面版粘贴对应的发布包地址。

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.37.0/dsh-cc-dream-memory-0.37.0.tgz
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
| 导入 Claude Code 记忆 | `/memory import ~/.claude/projects/<项目目录>` |
| 完整备份项目记忆 | `/memory export --format=full <路径>` |

[命令与恢复说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [查看演示，同一个错误在测试和生产环境里如何处理](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4)

## 测试结果

[旧实验](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md)用了 14 个冻结合成用例，各跑 3 轮，衡量的是旧版行为。当前版本可单独复跑[本地检索](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md)。这些数据无法证明真实任务成功率。

用 [日常验收说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/INTERFACES.md) 核对原始回执、显式约定、额外开销和工程体量。

## 设置与隐私

笔记默认位于 `$DSH_HOME/cc-memory/`。用户笔记默认跨项目共享。对话与 Dream 起草会将用到的内容送往配置的模型服务。

- **定时起草**默认关闭。在 Dream 页设置周期，或执行 `/memory dream schedule 24`。支持创建会话的本地宿主会为项目保留独立会话，远程项目和兼容模式绑定当前会话。起草可能产生模型用量。用 `/memory dream schedule status` 查看，`/memory dream schedule off` 关闭。采纳始终由人决定。
- **批量审阅**覆盖同节重复段落和列表项去重、仅刷新已核验的源码指纹、附完整原始回执的补充。短说明与回执并列，说明的含义需人核对。改写原文、删除、用户规则、跨层引用和变更适用范围需要逐项确认。用 `/memory undo` 撤销最近一次采纳。
- **远程工作区**按宿主 ID 与远程目录单独存放，不加载本机共享笔记。通过 DSH 远程执行宿主校验源码，无法读取时标记未知。开场目录、置顶、规则被宿主关闭时，设置页会标明。

| 配置 | 默认值 | 用途 |
|---|---|---|
| `enabled` | `true` | 启用插件记忆功能 |
| `autoMemoryEnabled` | `true` | 允许开场加载、显式写入和手动整理。`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` 可关闭 |
| `memoryRoot` | `''` | 自定义记忆目录 |
| `projectId` | `''` | 手动指定项目标识，留空按项目标记、Git 根目录、工作区顺序识别 |
| `recallMode` | `agent` | 按需检索。旧 model 自动回落到 agent。off 关闭注入，保留工具 |
| `userMemory` | `global` | 本机共享个人笔记，设为 `project` 后各项目独立 |
| `subagentMemory` | `off` | `propose` 只读共享，可提议新建或修改项目笔记。同名提案可在 Dream 页合并。`shared` 允许直接读写项目笔记 |
| `dreamAnalyzerProvider` | `''` | 与 `dreamAnalyzerModel` 配对指定 Dream 服务 |
| `dreamAnalyzerModel` | `''` | Dream 使用的模型，留空沿用对话模型 |
| `dreamSubagentProvider` | `''` | Dream 使用的宿主子代理 provider；留空时使用宿主兼容的 `spawn`，宿主用了别的注册名时再填 |

## 贡献一个真实案例

如果模型沿用了过期修法、漏掉你的更正，或已经知道答案却反复查询，欢迎[提交一个脱敏案例](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/issues/new/choose)。写清检索模式、两次会话之间改了什么、你期望它怎么做就够了。请移除私人日志和密钥。

[参与贡献](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CONTRIBUTING.md) · [变更记录](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md) · [MIT 许可证](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## 贡献者

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — 项目维护

本项目由社区独立维护，与 Anthropic 和 DeepSeek 无关。Claude Code 是 Anthropic 的产品。
