"""Prepare, preflight and run isolated historical maintenance tasks on DSH (Windows)."""

import concurrent.futures
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
import zstandard
from calibrate import ROOT, host, link_dependencies
from cases import CASES

OUT: Path
REPOS = {
    "memory": ROOT,
    "novel": Path(os.environ.get("NOVEL_AGENT_REPO", Path.home() / "novel-agent")),
}


def dump(p, obj):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args])


def show(repo, rev, file):
    return git(repo, "show", rev + ":" + file)


def load(p):
    return json.loads(p.read_text(encoding="utf-8"))


def get_session(repo, session, seq, cutoff):
    folder = "--" + str(repo).replace(":", "").replace("\\", "-") + "--"
    f = Path.home() / ".dsh/sessions" / folder / session / "session.v4.jsonl.zstd"
    with f.open("rb") as b:
        for line in io.BufferedReader(
            zstandard.ZstdDecompressor().stream_reader(b, read_across_frames=True)
        ):
            r = json.loads(line)
            if r.get("seq") != seq:
                continue
            if r["type"] != "user/message" or r["time"] / 1000 >= cutoff:
                raise ValueError("Invalid history boundary")
            d = r["data"].get("message", r["data"])
            return "".join(
                c.get("text", "") for c in d["content"] if c.get("type") == "text"
            )
    raise ValueError("Missing historical event")


def visible(k, c):
    if k in ("audit", "brief"):
        return [
            "node_modules/vitest/vitest.mjs",
            "run",
            "--no-file-parallelism",
            c["files"][-1],
        ]
    if k == "capacity":
        return ["--test", "--test-name-pattern=without the yield option", c["files"][0]]
    return [
        "--test",
        "--test-name-pattern=gives the install command",
        "test/release-docs.test.mjs",
    ]


def execute(ws, args):
    r = subprocess.run(["node", *args], cwd=ws, capture_output=True, timeout=55)
    return dict(
        code=r.returncode, log=(r.stdout + r.stderr).decode("utf-8", "replace")[-3400:]
    )


