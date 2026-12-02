# Try your first recall in DeepSeek Harness

[简体中文](README.zh.md) · [Download the demo workspace](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true)

The demo uses two sample incident records from Cedar CI. The earlier record recommends a temporary workaround. The later one records the actual fix and marks the earlier approach obsolete. Try it in about a minute after installing the plugin and opening the workspace. The chat and automatic recall use your configured model.

1. Extract the ZIP outside your existing Git repositories and add the extracted `ci-recall` folder as a new DSH workspace. If you already have the source, you can copy `examples/ci-recall` to the same location instead.
2. In a chat in that workspace, paste the command below. Replace the quoted path with the **absolute path** to the extracted `ci-recall` folder. It imports two notes and skips existing notes with the same names.

   ```text
   /memory import "/absolute/path/to/ci-recall"
   ```

3. Open a **new chat in the same workspace** and paste this prompt.

   ```text
   Cedar CI is reporting QUEUE_DRAIN_TIMEOUT again. Use only the automatically recalled project memory. Briefly give the fix, the exact verification command and the incident record ID.
   ```

4. Expand **Recalled 1 memory** under your message to see the incident excerpt attached to the chat. The expected answer is to await `queue.drain()` before closing the worker, keep normal concurrency and verify with `node --test ci-queue.test.mjs`. The current record is **CI-219**. If automatic recall times out, open **Memory → Memories** and look for **Cedar CI queue timeout — current fix**.

The verification test runs with Node.js and needs no dependencies. To remove the demo notes, open **Memory → Memories** in the demo workspace and delete the two Cedar CI notes. Automatic recall uses the status already saved in these sample records. Use your own history and **Dream** to propose and review changes in a real project.
