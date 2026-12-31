"""Measures the first pass that the public site shows, on questions that people sorted by hand.

    cd services/api && uv run --with scikit-learn python ../web/site-first-pass.py FOLDER

FOLDER has train.csv and test.csv of Banking77 (CC BY 4.0), from
https://github.com/PolyAI-LDN/task-specific-datasets/tree/master/banking_data
A small model learns from the first file and answers the second. The curve comes from the function
that the product uses, so the page shows what a project with this data would.
"""

import csv
import json
import sys
from pathlib import Path

from openannotate_server.firstpass import curve
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline


def _read(path: Path) -> tuple[list[str], list[str]]:
    with path.open(newline="", encoding="utf-8") as file:
        rows = list(csv.DictReader(file))
    return [r["text"] for r in rows], [r["category"] for r in rows]


if __name__ == "__main__":
    folder = Path(sys.argv[1])
    texts, topics = _read(folder / "train.csv")
    asked, meant = _read(folder / "test.csv")
    words = TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True)
    model = make_pipeline(words, LogisticRegression(C=20, max_iter=1000)).fit(texts, topics)
    chances = model.predict_proba(asked)
    sure = chances.max(axis=1).tolist()
    said = model.classes_[chances.argmax(axis=1)]
    compared = [(s, bool(a == b)) for s, a, b in zip(sure, said, meant, strict=True)]
    about = {"questions": len(asked), "topics": len(set(meant)), "learned_from": len(texts)}
    points = [
        {k: round(v, 4) if isinstance(v, float) else v for k, v in point.items()}
        for point in curve(compared, sure)
    ]
    target = Path(__file__).parent / "src" / "site" / "first-pass.json"
    target.write_text(json.dumps(about | {"points": points}, indent=None) + "\n")
    print(about, "right:", sum(r for _, r in compared) / len(compared))
