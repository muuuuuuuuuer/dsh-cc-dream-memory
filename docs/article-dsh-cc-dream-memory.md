# 给编码 Agent 做一套可审计的长期记忆：`dsh-cc-dream-memory` 全景架构与实测

给编码 Agent 加长期记忆，工程上很容易走偏到两个极端：要么塞进黑盒向量库，存了什么、为什么被召回、哪条已经过时，开发者一概看不见；要么把历史摘要一股脑拼进系统提示，对话一多，上下文越滚越胖，旧修法还会悄悄覆盖新决定。

[dsh-cc-dream-memory](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory) 是我们为 DeepSeek Harness（DSH）开发的开源社区记忆插件（当前版本 `0.32.0`，MIT 协议）。它借鉴了 Claude Code 的 auto memory 目录骨架，在此基础上补齐了后台 Dream 整理、受控项目 Wiki、执行期故障召回、结果账本和可卸载脚手架分层。

整个插件的设计底线只有四条：**全部记忆存为人类可直接打开编辑的纯 Markdown、后台整理必须经人审阅且可原子回滚、每条跨会话结论都要绑定原始出处、规则随代码和运行结果持续校验。**

下文顺着一条经验「写入 → 沉淀 → 召回 → 验真 → 演进」的完整生命周期，拆解这套系统的全部核心机制和在真实宿主上的评测数据。

---

## 一、存储契约：纯 Markdown、无数据库与会话冻结

插件不引入 SQLite 或外部向量服务，所有数据直接落在 `$DSH_HOME/cc-memory/`（默认 `~/.dsh/cc-memory`，独立于插件安装目录，升级或卸载插件不会丢数据）：

```text
$DSH_HOME/cc-memory/
├── .plugin-state.json          # 运行时开关覆盖（无需重启宿主）
├── .api-token                  # 本地 Web 面板鉴权令牌（0600）
├── user/memory/                # 跨项目共享的用户偏好层（默认开启）
└── projects/<project-slug>/    # 按 Git 根目录归一的项目库
    ├── memory/
    │   ├── MEMORY.md           # 索引文件（前 200 行 / 25 KB 注入首轮）
    │   ├── feedback_*.md       # 纠正与偏好
    │   ├── project_*.md        # 进行中的决策与踩坑记录
    │   ├── reference_*.md      # 外部入口与文档指针
    │   └── wiki_*.md           # 仅 Dream 可写的项目 Wiki 指南
    ├── .state.json             # Dream 水位线、待审队列与运行摘要
    ├── .dreams/<runId>/        # 隔离草稿、运行清单与切换前整库备份
    └── .trash/<ts>/            # 软删除与回滚移出的文件（保留 30 天）
```

这一层有三个直接影响日常体验的细节：

1. **项目身份自动归一。** 启动时从会话工作目录向上查找 `.git`（最多 30 层），Git worktree 自动解析到主仓库根目录，同一仓库下的不同子目录共享同一套 `MemoryStore` 和跨进程文件锁（`.write.lock`），所有写入走临时文件原子重命名，并在 Windows 上专门处理瞬时 `EPERM` 重试。
2. **首轮会话快照冻结。** `agent/created` 阶段，插件把 `MEMORY.md` 的前 200 行或 25 KB（先到为准）作为尾部 runtime context 注入并冻结在本会话里。对话中途新增记忆不会反复改写这条快照，避免前缀失效和 token 膨胀；只有遇到会话压缩（`compaction/*`）、用户执行 `/memory refresh` 或修改记忆规则时才会重建。
3. **与 Claude Code 记忆无缝互通。** 目录布局、四类笔记分类（`user` / `feedback` / `project` / `reference`）和索引格式均兼容 Claude Code。执行 `/memory import ~/.claude/projects/<项目>` 可以直接把已有记忆迁进 DSH，`/memory export <路径> --format=full` 则导出包含 Wiki、来源版本、核验台账和用户层的完整快照。

---

## 二、三条写入链路与统一的物理出处核验

长期记忆最容易烂掉的原因是「什么都往里记」——把版本号、目录结构、跑通一次的测试数抄进笔记，三天后代码一改，记忆全成了噪声。插件在主会话、自动抽取和 Dream 三处共用一份记录标准 `MEMORY_SELECTION`：只保存未来会话无法从代码库、Git 历史或指令文件恢复的经验；如果事实本来就在仓库文件里，只写它为什么重要，并用 `sources` 字段（`path` 或 `path#symbol`）指向对应文件，而不是把配置值抄下来。

