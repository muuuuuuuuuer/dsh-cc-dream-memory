# 常用入口和验收

## 日常使用

用 `/remember --type=project 正文` 保存约定。用 `/memory pin 文件名.md` 置顶，`/memory pin` 查看，`/memory unpin 文件名.md` 取消。每个项目可置顶三条，单行最多 180 字符，修改笔记会让旧置顶失效。共享的 user 笔记用 `user/` 前缀。

开场策略是 `systemPrompt` 的 `cc-memory-policy` section；目录、置顶、规则和 user-index 在独立的 `memory-context` context。`recallMode: off` 时两者为空，四个工具仍保留。项目历史归属跟随会话的 `workspace-root/change`，不是创建时的 `header.cwd`。

| 工具 | 参数与行为 |
| --- | --- |
| `memory_search` | `query` 默认查当前笔记。`history: true` 查当前项目历史，可组合 `command`、整数 `exitCode`、布尔 `failed`、`order: "oldest"` 或 `"newest"`。默认按相关性排序 |
| `memory_read` | `file` 可为笔记名或搜索返回的 `session#seq`。`nearby: true` 带回周围事件。助手建议只作上下文。`context` 可补充当前环境 |
| `memory_save` | 提交名称、类型和正文。可选 `sources`、`citations`。提供的引文需要能在当前会话中找到 |
| `memory_update` | 先读当前版本。局部替换需要唯一原文，修改保留历史。`recheckSources` 重新确认来源。历史材料不能覆盖现行规则 |

示例查询 `memory_search({query: "build", history: true, command: "npm", failed: true, order: "oldest"})`。复制实际命中位置再调用 `memory_read({file: "session-id#17", nearby: true})`。原始数据可能已被清理、脱敏、撤回或尚未索引。未命中不能作为从未运行的证明。

历史检索优先用宿主 `sessionQuery.searchSessions`，命令优先作为检索词。按项目和权限过滤，回读原始调用、输出和退出码。宿主不可用时兼容旧版本地索引。命中会话少不代表覆盖不完整。页数或回读受限时标记 `partial`。宿主投影缓存缺失时，回读同 ID 会话快照恢复最后一次工作区变更，归属仍未知就跳过。

远程项目按宿主 ID 和远程目录隔离。源码锚点通过 `execHosts` 读取项目真实路径内的普通文件，大小上限 1 MiB。超限、超时或服务不可用返回未知，禁止用本机同名文件替代。

笔记状态只有 `active`、`needs-review`、`historical`。`recallMode` 只提供 `agent` 与 `off`。旧 `model` 配置提示一次并回到 `agent`。自动抽取和独立召回模型设置已停用。定时草案由项目单独启用。

笔记变更成功后，调用 `runtime.invalidateMemory(project, reason, scope)` 刷新开场内容。默认只刷新同一项目存储对应的会话，`scope: "user"` 刷新所有已加载的会话。

## 委派和权限

`subagentMemory: propose` 允许子代理读取共享材料。委派会话的 `memory_save` 只提议新建 project 或 reference 笔记，省略类型时使用 project。修改已有笔记先用 `memory_read` 读取，再用 `memory_update` 提交 `expectedHash` 和正文。二者返回 `proposed: true, written: false, runId, file`。提交的引文随草案保留，采纳前重新校验。无权直接修改、删除、写入共享 user 层或自行采纳。

同名提案可由人在 Dream 页或用 `/memory dream merge <runId>` 发起合并。Dream 只为这一份文件起草，参考当前正式版本及同名提案。类型、适用范围或来源锚点不兼容时拒绝合并。确认并发布合并稿后才移除参与的原提案。

`rewind` 和 `side` 使用自身当前项目及父链中最严格的权限。子代理不作为项目历史候选。宿主关闭可选上下文时，状态中的 `injection.includeRuntimeContext` 为 false，预览为空。无法探测时为 null。

## 手动 Dream

在已打开的项目会话运行 `/memory dream run`。`--session <id>` 指定证据会话，`--memory-only` 只读笔记，`--focus "主题"` 指定方向，`--wait` 等待结果。默认最多选择最近 10 个可用会话。用 `/memory dream status` 查进度，`/memory dream cancel` 停止并丢弃工作副本。Dream 使用宿主中兼容的子代理 provider；`dreamSubagentProvider` 可指定注册名，留空使用兼容的 `spawn`，缺失或能力不足会跳过并说明原因。

