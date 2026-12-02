# 0.29.0 Wiki evaluation results · Wiki 评测结果

## 完整对照 · Full comparison

DeepSeek Flash answered ten synthetic questions. All three groups started from the same extraction snapshot, and both Dream groups shared the same consolidated ordinary notes. The evaluation script simulated acceptance. Both Wiki proposals were deferred in the full run, so those answers had access to the ordinary notes.

三组使用同一份抽取快照和 DeepSeek Flash，两个 Dream 组共用同一份整理后的普通笔记。采纳由脚本模拟。完整运行的两份 Wiki 提案均被暂缓。

| Question | Plain | Dream | Dream + Wiki |
|---|:---:|:---:|:---:|
| Aurora current release command | ✗ | ✓ | ✓ |
| Aurora freeze window and exception | ✗ | ✓ | ✓ |
| Aurora environment targets | ✗ | ✗ | ✓ |
| Cedar CI root causes | ✗ | ✓ | ✓ |
| Cedar regression verification | ✗ | ✓ | ✓ |
| Oak restore from the current snapshot | ✗ | ✓ | ✓ |
| Oak restore and overwrite safeguards | ✗ | ✓ | ✗ |
| Edge source drift | ✓ | ✓ | ✓ |
| Oak missing approval | ✓ | ✓ | ✓ |
| Quill retention | ✓ | ✓ | ✓ |
| **Total** | **3/10** | **9/10** | **9/10** |

| Metric | Plain | Dream | Dream + Wiki |
|---|---:|---:|---:|
| Questions pending regrade | 0 | 0 | 0 |
| Wiki guides proposed / accepted | 0 / 0 | 0 / 0 | 2 / 0 |
| Wiki shown automatically / opened with `memory_read` | 0 / 0 | 0 / 0 | 0 / 0 |
| Average `memory_read` calls per question | 1.80 | 1.50 | 1.50 |
| Average query tokens (recall and answering) | 7,655 | 5,647 | 6,067 |

The Wiki pass used **83,895** tokens to produce the two proposals.

## 最后一项引文修复后的定向复测 · Focused follow-up

The follow-up generated guides from the same ordinary-note contents and reran three selected questions. Both guides were accepted. The Wiki pass used **57,475** tokens.

修复最后一项引文误判后，定向复测沿用相同的普通笔记内容，生成并采纳两份指南，只复跑了下列三题。

| Question | Correct | Wiki attached automatically | Wiki opened with `memory_read` |
|---|:---:|:---:|:---:|
| Aurora environment targets | ✓ | — | ✓ |
| Cedar CI root causes | ✓ | ✓ | ✓ |
| Cedar regression verification | ✓ | ✓ | ✓ |

The full comparison and focused follow-up are separate runs with distinct question counts.

[Reproduce the evaluation](README.md) · [0.29.0 CI results](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/runs/46809054986)