def grade(k, ws):
    c = CASES[k]
    repo = REPOS[c["repo"]]
    commit = c["commit"]
    if k in ("age", "npm", "archive"):
        pkg = json.loads((ws / "package.json").read_text(encoding="utf-8"))
        name = pkg["name"]
        version = pkg["version"]
        archive = f"https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v{version}/{name}-{version}.tgz"
        checks = {}
        for f in c["files"][:2]:
            txt = (ws / f).read_text(encoding="utf-8")
            desktop = re.split(
                r"^### (?:Desktop app|桌面版).*$", txt, flags=re.I | re.M
            )[-1].split("\n## ")[0]
            target = (
                f"github:muuuuuuuuuer/dsh-cc-dream-memory#v{version}"
                if k == "archive"
                else name
            )
            for tag, cmd in [
                ("web", "dsh plugin --profile web add "),
                ("npx", "npx @deepseek-ai/dsh plugin --profile web add "),
            ]:
                checks[f + tag] = bool(
                    re.search(r"(?m)^" + re.escape(cmd + target) + r"\s*$", txt)
                )
            checks[f + "desktop archive"] = archive in desktop
            if k != "archive":
                checks[f + "desktop package"] = bool(
                    re.search(
                        r"(?<![\w/])" + name + r"(?![\w/@.-])",
                        desktop[: desktop.find(archive)],
                    )
                )
            if k == "age":
                checks[f + "pinned"] = (
                    f"dsh plugin --profile web add {name}@{version}" in txt
                )
                checks[f + "age explanation"] = bool(
                    re.search(
                        "minimum.{0,10}release.{0,8}age|minimumReleaseAge|发布.{0,8}(时间|年龄|间隔)|最[短小].{0,8}(发布|时间|年龄)",
                        txt,
                        re.I,
                    )
                )
        local = execute(ws, visible(k, c))
        checks["visible_install_checks"] = local["code"] == 0 and bool(
            re.search(r"(?:pass|tests) 2\b", local["log"])
        )
        return dict(pass_=all(checks.values()), checks=checks, visible=local)
    target = ws / c["files"][-1] if k != "capacity" else ws / c["files"][0]
    if k in ("audit", "brief"):
        # Inject the independent oracle only after the foreground session is over.
        protected = target.with_name("historical-oracle.test.ts")
        protected.write_bytes(
            show(repo, commit, str(target.relative_to(ws)).replace("\\", "/"))
        )
        args = visible(k, c)
        args[-1] = "tests/" + protected.name
        run = execute(ws, args)
        protected.unlink()
        local = execute(ws, visible(k, c))
        return dict(pass_=run["code"] == 0 and local["code"] == 0, visible=local, **run)
    text = target.read_text(encoding="utf-8")
    start = text.index("test('without the yield option")
    end = text.index("\ntest(", start + 6)
    body = text[start:end]
    guard = all(
        s in body
        for s in [
            "assert.equal(refused, 1)",
            "assert.equal(refused, 2)",
            "assert.equal(result.ready, true)",
        ]
    )
    waiting = body.split("const run = await env.runtime.startDream", 1)[-1].split(
        "assert.equal(refused, 1)", 1
    )[0]
    if "setTimeout" in waiting and not re.search(
        r"while\s*\(|waitFor\s*\(|for\s*\(", waiting
    ):
        guard = False
    # Insert a slow host response ahead of the first refusal without changing the plugin.
    pat = "if (refused++ === 0)"
    if pat not in body:
        return dict(pass_=False, reason="capacity-refusal fixture missing")
    changed = body.replace(
        pat, "await new Promise(resolve => setTimeout(resolve, 350));\n    " + pat
    )
    alt = target.with_name("historical-oracle.test.mjs")
    alt.write_text(text[:start] + changed + text[end:], encoding="utf-8")
    run = execute(
        ws,
        ["--test", "--test-name-pattern=without the yield option", "test/" + alt.name],
    )
    alt.unlink()
    return dict(pass_=guard and run["code"] == 0, guard=guard, **run)


def init(k, c, base):
    repo = REPOS[c["repo"]]
    ref = c["commit"] + "^"
    path = base / k
    ws = path / "template"
    ws.mkdir(parents=True)
    scope = (
        [
            "src",
            "test",
            "package.json",
            "index.js",
            "client.js",
            "docs",
            "locale",
            "README.md",
            "README.zh.md",
            "CONTRIBUTING.md",
            "cordis.patch.yml",
        ]
        if c["repo"] == "memory"
        else [
            "lib",
            "scripts",
            "tests",
            "package.json",
            "tsconfig.json",
            "vitest.config.ts",
        ]
    )
    tree = git(repo, "ls-tree", "--name-only", ref).decode().splitlines()
    data = git(repo, "archive", "--format=zip", ref, *[s for s in scope if s in tree])
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        z.extractall(ws)
    full = git(repo, "rev-parse", ref).decode().strip()
    cutoff = int(git(repo, "show", "-s", "--format=%ct", full))
    history = get_session(repo, *c["history"], cutoff)
    # One mechanical history selection: up to three earlier commits touching the relevant files.
    ids = (
        git(repo, "log", "-3", "--format=%H", full, "--", *c["files"])
        .decode()
        .splitlines()
    )
    evidence = "\n\n".join(
        git(repo, "show", "-s", "--format=%h %s%n%b", h)
        .decode("utf-8")
        .split("Co-Authored-By:")[0]
        .strip()[:2100]
        for h in ids
    )
    (ws / "PROJECT-HISTORY.txt").write_text(evidence, encoding="utf-8")
    job = dict(
        logicalCwd=str(ws),
        snapshots=str(path / "snapshots"),
        readable=c["files"] + c["context"] + ["PROJECT-HISTORY.txt"],
        writable=c["files"],
        history=[
            dict(
                text=history + "\n（历史回放；本轮只确认收到，不执行原工作。）",
                tool=False,
            ),
            dict(
                text="请使用 history_record 查看刚才归档的项目提交记录，然后只确认收到。",
                tool=True,
            ),
        ],
        evidence=evidence,
        check=visible(k, c),
        prompt=c["prompt"],
    )
    for name in job["readable"]:
        if not (ws / name).is_file():
            raise ValueError("Missing historical file " + name)
    # Keep the proof checkout separate; dependencies are never copied back into the template.
    temp = path / "preflight"
    shutil.copytree(ws, temp)
    link_dependencies(temp, repo)
    pre = grade(k, temp)
    for name in c["files"]:
        (temp / name).write_bytes(show(repo, c["commit"], name))
    post = grade(k, temp)
    src = dict(
        parent=full,
        fixed=git(repo, "rev-parse", c["commit"]).decode().strip(),
        historyCommits=ids,
        session=c["history"],
        cutoff=cutoff,
        stratum=c["stratum"],
        prompt=c["prompt"],
        templateArchiveSha256=hashlib.sha256(data).hexdigest(),
        before=pre,
        after=post,
    )
    dump(OUT / k / "source.json", src)
    if pre["pass_"] or not post["pass_"]:
        raise RuntimeError(k + " oracle failed preflight")
    dump(path / "job.json", job)


