# 常用入口和验收

## 日常使用

用 `/remember --type=project 正文` 保存约定。用 `/memory pin 文件名.md` 置顶，`/memory pin` 查看，`/memory unpin 文件名.md` 取消。每个项目可置顶三条，单行最多 180 字符，修改笔记会让旧置顶失效。共享的 user 笔记用 `user/` 前缀。

| 工具 | 参数与行为 |
| --- | --- |
| `memory_search` | `query` 默认查当前笔记。`history: true` 查当前项目历史，可组合 `command`、整数 `exitCode`、布尔 `failed`、`order: "oldest"` 或 `"newest"`。默认按相关性排序 |
| `memory_read` | `file` 可为笔记名或搜索返回的 `session#seq`。`nearby: true` 带回周围事件。助手建议只作上下文。`context` 可补充当前环境 |
| `memory_save` | 提交名称、类型和正文。可选 `sources`、`citations`。提供的引文需要能在当前会话中找到 |
| `memory_update` | 先读当前版本。局部替换需要唯一原文，修改保留历史。`recheckSources` 重新确认来源。历史材料不能覆盖现行规则 |

示例查询 `memory_search({query: "build", history: true, command: "npm", failed: true, order: "oldest"})`。复制实际命中位置再调用 `memory_read({file: "session-id#17", nearby: true})`。原始数据可能已被清理、脱敏、撤回或尚未索引。未命中不能作为从未运行的证明。

笔记状态只有 `active`、`needs-review`、`historical`。`recallMode` 只提供 `agent` 与 `off`。旧 `model` 配置提示一次并回到 `agent`。自动抽取、自动 Dream 和独立召回模型设置已停用。

笔记变更成功后，调用 `runtime.invalidateMemory(project, reason, scope)` 刷新开场内容。默认只刷新同一项目存储对应的会话，`scope: "user"` 刷新所有已加载的会话。

## 手动 Dream

在已打开的项目会话运行 `/memory dream run`。`--session <id>` 指定证据会话，`--memory-only` 只读笔记，`--focus "主题"` 指定方向，`--wait` 等待结果。默认最多选择最近 10 个可用会话。用 `/memory dream status` 查进度，`/memory dream cancel` 停止并丢弃工作副本。

在面板的 Dream 页检查逐文件 Diff、引文和来源。可采纳、暂缓或拒绝。涉及删除需明确确认。来源撤回、原始引文消失、源文件或笔记版本冲突会阻止过期变更发布。`/memory undo` 撤销最近的可撤销修改。子代理调用使用宿主配置，可能产生用量。没有后台抽取、定时整理或业务工具拦截。

## 本机 HTTP

面板与宿主用 `/status` 的 `uiApi` 核对接口版本。当前为 6。升级后若仍连接旧宿主，重启宿主并重新打开面板。前缀 `/api/cc-memory`。使用本机 bridge 提供的令牌，随请求带上当前 `sessionId`。`sourceSession` 只限定 Dream 的材料，不替代当前会话身份。

| 路由 | 用途 |
| --- | --- |
| GET `/status`、`/file`、`/search` | 面板状态、笔记和目录。`view=opening` 在注入关闭时返回空预览 |
| GET `/history` | `q` 加上述工具筛选条件，或 `reference` 精确回读。`partial` 表示覆盖有限 |
| POST `/pin` | `file`、`pin`，置顶还需要 `expectedHash` |
| GET `/dream-diff`、`/dream-history` | 按 `runId` 和 `file` 看变更，查询已发布记录 |
| POST `/dream` | `action` 支持 start、run、status、cancel、switch、discard、undo。switch 使用 `runId`、`confirm`、`reject` 和 `defer` |
| POST `/toggle` | `enabled`、`autoMemoryEnabled`、`recallMode` |

## 日常验收

1. 在两个同项目会话分别记录失败和恢复，并加一条未执行的建议。按命令、退出码与时间查找，逐条比对原始回执，确认隔离会话不可见。
2. 用显式命令保存并置顶，检查新会话收到的正文、修改后失效和隐私控制。模型遵守率另用真实任务统计。
3. 检查首轮注入低于 800 Token、默认静默模型调用为零。记录分词器，单独报告用户自定义长规则。真实任务成功率和额外调用次数需配对无记忆基线，单元测试无法替代。
4. 按 `src/*.js` 统计物理行数，用相同序列化格式比较项目状态大小。构建后运行 `npm run verify`，含模块边界和入口回归。
