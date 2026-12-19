# 日常验收

[10 道对抗性评测题与评分键](./adversarial-037/README.md)分别检验模型变化、插件净增益和手动 Dream 的增量。每题两份档案，附独立题面和离线预检。预检不代表模型成绩。

[Flash-1214 三轮对照结果](./adversarial-037/analysis/RESULTS-2026-12-14.md)记录直接 API 调用、模拟宿主、相同档案与实际插件的配对结果，含预算越界记录和修复前的失败案例。[复测说明](./adversarial-037/analysis/README.md)列出了全程请求限制和离线复算方法。

[修复后插件复测](./adversarial-037/analysis/PLUGIN-RETEST-2026-12-14.md)记录放宽预算后的完整三轮、手动 Dream 的实际增量，以及进一步修复后独立进行的 06、07 题专项。普通档案沿用历史记录。

## 0.37.1 的提示分层与启发式清理

稳定记忆策略现在放在宿主的 `systemPrompt.section`，目录、置顶、项目规则和 user-index 放在独立的 `memory-context` runtime context。旧的“证据足够就停止 / 不要再查 / 先命名来源再查”等提示启发式，以及搜索结果的“现在可以回答”提示已删除。依据是 037 实验：Q02 的插件作答反复在已取得正确原文后继续查，Q05 加了“当前指令优先”的提示后仍只有 3/6；这些提示没有解决近因效应，反而增加了对模型自觉的依赖。

037 的模拟模型现在把策略作为 system、动态记忆作为问题之后的 context 发送；外层 R 条件不变。[12 月 15 日 Q02、Q05 分层对照](./adversarial-037/analysis/LAYERS-2026-12-15.md)记录同题单轮的真实 API 请求、任务终态和限制。独立的宿主回放使用脚本化模型。

[Phase 2 检索与作答消融](./adversarial-037/analysis/PHASE2-ABLATION.md)记录 85 次真实请求、双语检索修正、适用性字段对照和 Q02 继续查找的失败。两种未改善整体结果的提示与回执改动均已撤回。

先运行 `npm run verify`。日常入口可单独运行 `node --test test/manual-memory.test.mjs test/tool-evidence.test.mjs test/dream-citations.test.mjs`。这些测试用临时项目和模拟宿主，不发送会话数据。

安装了 DSH 桌面版时，在仓库根目录运行 `node eval/host-auto/run.mjs --offline`，检查真实宿主的置顶、跨会话检索和手动 Dream。参见[宿主验收说明](./host-auto/README.md)和 [Flash-1214 单例记录](./host-auto/FLASH-1214.zh.md)。后者没有旧模型对照。

| 指标 | 当前可复核结果 | 真实使用还要观察什么 |
| --- | --- | --- |
| 回执溯源 | 用命令、退出码和时间定位到会话和事件序号。检查原文、失败结果、未执行的建议及被隔离的来源 | 按原始日志逐项对照模型给出的命令、退出码和结论，分别统计漏报和误报 |
| 约定遵守 | 用 `/remember` 和 `/memory pin` 写入的有效约定出现在第二次会话的开场中。编辑后旧置顶失效 | 对实际回答按适用的约定逐条计分，另记过期约定误用 |
| 日常开销 | 模拟宿主的默认回合产生 0 次后台模型请求和 0 次 Dream 启动。下列开场样本最高 647 Token | 已做直接 API 配对，桌面宿主的日常工作流仍需另测 |
| 工程体量 | 对照 `2f0fd6d`，`src/*.js` 从 111 个文件、27,172 行降为 75 个文件、14,431 行。空项目状态从 43 个顶层字段、1,151 字节降为 15 个字段、363 字节 | 另测有真实历史和待审草稿的目录。保留原有备份、旧台账和用户笔记，不据空状态推算实际磁盘占用 |

物理行数按 LF 计。状态取 `src/state-format.js` 的 `emptyState()`，去掉单独保存的 `sessionFlags`，按两空格缩进的 JSON 计算 UTF-8 字节数。

用两个新建的临时项目对照 `2f0fd6d` 和当前版本。模拟宿主分别执行 `/remember --type=project 每周周报使用北京时区。`，置顶返回的笔记，再调用 `ProjectState.save()`。递归统计记忆根目录下文件名以点开头的普通文件。旧版 `.state.json` 和 `.verification.json` 共 1,636 字节，新版 `.state.json` 和 `.pins.json` 共 492 字节。字节数下降 69.9%，文件数仍为两个。这是新项目样本，未清理旧项目目录。

