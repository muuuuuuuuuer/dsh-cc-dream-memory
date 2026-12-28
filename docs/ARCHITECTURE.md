# 代码导航

版本来自 `package.json` **0.39.0**。入口 `index.js` 只装配插件。前端入口 `web/entry.js`，发布文件 `client.js` 由 `npm run build` 生成。

## 从使用入口定位

| 入口 | 调用方向 | 边界 |
| --- | --- | --- |
| 会话开场 | inject → opening → opening-pins、store | 稳定策略进 `systemPrompt.section`；目录、置顶、规则在独立 `memory-context` 上下文。`recallMode` 为 off 时不注入，四个工具仍可调用 |
| 检索与阅读 | tools → tool-read → tool-evidence → project-sessions、tool-results | 仅同项目、未隔离的可用会话。按会话和序号回查原文，工具调用需配对结果 |
| 显式保存与更正 | tools → tool-save、tool-update → tool-write → store | 校验引文、密钥、路径、版本。`recheckSources` 用于复核来源。共享笔记用 `user/<file>` 定位 |
| 面板 | http → status → notes、settings、dream、backups | 四个视图共用服务。命令直接调用本地服务。业务工具没有执行前后拦截 |
| 委派提案 | tool-save、tool-update → agent-proposal → state-dream | propose 在独立待审目录起草新建或基于已读版本的修改。作者、祖先和引文随提案保存。同名提案由人工发起合并，提交合并稿时原子更新队列 |
| 定时起草 | commands → dream-schedule → DSH schedule → session/event → runtime.startDream | 按项目默认关闭，支持全局总开关 `dreamScheduleEnabled` 与最少变化会话门槛。支持 new_once 时使用独立项目会话，单条投递通过 agent/pre-step 核对宿主回执后独立起草。混合任务和旧宿主走 session/event。持久化去重 |
| 起草 | dream-agent → dream-review → dream-signals、dream-subagent、dream-workspace → dream-shadow | 手动或宿主定时请求启动受限子代理。零 LLM 预提取新会话工具回执中的隐式踩坑线索；定时起草在小规模项目下隐藏 Wiki 工具结构；短版本前缀校验减少提交失误。`wiki_index.md` 随笔记生成 |
| 审阅和撤销 | status-dream → runtime-background → dream → dream-shadow → store-publication、store-restore | 人工选择或开启 `dreamAutoApplyLowRisk` 仅自动采纳低风险核验项，核对来源及副本哈希，在写事务中发布。失败回滚，撤销前检查后续改动 |

## 存储和迁移

项目以 Markdown 为主。`MEMORY.md` 和 Wiki 目录可重建。仓库源文件变更、引用笔记变更均会提示复核。归档优先于复核，其余笔记有效。打开页面或保存笔记不会启动 Dream。

`.state.json` 保留待审副本、最近运行结果、更正版本和切换恢复凭据。旧归因、曝光、抽取游标和覆盖进度不再写入。无法解析的状态保留备份，`stateRecovery` 记录恢复位置。`.session-flags.json` 独立保存隔离和学习开关。旧置顶可从 `.verification.json` 读回，修改后写 `.pins.json`。不会批量删除本机数据。独占锁失败时不再降级为无锁运行。

远程项目使用 `hosts/remote-<sha256>`，输入为宿主 ID 与远程目录。禁用本机共享笔记、全局规则和本机源码探测。切换执行宿主时截断历史回读范围。远端源码通过宿主 execHosts 在目标机解析真实路径和文件，缺少注册或不可读时返回 unknown。离线投影缺失时回读宿主原始会话，只有日志身份和执行宿主可确认才参与检索。分支读取排除继承事件，父链学习和隔离限制传递到后代。

笔记检索先过滤不可见、已撤回和过时的内容，再用同一版笔记计算词频和候选。`src/search-query.js` 编译查询和字段匹配规则。`src/search-glossary.js` 只在当前存储层临时解析与问题相关的中英对照和缩写，单词未命中时可建议唯一的近似标题拼法。`src/search-evidence.js` 检查标识符、作用域、独立匹配和主模型传入的同义表达组。Wiki 只补充一层有实际匹配的来源，无法绕过显式约束。项目层和共享层使用同一排序规则。`src/search-passages.js` 按命中位置生成复核片段，保留可引用原文字段的边界，并为超长目录中的不同主题和时期分配名额。

