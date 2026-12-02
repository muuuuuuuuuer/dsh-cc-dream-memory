# Wiki handbook evaluation · Wiki 手册评测

Run from the source repository root with Node 22 or newer.

```sh
npm ci
npm run verify
node eval/wiki-benefit/run.mjs --stress --fake-model
```

The offline run checks that the evaluation accepts a guide and that its text reaches recall. The answers are scripted.

For the live run, configure `DEEPSEEK_API_KEY` in your terminal and run the command below.

```sh
node eval/wiki-benefit/run.mjs --stress
```

In PowerShell 7.2 or newer, use `$env:DEEPSEEK_API_KEY = Read-Host -MaskInput "DeepSeek API key"`. In Bash, use `read -rsp "DeepSeek API key: " DEEPSEEK_API_KEY`, then `export DEEPSEEK_API_KEY`. The live run sends synthetic sessions to DeepSeek and uses your API quota.

The three groups share the same extraction snapshot. Both Dream groups start from the same consolidated ordinary notes. The Wiki group then generates guides. Acceptance is simulated by the evaluation script.

Each run writes a fresh directory under `eval/runs/`. Open `REPORT.md` for scores, proposal and acceptance counts, reading and recall counts, and token usage. Check `results.json` for answers and judge outputs. `recalledWiki` records automatically attached guide text, while `readWiki` records guides opened through `memory_read`. Invalid verdicts are pending regrade. The `paired` section compares questions with valid verdicts in all groups.

## 在 DeepSeek Harness 手动检查

1. 在测试项目的两个会话里记录同一任务的不同环节。例如一个会话记录 CI 故障症状，另一个记录修复和验证结果。
2. 运行 `/memory dream run --focus "CI 故障排查与验证" --wait`。在 **Dream** 核对适用条件、步骤和出处，再采纳指南。
3. 在同项目的新聊天里问一个流程问题，检查自动召回附加的内容。用 **Wiki** 打开指南并核对来源。
4. 在 **记忆** 中修改一条被引用的笔记。检查指南是否标为待复核，并在新聊天里验证它暂停自动召回。重新运行 Dream，采纳引用新版来源的修订，然后在新聊天里验证召回恢复。

For a manual check in English, use the same sequence in a test project. Record a recurring failure and its verified fix across two chats, run focused Dream, inspect and accept a guide, and look for it in a fresh chat's attachments. Edit a cited note and check that the guide is held, then accept a revision against the updated source and repeat the question.