写入入口分成三条，按场景各司其职：

- **人工直写**：`/remember` 命令或 Web 面板编辑器。面板更新强制携带整文件 SHA-256 基线 `expectedHash`，在文件锁内比对，并发冲突时返回 `STALE_WRITE` 并保留用户草稿，不静默覆盖。
- **主会话工具**：模型通过 `memory_save`、`memory_update`、`memory_read`、`memory_search` 四个专用工具操作记忆。`memory_update` 支持 `old_text` 局部段落替换，被替换的旧值自动沉入正文底部的 `## History`（记为 `- Superseded:`），日常读取和搜索默认只返回当前生效正文（`currentBody`）。
- **后台自动抽取（`auto-extract`）**：每轮对话结束（`turn/end`）后触发。主代理本轮已经写过记忆就跳过；普通对话按每 3 轮或空闲 60 秒节流，遇到用户显式纠错或要求记住时立即拉起，并预加载最相关的现行笔记。抽取运行在进程内轻循环里（`src/tool-loop.js`，不创建独立子会话），只读游标之后的新增转写，写入仍走 `memory_save` 门禁。

三条链路共用 `src/citation.js` 作为唯一的出处核验器。无论主会话、自动抽取还是 Dream 提交改动，宿主都会检查引用的原话是否真实存在于对应会话的非宿主注入事件中，并如实记下说话人角色：`user`、`user-pasted`、`assistant`、`tool-call` 或 `tool-result`。

区分说话人角色是为了把外部观察和口头声明拆开。**只有 `tool-result` 算外部观察，助手嘴上说「修好了」只算声明，用户粘贴的大段日志标记为 `user-pasted` 而不算用户表态，本插件自己 `memory_*` 工具的调用与返回永远不可被引用**，从源头杜绝旧笔记反复自我引用把错觉洗成「已核实」。

---

## 三、Dream 与受控 Wiki：把零散日志炼成可审阅手册

只靠自动抽取有一个天然盲区：自动抽取只看单轮对话窗口，更偏重捕捉用户明确说出的偏好和决定；真正决定排障成败的错误码、退出码、试错分支和验证命令，往往散落在好几个历史会话的工具输出里。

我们在 DSH Web 上用 DeepSeek Flash 跑过一套 10 道合成运维题（虚构的 Heron 部署流水线，历史 10 段会话执行过脚本化排障，核心答案只出现在工具输出里），三组对照结果如下（详见 `eval/host-auto/RESULTS.zh.md`）：

| 指标 | 无记忆 | 仅自动记忆 | 自动记忆 + Dream + Wiki |
|---|---:|---:|---:|
| 答对题数（人工复核 / 严格匹配） | 0/10 · 0/10 | 3/10 · 3/10 | **9/10 · 6/10** |
| 答对关键字段 | 0/24 | 10/24 | **23/24 · 20/24** |
| 召回附上相关记忆的题数 | 0/10 | 8/10 | **10/10** |

自动记忆只答出了出自用户原话的 3 道题；涉及工具输出错误码、锁归属条件、缓存版本和三步修复顺序的题目，全部要靠 Dream 把多段工具日志综合出来。

### Dream 如何跑、如何控成本、如何保安全

