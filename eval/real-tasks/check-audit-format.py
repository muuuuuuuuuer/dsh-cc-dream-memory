"""Secondary, formatting-independent check for all six input-audit trials."""

import sys
from pathlib import Path
from experiment import CASES, REPOS, dump, execute, load, show, visible


def check(cwd):
    c = CASES["audit"]
    target = cwd / "tests/audit-format-oracle.test.ts"
    original = show(REPOS["novel"], c["commit"], c["files"][-1]).decode("utf-8")
    old = 'expect(report).toContain("未归类标题：(head)（0 字）");'
    new = r"""const lines=report.split(/\r?\n/);
        const head=lines.findIndex(line=>line.includes("(head)") && /(?:^|\D)0(?:\D|$)/.test(line));
        expect(head).toBeGreaterThanOrEqual(0);
        expect(lines.slice(Math.max(0,head-6),head+1).join("\n")).toMatch(/未归类|未分类|其他|未知|未登记/);"""
    if original.count(old) != 1:
        raise RuntimeError("Historical oracle changed")
    target.write_text(original.replace(old, new), encoding="utf-8")
    try:
        args = visible("audit", c)
        args[-1] = "tests/" + target.name
        return execute(cwd, args)
    finally:
        target.unlink()


if __name__ == "__main__":
    OUT = Path(sys.argv[1]).resolve()
    base = Path(load(OUT / "location.json")["scratch"]) / "audit"
    for a in "ABC":
        for rep in (1, 2):
            slot = a + str(rep)
            dest = OUT / "audit" / slot
            if not (dest / "grade.json").exists():
                continue
            strict = load(dest / "grade.json")
            run = check(base / slot)
            dump(
                dest / "format-review.json",
                dict(
                    pass_=strict["completed"]
                    and strict["visible"]["code"] == 0
                    and run["code"] == 0,
                    **run,
                ),
            )
