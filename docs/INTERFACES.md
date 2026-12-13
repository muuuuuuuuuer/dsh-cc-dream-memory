# 插件接口契约

本文按调用入口说明当前实现。模块分工、数据目录和排查顺序见[架构](ARCHITECTURE.md)。文中配置指运行时实际读取的值。

## 插件与项目

`index.js` 导出的 `apply(ctx, rawConfig)` 交给宿主管理。测试和嵌入调用 `createMemoryPlugin(ctx, rawConfig, { tuning })`，得到 `{ runtime, dispose }`。卸载时等待 `dispose()`，它请求取消后台任务、移除订阅、等待排空并释放工具。注册失败时先检查宿主服务与日志。

| 接口 | 调用约定 |
|---|---|
| `runtime.config`、`setOverrides(patch)` | 读取实时配置。宿主可编辑的字段交给配置编辑器，本地覆盖项保存在记忆根目录的 `.plugin-state.json`。 |
| `forAgent(agent)`、`forSessionId(id, cwdHint)` | 异步解析会话项目。无可用上下文时不能猜测写入目标。 |
| `identityFor(workspaceDir)`、`storeFor(workspaceDir)` | 前者解析身份，后者异步返回项目上下文，包含 `paths`、`store`、`state`。显式项目 ID 或工作区标记可覆盖按路径生成的身份。 |
| `userContext(pctx)`、`sessionFlags(pctx, id, agent)` | 读取可选共享层和当前会话权限。关闭学习会限制取材，隔离会阻止自动记忆及记忆工具。 |
| `invalidateMemory(project, reason, scope = 'project')` | 项目写入通知 `{ projectStore: project.store, reason }`，用户层写入通知全部会话。按实际写入作用域调用。 |
| `invalidateInjection(sessionId, reason)`、`invalidateAllInjections(reason)` | 分别通知单会话和全局。用 `onInvalidate(listener)` 订阅并保留返回的注销函数。通知是重建判断的输入，快照可能继续复用。 |
| `track(promise)`、`drain()`、`disposeSignal` | 登记后台工作，等待已跟踪的任务完成，向可取消操作传递卸载信号。 |

`buildPaths` 默认使用 `$DSH_HOME/cc-memory`，没有指定宿主目录时使用用户主目录下的 `.dsh`。项目位于 `projects/<projectDirName>`。输入的笔记名必须是允许的单文件名。使用工具返回的引用访问共享层，不自行拼接磁盘路径。

### 配置和预算

| 字段 | 默认值和作用 |
|---|---|
| `enabled`、`autoMemoryEnabled` | 均为 `true`。总开关关闭后仍可读状态和重新开启。环境变量 `CLAUDE_CODE_DISABLE_AUTO_MEMORY` 为 `1`、`true`、`yes` 或 `on` 时关闭自动记忆并把召回设为 `off`。 |
| `recallMode` | 默认 `agent`，模型通过开场目录和工具按需读取。`model` 使用独立的自动选择与交付分支。`off` 不自动选择。 |
| `recallWaitMs`、`recallProvider`、`recallModel` | 等待预算默认 2500 毫秒，供应商和模型默认空字符串。等待预算与选择器超时分别控制。 |
| `userMemory`、`subagentMemory` | 默认分别为 `global`、`off`。用户层有独立存储，普通委派会话按配置限制权限。 |
| `autoExtract`、`autoDreamEnabled` | 默认分别为 `true`、`false`。后台抽取和自动整理分别控制。 |
| `dreamAnalyzerProvider`、`dreamAnalyzerModel` | 默认均为空，沿用会话模型。指定时两者成对填写。 |

`src/config.js` 的 `TUNING` 还定义内部上限。默认索引 200 行和 25 KiB，单条内容 128 KiB。抽取默认每 3 轮或空闲 60 秒检查，单次最多 5 项。兼容模式默认选择器超时 6000 毫秒，自动召回预算 12000 字符。可配置项以 `index.js` 的 Schema 为准。

## 前台四个工具

普通会话使用下表的注册名。调用结果先读 `ok` 和 `error`，写入再看 `written`、`unchanged`、`deleted` 和 `scope`。例如 `ok: true, written: false` 可以表示内容未变。仅在评测配置 `evalMode` 下才额外注册 `memory_eval_dream`。

| 名称 | 输入与输出 |
|---|---|
| `memory_search` | 必填 `query`，可选 `limit`（1–100）、`type` 和 `history`。类型可选普通四类或 `wiki`。历史检索受来源授权限制。按返回的引用读取详情。 |
| `memory_read` | 必填 `file`，可传笔记引用或 `session#seq`。可选 `nearby`、`context`。笔记返回当前正文、`hash`、`applicability`，以及适用时的 `sourcesCheck`、`wikiModifiedSources`、`wikiNeedsReview` 等。历史和执行观察不混入当前事实。 |
| `memory_save` | 必填 `name`、`content`。可选 `type`、`description`、`sources`、`duration`、`use`、`citations` 和兼容字段 `historical`。类型为 `user`、`feedback`、`project`、`reference`，默认 `user`。带项目源码来源的用户笔记留在项目。 |
| `memory_update` | 必填 `file`。用 `content` 替换正文，配合 `old_text` 只替换唯一匹配的段落。可传 `expectedHash`、`name`、`description`、`why`、`sources`、`recheckSources`、`superseded_by`、`use`、`duration`、`citations`，或用 `delete: true` 移入回收站。普通工具不能直接编辑 Wiki。 |