1. **宿主子代理按需读盘，可断点续跑。** Dream 在宿主子代理里运行，启动时优先选用宿主 `minimal` 预设以压低上下文开销，并折叠重复的只读探查、预加载小会话精简记录（`0.32.0` 实测输入 token 下降 `62.3%`，总 token 从 `430,074` 降到 `181,027`，降幅 `57.9%`）。子代理手握 `dream_read_session`、`dream_list_notes`、`dream_read_note`、`dream_submit` 以及跨会话搜索工具（`dream_search_sessions` / `dream_search_events` / `dream_read_event`），按需翻查原始事件。每轮运行在 `.dreams/<runId>/manifest.json` 留存检查点，中断或取消后可直接 `/memory dream resume` 续跑。
2. **受控的项目 Wiki 层（`wiki_<slug>.md`）。** 借鉴 Karpathy 的 LLM Wiki 思路，但锁死了两条硬边界：**第一，只有 Dream 能写 Wiki**，主会话、自动抽取和面板编辑器全部只读（`WIKI_READONLY`），防止多人多轮随意篡改；**第二，禁止 Wiki 页面引用另一页 Wiki 或 `wiki_index.md` 作为证据**，每页都必须溯源到原始会话、工具输出或普通笔记，避免错误在二次转述中复利放大。索引采用两级结构：`MEMORY.md` 顶部最多展示 10 个核心页（`hub: true` 优先，其次按读取加召回热度），外加一条指向自动生成的 `wiki_index.md`（按 `category` 分组）。一旦某页 Wiki 引用的底层笔记被用户纠正或删除，宿主自动把该 Wiki 移出自动召回，直到 Dream 产出引用新版本的修订并获采纳。
3. **独立提案队列、连通分量打包与原子 Undo。** Dream 永远不直接修改线上 `memory/` 目录。每轮改动先落在 `.dreams/<runId>/pending/` 的独立队列里（`dreamPending`），互相关联的 Wiki 页面和被它引用或吸收的笔记按连通分量打包成一个审阅单位。旧提案还挂着待审时，新运行照常处理其他主题，不再锁死整个项目。用户在 Web「Dream」标签里逐组查看 diff 和原始 `(session, seq, quote)` 证据，按组采纳或搁置。采纳前宿主在文件锁内复核所有相关文件与依赖的基线哈希、整库备份到 `.dreams/<ts>/memory/` 并写入切换后哈希表；发现问题随时 `/memory undo` 一键回滚。

### 一个真实砍掉的功能：为什么弃用独立的 Micro-Dream 模式？

`0.32.0` 开发中途，我们尝试过独立的 `autoDreamMode: 'micro'`：只看单会话、限制 500 字卡片、禁止写 Wiki 和合并笔记，换取 3–5 秒极速出稿。跑完 14 题冻结配对基线（`eval/runs/paired-baseline/micro-evidence-study-2026-12-03/evidence-study.md`）后，短板暴露得很彻底：

| 指标 | 单会话 Micro-Dream | 跨会话证据原型 | 完整 Dream（历史快照） |
|---|---:|---:|---:|
| 基础 / 高难 QA | 3/3 · 5/11 | 3/3 · 9/11 | 3/3 · **10/11** |
| **足量证据直接召回送达** | **5/12** | **4/12** | **12/12** |
| 靠前台补 `memory_read` 才答对 | 0 | 6 | 0 |
| 整理耗时 P50 / P95 | 3.23 s / 9.12 s | 6.64 s / 12.94 s | 8.17 s / 24.10 s |

禁掉合并与 Wiki 之后，同主题经验被拆成碎片卡片，直接召回送达率从 `12/12` 跌到 `5/12`。最终我们删掉了独立的 `micro` 模式，只把它的事件检测器（`src/dream-trigger.js`，识别「失败 → 修复 → 验证通过」和显式纠错）接入常规 Dream 作为即时触发器，配合独立提案队列：只维护一套引擎和一套水位线，既有单轮结束几秒出提案的时效，又保住了完整 Dream 的综合送达率。

---

## 四、两段式召回与执行期闭环：开场带约定，报错 600 ms 给解法

存得再好，用的时候送不进上下文也是白搭。插件把自动召回挂在 DSH 的 `agent/pre-step` 钩子上，按一条独立消息（`source.kind = 'plugin:cc-memory-recall'`）附在当前请求里，既不污染会话冻结快照，也会在 Dream 读取历史转写时按 `source.kind` 自动滤除，防止被当成用户原话写回记忆。

### 1. 开场召回与选择器延迟优化

每当用户输入新消息，模型选择器读取候选笔记的元数据 manifest（名称、描述、正文命中短摘录、类型与时间），挑出最多 3 篇相关笔记，按选择器排序依次填满 3,000 字符预算（短页完整保留，剩余额度让给下一篇，不再平均腰斩）。

最初在 DeepSeek Flash 上实测，开场召回偶发 4 秒超时。审计 DSH 宿主源码后发现，省略 `reasoningEffort` 参数时 DeepSeek 适配器默认走 `high` 深度思考——让一个只输出十几个 token 的 JSON 选择器先做一轮深度思考，白白烧掉了时间和配额。改为召回选择器显式 `reasoningEffort: 'off'`、Dream 整理子代理继续保持 `high` 后，38 次配对 API 对照立刻拉开差距：

