# DSH 自动记忆实测

[0.35.0 四组自主检索、自动召回与 Dream 对照](./RECALL-ARMS.zh.md) 使用冻结历史和读工具。下方原有实验保留兼容模式，答题权限另见各自说明。

用 10 道合成题测同一个虚构项目。问题覆盖项目约定、纠错、跨会话组合、临时指令与未知信息，以及跨会话排障。每题要求 2–3 个字段全部正确。改编了 [LongMemEval](https://github.com/xiaowu0162/LongMemEval) 的题型，历史和问题均为本插件自制素材。

[2026-12-02 实测结果和逐题记录](RESULTS.zh.md)

## 三个自动环节

1. **自动抽取。** 在真实 DSH Web 宿主建立 6 个历史会话，用正常会话事件触发插件。显式记忆、修正及短会话空闲补扫都由插件调度。历史主代理只需回复「收到」，测试不会直接写笔记，也不会调用 `memory_save`。记录每次抽取结果和笔记版本，包括失败、覆盖不全及保留旧值。
2. **自动召回。** 用同一个宿主和模型，在空记忆组及真实抽取快照组回答同一批问题。每次使用新会话，关闭该会话的学习以保护快照。分别记录宿主确实附上的记忆、选择器状态以及逐题答案。
3. **自动 Dream。** 在抽取快照分叉后启用自动 Dream，续发一条无新事实的普通历史消息，由宿主事件触发插件调度。检查自动启动原因、实际审阅的历史、成本、建议和证据。应用只通过产品现有证据门控，测试延后删除、缺证据和需要确认的改动。若采纳使快照发生变化，且采纳前的笔记仍与分叉一致，再答同样 10 题。否则报告 Dream 未形成可比较的处理组。

A 为空记忆，B 为自动抽取后的自动召回，C 为自动 Dream 草稿经门控采纳后的自动召回。宿主禁止历史与答题的前台代理调用工具，后台抽取与 Dream 子代理仍按插件的正常方式使用工具。评分按字段核对。空答与无法解析的回答保留为待复核。

## 运行

### 潮汐馆的配对实验

同一项目内比较采纳 Dream 提案之前和之后的答题表现。见 [题库](./fixture-tideglass.mjs) 和 [本次实测](./TIDEGLASS.zh.md)。运行需要真实 API，使用新目录。

```sh
node eval/host-auto/run.mjs --fixture=tideglass eval/runs/tideglass-new
node eval/host-auto/score-tideglass.mjs eval/runs/tideglass-new
```

运行中出现 `Review pending` 时，按原始会话核对 `review.json` 的证据、内容和关联组。15 分钟内在同一目录写入 `decision.json`，格式为 `{"runId":"本轮 ID","accept":["已核实的文件名.md"],"reason":"审阅理由"}`。同组文件一起决定。只允许采纳有来源的提案，不能手写答案补入笔记。所有提案都暂缓或采纳后笔记哈希未变时，脚本会停止比较。

12 段合成历史结束后冻结自动抽取，先让 Dream 完成草稿，再出题。B 使用未采纳草稿的原项目，C 使用采纳后的同一项目，两组都保留原始工具证据查询。A 用空项目对照。每题创建新会话，关闭学习和前台工具。评分脚本检查历史命令、来源会话、笔记哈希和每个字段，同时列出增加和失去的正确答案。输出 `scores.json`。

### 通用运行方式

需要 Windows 上的 DeepSeek Harness 桌面安装和 `DEEPSEEK_API_KEY`。可用 `DSH_EXE`、`DSH_CLI` 指定非默认安装路径。运行会调用真实模型，使用独立 `DSH_HOME`，通过 Cordis 在宿主加载当前 checkout 的插件工厂。所有历史都是虚构数据。

```sh
node eval/host-auto/run.mjs
```

使用 `node eval/host-auto/run.mjs --hard` 跑另一组 10 道难题（虚构 Heron 部署流水线，10 段历史，见 `fixture-hard.mjs`）。其中 7 段由前台代理调用脚本化的 `heron_ops` 工具，错误码、退出码、有效修法、成功标记和命令打印的警告只出现在工具输出里。后台抽取只能引用用户原话，这些事实可由历史证据回查送达，也可由 Dream 引用工具结果写进经审核的笔记。另外几题考用户亲口说的更正、按环境区分的例外和未定的想法。C 组在抽取快照上手动运行一次 Dream（同 `/memory dream run`），按审阅者的做法采纳所有带有效引文的提案，删除除外；结果里同时记录更严格的证据门控会暂缓哪些。总时限 50 分钟。

`--fixture=<name>` 加载 `fixture-<name>.mjs`，走同样的完整流程（`--hard` 等同 `--fixture=hard`）。`node eval/host-auto/run.mjs --fixture=kestrel` 跑第二组 10 道难题：虚构 Kestrel 夜间同步，11 段历史，其中 8 段调用 `kestrel_ops`。比 Heron 组多考几种情况：同一错误码对应两种原因（表膨胀，或有 job 持锁）；staging 的修法在 production 会被拒绝；一条后续命令只出现在工具输出的 NOTE 里；最近一次运行要按环境分别取；还有一个字段没有任何依据，应答 UNKNOWN。

Kestrel 的 C 组从固定的 11 段真实会话构建工具证据并运行 Dream。评测对引用不足的改动保持暂缓，日志中的 `adopted` 来自实际切换计数。`fieldSources` 记录每个工具字段所需的原始事件和索引状态，`trials[].fieldEvidence` 记录这些事件片段是否确实进入答题上下文，以及答案字段是否正确。预期值和证据要求只供评分使用。

复用首次完整运行的命名 fixture 时，传入新输出目录、之前的 `results.json` 和该轮 `host.json` 里的 `sandbox`。重跑使用新宿主目录，只复制结果中固定的原生会话，并校验 Dream 前的笔记快照。C 组重新建立证据索引。

命名 fixture 可在同一冻结历史上分别使用 `--treatment=evidence`、`--treatment=dream` 和 `--treatment=both`。三组分别启用原始证据、Dream 草稿审核或两者，均保留普通抽取的基线。字段送达以对应事件实际发送的片段指纹核对，其他笔记出现相同文字不计入该字段的工具证据送达。

要比较 Dream 推理档位，复用同一个已完成的 `--hard` 输出和其 `host.json` 中的合成环境目录。每组只复制该次运行的十段原生会话及 Dream 前的笔记快照，校验笔记和会话指纹，并只复跑评估所需的 C 组。档位只作用于 Dream 子代理。

```powershell
node eval/host-auto/run.mjs --hard --dream-effort=high <new-output-dir> <prior-results.json> <prior-sandbox>
node eval/host-auto/run.mjs --hard --dream-effort=low <another-output-dir> <prior-results.json> <prior-sandbox>
```

## 验收执行期召回

两个设置使用同一条 staging 笔记和同一份合成发布工具。验收固定 staging 开场选择器为空选择，复现「首步没有附上修法」这一前提。前台模型与步间选择器使用真实模型，错误码由 DSH 工具执行隔离脚本后返回。修法的动作标识只写在笔记里，工具参数描述只公开通用动作。验收检查召回的顺序、重复失败的检查、有效修法之后的成功检查，以及 production 是否避开 staging 修法。

```powershell
node eval/host-auto/run.mjs --execution-recall=off eval/runs/execution-recall-off
node eval/host-auto/run.mjs --execution-recall=on eval/runs/execution-recall-on
```

## 验收从工具经验到结果反馈的全链路

```powershell
node eval/host-auto/run.mjs --execution-recall=cycle eval/runs/memory-cycle
node eval/host-auto/run.mjs --execution-recall=cycle-compact eval/runs/memory-cycle-compact
```

从空笔记开始，主代理执行一次有真实退出码的合成故障恢复，验证即时触发的 Dream 生成独立提案。先用新会话验证待审草稿对召回不可见，再由夹具审阅器通过正式采纳接口应用有引用凭证且无未支持断言的提案。随后在各自独立的执行目录中重放两次 staging 恢复、一次 production 和一次原修法失效。以真实退出码、磁盘标记及账本记录判定结果。评测控制重放时的开场选择器，步间选择与主代理继续用真实模型。

`cycle-compact` 增加一条夹具专用规则，要求 Dream 的单条笔记正文控制在 500 字符内，用于对照步间召回预算对投放的影响。真实模型的额外工具调用也会记录，生产环境的越界动作和多余探查分别判定。

## 其他宿主复测

只复跑一道题时，使用 `node eval/host-auto/run.mjs --one`。它重放 Q04 所需的三段历史，在新会话里答一次题，然后观察自动 Dream 是否启动及是否生成草稿。单题模式不采纳草稿。

使用 `node eval/host-auto/run.mjs --lifecycle` 验证另外两条链路。来源核查在同一真实会话内先召回一条有来源版本的记忆，再改动它引用的文件并发起下一轮，记录正文是否被截住、核实提示是否进入宿主事件。经验整理在两个独立会话里执行同一个只读合成检查，记录真实工具调用和退出码。较早失败的会话标记为已审阅，后续成功由宿主调度自动 Dream。提案照常经证据门控，只有通过的内容才用于新会话召回。

如果这组测试生成了待审查的提案，可以对照实际工具结果审阅草稿，确认后在原临时宿主中走正常采纳流程，再开新会话测召回。这一步复用同一个提案，无需再生成一次。

```sh
node eval/host-auto/run.mjs --lifecycle <new-output-dir> <prior-results.json> <prior-sandbox> <reviewed-note.md>
```

可把一个尚不存在的目录作为参数传入。默认将原始结果、宿主版本和日志写到 `eval/runs/host-auto-*`。为缩短等待，抽取空闲窗口设为 1.8 秒，Dream 最小间隔设为 0，召回时限设为 8 秒。运行不验证默认 24 小时的调度等待行为。`results.json` 中查询 token 来自 DSH 主代理消息，和 Dream 的用量独立记录，查询数字不包含召回选择器等后台请求。

如果抽取阶段已完成、宿主中途退出，可在原进程结束后复用头一轮的抽取快照与原生会话。`host.json` 的 `sandbox` 字段指向原临时宿主目录。恢复执行只重新触发自动 Dream 和答题，启动前检查冻结笔记的 SHA-256。

```sh
node eval/host-auto/run.mjs <new-output-dir> <prior-results.json> <prior-sandbox>
```
