"""Aggregate measured provider usage, replay snapshots and externally graded task outcomes."""

import hashlib
import io
import json
from difflib import unified_diff
from pathlib import Path
from statistics import median
import sys
from cases import CASES
import zstandard

FIELDS = ("inputTokens", "cacheReadTokens", "outputTokens", "totalTokens")


def read(p):
    return json.loads(p.read_text(encoding="utf-8"))


def total(usages):
    vals = {k: sum(int(u.get(k) or 0) for u in usages) for k in FIELDS}
    vals["estimatedUsd"] = (
        vals["inputTokens"] * 0.15
        + vals["cacheReadTokens"] * 0.003
        + vals["outputTokens"] * 0.6
    ) / 1e6
    return vals


def note_hashes(snapshot):
    return {
        str(p.relative_to(snapshot)).replace("\\", "/"): hashlib.sha256(
            p.read_bytes()
        ).hexdigest()
        for p in sorted(snapshot.glob("memory/**/memory/*.md"))
        if p.name != "MEMORY.md"
    }


def failed_rechecks(folder, session):
    """Use host tool result exit codes in event order, including long test output."""
    root = Path(read(folder / "host.json")["sandbox"])
    log = next(root.glob(f"home/sessions/*/{session}/session.v4.jsonl.zstd"))
    actions = {}
    previous_failed = False
    repeated = 0
    with log.open("rb") as compressed:
        lines = zstandard.ZstdDecompressor().stream_reader(
            compressed, read_across_frames=True
        )
        for line in io.BufferedReader(lines):
            row = json.loads(line)
            data = row.get("data", {})
            if row["type"] == "tool/call" and data["name"] == "project_workspace":
                args = data["arguments"]
                args = json.loads(args) if isinstance(args, str) else args
                actions[data["callId"]] = args.get("action")
            elif row["type"] == "tool/result":
                msg = data["message"]
                action = actions.get(msg.get("toolCallId"))
                text = "".join(c.get("text", "") for c in msg.get("content", []))
                if action == "replace" and text.startswith("Updated "):
                    previous_failed = False
                elif action == "check" and text.startswith("exit="):
                    failed = text.splitlines()[0] != "exit=0"
                    repeated += int(failed and previous_failed)
                    previous_failed = failed
    return repeated


def summarize(out):
    scratch = Path(read(out / "location.json")["scratch"])
    summary = dict(
        pricing="2026-12-05 DeepSeek Flash off-peak USD per million tokens: miss .15, hit .003, output .6; list estimate, not invoice",
        cases={},
        trials=[],
        arms={},
    )
    for k, c in CASES.items():
        d = out / k
        pr = d / "prepare"
        meta = read(d / "source.json")
        prep = read(pr / "turns.json")
        calls = read(pr / "usage.json")
        review = read(pr / "review.json")
        hist = [u for rec in prep["records"] for u in rec["usage"]]
        history_fg = total(hist)
        call_fg = total([u["usage"] for u in calls if u["purpose"] == "foreground"])
        dream = {f: call_fg[f] - history_fg[f] for f in (*FIELDS, "estimatedUsd")}
        decision = (
            read(pr / "review-decision.json")
            if (pr / "review-decision.json").exists()
            else {"accept": []}
        )
        snapshots = {a: note_hashes(scratch / k / "snapshots" / a) for a in "BC"}
        keys = {
            a: {p.split("/memory/")[-1]: v for p, v in n.items()}
            for a, n in snapshots.items()
        }
        summary["cases"][k] = dict(
            parent=meta["parent"],
            fixed=meta["fixed"],
            prompt=c["prompt"],
            stratum=c["stratum"],
            oracleRedGreen=not meta["before"]["pass_"] and meta["after"]["pass_"],
            notes=keys,
            sameNotes=keys["B"] == keys["C"],
            dreamMs=review["elapsedMs"],
            dreamUsage=dream,
            extraction=total(
                [u["usage"] for u in calls if u["purpose"] == "cc-memory-extract"]
            ),
            setupUsage=total([u["usage"] for u in calls]),
            proposed=len(review["proposals"]),
            accepted=decision["accept"],
            reason=decision.get("rationale", ""),
            sessionSource=meta["session"],
            historyCommits=meta["historyCommits"],
        )
        for a in "ABC":
            for rep in (1, 2):
                path = d / (a + str(rep))
                grade = read(path / "grade.json")
                turns = read(path / "turns.json")
                record = turns["records"][-1]
                audit = turns["audit"]
                calls = read(path / "usage.json")
                repeated = failed_rechecks(path, record["id"])
                review_file = {
                    "audit": "format-review.json",
                    "age": "install-review.json",
                }.get(k)
                reviewed = read(path / review_file) if review_file else grade
                changes = read(path / "changes.json")
                patch = []
                for filename in changes:
                    original = scratch / k / "template" / filename
                    edited = scratch / k / (a + str(rep)) / filename
                    patch.extend(
                        unified_diff(
                            original.read_text(encoding="utf-8").splitlines(
                                keepends=True
                            ),
                            edited.read_text(encoding="utf-8").splitlines(
                                keepends=True
                            ),
                            fromfile="a/" + filename,
                            tofile="b/" + filename,
                        )
                    )
                (path / "changes.patch").write_text("".join(patch), encoding="utf-8")
                decision = record.get("decision") or {}
                score = dict(
                    task=k,
                    arm=a,
                    rep=rep,
                    passed=grade["pass_"],
                    functionalPass=reviewed["pass_"],
                    completed=grade["completed"],
                    end=record.get("end"),
                    ms=record["ms"],
                    calls=len(record["tools"]),
                    changed=changes,
                    recallMessages=len(record["recall"]),
                    recallDecision=decision.get("status"),
                    memoryReads=sum(
                        x in ("memory_read", "memory_search") for x in record["tools"]
                    ),
                    visibleChecks=sum(op["action"] == "check" for op in audit),
                    repeatFailedChecks=repeated,
                    usage=total([u["usage"] for u in calls]),
                    usageByPurpose={
                        purpose: total(
                            [u["usage"] for u in calls if u["purpose"] == purpose]
                        )
                        for purpose in sorted({u["purpose"] for u in calls})
                    },
                    failedChecks=[
                        x for x, v in grade.get("checks", {}).items() if not v
                    ],
                )
                summary["trials"].append(score)
    for a in "ABC":
        trials = [x for x in summary["trials"] if x["arm"] == a]
        summary["arms"][a] = dict(
            passed=sum(x["passed"] for x in trials),
            functionalPass=sum(x["functionalPass"] for x in trials),
            completed=sum(x["completed"] for x in trials),
            runs=len(trials),
            medianSec=median(x["ms"] / 1000 for x in trials),
            recallRuns=sum(x["recallMessages"] > 0 for x in trials),
            explicitMemoryReadRuns=sum(x["memoryReads"] > 0 for x in trials),
            repeatFailedChecks=sum(x["repeatFailedChecks"] for x in trials),
            usage=total([x["usage"] for x in trials]),
        )
    (out / "summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return summary


if __name__ == "__main__":
    s = summarize(Path(sys.argv[1]).resolve())
    print(json.dumps(s["arms"], ensure_ascii=False, indent=2))
