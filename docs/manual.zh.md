# 项目记忆使用手册

[安装与第一次使用](../README.zh.md) · [工具、命令与手动 Dream](INTERFACES.md) · [备份和恢复](commands.md)

- 笔记页管理正文、历史、置顶和 Wiki。用 `/remember` 明确保存仓库中找不到的约定。默认共享 user 笔记，项目私有信息用 project 类型。
- 历史页按命令、退出码和先后顺序找原始回执。点开命中项核对输出与上下文。关闭学习或隔离的来源不会参与检索。
- Dream 页用于定期清理重复笔记、过期做法和整理 Wiki。默认手动运行。在 Dream 页设置周期或用 `/memory dream schedule 24` 让宿主每 24 小时起草，`/memory dream schedule off` 关闭。启用 `subagentMemory: propose` 后可在同页审阅子代理的新建或修改提案，用 `/memory dream merge <runId>` 合并同名提案。先检查 Diff 再决定采纳。不希望提供会话记录时使用 `/memory dream run --memory-only`。
- 设置页选择按需查阅或关闭首轮注入。关闭注入仍能使用工具。用 `/memory session isolate on` 隔离当前会话。

## 排查

记忆缺失先确认项目根目录、会话隔离和文件状态，再核对当前版本、置顶与引用来源。同步或手工编辑后，旧哈希会失效。遇到版本冲突时重新读取文件并核对差异。需要迁移前先用 `/memory export --format=full <路径>` 备份。