前台 `memory_search` 用 `src/search-links.js` 在同一层已授权的当前笔记中寻找下一跳，按文件、标题和连接词给出待查指针，并随返回附带总命中数 `total`、已扫描可见笔记数 `searchedNotes`、本会话已读同版本标记 `alreadyRead`/`allHitsRead` 与同结果重复查询标记 `repeatedQuery`，减少重复检索。`memory_read` 读取带 `use.run` 的当前项目笔记时，还会检查本地已缓存且有权限的 `.tool-observations` 索引，若该笔记更新后存在未恢复的命令失败，返回 `recentRunFailure` 并将适用性降级为 `verify-first`。开场目录在超限时按 `src/store-index.js` 的时间衰减读取分（30 天宽限后 60 天半衰期）与修改时间交替排序，防止陈旧高读笔记长期占满开场槽位。主模型读取或用新实体继续搜索。只有显式开启 `semanticReview` 且存在证据缺口、候选竞争，或非标识符查询在词法层零命中/仅弱命中时，`src/search-review.js` 才向所选复核模型发起一次无工具请求（零命中或仅弱命中时合并路由最多 32 条紧凑摘要目录）。导航查询跳过复核，保留中间证据。模型只收到查询和编号片段，输出必须是已提供的编号和连续原文。插件复查版本、会话和来源权限。默认关闭，详见[接口说明](INTERFACES.md)。

历史查找先按项目和权限过滤。有 `sessionSearch` 时只传获准的会话 ID 和用户消息、工具调用及回执字段，不读思考或助手回复。会话投影记录是否有回执和 PTC 子调用，按剩余名额轮换补查，避免索引截断导致漏查。索引未完成或不可用时保留有效提示，继续尝试 `sessionQuery.searchSessions` 和兼容索引。宿主片段只能选出候选，原始事件才可用作证据。

用户通过 `/remember --workspace` 显式写入共享层。按宿主工作区 ID 单独存储，读取时重新检查会话归属和本机目录成员资格。模型只可查阅。项目关联、Dream 与个人层保持原有目录和权限边界，不自动迁移历史。

选定候选后每次最多回查 24 个会话，缓存命中的复核也计入。项目归属判断在此之前，宿主缺少目录投影时可能单独读日志确认归属。候选超限或日志不可读时，即使零命中也报告覆盖不完整。后台启动、转入后台、超时、停止等没有完整结果的 Shell 回执不能推断成功。兼容索引版本 7 按需重建，不改宿主日志。

宿主 `sessionData` 维护会话访问过的本地目录和是否有 PTC 回执，供筛选候选使用。读取时重新按原始 `workspace-root/change` 事件划分区段。同一项目内切换子目录保留历史，跨本地项目只返回目标项目的区段，切换执行宿主仍截断旧历史。检索、Dream 和发布复核共用 `projectSessions().readEvents`。当前会话直接引用也经过 `ownEvents`。PTC 开始和结束事件按调用身份、工具名和参数配对，保留原始序号，排除程序自己打印的外层回执。

