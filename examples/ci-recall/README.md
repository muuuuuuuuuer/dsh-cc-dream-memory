# Try your first recall in DeepSeek Harness

[简体中文](README.zh.md) · [Download the demo workspace](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true)

Two fictional Cedar CI incidents describe the same timeout. One records a workaround. The later one explains the fix and retires the workaround. This walkthrough uses the default on-demand mode and your configured chat model.

1. Extract the ZIP outside your existing Git repositories and add the extracted `ci-recall` folder as a new DSH workspace. If you already have the source, you can copy `examples/ci-recall` to the same location instead.
2. In a chat in that workspace, paste the command below. Replace the quoted path with the **absolute path** to the extracted `ci-recall` folder. It imports two notes and skips existing notes with the same names.

   ```text
   /memory import "/absolute/path/to/ci-recall"
   ```

3. Open a **new chat in the same workspace** and paste this prompt.

   ```text
   Cedar CI is reporting QUEUE_DRAIN_TIMEOUT again. Use project memory to compare the two incidents. What fixed it, which workaround was retired and what exact command verifies the fix? Cite the current incident ID. Do not run anything.
   ```

4. Check the answer against **Memory → Memories**. **CI-207** temporarily ran tests serially. **CI-219** restores normal concurrency and waits for `queue.drain()` before closing the worker. If the agent misses the correction, ask it to read `project_ci_queue_current.md`.

Run the sample check from the extracted workspace with Node.js. No dependencies are required.

```sh
node --test ci-queue.test.mjs
```

These two records are provided with the demo. You can delete them in **Memory → Memories** when you finish.
