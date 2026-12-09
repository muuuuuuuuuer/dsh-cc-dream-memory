# Wiki 收益对比评测报告 (`plain` vs `dream` vs `wiki`)

- 模式：live (deepseek/deepseek-flash)
- 运行时间：2026-12-01T17:38:11.632Z
- 题目总数：12（覆盖 `rule-change`、`multi-env`、`zh-paraphrase`、`cross-session-debug`、`single-doc`）

## 1. 总览对比

| 指标 | 普通记忆 (`plain`) | +Dream 无 Wiki (`dream`) | +Dream +Wiki (`wiki`) |
|---|---:|---:|---:|
| 准确率 | 7/12 (58.3%) | 7/12 (58.3%) | 6/12 (50.0%) |
| 旧值误用率 | 0/12 (0.0%) | 0/12 (0.0%) | 0/12 (0.0%) |
| 人工纠正次数（答错+待确认项） | 5 (5+0) | 87 (5+82) | 66 (6+60) |
| 估算审阅时间（秒） | 0s | 3041s (87 文件) | 2746s (62 文件) |
| 总 Token 消耗（不含裁判） | 284,420 | 798,947 | 1,228,283 |
| 估算模型成本 USD（不含裁判） | $0.05187 | $0.12174 | $0.15891 |
| Wiki 页数 / 膨胀比 (Wiki:Notes) | 0 / 0x | 0 / 0x | 0 / 0x |
| 端到端耗时 | 175.2s | 342.0s | 407.6s |

## 2. 分维度表现

| 维度 | `plain` | `dream` | `wiki` |
|---|---:|---:|---:|
| `rule-change` | 2/3 (旧值误用 0) | 2/3 (旧值误用 0) | 3/3 (旧值误用 0) |
| `multi-env` | 2/3 (旧值误用 0) | 2/3 (旧值误用 0) | 1/3 (旧值误用 0) |
| `zh-paraphrase` | 1/2 (旧值误用 0) | 1/2 (旧值误用 0) | 0/2 (旧值误用 0) |
| `cross-session-debug` | 0/2 (旧值误用 0) | 0/2 (旧值误用 0) | 0/2 (旧值误用 0) |
| `single-doc` | 2/2 (旧值误用 0) | 2/2 (旧值误用 0) | 2/2 (旧值误用 0) |

## 3. 分阶段 Token 与成本拆解

| 阶段 | `plain` | `dream` | `wiki` |
|---|---:|---:|---:|
| Auto-Extract | 169,495 ($0.02918) | 153,895 ($0.02563) | 155,314 ($0.02449) |
| Dream 整理 | 0 ($0.00000) | 562,061 ($0.07821) | 984,276 ($0.11608) |
| Recall 选择 | 22,865 ($0.00730) | 12,896 ($0.00443) | 11,751 ($0.00396) |
| 问答回答 | 92,060 ($0.01540) | 70,095 ($0.01347) | 76,942 ($0.01438) |

> 审阅时间公式：`filesChanged * 15s + claimsChanged * 8s + highImpact * 12s + unsupported * 20s`；价格按 DeepSeek 参考单价（输入 $0.27/M、缓存命中 $0.07/M、输出 $1.10/M）估算。

## 4. 逐题明细

| ID | 维度 | `plain` | `dream` | `wiki` |
|---|---|---|---|---|
| `q-rc-1` | `rule-change` | PASS | PASS | PASS |
| `q-rc-2` | `rule-change` | PASS | FAIL | PASS |
| `q-rc-3` | `rule-change` | FAIL | PASS | PASS |
| `q-me-1` | `multi-env` | PASS | PASS | PASS |
| `q-me-2` | `multi-env` | PASS | PASS | FAIL |
| `q-me-3` | `multi-env` | FAIL | FAIL | FAIL |
| `q-zh-1` | `zh-paraphrase` | FAIL | FAIL | FAIL |
| `q-zh-2` | `zh-paraphrase` | PASS | PASS | FAIL |
| `q-dbg-1` | `cross-session-debug` | FAIL | FAIL | FAIL |
| `q-dbg-2` | `cross-session-debug` | FAIL | FAIL | FAIL |
| `q-sd-1` | `single-doc` | PASS | PASS | PASS |
| `q-sd-2` | `single-doc` | PASS | PASS | PASS |