Dream 在子代理作用域内使用宿主 `restrict`、`setRoot` 和 `guard`。后两者在宿主提供对应接口时分别过滤工具声明和拒绝越界调用。支持 `outputSchema` 的宿主使用四个 Dream 工具和 `structured_output`。移除该能力字段的新版宿主只允许四个 Dream 工具，要求最后一次有效 `dream_submit` 带 `done: true` 并正常结束。显式拒绝该能力的旧提供方仍不可用。起草前 `src/dream-signals.js` 对未审阅的新会话离线扫描 `physicalToolResults()`，零模型成本提取「失败 → 恢复」及重复失败的脱敏踩坑线索写入提示，仍要求模型回读原始回执后才能引用。`src/dream-workspace.js` 返回 16 位短版本号并兼容 12 位以上前缀或完整 SHA-256 乐观锁。定时起草在项目非 Wiki 笔记少于 `wikiMinNotes` 且无既有 Wiki 页时自动以 `scope: 'notes'` 隐藏 Wiki schema；并按全局开关 `dreamScheduleEnabled` 与 `minSessions` 双门槛节流。开启 `dreamAutoApplyLowRisk` 时，`src/runtime-background.js` 仅对宿主核验通过的 `receipt`/`duplicate`/`anchors` 低风险项调用 `switchDream({ batchOnly: true })` 自动发布并保留 `.dreams/` 备份供 `/memory undo` 撤销，高影响项继续留在待审队列。Dream 写入或修改引用来源笔记的 Wiki 页时，`src/wiki.js` 会强制校验来源的 `env`/`not_env`/`avoid` 结构化约束不被丢弃，并将可能遗漏的 `Applies when` 标识条件记入高风险提示。定时起草遇有未开始审阅的旧定时草案且输入已变化时，仅在新一轮成功后原子替换旧草案并清理旧目录；失败或人工/部分已审草案均保持不变。重试通过宿主的 `agent/request-error` 或 `agent/request-finish` 计入定时请求上限。失败和取消保留可取得的用量，缺少报告时显示未知。

## 模块清单

| 职责 | 文件 |
| --- | --- |
| 宿主能力边界 | `src/model-slot.js` 解析独立模型 · `src/workspace-notes.js` 限定共享笔记 · `src/session-deletion.js` 响应确认删除 · `src/status-sidebar.js` 提供批量状态 |
| 装配、配置与项目上下文 | `src/build-id.js` · `src/config.js` · `src/identity.js` · `src/log.js` · `src/meta.js` · `src/paths.js` · `src/runtime-background.js` · `src/runtime-config.js` · `src/runtime.js` · `src/session-cwd.js` · `src/session-kind.js` · `src/session-lineage.js` · `src/remote-sources.js` |
| 首轮规则与置顶 | `src/inject.js` · `src/opening-pins.js` · `src/opening.js` · `src/rules.js` |
| 命令和本机 HTTP 面板 | `src/commands.js` · `src/http.js` · `src/status-backups.js` · `src/status-common.js` · `src/status-dream.js` · `src/status-notes.js` · `src/status-settings.js` · `src/status.js` |
| 按需读写和原始回执 | `src/citation.js` · `src/git-ignored.js` · `src/history-candidates.js` · `src/project-sessions.js` · `src/session-events.js` · `src/tool-common.js` · `src/tool-evidence.js` · `src/tool-read.js` · `src/tool-results.js` · `src/tool-save.js` · `src/tool-update.js` · `src/tool-write.js` · `src/tools.js` |
| 整理与发布 | `src/agent-proposal.js` · `src/dream-risk.js` · `src/dream-schedule.js` · `src/dream-signals.js` · `src/dream-agent.js` · `src/dream-review.js` · `src/dream-run.js` · `src/dream-shadow.js` · `src/dream-subagent.js` · `src/dream-workspace.js` · `src/dream.js` |
| Markdown 文件、目录、搜索与备份 | `src/frontmatter.js` · `src/import-export.js` · `src/metrics.js` · `src/recall-aliases.js` · `src/retrieval-terms.js` · `src/store-catalog.js` · `src/store-files.js` · `src/store-format.js` · `src/store-index.js` · `src/store-notes.js` · `src/store-publication.js` · `src/store-restore.js` · `src/store-search.js` · `src/store.js` |
| 证据、范围、引用和写入边界 | `src/memory-applicability.js` · `src/memory-body.js` · `src/memory-source-policy.js` · `src/memory-version.js` · `src/policy.js` · `src/secrets.js` · `src/sources.js` · `src/trust.js` · `src/user-layer.js` · `src/wiki-citations.js` · `src/wiki-reference.js` · `src/wiki.js` · `src/write-review.js` |
| 状态与文件事务 | `src/async-io.js` · `src/atomic-file.js` · `src/lock.js` · `src/state-dream.js` · `src/state-format.js` · `src/state.js` |

运行 `npm run verify` 检查模块可达性、依赖方向、客户端产物与测试。验收说明见 [接口文档](INTERFACES.md)。
