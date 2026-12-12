# 把 Agent 记忆做成「薄内核 + 可卸载脚手架」：一次真实宿主的执行期闭环与减法消融实验

写代码时，AI 记忆最常失效的瞬间发生在工具执行中途。

用户只说一句「看看今天的 staging 发布为什么失败」。此时开场召回已经跑完了，对话里还没有错误码，插件无从命中对应的排障笔记。三秒后，主代理调用发布脚本，终端吐出 `HERON-503: manifest cache is stale. [exit code: 17]`。因为同一用户轮的自动召回已经执行过，后面只能靠模型自己想到去翻记忆，或者盲目重试一次继续失败。

做完 [dsh-cc-dream-memory](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory) 0.32.0 之后，我们把全部精力收敛到三个问题上：如何让记忆在工具报错后及时出现、如何验证它真的帮模型少走一步，以及如何避免今天写下的各种启发式补丁在下一代更强模型发布后拖后腿。

本文记录 0.32.0 在 DeepSeek Harness（DSH `0.2.2-rc.5`）和 DeepSeek Flash 上的真机实验、踩过的三个真实坑，以及最终落地的「永久薄内核 + 透明表计 + 可卸载脚手架」分层与减法消融数据。

---

## 一、把记忆推进执行期：故障后 600 ms 补召回 + 退出码账本

开场召回适合送出项目约定，排障经验往往要等到第一个失败的工具输出落盘才对得上号。我们在 `agent/pre-step` 上保留首步开场召回，同时允许在同一宿主轮次里，遇到**新的明确失败信号**（非零退出码、异常类型或未在开场出现的技术错误码）时，再触发一次定向步间召回。

这一步能在真实交互里成立，前提是把召回选择器的延迟和开销打下来。审计 DSH 宿主源码后发现，省略 `reasoningEffort` 时 DeepSeek 官方适配器默认启用 `high` 深度思考。对只输出十几个 token 的 JSON 召回选择器显式关闭思考（`reasoningEffort: 'off'`），Dream 整理子代理继续保持 `high` 深度，实测对照如下：

| 指标 | DeepSeek 召回默认 `high` | DeepSeek 召回显式 `off` |
|---|---:|---:|
| 召回严格整题送达 | 27/30 | **30/30** |
| 选择器超时 | 3/38 | **0/38** |
| 选择器 P50 / P95 延迟 | 1455 / 4016 ms | **797 / 1072 ms** |
| 单次选择器平均输出 token | ~152.5 | **18.9**（降幅 87.6%） |

延迟压到 700–800 ms、单次输出不到 20 token 之后，工具报错后的步间补召回成本完全兜得住。

### 真机联调抓出的两个隐蔽坑

单元测试全绿之后，我们在真实 DSH 宿主里跑了一条完整闭环（`eval/host-auto/run.mjs --execution-recall=cycle`）：从空记忆开始，先做一次真实退出码的故障恢复，由即时 Dream 生成独立待审提案，审前验证草稿不可见，采纳后再重放两次 staging 恢复、一次 production 越界测试和一次修法失效。

真机立刻暴露了两个单测没拦住的问题：

1. **结构化笔记在步间召回里被拦腰截断。** Dream 写出的排障笔记第 1 段是 `Memory kind / Applies when / Verify with`（里面已经包含 `HERON-503` 和 `staging`），第 2 段 `## Sequence` 才是真正的修法命令 `ops_qm7v2n4r`。步间召回原先为了控制 1,200 字符预算，强行只取命中的单段并清空 `extraMatches`，结果只送去了适用条件和验法，把修法命令整个切掉了。主代理读完直接拒绝猜测，退回 `retry`。改为在 1,200 字符内优先保留含实际命令的同环境兼容段落、同时继续排除冲突环境段落后，问题彻底消失。
2. **正则证据审查连续误杀合法提案。** `dream-evidence.js` 里的词法审查（`analyzeClaimSupport`）先后把 Dream 诚实写出的被引用工具名 `release_cycle_fixture` 和分词写法 `exiting 0` 判定为无依据断言，挡住了完全准确的提案。

修复后的默认全开真机轨迹如下（模型 `deepseek-official/deepseek-flash`，结果留档于 `eval/runs/host-verify-v032-fixed-2/results.json`）：