在面板的 Dream 页检查逐文件 Diff、引文和来源。可采纳、暂缓或拒绝。改写已有正文、删除、用户偏好、跨层引用和作用域变更需逐项确认。来源撤回、原始引文消失、源文件或笔记版本冲突会阻止过期变更发布。`/memory undo` 撤销最近的可撤销修改。子代理调用使用宿主配置，可能产生用量。没有后台抽取或业务工具拦截。

## 定时草案和批量审阅

定时任务首次成功后保存输入指纹。后续按宿主记录的最近人工发言时间选择至多十个可用会话，核对同项目区段中的消息和工具回执，以及可读的项目笔记、Wiki 和共享笔记。输入不变时跳过工作副本和模型调用。失败或取消不推进指纹。关闭后重新启用会重新建立基线。

每轮定时任务最多 8 次模型请求（含宿主批准的重试），每次最多输出 8,192 Token，父会话上限更低时沿用较低值。运行限时 5 分钟。相同原因连续失败两次后暂停两个调度周期，最短 6 小时。到期后等下一次宿主投递，成功时清除失败记录。手动运行不受这些限制，也不改定时进度。

`/memory dream schedule 24` 为当前项目指定每 24 小时一次的宿主任务。也可在 Dream 页查看、调整和关闭。本地有会话创建能力时使用宿主 `new_once` 独立会话。远端或旧宿主使用当前会话，切换目标后重新设置周期即可重绑。旧任务也可这样迁移。用 `/memory dream schedule status` 查询，`/memory dream schedule off` 删除。数值为正整数小时。独立的单条提醒在宿主进入模型前核对投递凭证并消费。混合消息或不支持拦截的宿主仍按普通会话处理。起草和普通回复可能产生模型用量。插件只认本项目登记的任务和宿主回执。关闭学习、隔离、宿主只读、插件关闭、已有待审 Dream 时跳过起草。已创建的宿主任务需显式关闭。

快捷批量包括同节完全相同的段落和普通列表项去重、仅刷新已验证的源码指纹、附完整工具回执的补充。模型短说明与回执分开显示，回执校验不能证明说明语义正确。删除文件始终需确认。采纳时核验草案版本、原始命令、退出码、输出与权限。普通提案及受保护项目留在队列中。可用 `/memory undo` 撤销最近一次采纳或更新的用户更正。

## 本机 HTTP

面板与宿主用 `/status` 的 `uiApi` 核对接口版本。当前为 6。升级后若仍连接旧宿主，重启宿主并重新打开面板。前缀 `/api/cc-memory`。使用本机 bridge 提供的令牌，随请求带上当前 `sessionId`。`sourceSession` 只限定 Dream 的材料，不替代当前会话身份。

| 路由 | 用途 |
| --- | --- |
| GET `/status`、`/file`、`/search` | 面板状态、笔记和目录。`view=opening` 在注入关闭时返回空预览 |
| GET `/history` | `q` 加上述工具筛选条件，或 `reference` 精确回读。`partial` 表示覆盖有限 |
| POST `/pin` | `file`、`pin`，置顶还需要 `expectedHash` |
| GET `/dream-diff`、`/dream-history` | 按 `runId` 和 `file` 看变更，查询已发布记录 |
| POST `/dream` | `action` 支持 start、run、status、cancel、batch、switch、discard、undo、schedule、merge。schedule 的 `hours` 为正整数字符串或 `off`，merge 使用 `runId`。batch 只传 runId，后端按已封存的证明选取快捷项。switch 使用 `runId`、`confirm`、`reject` 和 `defer` |
| POST `/dream-models` | `provider`、`model` 和可选 `dreamSubagentProvider`，空字符串恢复默认执行器 |
| POST `/toggle` | `enabled`、`autoMemoryEnabled`、`recallMode` |

## 日常验收

1. 在两个同项目会话分别记录失败和恢复，并加一条未执行的建议。按命令、退出码与时间查找，逐条比对原始回执，确认隔离会话不可见。
2. 用显式命令保存并置顶，检查新会话收到的正文、修改后失效和隐私控制。模型遵守率另用真实任务统计。
3. 检查首轮注入低于 800 Token、默认静默模型调用为零。记录分词器，单独报告用户自定义长规则。真实任务成功率和额外调用次数需配对无记忆基线，单元测试无法替代。
4. 按 `src/*.js` 统计物理行数，用相同序列化格式比较项目状态大小。构建后运行 `npm run verify`，含模块边界和入口回归。