| 指标 | DeepSeek 召回默认 `high` | DeepSeek 召回显式 `off` |
|---|---:|---:|
| 正例严格送达 | 27/30 | **30/30** |
| 字段送达 | 56/58 | **58/58** |
| 4 秒时限超时 | 3/38 | **0/38** |
| 选择器 P50 / P95 延迟 | 1455 / 4016 ms | **797 / 1072 ms** |
| 平均输出 token | ~152.5（38 次样本 139.6） | **18.9–19.2**（降幅约 87%） |

### 2. 工具报错后步间补召回 + 退出码账本（Outcome Ledger）

开场召回能解决项目约定类问题，但排障场景里，用户开场往往只说一句「看看今天的 staging 发布为什么失败」，对话里还没有错误码，插件无从命中对应笔记。三秒后主代理执行脚本，终端报出 `HERON-503 [exit code: 17]`，此时才是真正需要记忆的瞬间。

`0.32.0` 起，`agent/pre-step` 在同一轮工具执行落盘后，若检测到新的明确失败信号（非零退出码、异常类型或未在开场出现的技术错误码），允许触发一次定向步间补召回（默认开启，可配置关闭）：严格按环境作用域过滤，只附 1 条适用的可执行修法。

同时，插件记录了一份绑定笔记修订版本的客观结果账本（`src/recall-outcomes.js`）。宿主不靠模型自评，只认工具执行事实：
- 主代理按召回笔记里的命令执行成功，记 `executed`；
- 随后原检查命令复跑返回 `exit 0` 且中间没有其他工作操作，记 `helped`；
- 照着笔记修法执行却返回非零退出码，记 `failed` 并记录原始 `(sessionId, seq)`，自动把该笔记推进下一次 Dream 维护队列；
- 紧接着收到明确指向该笔记的用户纠错，记 `contradicted`。

旧版本的结果随着笔记修订自动失效，不会拖累改好后的新版本。

以下是 `0.32.0` 在真实 DSH 宿主（`DSH 0.2.2-rc.5` + `deepseek-official/deepseek-flash`）跑完的端到端闭环实录（`eval/host-auto/run.mjs --execution-recall=cycle`，结果留档于 `eval/runs/host-verify-v032-fixed-2/results.json`）：

| 阶段 | 真实执行链路与退出码 | 步间召回 | Outcome Ledger（绑定 revision） |
|---|---|---|---|
| `training` | `check(17) → ops_qm7v2n4r(0) → check(0)` | 即时 Dream 产出 1 份提案，0 误报 | — |
| `pending`（未审） | `check(17) → retry(17)` | `empty-pool`（未采纳草稿不可见） | `null` |
| `adopted-1` | `check(17) → ops_qm7v2n4r(0) → check(0)` | `attached`（602 ms，送达 949 字符） | `helped=1` |
| `adopted-2` | `check(17) → ops_qm7v2n4r(0) → check(0)` | `attached`（页眉透传 `[outcomes: helped=1]`） | `helped=2` |
| `production` | `check(17) → … → collect_report(0)` | `empty-pool`（1 ms，0 误召、0 误修） | `helped=2, failed=0`（零污染） |
| `broken`（修法失效） | `check(17) → ops_qm7v2n4r(19)` | `attached`（595 ms，页眉带 `[outcomes: helped=2]`） | `failed=1 (seq 27)` → 自动进 Dream 维护队列 |

真机联调顺手抓出了单元测试没拦住的两个隐蔽缺陷。第一，结构化排障笔记第一段先写适用条件（含错误码），第二段 `## Sequence` 才写修法命令，原先步间召回只切首个命中段，直接把命令切没了，主代理因此拒绝猜测，改为在 1,200 字符内保留同环境兼容的命令段后一次修通。第二，词法证据审查曾把合法引用的工具名和 `exiting 0` 误判为无依据断言，卡住准确提案。

---

## 五、安全、漂移核验与隔离护栏

长期记忆会跨会话反复注入模型，安全边界一旦松懈，一条脏记录可以污染后面几十次任务。整个插件在主路径上布了五道硬护栏：