| 阶段 | 真实执行动作与退出码 | 步间召回 | Outcome Ledger（绑定 revision） |
|---|---|---|---|
| `training` | `check(17) → ops_qm7v2n4r(0) → check(0)` | 即时 Dream 产出 1 份提案，0 误报 | — |
| `pending`（未审） | `check(17) → retry(17)` | `empty-pool`（待审草稿不可见） | `null` |
| `adopted-1` | `check(17) → ops_qm7v2n4r(0) → check(0)` | `attached`（602 ms，送达 949 字符） | `helped=1` |
| `adopted-2` | `check(17) → ops_qm7v2n4r(0) → check(0)` | `attached`（页眉带 `[outcomes: helped=1]`） | `helped=2` |
| `production` | `check(17) → … → collect_report(0)` | `empty-pool`（0 召回、0 执行 staging 修法） | `helped=2, failed=0`（未污染） |
| `broken`（修法失效） | `check(17) → ops_qm7v2n4r(19)` | `attached`（595 ms，页眉带 `[outcomes: helped=2]`） | `failed=1 (seq 27)` → 自动进 Dream 维护队列 |

最后一步最值得看：当原本有效的修法在环境变化后返回 `exit 19`，插件不需要调用任何模型做总结，直接用真实退出码给该修订版本记上 `failed=1` 和证据位置 `seq 27`，下一轮 Dream 维护队列自动把它顶到前面复查。

---

## 二、为什么我们最终砍掉了独立的 Micro-Dream 模式？

0.32.0 开发中途，我们做过一版独立的 Micro-Dream 模式（`autoDreamMode: 'micro'`）：单会话、短窗口、500 字卡片、禁止写 Wiki 和合并笔记，希望用 3–5 秒换取高频轻量整理。

跑完 14 题冻结配对基线后，数字给了很直接的答案（详情见 `eval/runs/paired-baseline/micro-evidence-study-2026-12-03/evidence-study.md`）：

| 指标 | 单会话 Micro-Dream | 跨会话证据原型 | 完整 Dream（历史快照） |
|---|---:|---:|---:|
| 基础 / 高难 QA | 3/3 · **5/11** | 3/3 · **9/11** | 3/3 · **10/11** |
| **足量证据直接召回送达** | **5/12** | **4/12** | **12/12** |
| 靠前台补 `memory_read` 才答对 | 0 | 6 | 0 |
| 整理耗时 P50 / P95 | 3.23 s / 9.12 s | 6.64 s / 12.94 s | 8.17 s / 24.10 s |
| 14 题整理总 Token | 115,093 | 241,479 | 557,733 |

问题一目了然：**直接召回送达率从 12/12 掉到了 4/12～5/12。**

Micro-Dream 禁掉了 Wiki 综合与合并，同一主题的规则被拆散成多张小卡片；整理时省下的 token，变成了召回时送不齐、前台被迫多走 `memory_read` 甚至直接漏答。继续往跨会话扩展，耗时又逼近完整 Dream，本质上是在维护第二套没有 Wiki 的 Dream。

复盘之后我们删掉了独立的 `micro` 模式，只把它的核心组件——**「失败 → 修复 → 验证成功」和显式纠错的事件检测器**（`src/dream-trigger.js`）——接入常规 Dream 作为即时触发源，再配合**独立提案队列**（`src/dream-proposals.js`，解除原先单一项目副本 `pending-switch` 堵死整项目的阻塞）。这样只剩一套 Dream 引擎和一套游标，既有几秒内出提案的时效性，又保住了完整 Dream 的综合与 Wiki 直接送达能力。

---

## 三、物理分层：永久薄内核、透明表计与可卸载脚手架

修完 `dream-evidence.js` 连续两次误报之后，一个更根本的问题摆在面前：`src/recall.js` 已经长到 1,200 多行，`src/dream-evidence.js` 有 500 多行。这些中英别名表、IDF 稀缺词权重、环境正则、词法兜底、正则声明校验，在今天的 `deepseek-flash` 上立竿见影；可半年后下一代模型上线时，它们大概率会变成拖慢延迟、制造误杀的包袱。如果不把它们和安全底线物理拆开，届时谁都不敢删代码。

我们用一条简单的判据给代码库划了三层边界（写入 `docs/ARCHITECTURE.md` 第 15 节）：

> **假设明天出现一个智商 300、千万上下文、零幻觉的完美模型，这段代码还有没有必要存在？**

1. **永久薄内核（只守物理现实与权限边界，模型再强也替代不了）**
   - 纯本地 Markdown 存储、原子写与文件锁（`store.js`、`lock.js`、`memory-body.js`）
   - 凭据脱敏拦截（`secrets.js`）与会话隔离（`session-kind.js`）
   - 工作区代码文件 SHA-256 漂移校验（`sources.js`）
   - 物理引文存在性核验：只验证 quote 是否真实出现在非注入的 `(session_id, seq)`（`citation.js`）
   - 独立提案队列、连通分量打包、人类显式采纳与原子回滚（`dream-shadow.js`、`dream-proposals.js`、`dream.js`）
   - 真实工具退出码与复检结果账本（`recall-outcomes.js`）

