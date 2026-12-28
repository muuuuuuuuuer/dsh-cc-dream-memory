"""Offline CPU comparison. Run with python -I -B eval/retrieval/e5-baseline.py.

Requires a local multilingual-e5-large snapshot, PyTorch, Transformers and
safetensors. No model fitting, threshold selection or per-query reporting.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
from time import perf_counter


START = perf_counter()
THREADS = 4
BATCH = 8
ROOT = Path(__file__).resolve().parent
SNAPSHOT = Path(os.environ.get(
    "E5_MODEL_DIR", Path.home() / ".cache/huggingface/hub/models--intfloat--multilingual-e5-large"
    / "snapshots/0dc5580a448e4284468b8909bae50fa925907bc5",
))


def offline(event, args):
    if event in {"socket.connect", "socket.sendto", "socket.getaddrinfo", "socket.gethostbyname"}:
        raise PermissionError("Network access disabled for the offline evaluation")


sys.addaudithook(offline)
os.environ.update(
    HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
    HF_HUB_DISABLE_IMPLICIT_TOKEN="1", DO_NOT_TRACK="1", TOKENIZERS_PARALLELISM="false",
    CUDA_VISIBLE_DEVICES="", OMP_NUM_THREADS=str(THREADS), MKL_NUM_THREADS=str(THREADS),
    OPENBLAS_NUM_THREADS=str(THREADS), NODE_OPTIONS="",
)

import torch
from transformers import AutoModel, AutoTokenizer


def corpora():
    # These two modules contain static data. Never import the retrieval engine.
    script = """
        import * as independent from './independent-cases.mjs';
        import * as wiki from './wiki-cases.mjs';
        const file = id => 'project_' + id + '.md';
        process.stdout.write(JSON.stringify({
          independent: {
            notes: independent.notes.map(([id, name, description, body]) =>
              ({ file: file(id), name, description, body })),
            queries: independent.queries.map(({ query, expected }) =>
              ({ query, expected: expected.map(file) })),
          },
          wikiHeldOut: { notes: wiki.notes, queries: wiki.heldOut },
        }));
    """
    data = subprocess.check_output(
        ["node", "--input-type=module", "-e", script], cwd=ROOT, timeout=30,
    )
    return json.loads(data)


@torch.inference_mode()
def encode(tokenizer, model, texts):
    vectors = []
    for start in range(0, len(texts), BATCH):
        inputs = tokenizer(texts[start:start + BATCH], max_length=512, truncation=True,
                           padding=True, return_tensors="pt")
        hidden = model(**inputs).last_hidden_state
        mask = inputs["attention_mask"].unsqueeze(-1).bool()
        pooled = hidden.masked_fill(~mask, 0).sum(dim=1) / mask.sum(dim=1)
        vectors.append(torch.nn.functional.normalize(pooled, p=2, dim=1))
    return torch.cat(vectors)


def evaluate(tokenizer, model, notes, queries):
    started = perf_counter()
    files = [note["file"] for note in notes]
    if len(set(files)) != len(files) or len(files) < 3:
        raise ValueError("Each corpus needs at least three uniquely identified notes")
    texts = ["passage: " + "\n".join(note[key] for key in ("name", "description", "body"))
             for note in notes]
    passages = encode(tokenizer, model, texts)
    questions = encode(tokenizer, model, ["query: " + row["query"] for row in queries])
    scores = questions @ passages.T
    if not torch.isfinite(scores).all():
        raise ValueError("Non-finite cosine scores")
    ranked = scores.argsort(dim=1, descending=True, stable=True)[:, :3]
    positive, negative = [], []
    top1 = 0
    recall = 0.0
    for row, order, values in zip(queries, ranked.tolist(), scores, strict=True):
        wanted = set(row["expected"])
        accepted = set(row.get("accepted", []))
        if not (wanted | accepted).issubset(files):
            raise ValueError("Unknown relevance label")
        best = values[order[0]].item()
        if not wanted:
            negative.append(best)
            continue
        positive.append(best)
        # As in the JS evaluation, alternatives count for top-1 only.
        found = [files[index] for index in order]
        top1 += int(found[0] in (wanted | accepted))
        recall += len(wanted.intersection(found)) / len(wanted)
    return {
        "top1": top1, "positives": len(positive), "negatives": len(negative),
        "meanRecallAt3": recall / len(positive),
        "positiveTop1Range": [min(positive), max(positive)],
        "negativeTop1Range": [min(negative), max(negative)] if negative else None,
        "seconds": round(perf_counter() - started, 3),
    }


def main():
    torch.set_num_threads(THREADS)
    torch.set_num_interop_threads(1)
    datasets = corpora()
    for name in ("model.safetensors", "tokenizer.json", "config.json"):
        if not (SNAPSHOT / name).is_file():
            raise FileNotFoundError("Required local snapshot file missing: " + name)
    local = {"local_files_only": True, "trust_remote_code": False}
    tokenizer = AutoTokenizer.from_pretrained(SNAPSHOT, use_fast=True, **local)
    model = AutoModel.from_pretrained(SNAPSHOT, use_safetensors=True, **local).cpu().eval()
    result = {"setupSeconds": round(perf_counter() - START, 3)}
    for name, corpus in datasets.items():
        result[name] = evaluate(tokenizer, model, **corpus)
    result["totalSeconds"] = round(perf_counter() - START, 3)
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