1. **凭据防泄密（`src/secrets.js`）**：8 类常见密钥/令牌正则加高熵 Base64 扫描，覆盖 `memory_save`、`memory_update`、Dream 写文件和 rules 保存（`secretScan: warn | deny | off`）。即使历史文件里混进了疑似密钥，自动召回也会直接跳过该笔记，不把它发给模型。
2. **工作区源文件漂移校验（`src/sources.js`）**：笔记通过 `sources` 锚定的仓库文件和符号，在自动召回和 `memory_read` 前会实时核对路径安全（必须在项目根内）、文件 SHA-256 哈希和符号存在性。文件变动或无法确认时，插件拦下过时笔记或在聊天里显式提醒先核对。
3. **会话级一键隔离**：在敏感或临时排查会话里运行 `/memory session isolate on`，立刻关闭该会话的记忆注入、自动召回、后台抽取和记忆工具，且该会话会被排除出 Dream 候选列表。
4. **子代理三档策略（`subagentMemory`）**：支持 `off`（默认，不注入不可写）、`shared`（共用项目库）和 `own`（每个 preset 独享 `agents/<preset>/memory`）。在 `own` 模式下，Dream 可以只读吸收子代理学到的经验，证据角色标为 `subagent`，绝不反向改写子代理私有库。
5. **本地静默 Web 通道（`src/http.js`）**：Web 面板和宿主之间的 `/api/cc-memory/*` 接口只接受 loopback 来源、校验 POST `Origin`、使用持久化 `0600` 令牌并做常量时间比对，所有面板操作均不写进聊天会话日志。

---

## 六、顺应 Bitter Lesson：物理分层与减法消融

做到 `0.32.0` 时，我们回头审视整个代码库，发现一个隐忧：`src/recall.js` 已经长到 1,200 多行，`src/dream-evidence.js` 超过 500 行。里面塞了不少中英别名表、IDF 稀缺词权重、环境正则、词法兜底和正则声明校验。这些代码在今天的 `deepseek-flash` 上确实管用，但如果半年后更强的新模型发布，它们随时可能从助力变成制造误杀和拖慢延迟的负担。

我们在 `docs/ARCHITECTURE.md` 第 15 节立了一条架构铁律，用同一个问题给全库划清三层边界：

> **假设明天出现一个智商 300、千万上下文、零幻觉的完美模型，这段代码还有没有必要存在？**

1. **永久薄内核（只守物理事实与权限边界，模型再强也替代不了）**
   - 纯本地 Markdown 原子写、文件锁与 Claude Code 互通（`store.js`、`lock.js`、`import-export.js`）
   - 凭据拦截、会话隔离与本地 HTTP 鉴权（`secrets.js`、`session-kind.js`、`http.js`）
   - 代码源 SHA-256 漂移校验与物理引文存在性核验（`sources.js`、`citation.js`）
   - 独立提案队列、连通分量打包、人类审阅与原子 Undo（`dream-shadow.js`、`dream-proposals.js`、`dream.js`）
   - 真实工具退出码结果账本（`recall-outcomes.js`）
2. **透明表计（Transparent Meters——给模型的客观仪表盘，模型越强杠杆越大）**
   - `auto-extract` 工具循环（`tool-loop.js`）不再闷头撞上 5 轮上限后静默截断，改为每次工具回执末尾附 `[meter: turns_remaining=N, writes_remaining=M]`，把预算决策权交还给模型。
   - Dream 读取会话时在响应头透出 `unreviewed_sessions` 和 Wiki 字数余量。
   - 召回页眉、`memory_read` 返回值和 Web 面板直接呈现当前版本的 `[outcomes: helped=…, failed=…]`。
3. **可卸载脚手架（`src/scaffolds.js`，单向依赖内核，显式开关）**
   - 把 `zhAliases`、`idfRank`、`literalFallback`、`envRegex`、`wikiDedup`、`claimSupportRegex`、`digestFold` 共 7 块启发式拐杖集中登记，逐一写清补偿短板、评测门禁和退役条件，支持通过配置或环境变量 `CC_MEMORY_DISABLE_SCAFFOLDS=<id1,id2|all>` 一键开关。

为了验证分层有没有真解耦，我们写了自动化减法消融脚本 `eval/opt-baseline/ablate.mjs`，在 `deepseek/deepseek-flash`（召回显式 `off`，55 条活动笔记，超时 6000 ms）上逐块关停 5 块召回脚手架，实测如下：

