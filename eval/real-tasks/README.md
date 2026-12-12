# 历史维护任务对照

本实验让 DSH 前台代理在真实历史提交的父版本上编辑文件。每个任务有三个条件，每个条件执行两次。校准题单独运行。参见同目录的 cases.py 与 experiment.py，任务题面、可编辑文件、原始会话事件定位、历史提交及验收规则都在这两处。

## 重放范围

A 关闭插件。B 从历史材料自动抽取。C 从同一轮抽取继续运行手动 Dream，由审阅者在隔离宿主中作出采纳或暂缓的决定。C 未产出有效提案时仍参加执行。

每个任务回放两个短会话。第一段使用任务截止前本机 DSH 某条用户消息的原文，并加上本轮仅确认收到的提示。第二段通过一个只读工具展示父版本之前最近最多三次涉及目标文件的 Git 提交说明。A、B、C 也都可以从工作区 PROJECT-HISTORY.txt 查到这份提交记录。这是对真实资料的节选回放。对照不估计完整长期会话库的效果。

每次前台执行启动独立 DSH_HOME，使用各自独立的文件副本并禁用本轮学习。为使恢复的来源与会话仍能按路径找到，宿主使用同一个只读项目标识目录，project_workspace 工具将编辑实际写入本轮副本。模型只能列出、搜索、读取声明的文件，逐段修改指定文件，执行预定的可见检查。父版本之后的提交、隐藏测试、其他各组结果均不在工具范围内。每个正式回合的上限为 240 秒。

## 复现

需要 Windows、DSH 桌面版、Node 22 或更新版本、Python 3 和 zstandard、DEEPSEEK_API_KEY、两个本机项目的历史 Git 对象和指定的 DSH 历史消息。将 NOVEL_AGENT_REPO 指向对应的 novel-agent checkout。两个 checkout 的 node_modules 应已安装。创建依赖目录联接以重用本机工具版本。运行目录使用一个全新路径。

~~~powershell
python -X utf8 eval/real-tasks/calibrate.py eval/runs/my-calibration
python -X utf8 eval/real-tasks/experiment.py init eval/runs/my-real-tasks
python -X utf8 eval/real-tasks/experiment.py prepare eval/runs/my-real-tasks
~~~

先核对每个 source.json 的 before 与 after。前者应失败，后者应通过。prepare 生成 review.json 后，审阅有提案的任务，对照任务原有的历史证据。在同目录写入 review-decision.json，accept 是采纳的文件名列表，另记理由及审阅者。空列表表示全部暂缓。驱动通过插件的正式采纳接口应用决定。全部准备结束后执行下列命令。

~~~powershell
python -X utf8 eval/real-tasks/experiment.py run eval/runs/my-real-tasks
python -X utf8 eval/real-tasks/check-audit-format.py eval/runs/my-real-tasks
node eval/real-tasks/check-release-install.mjs eval/runs/my-real-tasks
python -X utf8 eval/real-tasks/summarize.py eval/runs/my-real-tasks
~~~

每次执行的 grade.json 记录验收，turns.json 记录宿主结束状态、工具动作、召回事件，usage.json 记录实际模型流的用量。运行目录里保留了本机历史片段和路径，应按本地项目数据处理。输出的 summary.json 只列统计与判定，便于查阅。

发布文档题检查中英文命令与渠道、安装测试。小说项目题由历史修复提交里的独立测试和工作区测试共同验收。容量重试题注入 350 毫秒响应延迟，检查重试、容量释放与最终成功断言。在真实 CI 和真实发布服务上产生的最终效果超出了这一轮验收范围。

两道题另做事后功能复核。输入体检的历史测试固定了中文括号和“字”的写法。check-audit-format.py 在六个最终副本上使用同一条宽松断言，接受标题与字符数正确、排版不同的输出。新版本安装题中，check-release-install.mjs 在两个临时 DSH 配置里实际安装锁定版本的 npm 包和 GitHub Release 归档，核验包名、版本后，对该题六次执行采用相同规则。summary.json 同时保存原始验收和复核结果。定价换算使用本轮周末时段的 Flash 价格，其他日期需要重新核对费率。