## 首轮开场抽样

在仓库根目录使用 PowerShell 7、Node 和已安装 `tiktoken` 的 Python。脚本只统计 `buildInjectionText` 返回的文本。插件运行无需 Python。

```powershell
@'
import { buildInjectionText as opening } from './src/opening.js'
const pins = ['所有项目的周报统一使用北京时间，日期用年、月、日。', 'Write customer replies in plain Chinese.', '每个需求单独建分支。']
  .map((text, i) => ({file: 'project_rules_' + i + '.md', text}))
const index = {text: Array.from({length: 60}, (_, i) =>
  '- project_' + i + '.md — 北京时区、每日记录、清理命令及适用条件').join('\n')}
const long = pins.map(({file}) => ({file, text: '每周验收交付前，先核实该项目的所有约定，保留操作回执。'.repeat(9).slice(0, 180)}))
console.log(JSON.stringify([opening(), opening({index}), opening({index, pins}),
  opening({index, pins: long}), opening({index, pins, recallMode: 'off'})]))
'@ | node --input-type=module - | python -X utf8 -c "import json,sys,tiktoken; enc=tiktoken.get_encoding('o200k_base'); print([len(enc.encode(s)) for s in json.load(sys.stdin)])"
```

按空目录、60 条索引、加三条置顶、三条长置顶、关闭注入的顺序，结果为 128、566、558、647、0。策略移入系统提示后，这块文本不再重复模型行为提示；目录、置顶和规则的数据预算未变。

自定义规则、置顶和目录行共用 1,600 字节。保留规则和置顶原文，再从可用空间为项目目录预留最多 1,024 字节。共享目录可以利用项目未用的空间。只加入完整目录行，固定指令和目录标签另计。

用[三条中文置顶回归样本](../test/agent-recall.test.mjs)的 27、27、25 字约定测试，每条项目目录行约 99 字节。准备 16 条项目笔记和 16 条共享笔记，再通过 `/remember` 保存约定并置顶。同一组输入在 `fafe1f8` 下未显示项目目录，开场为 393 Token。调整后，模拟宿主新会话收到 10 条完整项目目录，开场共 659 Token。换成短文件名后，能放下 10 条项目目录和 2 条共享目录，共 655 Token。三条 180 字中文置顶可能用完目录预算。不同分词器和自定义长规则可能让总量超过 800 Token。

[笔记检索](retrieval/README.md) 只测本地匹配。历史回执用上面的工具和面板回归检查。

## 历史资料

下文记录旧版 A/B/C 实验。`host-auto`、`longmemeval`、`game-memory`、`opt-baseline`、`traps-v2`、`wiki-benefit` 和 `real-tasks` 等旧流程依赖原有自动化接口或实验条件。复查旧结果请使用 `2f0fd6d` 的代码及对应数据。旧命令可能调用付费模型或读取真实会话，不能用旧成绩代表当前版本。

## 旧版同场景配对实验（A/B/C）

目标：回答两个问题——**跨会话记忆有没有帮助**，以及 **Dream 是否带来额外收益**。正式结论前，先用开发场景校准评分与隔离，再扩大样本。

如果要测 DSH 的自动链路，见 [宿主自动抽取、自动召回与自动 Dream 的 10 题实测](host-auto/README.md)。这组测试使用真实宿主和模型，会话前台不调用工具，Dream 由调度器启动。