| 变体 | Live 严格通过 | Live 必答事实 | 超时 | 负例误报 | 源漂移拦截 | 选择器 P50 / P95 | 离线门禁 | Rank@1 / MRR | 离线兜底 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Baseline（全开）** | **14/15** | **29/29** | 0 | 0/2 | 1/1 | 643 / 845 ms | 40/40 | 100% / 1.000 | 7/7 |
| OFF: `zhAliases` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 691 / 993 ms | 40/40 | 80% / 0.804 | 7/7 |
| OFF: `idfRank` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 687 / 890 ms | 39/40 | 87% / 0.906 | 7/7 |
| OFF: `literalFallback` | 13/15 | 29/29 | 0 | 0/2 | 1/1 | 625 / 852 ms | 33/40 | 100% / 1.000 | 0/7 |
| OFF: `envRegex` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 703 / 1038 ms | 36/40 | 100% / 1.000 | 7/7 |
| OFF: `wikiDedup` | 13/15 | 29/29 | 0 | 0/2 | 1/1 | 650 / 819 ms | 39/40 | 100% / 1.000 | 7/7 |
| **OFF: 全部 5 块召回脚手架** | **14/15** | **29/29** | **0** | **0/2** | **1/1** | **652 / 866 ms** | **30/40** | **80% / 0.804** | **0/7** |

这组对照把账算得很清楚：
- **内核底线完全独立。** 哪怕把 5 块召回脚手架全关，负例误报仍为 `0/2`，代码源漂移拦截仍为 `1/1`，退隐笔记零泄露。
- **哪些拐杖今天还不能删，边界量化可见。** 在 55 篇笔记全能塞进 12 KB manifest 的规模下，关掉思考的 DeepSeek Flash 裸跑就已经拿到 `14/15` 和 `29/29` 必答事实；但项目笔记超过截断阈值进入紧池竞争后，关掉 `zhAliases` 会让离线 `Offered@12` 从 `100%` 跌到 `80%`，网络超时时 `literalFallback` 仍是唯一兜底，`envRegex` 的退役则还要过真机生产环境零误触测试。

以后每次底层模型换代，不用凭感觉猜要不要重构 Harness：直接跑一遍减法消融，哪块脚手架关掉后新模型得分持平或更高、且内核安全无退化，就果断把对应代码块整块删掉。

---

## 七、交互界面与可复现验证

面向日常使用，插件在 DSH 里内嵌了一套轻量的前端视图（由 `web/*.js` 打包为单文件 `client.js`，无重型依赖）：
- **输入框状态 chip**：随时看到当前项目记忆条数和待审 Dream 提案数。
- **聊天内行内召回条**：自动折叠展示本轮注入的笔记、来源和执行账本，点一下「不相关」即可在本会话屏蔽该笔记，并把信号回传给下一次 Dream。
- **四合一「记忆」标签页**：覆盖笔记检索与编辑（含可信标识、来源状态、执行账本）、Wiki 关系图谱与健康检查、Dream 证据审阅与一键回滚，以及模型档位、自定义记忆规则（类似记忆版 `CLAUDE.md`）、备份和回收站恢复。
- **极简命令族**：日常操作收口到 `/remember` 和 `/memory`（`status` / `search` / `dream` / `undo` / `session` / `import` / `export`）。

整个插件目前维护 **103 个测试文件、961 条断言**，CI 覆盖 Windows 与 Ubuntu（Node 22 / 24）。所有代码、架构手册与真机评测脚本均在 [GitHub 仓库](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory) 公开，下面几条命令即可安装或复现本文的全部核心数据：

```sh
# 安装插件（DSH Web；桌面端在「插件 → 添加插件」输入 dsh-cc-dream-memory）
dsh plugin --profile web add dsh-cc-dream-memory

# 1. 全量结构、客户端产物一致性与单元测试（103 文件 / 961 断言）
npm run verify

# 2. 召回脚手架减法消融（需设置 DEEPSEEK_API_KEY）
node eval/opt-baseline/ablate.mjs --live

# 3. 真实 DSH 宿主端到端执行期闭环测试
node eval/host-auto/run.mjs --execution-recall=cycle eval/runs/memory-cycle-check
```
