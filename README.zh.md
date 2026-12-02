# dsh-cc-dream-memory

**让 DeepSeek Harness 记住上次怎么解决这个问题。**

带来 Claude Code 式自动记忆和 Dream。用可编辑的 Markdown 保存项目记忆，审阅 Dream 从历史会话整理的经验，在 Wiki 查阅带来源的排障和发布指南。

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) · [English](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.md)

## 约一分钟，试一次跨会话召回

DSH 桌面版打开 **插件 → 添加插件**，输入 `dsh-cc-dream-memory`。DSH Web 使用下列命令。

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

安装后，把两条有冲突的 Cedar CI 记录导入示例工作区，在新会话里问「上次怎么修的？」DSH 会找回现行修法、验证命令和事故复盘原文。[下载示例工作区](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true) · [试用步骤](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.zh.md)

<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/ci-recall-demo.gif" alt="DSH Web 实录，新会话召回 Cedar CI 的现行修法并展开来源原文">

录屏使用公开 npm 版插件和 DeepSeek Flash，在 DSH Web 实际运行。[高清录屏](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.mp4)

## 0.29.0 的主要更新

- **Dream 按证据审阅。** 界面区分「找到原文」「用户确认」和「已对照当前来源」。一份笔记里有存疑陈述时，有独立证据的段落可以单独处理。反转规则或改动适用范围需要明确确认。采纳前会备份，采纳后可以撤销。
- **Wiki 成为项目手册。** 常见任务需要综合多份记录时，Dream 按任务创建指南，写清适用条件、步骤、例外和验证方式。来源变化后，相关指南退出自动召回。改动无关段落不会清除待复核状态。
- **召回能看到结果和原因。** 候选排序同时看正文和常见同义表达。正文裁剪时尽量带上适用条件，选择器输出截断会在原时限内重试一次。开启会话隔离也能阻止进行中的召回把笔记附进聊天。
- **完整备份和安全恢复。** 快照包含项目笔记、Wiki、来源版本、核验记录、规则和所配置的全局用户记忆。默认导入保留本地同名文件，Windows 上仅大小写不同也不会覆盖。显式覆盖时按备份恢复来源信息。
- **未完成的工作可继续。** 同一条消息有多项更正时，自动抽取遗漏的部分留给 Dream 复查。Dream 达到配置的 token 预算后可以暂停，并从检查点继续。

[完整更新日志](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md#0290-2026-12-01)

## DeepSeek Harness 运行截图

在会话里打开 **记忆 → Wiki**，即可查看指南的适用条件、验证步骤和引用的笔记。[Wiki 运行截图](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-wiki-0.29.0.png) · [插件已启用并正在运行的界面](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-plugins-0.29.0.png)

## 安装

需要 DeepSeek Harness 0.2.2-rc.1 或更新版本。使用 Web 命令行时需要 Node 22 或更新版本。

如果 `dsh` 不在 PATH 中，可以用 `npx` 安装。

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

如需指定本版，运行 `dsh plugin --profile web add dsh-cc-dream-memory@0.29.0`。

桌面版打开 **插件 → 添加插件**，输入 `dsh-cc-dream-memory`，也可以粘贴这个 GitHub 发布包地址。

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.29.0/dsh-cc-dream-memory-0.29.0.tgz
```

启用插件，重启 DeepSeek Harness，然后新建会话。

## 如何使用

- 用 `/remember --type=project 发布说明在 docs/releases.md` 保存一条项目记忆。在 **记忆** 里查看和编辑，聊天里可查看本轮附带的笔记。
- 用 `/memory dream run --focus "CI 故障排查与验证"` 整理指定任务。在 **Dream** 查看证据并采纳所选改动，在 **Wiki** 打开已采纳的指南。用 `/memory undo` 撤销上次采纳。
- 用 `/memory session isolate on` 关闭本会话的记忆使用、学习和记忆工具。
- 用 `/memory export <路径> --format=full` 创建完整备份，用 `/memory import <路径>` 恢复。可以用 `/memory import ~/.claude/projects/<项目>` 导入 Claude Code 记忆。

记忆保存在本机的 `$DSH_HOME/cc-memory/`。启用模型功能时，召回会把候选片段发给所配置的模型服务，Dream 会发送所选的会话和笔记。自动 Dream 默认关闭。

## 测试结果

三组共用同一份抽取快照，使用 DeepSeek Flash 回答同样的 10 道合成题。

| 指标 | 普通笔记 | 普通笔记 + Dream | 普通笔记 + Dream + Wiki |
|---|---:|---:|---:|
| 答对题数 | 3/10 | 9/10 | 9/10 |
| Wiki 指南提案 / 采纳 | — | — | 2 / 0 |
| 自动召回 / 主动打开 Wiki 的题数 | — | — | 0 / 0 |
| 每题平均主动读取次数（`memory_read`） | 1.80 | 1.50 | 1.50 |
| 每题平均查询 token（召回与答题） | 7,655 | 5,647 | 6,067 |

完整评测中，两页 Wiki 均被暂缓。修复最后一项引文误判后，用同一批普通笔记定向复测，**采纳 2 页，答对 3/3**。其中两题自动召回 Wiki，三题都主动打开了指南。[逐题结果与评测范围](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/wiki-benefit/RESULTS-0.29.0.md)

发布 CI 在 Windows 和 Ubuntu 上使用 Node 22、24 均通过。[CI 运行结果](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/runs/46809054986)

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