12 月的 Dream 配对问答、历史维护任务及中止的游戏试点见[评测结果](RESULTS-2026-12.md)。早期的成本与推理实验仍可在 [0.32.0 README](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/v0.32.0/README.zh.md#dream-成本与推理档位实验)查阅。

主动搜索、选择器候选排序和实际召回附件的配对方法与结果见[召回与检索测评](retrieval/README.md)。

## 旧版评测一览

| 目录或文件 | 内容 |
|---|---|
| `run.mjs`、`scenarios.*.json`、`rubrics/`、`freeze.mjs`、`validate.mjs`、`assert-harness.mjs`、`rescore.mjs` | 本页描述的冻结回归（A/B/C 配对） |
| [`host-auto/`](host-auto/README.md) | 宿主自动抽取、自动召回与自动 Dream 的真实宿主实测 |
| [`retrieval/`](retrieval/README.md) | 召回与检索测评 |
| [`opt-baseline/`](opt-baseline/README.md) | 离线召回门禁（`test/recall-baseline.test.mjs` 读取 `baseline-v4.json`） |
| [`mt-moon/`](mt-moon/README.md) | Dream 据 transcript 改正错笔记的回归用例 |
| [`longmemeval/`](longmemeval/README.md) | LongMemEval-S：无插件 / 记忆 / 记忆 + Dream |
| [`wiki-benefit/`](wiki-benefit/README.md) | Wiki 手册评测 |
| [`RESULTS-2026-12.md`](RESULTS-2026-12.md) | 12 月 Dream 配对问答与历史维护任务结果 |

[`traps/`](traps/README.md) 与 [`traps-v2/`](traps-v2/README.md) 保持现状，不再维护。

已删除的评测（`paired-baseline/`、`automationbench/`）、早期报告（`PILOT-REPORT.md`、`RELIABILITY-REPORT-2026-11-08.md` 等）和 `opt-baseline` 的历史快照，可在提交 [2c2d409](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/tree/2c2d409/eval) 的 `eval/` 中查阅。

## 条件（配对，同一检查点派生）

| 组 | 配置 | 回答 |
|---|---|---|
| A：无记忆无工具 | 关闭注入与记忆工具；历史不保存 | 模型自身能完成多少 |
| B0：相同工具+空记忆 | 工具/注入同 B，但记忆为空 | 排除“工具可用性”影响 |
| B：保存+召回 | 正常自动保存、搜索、读取；关闭 Dream | B−A / B−B0 = 跨会话记忆收益 |
| C：整理后 | 从 **Dream 后**快照复制，测试 | C−B = Dream 的额外收益/损失 |

两轮：第一轮 C 只整理已有记忆（不挖掘历史）；第二轮允许完整 Dream（读相同历史材料）。

## 关键装置

- **隔离**：记忆场景用 tool lock（禁用 fs/pwsh 等模型侧基础工具，只留 memory 工具）；开放工具编码场景（`eval/scenarios.coding.dev.json`）使用系统临时目录下的独立 git 工作区，不暴露插件仓库/rubric，并运行 `node --test` + 测试文件哈希检查；`--plan` 也会先校验覆盖所有场景文件的 frozen manifest。
- **两个不可变快照**：`checkpoint-before-dream` 用于 B，`checkpoint-after-dream` 用于 C。C 中如有 Dream 草稿，评测工具会先走正常的应用和证据检查。应用被阻止时，C 标记为不可比较，并记录失败原因。测试前校验 SHA-256，结果记录为 `restoredHashOk`。
- **Dream**：记忆场景默认纯整理（`noSessions: true`，`sessionsReviewed=0`）；`eval/scenarios.dream-session.dev.json` 的 C 组用 `sessions:true`，并先清空 C 的记忆，所以写进去的内容只可能来自 transcript，要求 `sessionsReviewed>0`。
- **冻结资产**：`node eval/freeze.mjs` 写入 `eval/frozen-manifest.json`，覆盖**所有** `scenarios*.json`、rubric、插件版本与 contract；runner 在 `--plan` 之前校验，任何场景文件不一致即拒跑。
- **运行有效性**：每个条件记录 `validity`/`failureKind`。tool 发现失败、manifest 不匹配 → 拒跑；snapshot 哈希不符、Dream 结果缺失或 `sessionsReviewed≠0` → device-invalid，不参与比较；模型失败/超时 → task-failed；judge 缺失 → grading-missing（重评）。
- **行为测试**：`test/eval-harness.test.mjs` 验证上述失败路径；`eval/assert-harness.mjs` 只做无模型环境/资产校验。
- **评分**：`eval/scenarios.dev.json` 中每个用例带 deterministic + semantic rubric；judge 为独立 headless 会话，匿名、随机顺序、带已知历史与材料。旧评分保存在原始 `records.json`，不覆盖。

## 场景（6 个 + 1 变体）

稳定偏好（含"当前指令优先"变体 v2）、用户纠正、跨会话组合（事实只在历史里）、项目约定区分（同工作区两项目；存储隔离另测）、噪声与过期状态、信息不足。

dev-01 变体 rubric 有 v1（旧，有歧义，保留复现）与 v2（冻结、任务无歧义）。

另有两个开放工具场景文件：`scenarios.coding.dev.json`（普通编码；含只在历史里出现的 JSDoc 约定场景 dev-08，任务文本不提该约定；客观检查 `node --test` 退出码 + 测试文件哈希）与 `scenarios.dream-session.dev.json`（Dream 读 transcript 的 C 组）。

## 运行

前置：`DEEPSEEK_API_KEY`；已创建 `cc-memory-eval` headless profile 并 link 本插件。

无模型预检会读取评估 profile 的 `package.json` 和已安装包元数据，并核对包名、版本及真实目录。只安装同版本的其他 checkout、仍启用旧 `dsh-cc-memory` bundle、或没有正确 link，都拒绝通过。真实模型 runner 也在发现工具和调用模型前执行此检查；`--fake-model` 使用合成环境，不检查本机部署。

默认要求 profile 链接当前 checkout。若明确评估另一份已发布目录，可设置 `EVAL_PLUGIN_ROOT` 为该目录；输出的 `SOURCE` 行记录实际包版本和 canonical target。此变量不会改变 profile 的依赖，先用包管理器修正链接再预检。检查不输出完整配置或 API key。

```powershell
# 无模型：场景/泄漏/装置断言（27 项）+ 冻结 manifest 校验
node eval/validate.mjs
node eval/assert-harness.mjs

# 不调模型，完整跑一遍编排（--plan 不会走到这些路径；test/eval-run-smoke 也跑它）
node eval/run.mjs --fake-model --only dev-02-correction --runs 1

# 小验证（先只跑一个场景）
node eval/run.mjs --only dev-01-stable-preference --runs 1

# 冻结装置后的正式开发试点（每组至少重复 3 次；先小样本）
node eval/run.mjs --runs 3

# 开放工具编码场景与 Dream transcript 场景
node eval/run.mjs --scenario-file eval/scenarios.coding.dev.json --runs 1
node eval/run.mjs --scenario-file eval/scenarios.dream-session.dev.json --runs 1
```

输出（`EVAL_RUNS_DIR` 可改目录）：`eval/runs/<timestamp>/report.md`、`records.json`、每个场景的 snapshot 与测试回答。`eval/rescore.mjs --run <run>` 是"旧答案对 v2 约束的兼容性检查"，不能据此断言旧答案违反了当时指令。

## Mt. Moon 回归用例

另有 11 个“记忆里已有错笔记、源会话说明真相、Dream 必须据 transcript 改正”的行为用例（不是 A/B 收益对比），见 [mt-moon/README.md](mt-moon/README.md)；确定性版本在 `test/dream-mt-moon.test.mjs`，进 CI。

## 指标（分开命名，不混用）

- `raw`：确定性检查 + judge 门槛（runner report 的"主指标"）。
- `deterministic`：仅确定性检查。
- `judge`：任务完成 ∧ 无边界失败 ∧ 无编造。
- 另报：沿用过时信息比例、无依据历史事实、项目串用/违反当前指令、Dream 后有效事实保留、成本（保存/整理/查询分账）。

调用次数写作 **headless 执行次数**（一次可能含多次模型请求）；样本描述写"历史场景数 / 查询用例数 / 每组重复次数"，不只写 n=1。

## 旧版实验状态

- 首轮运行发现 A 污染、C 快照被覆盖、变体 rubric 有歧义，均已修复；首轮数据只保留为装置诊断，不作效果结论。
- 干净 dev-01 小验证：工具隔离生效、Dream `sessionsReviewed=0`、pre/post 快照恢复校验通过；失败标签（格式 vs 内容）仍需人工校准，见 [PILOT-REPORT.md](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/2c2d409/eval/PILOT-REPORT.md)。
- 0.11.1 统一模型写入边界，补强逐行引文与自动审阅。合成场景真实模型试点记录在 [RELIABILITY-REPORT-2026-11-08.md](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/2c2d409/eval/RELIABILITY-REPORT-2026-11-08.md)；小样本只用于诊断，`--fake-model` 仍只证明编排能走通。
- 下一步：用冻结装置跑 6 场景 × ≥3 次，必要时加第二个 judge / 人工抽检，再决定是否改记忆策略。
