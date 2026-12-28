# DSH 按需检索和手动 Dream 验收

DSH 0.4 专项检查可在独立 PowerShell 中运行 `$env:CC_HOST_TEST_RC1='1'; node eval/host-auto/run.mjs --offline`。只在临时配置里启用 4096 字节的回执索引，验证原生漏查时插件能找回尾部错误码。另测普通分叉的撤权与恢复、多目录共享与移除、侧栏状态、辅助模型和关闭后永久删除临时会话。使用合成材料，模型由脚本回放。

在仓库根目录运行。需要已安装的 DeepSeek Harness 桌面版。Windows 默认从本机应用目录查找，其他路径可设置 `DSH_EXE` 和 `DSH_CLI`。脚本运行桌面应用内置的 CLI，终端全局安装的 `dsh` 可能是另一个版本。

```sh
node eval/host-auto/run.mjs --offline
```

省略参数也默认离线。可在模式后加一个尚不存在的输出目录。脚本在系统临时目录创建独立的 `DSH_HOME`、项目和记忆库，加载当前源码的 `createMemoryPlugin`。模拟模型回复经过已安装宿主的会话、工具和命令入口，不需要 API 密钥。

1. 建立虚构的青岬项目历史。通过 `memory_save` 和 `/memory pin` 置顶抬头，随后更正交付时间，保留单次例外。由测试工具生成一次失败和一次成功的预检回执，另有一条尚未执行的提议。
2. 新会话仅开放 `memory_search` 和 `memory_read`。检查置顶出现在开场、交付更正未预先注入、历史和原文可读。
3. 另开会话执行 `/memory dream run --session <历史会话> --focus "…" --wait`。离线模式回放带工具详情的引文，检查待审差异中的来源序号、退出码和回执原文。正式库中仍应只有置顶笔记。

4. 离线模式下，若有宿主 schedule 服务，丢弃上一步的临时草案并创建测试任务。调用宿主立即投递，检查独立目标会话无多余用户消息与回复，确认只生成待审草案，显式批量采纳、撤销并关闭任务。
5. 在上述离线配置启动普通 spawn 子代理。验证子代理可读且提供提案式保存和更新工具。未确认的提案不能发布，确认后能撤销。更新的版本冲突、引文与合并由 test/phase2-followup.test.mjs 覆盖。

## 只验证调度

运行 `node eval/host-auto/run.mjs --schedule`。此入口只测定时触发、输入是否变化、单轮请求上限和冷却。两个临时项目各接收三次真实宿主投递，使用脚本模拟模型调用，遵守宿主给出的 `deliveryFloorEndsAt`。预计耗时两分钟。使用 `structured_output` 的正常任务请求数应为 1、0、1。使用最终提交和结束回复的宿主应为 2、0、2。连续触顶任务均应为 8、8、0。不会提交草案或调用付费模型。

## 新旧宿主与语义复核

用两个独立的子进程区分普通检索和额外模型复核。前者检查实际 SDK 的四个工具参数类型、双语概念组、无答案和越界参数，还运行下面的宿主检查。后者在 `llm/stream` 拦截请求并返回脚本结果，核验有交付时间、无审批人和单次调用限制。随后由写入会话分别记录中英对照和校准步骤，验证新会话能直接找到手册且没有多发一次复核。两者均为离线检查。

```powershell
pwsh -NoProfile -Command '$env:CC_HOST_TEST_INSPECT="1"; $env:CC_HOST_TEST_RETRIEVAL="1"; node eval/host-auto/run.mjs --offline'
pwsh -NoProfile -Command '$env:CC_HOST_TEST_SEMANTIC="1"; node eval/host-auto/run.mjs --offline'
```

默认使用本机桌面版。在独立目录安装需要对照的 DSH 后，可在另一个终端将 `DSH_CLI` 指向该目录的 `node_modules/@deepseek-ai/dsh/lib/bin.js` 绝对路径，再运行以上命令。保持 `DSH_EXE` 指向兼容的桌面运行时。以每次输出的 `host.json` 记录版本为准。

在提供独立索引的宿主上，`results.json` 的 `inspect.sessionSearch` 记录字段覆盖、允许范围命中和排除范围命中。旧接口 `inspect.searchProvider` 可能同时返回禁用错误。见[本次对照](../../docs/reports/2026-12-26-semantic-search.zh.md)。

## rc.5 接口与检索对照

以下 PowerShell 命令各自启动一个隔离宿主。第一个沿用出厂设置，第二个在临时配置中启用内存 SQLite 全文检索。两个命令完成后进程环境变量自动失效。

```powershell
pwsh -NoProfile -Command '$env:CC_HOST_TEST_INSPECT="1"; node eval/host-auto/run.mjs --offline'
pwsh -NoProfile -Command '$env:CC_HOST_TEST_FTS="1"; node eval/host-auto/run.mjs --offline'
```

