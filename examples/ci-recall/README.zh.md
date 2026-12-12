# 在 DSH 里试一次跨会话召回

[English](README.md) · [下载示例工作区](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true)

两份虚构的 Cedar CI 事故记录描述了同一个超时问题。第一份记录临时处理办法，第二份给出真正的修法，并标明旧办法已废弃。示例使用默认的按需检索和你已配置的对话模型。

1. 把 ZIP 解压到现有 Git 仓库之外，再将解出的 `ci-recall` 文件夹添加为新的 DSH 工作区。如果已经克隆源码，也可以把 `examples/ci-recall` 复制到这个位置。
2. 在这个工作区的会话里粘贴下列命令，把引号里的路径换成解压得到的 `ci-recall` 文件夹**绝对路径**。首次导入两条笔记，重复导入会跳过同名笔记。

   ```text
   /memory import "你的绝对路径/ci-recall"
   ```

3. 在**同一个工作区另开新会话**，发送这条消息。

   ```text
   Cedar CI 又报了 QUEUE_DRAIN_TIMEOUT。请查项目记忆，对比两份事故记录。哪一步解决了问题？哪个临时办法已经废弃？给出准确的验证命令和最新事故编号，先别执行。
   ```

4. 打开记忆面板核对回答。**CI-207** 临时把测试改成串行。**CI-219** 恢复正常并发，在关闭工作进程前等待 `queue.drain()` 完成。如果模型漏掉更正，可以让它读 `project_ci_queue_current.md`。

在解压的工作区里运行下面的命令即可验证。只需 Node.js，无需安装依赖。

```sh
node --test ci-queue.test.mjs
```

这两条记录由示例提供。试完后可以在记忆面板中删除。