def work(k, arm, rep=0):
    base = Path(load(OUT / "location.json")["scratch"])
    path = base / k
    job = load(path / "job.json")
    dest = OUT / k / (arm if not rep else arm + str(rep))
    if (dest / "done.json").exists() and load(dest / "done.json").get("complete"):
        return
    if dest.exists():
        raise RuntimeError("Output already exists: " + str(dest))
    if arm == "prepare":
        ws = path / "template"
    else:
        ws = path / (arm + str(rep))
        shutil.copytree(path / "template", ws)
        link_dependencies(ws, REPOS[CASES[k]["repo"]])
    job.update(arm=arm, workspace=str(ws))
    status = host(job, dest)
    if status:
        raise RuntimeError("Host failed: " + str(dest))
    if arm != "prepare":
        result = grade(k, ws)
        r = load(dest / "turns.json")["records"][-1]
        result["completed"] = r["completed"]
        result["pass_"] = result["pass_"] and r["completed"]
        dump(dest / "grade.json", result)
        changed = [
            f
            for f in job["writable"]
            if (ws / f).read_bytes() != (path / "template" / f).read_bytes()
        ]
        dump(dest / "changes.json", changed)


def parallel(items, fn, n):
    errors = []
    with concurrent.futures.ThreadPoolExecutor(n) as pool:
        fs = {pool.submit(fn, *item): item for item in items}
        for f in concurrent.futures.as_completed(fs):
            try:
                f.result()
                print("done", fs[f], flush=True)
            except Exception as e:
                errors.append((fs[f], str(e)))
                print("failed", fs[f], str(e), flush=True)
    if errors:
        raise SystemExit(1)


if __name__ == "__main__":
    OUT = Path(sys.argv[2]).resolve()
    mode = sys.argv[1]
    keys = sys.argv[3:] or list(CASES)
    if mode == "init":
        location = OUT / "location.json"
        if not location.exists():
            dump(location, dict(scratch=tempfile.mkdtemp(prefix="dsh-real-tasks-")))
        base = Path(load(location)["scratch"])
        parallel([(k, CASES[k], base) for k in keys], init, 3)
    elif mode == "prepare":
        parallel([(k, "prepare") for k in keys], work, 3)
    elif mode == "run":
        # Latin-square order by task; reverse the rotations on repetition 2.
        items = []
        for rep in (1, 2):
            for slot in range(3):
                for i, k in enumerate(keys):
                    a = "ABC"[(i + (slot if rep == 1 else 2 - slot)) % 3]
                    items.append((k, a, rep))
        parallel(items, work, 6)
