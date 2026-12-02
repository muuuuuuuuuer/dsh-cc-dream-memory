# 在 DSH 里试一次跨会话召回

[English](README.md) · [下载示例工作区](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true)

示例附了两份 Cedar CI 故障记录。早期记录建议临时降低并发，后来的复盘明确了真正修法，并标明旧办法已废弃。安装插件、打开工作区后，约一分钟可试完。答题和自动召回使用你已配置的模型。

1. 把 ZIP 解压到现有 Git 仓库之外，再将解出的 `ci-recall` 文件夹添加为新的 DSH 工作区。如果已经克隆源码，也可以把 `examples/ci-recall` 复制到这个位置。
2. 在这个工作区的会话里粘贴下列命令，把引号里的路径换成解压得到的 `ci-recall` 文件夹**绝对路径**。首次导入两条笔记，重复导入会跳过同名笔记。

   ```text
   /memory import "你的绝对路径/ci-recall"
   ```

3. 在**同一个工作区另开新会话**，发送这条消息。

   ```text
   Cedar CI 又报了 QUEUE_DRAIN_TIMEOUT。请只根据自动召回的项目记忆，简短回答修法、验证命令和事故记录编号。
   ```

4. 展开消息下方的 **已召回 1 条记忆**，查看随消息附带的事故复盘。预期答案是先等待 `queue.drain()` 再关闭 worker，保留正常并发，用 `node --test ci-queue.test.mjs` 验证，依据 **CI-219**。如果自动召回超时，可以在 **记忆 → 记忆** 打开 **Cedar CI queue timeout — current fix**。

示例的验证测试只需要 Node.js。试完后，可在该工作区的 **记忆 → 记忆** 中删除两条 Cedar CI 笔记。自动召回使用示例中已保存的状态。在真实项目里，你可以用 **Dream** 从自己的历史会话提出改动，再审阅和采纳。