两次都在标准会话中调用宿主的 `cordis_inspect`，检查运行时版本、工具、事件、服务和测试包转出的插件 Config。用同一个查询验证默认排序与显式时间排序。查看 `results.json` 的 `inspect.searchProvider` 和 `inspect.rankedHistory`。rc.5 的默认配置返回 `SESSION_QUERY_SEARCH_DISABLED`，此时能正常通过兼容索引查到原文。开启 `CC_HOST_TEST_FTS` 后要求原生搜索实际命中，不能只检查方法是否存在。此检查没有连接浏览器页面，不能验收 Client Slots 的实时显示效果。

## rc.4 及 rc.5 宿主检查

离线回放还会在 Dream 子代理中额外注册一个无害的本地工具，验证允许名单和执行守卫。模拟三次模型调用，每次包含 100 个未缓存输入、300 个缓存读取、5 个缓存写入和 15 个输出 Token。预期成功运行记录 1,260，刻意触发输出上限的单次运行记录 420。随后将同一会话从 A 移到 B 再移到 C，核对跨会话搜索、精确回读和附近消息的项目边界。

设置 `CC_HOST_TEST_PTC=1` 可在宿主的 PTC 进程中调用两次模拟预检工具，程序不打印回执。检查内部序号、退出码、搜索和回读，并用其中的成功回执完成定时 Dream 的起草、采纳与撤销。此项需要本机允许启动 PTC 子进程。

设置 `CC_HOST_TEST_CUA=on` 可断言父会话已挂载 `cua_run_code`，设为 `off` 会在临时配置中关闭并检查它。两种情况下 Dream 都只能看到四个整理工具，支持结构化输出的宿主还会提供 `structured_output`。测试不会调用电脑操作工具。

## 可选的 SSH 回环

在独立的空目录安装测试依赖 `npm install --prefix <目录> --ignore-scripts --no-audit --no-fund ssh2@1.17.0`，将 `CC_SSH_TEST_DIR` 设为该目录的绝对路径，再运行离线入口。临时密钥和环回地址仅用于本次测试。使用桌面端自带的运行时启动 DSH 执行守护进程，验证远端源码指纹、文件改动与切回本机的库隔离。该测试不连接用户的 SSH 服务器，也不覆盖异构系统。

## 可选的真模型小样

要验证自主多轮检索，见[三组 Flash high 宿主对照](../agent-pair/README.md)。由 DSH 的标准会话运行完整工具循环，每道题的搜索、读取和结束时机都由模型决定。

若要单独比较语义复核开关，使用[Flash high 配对评测](../flash-pair/README.md)。`--flash-dry` 验证链路，`--flash-pair` 会付费调用。下方的 `--live` 是另一项召回和 Dream 验收。

已设置 `DEEPSEEK_API_KEY` 且接受 API 费用时才运行。

```sh
node eval/host-auto/run.mjs --live
```

历史仍由脚本建立，回答和 Dream 使用 `deepseek-flash`。宿主只拿到本机回环服务的随机凭据。服务将虚构任务、插件的系统记忆策略、`memory-context` 开场、指定工具定义与交互记录配上简短的系统指令，发送到 DeepSeek Chat Completions 接口。回环服务把流式结果转成宿主使用的消息块。剔除宿主附带的无关环境信息，关闭文件、终端、网络工具与自动标题。这个条件与日常对话有差异。

每次启动最多转发 10 次模型请求，包含上游失败与重试。前台最多用前 5 次，剩余可用于 Dream。同一条响应中的多个工具调用只计一次模型请求。每次请求的输出上限分别为前台 4,096 和 Dream 16,384 Token。上限只用于本脚本。重新启动会重新计数。

默认结果在 `eval/runs/`。查看 `host.json` 中的宿主版本与临时目录，`requests.json` 中的上游尝试、`results.json` 中的回答、工具调用、用量和待审差异，以及 `done.json` 中的完成或错误状态。临时目录保留供核查。真模型答案要对照原始回执人工核实，运行成功不代表答对。见 [12 月 14 日小样](./FLASH-1214.zh.md)。

## 旧实验

0.37 已移除旧自动抽取和自动召回流程。复现 `--hard`、`--fixture`、`--recall-arm` 等历史实验请使用 [v0.36.0 的源码及运行说明](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/v0.36.0/eval/host-auto/README.md)。旧报告仍保留在本目录，包括[四组检索实验](./RECALL-ARMS.zh.md)和[潮汐馆](./TIDEGLASS.zh.md)。

`--series`、`--real-job` 和 `--game-job` 仍指向各自独立的旧实验脚本，它们直接使用模型服务，不受上述 10 次限制。本次未运行这些实验。
