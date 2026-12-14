# 代码导航

版本来自 `package.json` **0.36.0**。入口 `index.js` 只装配插件。前端入口 `web/entry.js`，发布文件 `client.js` 由 `npm run build` 生成。

## 从使用入口定位

| 入口 | 调用方向 | 边界 |
| --- | --- | --- |
| 会话开场 | inject → opening → opening-pins、store | 只读置顶和短目录。`recallMode` 为 off 时不注入，四个工具仍可调用 |
| 检索与阅读 | tools → tool-read → tool-evidence → project-sessions、tool-results | 仅同项目、未隔离的可用会话。按会话和序号回查原文，工具调用需配对结果 |
| 显式保存与更正 | tools → tool-save、tool-update → tool-write → store | 校验引文、密钥、路径、版本。`recheckSources` 用于复核来源。共享笔记用 `user/<file>` 定位 |
| 面板 | http → status → notes、settings、dream、backups | 四个视图共用服务。命令直接调用本地服务。业务工具没有执行前后拦截 |
| 手动整理 | dream-agent → dream-review → dream-subagent、dream-workspace → dream-shadow | 一次手动请求启动一个子代理。子代理只能读获准材料、提交带引文的副本变更。`wiki_index.md` 随笔记生成 |
| 审阅和撤销 | status-dream → dream → dream-shadow → store-publication、store-restore | 人工选择，核对来源及副本哈希，在写事务中发布。失败回滚，撤销前检查后续改动 |

## 存储和迁移

项目以 Markdown 为主。`MEMORY.md` 和 Wiki 目录可重建。仓库源文件变更、引用笔记变更均会提示复核。归档优先于复核，其余笔记有效。打开页面或保存笔记不会启动 Dream。

`.state.json` 保留待审副本、最近运行结果、更正版本和切换恢复凭据。旧归因、曝光、抽取游标和覆盖进度不再写入。无法解析的状态保留备份，`stateRecovery` 记录恢复位置。`.session-flags.json` 独立保存隔离和学习开关。旧置顶可从 `.verification.json` 读回，修改后写 `.pins.json`。不会批量删除本机数据。独占锁失败时不再降级为无锁运行。

## 模块清单

| 职责 | 文件 |
| --- | --- |
| 装配、配置与项目上下文 | `src/build-id.js` · `src/config.js` · `src/identity.js` · `src/log.js` · `src/meta.js` · `src/paths.js` · `src/runtime-background.js` · `src/runtime-config.js` · `src/runtime.js` · `src/session-kind.js` |
| 首轮规则与置顶 | `src/inject.js` · `src/opening-pins.js` · `src/opening.js` · `src/rules.js` |
| 命令和本机 HTTP 面板 | `src/commands.js` · `src/http.js` · `src/status-backups.js` · `src/status-common.js` · `src/status-dream.js` · `src/status-notes.js` · `src/status-settings.js` · `src/status.js` |
| 按需读写和原始回执 | `src/citation.js` · `src/git-ignored.js` · `src/project-sessions.js` · `src/session-events.js` · `src/tool-common.js` · `src/tool-evidence.js` · `src/tool-read.js` · `src/tool-results.js` · `src/tool-save.js` · `src/tool-update.js` · `src/tool-write.js` · `src/tools.js` |
| 手动整理与发布 | `src/dream-agent.js` · `src/dream-review.js` · `src/dream-run.js` · `src/dream-shadow.js` · `src/dream-subagent.js` · `src/dream-workspace.js` · `src/dream.js` |
| Markdown 文件、目录、搜索与备份 | `src/frontmatter.js` · `src/import-export.js` · `src/metrics.js` · `src/recall-aliases.js` · `src/retrieval-terms.js` · `src/store-catalog.js` · `src/store-files.js` · `src/store-format.js` · `src/store-index.js` · `src/store-notes.js` · `src/store-publication.js` · `src/store-restore.js` · `src/store-search.js` · `src/store.js` |
| 证据、范围、引用和写入边界 | `src/memory-applicability.js` · `src/memory-body.js` · `src/memory-source-policy.js` · `src/memory-version.js` · `src/policy.js` · `src/secrets.js` · `src/sources.js` · `src/trust.js` · `src/user-layer.js` · `src/wiki-citations.js` · `src/wiki-reference.js` · `src/wiki.js` · `src/write-review.js` |
| 状态与文件事务 | `src/async-io.js` · `src/atomic-file.js` · `src/lock.js` · `src/state-dream.js` · `src/state-format.js` · `src/state.js` |

运行 `npm run verify` 检查模块可达性、依赖方向、客户端产物与测试。验收说明见 [接口文档](INTERFACES.md)。
