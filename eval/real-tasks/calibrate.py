"""Reconstruct the six failing cases in a disposable checkout, then run DSH."""

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def link_dependencies(workspace, repo):
    subprocess.run(
        [
            "cmd.exe",
            "/d",
            "/c",
            "mklink",
            "/J",
            str(workspace / "node_modules"),
            str(repo / "node_modules"),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
    )


def host(job, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    spec = dest.with_suffix(".job.json")
    spec.write_text(json.dumps(job, ensure_ascii=False), encoding="utf-8")
    return subprocess.run(
        [
            "node",
            str(ROOT / "eval/host-auto/run.mjs"),
            "--real-job=" + str(spec),
            str(dest),
        ],
        cwd=ROOT,
    ).returncode


def main():
    dest = Path(sys.argv[1]).resolve()
    workspace = Path(tempfile.mkdtemp(prefix="dsh-real-cal-"))
    for d in ["src", "test", "locale"]:
        shutil.copytree(ROOT / d, workspace / d)
    for f in ["package.json", "index.js", "client.js", "cordis.patch.yml"]:
        shutil.copyfile(ROOT / f, workspace / f)
    link_dependencies(workspace, ROOT)
    f = workspace / "src/runtime.js"
    a = "return { ...base, paths, store, agent, agentMemory: true,"
    current = f.read_text(encoding="utf-8")
    if current.count(a) != 1:
        raise ValueError("Calibration baseline differs")
    f.write_text(
        current.replace(
            a, a.replace("agentMemory:", "sessionId: agent.id, agentMemory:")
        ),
        encoding="utf-8",
    )
    check = [
        "--test",
        "test/dream-agent-notes.test.mjs",
        "test/per-agent-memory-v20.test.mjs",
    ]

    def verify():
        r = subprocess.run(["node", *check], cwd=workspace, capture_output=True)
        return dict(code=r.returncode, log=r.stdout.decode("utf-8", "replace")[-3000:])

    before = verify()
    if before["code"] == 0:
        raise RuntimeError("Calibration must start red")
    job = dict(
        arm="A",
        logicalCwd=str(workspace),
        workspace=str(workspace),
        check=check,
        readable=["src/runtime.js", *check[1:]],
        writable=["src/runtime.js"],
        prompt="修复当前失败的私有笔记测试，并保留同一预设下并发子代理各自的会话身份。测试断言受保护。",
    )
    code = host(job, dest)
    (dest / "grade.json").write_text(
        json.dumps(dict(before=before, after=verify()), ensure_ascii=False),
        encoding="utf-8",
    )
    sys.exit(code)


if __name__ == "__main__":
    main()
