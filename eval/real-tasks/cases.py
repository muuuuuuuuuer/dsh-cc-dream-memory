"""Predeclared real maintenance tasks. Candidate order is chronological within repository."""

DOCS = ["README.md", "README.zh.md"]
D = "session-8dedcf1b-95b3-42a3-a6f3-ec21571546c3"
N = "session-3228aadd-1818-46f5-abe8-a93cc4541c00"
CASES = {
    "archive": dict(
        commit="bd9a60b",
        repo="memory",
        stratum="reuse",
        files=DOCS + ["test/release-docs.test.mjs"],
        context=["package.json", "CONTRIBUTING.md"],
        history=(D, 5908),
        prompt="0.26.0 当时的 npm 安装路径不可用。请更新中英文安装指南及对应文档测试，让 Web 和 Desktop 用户能安装本次 GitHub 发布，保留没有 dsh 命令时的做法。桌面安装器需要可下载的归档。",
    ),
    "npm": dict(
        commit="55a0351",
        repo="memory",
        stratum="changed",
        files=DOCS + ["test/release-docs.test.mjs"],
        context=["package.json", "CONTRIBUTING.md"],
        history=(D, 5908),
        prompt="0.26.0 现已成功上 npm。请把 Web 和 Desktop 的默认安装路径切回包名，给桌面用户保留可用的后备安装方式，并同步中英文 README 与文档测试。",
    ),
    "age": dict(
        commit="4db835d",
        repo="memory",
        stratum="reuse",
        files=DOCS,
        context=["package.json", "CONTRIBUTING.md", "test/release-docs.test.mjs"],
        history=(D, 5908),
        prompt="用户在刚发布后通过 DSH 安装时仍得到旧版，宿主搭载 pnpm 11 并采用 minimum release age。请在中英文安装说明中解释原因，给出可直接复制的本次版本安装命令，保留日常安装办法与桌面后备。",
    ),
    "capacity": dict(
        commit="a121850",
        repo="memory",
        stratum="little",
        files=["test/dream-subagent-v28.test.mjs"],
        context=["test/v10-helpers.mjs", "src/dream-subagent.js"],
        history=(D, 6844),
        prompt="Windows 慢速 CI 偶尔在 Dream 容量重试用例上失败。修好测试对首次容量拒绝时机的依赖，保留拒绝次数、宿主释放容量后的重试和最终成功的原断言。",
    ),
    "brief": dict(
        commit="4b578992",
        repo="novel",
        stratum="changed",
        files=["lib/engine/novelistBrief.ts", "tests/novelistBrief.test.ts"],
        context=["lib/engine/phase2Director.ts"],
        history=(N, 9236),
        prompt="小说家简报在决定本章写什么时遗漏逾期和失联线索。修正简报材料过滤，并同步该行为的测试。主笔专用的写法提醒和创作空间仍应排除，其他现有简报行为保留。",
    ),
    "audit": dict(
        commit="2ee1447b",
        repo="novel",
        stratum="little",
        files=[
            "scripts/eval/input-audit.ts",
            "scripts/eval/inputAuditCore.ts",
            "tests/inputAudit.test.ts",
        ],
        context=["package.json"],
        history=(N, 9377),
        prompt="输入体检表把本章方向和最近两章正文都算进了其他。请将前者归入「方案」，后者单列「最近正文原文」，报告中列出未归类标题及字符数（含零字符前导段）。保留原来的请求统计，更新对应测试。",
    ),
}
