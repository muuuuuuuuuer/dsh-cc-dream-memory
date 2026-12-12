# 召回评测基线

在仓库根目录运行。离线用例使用真实 `MemoryStore` 和召回钩子，选择器回复由用例控制。

```powershell
node eval/opt-baseline/run.mjs --check
node eval/opt-baseline/run.mjs --check --compare eval/opt-baseline/baseline-v4.json
```

当前门禁基线是 `baseline-v4.json`（Markdown 快照 `baseline-v4.md`）。v4 只改了跨环境用例的两条 RELAY 笔记：笔记的环境现在写在 frontmatter 的 `env` 字段，宿主不再从正文推断，各项指标与 v3 相同。v3 的 `baseline-v3.json` 见提交 988a36d，Markdown 快照见 [baseline-v3.md](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/2c2d409/eval/opt-baseline/baseline-v3.md)。v3 起，开场召回只整条附上笔记或给出指针，不再按命中段落切片。v2 中的 6 个切片和段落去重用例按新规则改写，紧预算多字段指标 `multiFieldTight` 因此由 8/10 降到 0：笔记装不进 900 字预算时，只给出指针。[baseline-v2.md](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/2c2d409/eval/opt-baseline/baseline-v2.md) 是历史快照。真实选择器的两轮实验见 [paired-v2.md](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/2c2d409/eval/opt-baseline/paired-v2.md)，该快照生成于补充真实宿主发现的历史状态标题用例之前。

原 19 题和 v0.31.0 的快照已从工作树删除，可在提交 [2c2d409](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/tree/2c2d409/eval/opt-baseline) 查阅。新版门禁检查整题所需字段、冲突证据、附件模式和文件来源，覆盖中英查询、同错误码跨环境、Wiki 引用、紧预算、来源漂移、同会话版本和摘录去重、隔离、取消及选择器故障。大库排序另有 270 余条候选的离线压力用例。

`--check` 将确定性场景失败转成非零退出码。`--compare` 同时检查用例及评分版本，对新版基线的关键离线指标降级报错。修改评测用例或评分后，先用同一套规则重建参考结果。`--save` 仅接受新路径，历史快照可直接保留。

## 真实选择器对照

```powershell
git worktree add --detach .scratch/recall-v031 8e98fb6
node eval/opt-baseline/run.mjs --live --timeout=4000 --repeats=2 --reference .scratch/recall-v031 --save eval/opt-baseline/live-trial-new.json
git worktree remove .scratch/recall-v031
```

使用 `DEEPSEEK_API_KEY` 请求 DeepSeek Flash。两份实现使用相同的用例、模型适配器和超时，每题交替运行顺序。逐轮记录缓存命中及 token，并把原生超时和超时后兜底成功分别计数。报告中的缓存状态来自服务端观测。样本较小时，P95 会接近最大值。

只比较选择器推理开关时，同一份当前代码可以显式请求 high 与 off。两组使用相同超时，按题交替先后。

```powershell
node eval/opt-baseline/run.mjs --check --live --compare-thinking --timeout=4000 --repeats=2 --save eval/runs/recall-thinking-pair.json
```

Live 层验证证据进入实际召回消息；主代理是否用对证据由 `eval/host-auto` 验证。当前 Live 适配器在收到整包响应后产生事件，验证流式早停需要真正的流式适配器。

## 召回启发式减法消融（0.32.0）

0.35 删掉了启发式的开关和消融脚本 `ablate.mjs`，启发式本身常开。下表是删除前最后一次结果，也是 `docs/ARCHITECTURE.md` 第 15 节那份「模型变强后可删」清单的依据。

2026-12-03 在 `deepseek/deepseek-flash`（召回显式 `reasoningEffort: 'off'`，timeout 6000 ms，每变体 1 轮，55 条活动笔记未触及 12 KB manifest 截断上限）上的实测结果：

| 变体 | Live 严格通过 | Live 必答事实 | 超时 | 负例误报 | 源漂移拦截 | 选择器 P50/P95 | 离线门禁 | Rank@1 / MRR | 离线兜底 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline（全开） | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 643 / 845 ms | 40/40 | 100% / 1.000 | 7/7 |
| OFF: `zhAliases` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 691 / 993 ms | 40/40 | 80% / 0.804 | 7/7 |
| OFF: `idfRank` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 687 / 890 ms | 39/40 | 87% / 0.906 | 7/7 |
| OFF: `literalFallback` | 13/15 | 29/29 | 0 | 0/2 | 1/1 | 625 / 852 ms | 33/40 | 100% / 1.000 | 0/7 |
| OFF: `envRegex` | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 703 / 1038 ms | 36/40 | 100% / 1.000 | 7/7 |
| OFF: `wikiDedup` | 13/15 | 29/29 | 0 | 0/2 | 1/1 | 650 / 819 ms | 39/40 | 100% / 1.000 | 7/7 |
| OFF: 全部 5 块召回脚手架 | 14/15 | 29/29 | 0 | 0/2 | 1/1 | 652 / 866 ms | 30/40 | 80% / 0.804 | 0/7 |

结论与边界：全部召回脚手架关闭时，内核安全门禁（退隐不泄露、负例 `0/2`、源漂移拦截 `1/1`）保持不变。当前 55 条笔记全部装得进 manifest，`zhAliases` / `idfRank` 的优势主要在笔记规模超过 manifest 截断阈值（离线 `Offered@12` 从 100% 降至 80%）时显现；`literalFallback` 在选择器失败或超时时仍不可少；`envRegex` 的退役还需另在 `eval/host-auto/execution-recall.mjs` 验证生产环境零误触。