- **版本**。先读再替换正文。显式 `expectedHash` 优先，否则使用当前会话的读取回执。缺回执会返回 `READ_REQUIRED`。发生版本冲突后重读，仅重做仍然必要的改动。替换 `use` 或 `sources` 时保留仍有效的成员。
- **时间范围**。`duration` 可取 `lasting`、`once`、`historical`。单次写入返回 `SINGLE_USE`。保存历史事实需要有效用户引文，历史更新不能将当前规则隐藏。长期标记不能取消证据或权限检查。
- **适用条件**。`use.kind` 可取 `procedure` 或 `snapshot`。数组字段有 `env`、`not_env`、`run`、`lookup`、`verify`、`edit`、`avoid`。环境枚举为 `staging`、`production`、`preview`、`local`。`run` 填实际命令或 `<tool> <action>`，条件查询的触发条件与来源放到 `lookup`。
- **引文**。`citations` 为 `{ quote, seq? }` 数组，核验说话人和可见原文。核验成功只证明引文存在。仓库来源使用相对路径或 `path#symbol`。确认文件依据仍成立后才用 `recheckSources: true`。
- **自动抽取**。内部写入必须引用当前片段的用户原话。执行步骤要逐项出现在单条引文中，不允许跨引文拼接。内部 `edits` 是 `{ old_text, content }` 数组，分别返回已采纳和保留待处理的修改。抽取器无删除、绕过版本、复核源码或生成 Wiki 的权限。

## 命令与本机 HTTP

`/remember [--type=…] [--force] <text>` 显式记录。`/memory` 默认显示状态，支持 `status`、`pin`、`unpin`、`session`、`undo`、`import`、`export` 和 `dream`。命令的 Dream 动作有 `run`、`status`、`resume`、`cancel`。草稿审阅在面板完成。

HTTP 前缀为 `/api/cc-memory`。要求本机回环 Host 和本地连接。同源页面先调用 `GET /bridge`，其他请求通过 `x-cc-memory-token` 请求头传回令牌，写请求还要通过同源检查。请求体使用 JSON，上限 256 KiB。项目接口在 GET 查询串或 POST 请求体里传 `sessionId`。省略时仅能自动选择唯一已打开的项目。检查 HTTP 状态和 JSON 中的 `ok`，业务拒绝也可能返回 HTTP 200。Dream 还需检查内层 `result.ok`。

| 方法和相对路径 | 参数及用途 |
|---|---|
| GET `/bridge` | 返回 `base` 和 `token`。禁止记录或分享令牌。 |
| GET `/status` | 省略 `view` 返回完整状态。`global` 查询全局，`panel` 省略覆盖明细，`chip` 查询状态条，`opening` 预览开场，`dream-coverage` 查询覆盖。 |
| GET `/log` | `lines` 指定日志尾部行数。 |
| GET `/file`、`/file-history` | `file` 指定笔记，分别读取当前文件和历史。 |
| GET `/search` | `q`、`scope`、`limit`、`offset`、`type` 和 `history`。历史用 `1` 或 `true`。 |
| POST `/file` | 新建提供 `name`，可传 `type`、`description`、`content`。编辑已有笔记必须传 `file` 和 `expectedHash`，可请求 `recheckSources`。 |
| POST `/merge`、`/delete` | 合并传 `files` 和目标元数据。删除传 `file`。 |
| GET 或 POST `/rules` | 读取规则，或写入 `scope`（`global` 或 `project`）和 `text`。 |
| POST `/toggle` | 提交至少一个有效开关或 `recallMode`。布尔开关为 `enabled`、`autoMemoryEnabled`、`autoDreamEnabled`、`autoExtract`。 |
| POST `/session-flags` | `sessionId`、`key`（`learn` 或 `isolate`）、布尔 `value`。 |
| POST `/recall-dismiss` | `sessionId`、`file` 和可选 `scope`（`project` 或 `user`），只影响当前会话。 |
| GET 或 POST `/dream-models` | 读取可用模型，或写入 `provider`、`model`。两项都为空时恢复沿用会话模型。 |
| GET `/dream-history`、`/dream-diff` | 查询运行历史，或用 `runId` 和 `file` 查询待审差异。 |
| POST `/dream` | 通过下节的 `action` 选择操作。 |
| GET `/backups`、`/trash` | 列出备份和回收站批次。 |
| POST `/restore` | `kind` 为 `backup` 或 `trash`，传批次 `id` 和可选的 `file`。 |
| POST `/import`、`/export` | 导入用 `sourceDir`，导出用 `targetDir`。`format` 可取 `claude`、`full`。导入还支持 `auto`，完整备份可显式设置 `overwrite`。 |

## Dream 生命周期与审计

- `estimate` 估算范围，`start` 返回启动信息，`run` 等待本轮结果。可指定 `focus` 或 `noSessions`。运行时的 `startDream` 返回值可带进程内 `done` Promise，HTTP 不序列化该 Promise。
- `status` 查询进度，`cancel` 请求停止，`resume` 按检查点续跑。HTTP 的 `resume`、`switch`、`discard` 必须传 `runId`。
- `switch` 在审阅门检查版本、依赖和引文。可提交文件名数组 `reject`、`defer`、`confirm`。明确放行但缺来源的文件列在 `confirmedWithoutSource`。`discard` 放弃本轮副本。`undo` 优先恢复最近可撤销的人工更正，其后才是 Dream 批次。
- `sessionsOffered` 表示提供的会话数。`sessionsRead` 表示实际交付过原文的会话数，可能只读了一部分。`sessionsScreened` 表示仅通过完整摘要筛过并登记跳过的会话数。`sessionsReviewed` 统计完成登记，`sessionsPartial` 单列部分覆盖。不要把几个计数相加作为覆盖率。旧运行记录缺失的计数不能反推实际阅读量。
- `skipped_sessions` 中既没读过也没完整展示摘要的 ID 不能登记完成。排查时沿运行清单、分页交付、待审队列与最终决定核对。面板的运行历史和单次状态共用 `summarizeRun`。