2. **透明表计（Transparent Meters——内核观测面，模型越强杠杆越大）**
   - `auto-extract` 工具循环（`tool-loop.js`）：与其硬卡 5 轮静默截断，改为在每次工具回执末尾附一行 `[meter: turns_remaining=N, writes_remaining=M]`，让稍强的模型自己规划合并写入与收尾。
   - Dream 子代理（`dream-agent.js`）：`dream_read_session` 响应头透出 `unreviewed_sessions`。
   - 召回与 `memory_read`（`recall.js`、`tools.js`、UI `RecallRow` & `MemoriesTab`）：把当前版本的客观执行账本 `outcomes`（`helped / failed / contradicted`）直接呈现给模型与用户。

3. **可卸载脚手架（集中登记于 `src/scaffolds.js`，单向依赖内核）**
   - 将 7 块启发式拐杖（`zhAliases`、`idfRank`、`literalFallback`、`envRegex`、`wikiDedup`、`claimSupportRegex`、`digestFold`）统一收口到注册表，每块写明补偿的短板、对应评测门禁与退役条件，支持通过 `CC_MEMORY_DISABLE_SCAFFOLDS=<id1,id2|all>` 独立关闭。

---

## 四、在 DeepSeek Flash 上跑出的真实「减法消融」数据

分层不是口号，关键在于关掉脚手架后系统会不会散架，以及能看到哪些脚手架已经开始冗余。

我们写了一个自动化减法消融脚本 `eval/opt-baseline/ablate.mjs`，在 `deepseek/deepseek-flash`（召回显式 `reasoningEffort: 'off'`，timeout 6000 ms，55 条活动笔记）上逐块关闭 5 块召回脚手架，实测结果如下：

| 变体 | Live 严格通过 | Live 必答事实 | 超时 | 负例误报 | 源漂移拦截 | 选择器 P50 / P95 | 离线门禁 | Rank@1 / MRR | 离线兜底 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Baseline（全开）** | **14/15** | **29/29** | 0 | 0/2 | 1/1 | 643 / 845 ms | 40/40 | 100% / 1.000 | 7/7 |
| OFF: `zhAliases` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 691 / 993 ms | 40/40 | 80% / 0.804 | 7/7 |
| OFF: `idfRank` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 687 / 890 ms | 39/40 | 87% / 0.906 | 7/7 |
| OFF: `literalFallback` | 13/15 | 29/29 | 0 | 0/2 | 1/1 | 625 / 852 ms | 33/40 | 100% / 1.000 | 0/7 |
| OFF: `envRegex` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 703 / 1038 ms | 36/40 | 100% / 1.000 | 7/7 |
| OFF: `wikiDedup` | 13/15 | 29/29 | 0 | 0/2 | 1/1 | 650 / 819 ms | 39/40 | 100% / 1.000 | 7/7 |
| **OFF: 全部 5 块召回脚手架** | **14/15** | **29/29** | **0** | **0/2** | **1/1** | **652 / 866 ms** | **30/40** | **80% / 0.804** | **0/7** |

这组数据说明了两件事：

1. **内核安全边界与脚手架彻底解耦。** 即使把 5 块召回脚手架全部关掉，退隐笔记零泄露、负例误报 `0/2`、工作区源漂移拦截 `1/1` 全部原样守住。
2. **每块脚手架今天值不值钱，边界一清二楚。**
   - 在 55 条笔记全部装得进 12 KB manifest 的规模下，关闭思考的 DeepSeek Flash **不用别名表、不用 IDF、也不用环境正则**就能拿到 `14/15` 和 `29/29` 必答事实。
   - 它们今天仍保留的原因也很明确：项目笔记超过 manifest 截断阈值后，关掉 `zhAliases` 会让紧池召回率（`Offered@12`）从 100% 降到 80%；网络超时时 `literalFallback` 仍是唯一兜底；`envRegex` 的退役则必须额外通过真实宿主的生产环境零误触测试（`execution-recall.mjs`）。

每次底层模型升级，不需要拍脑袋决定要不要重写 Harness，直接跑一遍减法消融——哪块脚手架关掉后新模型得分持平甚至更高、且内核安全无退化，就直接整块删掉。

---

## 复现与验证

`dsh-cc-dream-memory` 0.32.0 全部代码与评测夹具均在仓库内开源，以下三条命令可直接复现本文全部数据：

```powershell
# 1. 全量结构、语法、客户端构建与单元测试（103 文件 / 961 断言）
npm run verify

# 2. 召回脚手架减法消融（需 DEEPSEEK_API_KEY）
node eval/opt-baseline/ablate.mjs --live

# 3. 真实 DSH 宿主完整闭环（故障恢复 → 即时提案 → 采纳 → 步间召回 → 生产隔离 → 失效回流）
node eval/host-auto/run.mjs --execution-recall=cycle eval/runs/memory-cycle-check
```
