<div align="center">

# dsh-cc-dream-memory

**为 DeepSeek Harness 带来 Claude Code 式的自动记忆和 Dream。**

同一个模型，30 道 LongMemEval 题：不装插件答对 27%，有了它的记忆答对 87%。

笔记是纯 Markdown，你可以直接打开和修改。Dream 提出的每一处改动，你都能先审阅，也能撤销。

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory)
[![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

[English](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.md) · 简体中文

</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/memory-tab.png" width="860" alt="打开记忆标签的 DeepSeek Harness，列出四篇纯 Markdown 笔记，带搜索、类型筛选和新建按钮">
</p>

```bash
dsh plugin --profile web add dsh-cc-dream-memory
```

从 Claude Code 过来？把笔记一起带上：

```text
/memory import ~/.claude/projects/<你的项目>
```

桌面版安装、`npx` 和环境要求见[安装](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md#安装)。

## 0.28.0 更新

- Wiki 可以按分类浏览、查看反向链接和来源。引用的笔记经用户确认纠正或已经缺失时，相关 Wiki 页会暂时退出自动召回，等候复查。
- 明确要求记住或纠正的事实可以在当轮结束后抽取，短会话也会在空闲时补查。自动写入需要引用当前片段里的用户原话。
- 自动 Dream 可以复查已受影响的笔记和 Wiki，也可以聚焦多个会话反复出现的主题。整理结果在 Dream 标签里采纳，切换后可以撤销。[更新日志](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md#0280-2026-12-01)

## 测试结果

### LongMemEval-S，30 题

每道题附带约 50 场历史会话。三组用同一个模型（`deepseek-flash`）回答同一批问题，每题都在全新的无界面 DeepSeek Harness 会话中进行，关闭 shell、文件、网页和子代理工具：

- **A**：不启用插件。
- **B**：插件的自动抽取逐场读取历史并写笔记。
- **C**：在 B 的笔记基础上，再对同一批历史运行 Dream。

| 分组 | 题数 | A 无插件 | B 记忆 | C 记忆 + Dream |
|---|---:|---:|---:|---:|
| **全部** | 30 | 8/30 (27%) | **26/30 (87%)** | 25/30 (83%) |
| 知识更新 | 10 | 0/10 | **10/10** | 9/10 |
| 跨会话 | 10 | 0/10 | **9/10** | **9/10** |
| 拒答 | 10 | **8/10** | 7/10 | 7/10 |

结论：

- **提升来自记忆。** 不装插件时 agent 看不到以前的会话，知识更新和跨会话的 20 题一题没答对；有了记忆，答对 19 题。
- **有记忆时拒答略差。** 不装插件的 agent 更常正确地回答“不知道”，因为它没有可以误读的笔记。
- **Dream 管的是可审阅，不是提分。** 它在这里没有提高准确率：C 比 B 多对 1 题、多错 2 题，Dream 提出的 1,137 处改动中，证据检查暂缓了 1,001 处（88%），0.27.0 已去掉这项检查。Dream 给你的是一次可以核对的整理：单独的副本，每条新事实都附原文引用，切换后还能撤销。

局限：这是固定的 30 题诊断样本（每组 10 题），不是完整的 500 题。评分用 DeepSeek 加官方 LongMemEval 判分提示词，不是官方的 GPT-4o 评委。本次运行使用 0.25.0 的代码。0.26.0 和 0.27.0 都改了 Dream 的工作方式，之后没有重跑这 30 题。[实验设置与样本](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/longmemeval/README.md)（英文） · [Dream 的时间花在哪里](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/longmemeval/DREAM-SELECTION.zh.md)

### 召回，合成用例

六个合成召回场景，每个版本各跑两次，经插件的召回钩子调用 DeepSeek Flash：

| 版本 | 附加了预期笔记 | 回答正确 |
|---|---:|---:|
| 0.21.0 | 2/12 | 6/12 |
| 0.22.1 | 12/12 | 12/12 |

0.23.1 用七个问题各跑两次复查：无关消息带入的笔记从 11 篇降到 2 篇，目标笔记仍全部选中。[配对验证](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RECALL-0.22.0.md) · [回放脚本](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/recall-passages.mjs)

### 测试套件

`npm run verify` 在 94 个测试文件中通过 862 条断言。CI 在 Windows 和 Ubuntu 上用 Node 22 与 24 运行。

## 安装

需要 DeepSeek Harness 0.2.2-rc.1 或更新版本。使用 Web 命令行安装时还需要 Node 22 或更新版本。

### Web 命令行

```bash
dsh plugin --profile web add dsh-cc-dream-memory
```

如果 `dsh` 不在 PATH 中，用 `npx`：

```bash
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

使用内置 pnpm 11 的 DSH 时，如果新版还未达到 pnpm 的最短发布年龄，按包名安装可能选到较早的版本。要明确安装本版，请运行 `dsh plugin --profile web add dsh-cc-dream-memory@0.28.0`。[pnpm 发布年龄设置](https://pnpm.io/supply-chain-security)

### 桌面版

打开 **插件** → **添加插件**，输入 `dsh-cc-dream-memory` 并安装。

如果你的版本不支持按包名安装，改为粘贴下面的发布包地址：

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.28.0/dsh-cc-dream-memory-0.28.0.tgz
```

如果安装后插件处于禁用状态，请在插件页启用它。

重启 DeepSeek Harness，然后新建会话。

## 上手

下面的命令都在会话里运行。

1. 告诉 agent 值得记住的事，或者自己保存一条：

   ```text
   /remember --type=project Release notes live in docs/releases.md
   ```

2. 新建一个会话。agent 能看到 `MEMORY.md` 的开头，召回会附加与当前消息相关的笔记，其他笔记 agent 可以按需读取。

3. 过几个会话后，启动后台 Dream 并查看进度：

   ```text
   /memory dream run
   /memory dream status <runId>
   ```

4. 在 **Dream** 标签里审阅结果，然后切换。改主意了可以撤销：

   ```text
   /memory dream switch
   /memory undo
   ```

其他命令见[命令参考](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md)（英文）或[使用手册](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/manual.zh.md)。

## 工作方式

**记忆。** 笔记是纯 Markdown，目录结构和 Claude Code 兼容：一个 `MEMORY.md` 索引，加上每个主题一个文件，类型为 `user`、`feedback`、`project` 或 `reference`。每个文件都能自己打开和修改。聊天旁边有一个 **记忆** 标签，跟随宿主的明暗主题，界面有中英文。

**自动抽取。** 默认开启。明确记忆请求和纠正可以在当轮触发。其余新增对话默认每 3 轮或空闲 60 秒后检查，纯寒暄可直接跳过。自动写入须引用当前片段里的用户原话，修改旧值时须定位对应段落并保留适用环境。系统按具体事实去重，所以同一条消息的其他内容仍可保存。

**召回。** 按标题、简介和笔记正文生成候选，每轮调用一次模型挑选，默认最多附加 3 篇。长笔记只附加命中的段落，连同标题和适用条件。聊天里会显示附加了哪些笔记，每篇都有“不相关”按钮。

**Dream。** Dream 根据过去的会话整理笔记。它作为宿主子代理运行，读取尚未复查的会话，把改动写进单独的副本。它的主要工作是提炼跨会话的教训：反复出现的错误、变通办法、做成一件事的方式以及如何验证，依据是工具结果（退出码、命令输出）而不是助手说“已修好”。它还会让笔记与实际发生的事保持一致，并让索引保持小。它能看到工具调用和结果，也能搜索本项目的其他会话。每条新事实都必须引用来源会话的原文；插件核对引文确实存在，并标出是谁说的（你、粘贴的文本、助手或工具），没有有效引文的改动会退回给 Dream 修改。切换之前你的笔记不会变；切换时先备份当前笔记，`/memory undo` 会恢复它们。自动 Dream 默认关闭。开启后，它会优先检查已受影响的笔记和 Wiki，或聚焦近期多个会话中反复出现且有新证据的主题。一次整理的结果仍等用户审阅和采纳。

**Wiki 页面。** Dream 也会写 wiki 页面：每个主题（一种工作流、一个模块、一套环境）一页，综合多条笔记和多个会话，并用 `[[文件名]]` 链接相关页面和笔记。它们是扁平的 `wiki_<主题>.md` 文件，和笔记走同样的审阅、切换与撤销。只有 Dream 能写；智能体可以读取和召回；撰写 Wiki 页面时保留来源笔记。wiki 总量不设上限；单页有上限（`wikiPageMaxChars`，8000 字符），让每页聚焦一个主题；失效链接会被拒绝。`MEMORY.md` 最多列 10 个页面（枢纽页优先），再加一行指向 `wiki_index.md`，这是插件自动生成的、按分类列出全部页面的目录。页面不能被引用为另一个页面的证据；每页记录最近一次有依据的更新，以及引用的会话事件和笔记。用户明确纠正来源笔记后，相关 Wiki 页暂时退出自动召回，直到 Dream 引用更新后的笔记并经用户采纳。**Wiki** 标签也会标出断链、孤立页、较久没更新和很少使用的页面。

## 从 Claude Code 迁移

```text
/memory import ~/.claude/projects/<你的项目>
```

导入时会读取 `MEMORY.md` 和主题文件，保留 `name`、`description`、`type`。已存在的文件和 Dream 管理的 Wiki 文件会跳过，密钥扫描照常生效。`/memory export <路径>` 可以导出 Claude Code 兼容的目录结构。

和 Claude Code 的不同之处：

| | 本插件 |
|---|---|
| 整理方式 | 先审阅副本，再切换或丢弃，带备份和撤销 |
| Dream 写入的新事实 | 必须引用会话原文 |
| 召回 | 每轮一次模型调用挑选笔记，聊天里显示附加了什么 |
| 来源 | 笔记可以列出它依赖的仓库文件；来源已失效的笔记不再被召回 |
| 用户记忆 | `user` 类型笔记由本机所有项目共享，其余仍按项目保存 |
| 单个对话 | `/memory session use off` 不加载记忆；`/memory session learn off` 让该对话不参与自动抽取和 Dream |
| 子代理 | 默认不带记忆（`subagentMemory: off`），可选 `shared` 或按代理分目录的 `own`；`own` 时 Dream 可把子代理学到的内容合并进项目笔记 |

## 适合你吗

如果你想看清并修正 agent 记住的内容，并且长期在同一批项目上工作，它比较合适。

这些情况可以看看别的插件：

- **需要向量检索或托管的记忆服务。** 本插件使用本地 Markdown 和词法排序，问题与笔记措辞差异较大时可能漏召回。`@openviking/dsh-memory-plugin`、`@honcho-ai/dsh-honcho` 和 `dsh-tdai-memory` 走的是其他路线。
- **每次写入都要审批。** 自动抽取和普通保存一样直接写入，只有 Dream 的结果会等你审阅。

## 你的数据与成本

- 记忆保存在你自己的机器上，位于 `$DSH_HOME/cc-memory/`。插件没有遥测。
- 插件保留最近 30 份 Dream 备份（每次切换前生成），回收站里的笔记 30 天后删除。
- 召回模型会收到候选简介和短片段。选中的笔记会作为上下文发给模型服务。
- Dream 会把会话文本和笔记发给你配置的模型服务，开销不小。在 LongMemEval 运行中，对约 50 场会话建立记忆并运行 Dream，每题约用 680 万输入 token，其中 93% 是缓存读取。`/memory dream estimate` 可以在运行前给出粗略估计，`/memory dream cancel <runId>` 可以停止运行。
- 符合常见密钥格式的写入会被拒绝。这是启发式检查，不能保证拦住所有密钥。详见 [SECURITY.md](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/SECURITY.md)。

## 现状

**实验性。** DeepSeek Harness 本身还是预览版，插件 API 可能变化。

- 上面的 LongMemEval 数字来自 30 题样本，Dream 在其中还没有表现出准确率提升。
- 后续版本用回放和定向用例验证。上文的 LongMemEval 数据仍来自 0.25.0。
- Wiki 的来源保护、引用和纠正有单元测试覆盖。另用进程内宿主和合成会话跑了三条真实模型验证，覆盖普通笔记、跨会话综合和纠正后的召回。
- 我们需要真实项目上长期使用的反馈。如果你试用了，欢迎[告诉我们它做对和做错了什么](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/issues/new?template=feedback.yml)。

已知局限：

- 引用只能证明会话里有这些话，不能证明从中得出的结论正确，所以切换前请审阅 Dream 的结果。
- 区分你亲手输入的文字和粘贴的文字靠启发式判断，较短的粘贴会漏过。

## 更多

- [命令参考](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md)（英文） · [更新日志](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md)
- [使用手册](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/manual.zh.md) · [架构说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/ARCHITECTURE.md)
- [评测怎么做](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/README.md)
- [参与贡献](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CONTRIBUTING.md) · [安全](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/SECURITY.md)

## 贡献者

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — 维护者。
- [Claude](https://github.com/claude) — 通过 Claude Code 提供 AI 编码协助。

## 致谢

开发过程中也使用了 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。

## 许可证

[MIT](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

这是一个独立的社区插件，与 Anthropic 或 DeepSeek 无关，也未获其认可。Claude Code 是 Anthropic 的产品。
