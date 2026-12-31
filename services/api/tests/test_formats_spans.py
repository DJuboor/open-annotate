"""Names in texts as people have them: words with tags, spaCy, pipelines and GLiNER."""

import io
import json
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import ImportItem, Source, describe
from openannotate_server.formats.recognize import recognize
from openannotate_server.rows import content_key
from tests.formats_help import answer, fitted, given, label, read, record, write
from tests.test_formats_text import LINKED, MOOD, NEWS, TEXT, _linked
from tests.test_label_imports import bring_in, labels_by_key
from tests.world import World

ADA = "Ada Lovelace lived in London"
WORDS = ADA.split()
TAGS = ["B-PER", "I-PER", "O", "O", "B-LOC"]
FOUND = ["PER: Ada Lovelace", "LOC: London"]


def said(item: ImportItem) -> list[str]:
    """Return the labels of a text with the words they are on."""
    text = (item.content or {})["text"]
    spans = [x for x in item.labels if "start" in x.data]
    return [f"{x.class_name}: {text[x.data['start'] : x.data['end']]}" for x in spans]


def lines(*rows: Any) -> str:
    return "\n".join(json.dumps(row) for row in rows)


def parquet(rows: list[dict[str, Any]], names: list[str] | None = None) -> bytes:
    """Return a Parquet file as the Hub has them. names are those of the numbers in ner_tags."""
    table, out = pa.Table.from_pylist(rows), io.BytesIO()
    if names:
        tags = {"feature": {"names": names, "_type": "ClassLabel"}, "_type": "Sequence"}
        about = {"info": {"features": {"ner_tags": tags}}}
        table = table.replace_schema_metadata({"huggingface": json.dumps(about)})
    pq.write_table(table, out)
    return out.getvalue()


# --- Words with tags ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("words", "tags", "written"),
    [
        ("tokens", "ner_tags", TAGS),
        ("words", "labels", ["I-PER", "I-PER", "O", "O", "I-LOC"]),
        ("tokens", "tags", ["B-PER", "E-PER", "O", "O", "S-LOC"]),
        ("words", "ner", ["B-PER", "L-PER", "-", None, "U-LOC"]),
        ("tokens", "ner_tags", ["PER", "PER", "O", "O", "LOC"]),
    ],
    ids=["IOB2", "IOB1", "BIOES", "BILOU", "no prefixes"],
)
def test_a_tag_for_each_word(words, tags, written):
    """Given words and tags in any of the usual ways, names are where they are in the text."""
    [item], warnings = read("ner_jsonl", lines({words: WORDS, tags: written}))
    assert (said(item), item.content["text"], warnings) == (FOUND, ADA, {})
    assert item.key == content_key(item.content), "as when the row is imported as data"
    assert (item.metadata, item.tags, item.is_checked) == ({}, [], True)


def test_numbers_get_their_names_from_the_hub():
    """Given the Parquet file of a dataset, numbers become names. Without names, it says so."""
    rows = [{"id": "7", "tokens": WORDS, "pos_tags": [1] * 5, "ner_tags": [1, 2, 0, 0, 3]}]
    named = parquet(rows, ["O", "B-PER", "I-PER", "B-LOC", "I-LOC"])
    [item], warnings = read("ner_jsonl", named, "train.parquet")
    assert (item.key, said(item), item.metadata) == ("7", FOUND, {})
    assert list(warnings) == [
        "Read only the names in ner_tags. Other tags of the words were left out"
    ]
    [item], warnings = read("ner_jsonl", parquet(rows), "train.parquet")
    assert (item.labels, item.is_unread) == ([], True)
    assert describe(warnings)[0].startswith("Left out the labels of 1 text, because ner_tags has")


def test_words_beside_their_text_keep_its_spaces():
    """Given a text and its words, places are those in the text. Too few tags are a mistake."""
    row = {"text": "Ada, in  Kiel.", "tokens": ["Ada", ",", "in", "Kiel", "."]}
    tags = ["B-PER", "O", "O", "B-LOC", "O"]
    [item], _ = read("ner_jsonl", lines(row | {"ner_tags": tags}))
    assert (said(item), item.content) == (["PER: Ada", "LOC: Kiel"], {"text": row["text"]})
    with pytest.raises(ValueError, match="row 1: it has 5 words but 4 tags"):
        read("ner_jsonl", lines(row | {"ner_tags": tags[:4]}))


def test_gliner_counts_the_last_word_too():
    """Given the training data of GLiNER, labels go from the first word to the last one."""
    row = {"tokenized_text": WORDS, "ner": [[0, 1, "PER"], [4, 4, "LOC"], [4, 9, "LOC"]]}
    row["relations"] = [[0, 1, "lived in"], [0, 2, "lived in"]]
    [item, nothing], warnings = read("ner_jsonl", json.dumps([row, {**row, "ner": []}]))
    assert said(item) == FOUND
    first, second, link = item.labels
    assert link.data == {"source": str(first.id), "target": str(second.id)}
    assert (nothing.labels, nothing.is_checked) == ([], True)
    assert describe(warnings) == [
        "Left out 1 label on words that the text does not have",
        "Left out 3 relations to labels that are not there",
    ]


# --- Texts with places -------------------------------------------------------------------


@pytest.mark.parametrize(
    "content",
    [
        json.dumps([[ADA, {"entities": [[0, 12, "PER"], [22, 28, "LOC"]]}]]),
        lines([ADA, {"entities": [[0, 12, "PER"], [22, 28, "LOC"]]}]),
        lines({"text": ADA, "entities": [[0, 12, "PER"], [22, 28, "LOC"]]}),
        lines(
            {
                "text": ADA,
                "ents": [
                    {"start": 0, "end": 12, "label": "PER"},
                    {"start": 22, "end": 28, "label": "LOC"},
                ],
            }
        ),
        lines(
            {
                "text": ADA,
                "spans": [
                    {"start": "0", "end": "12", "type": "PER"},
                    {"start": 22, "end": 28, "type": "LOC"},
                ],
            }
        ),
    ],
    ids=["spaCy", "spaCy lines", "lists", "displaCy", "own program"],
)
def test_places_in_a_text(content, tmp_path):
    """Given labels that say where they start and end, no matter what the fields are called."""
    [item], warnings = read("ner_jsonl", content)
    assert (said(item), item.content, item.metadata) == (FOUND, {"text": ADA}, {})
    assert (warnings, item.is_suggested) == ({}, False)
    (tmp_path / "x.json").write_text(content)
    assert recognize(Source(tmp_path / "x.json", "x.json")).id == "ner_jsonl"


def test_ner_annotator_and_texts_that_nobody_labeled(tmp_path):
    """Given its file, places are right behind an emoji, which browsers count twice.

    Texts that are null are counted, there and in a list of spaCy, and unused classes are known.
    """
    entities = [[3, 15, "PER"], [25, 31, "LOC"]]
    pairs = [None, [f"\U0001f600 {ADA}", {"entities": entities}], None, ["Hi", {"entities": []}]]
    file = tmp_path / "annotations.json"
    file.write_text(json.dumps({"classes": ["PER", "LOC", "ORG"], "annotations": pairs}))
    source = Source(file, file.name)
    assert recognize(source).id == "ner_jsonl"
    first, second = FORMATS["ner_jsonl"].reader(source)
    assert (said(first), said(second), list(source.classes)) == (FOUND, [], ["PER", "LOC", "ORG"])
    note = "that nobody labeled, because the file has only null in their place"
    assert describe(source.warnings) == [f"Left out 2 texts {note}"]
    spacy = [None, [ADA, {"entities": [[0, 12, "PER"], [22, 28, "LOC"]]}]]
    [item], warnings = read("ner_jsonl", json.dumps(spacy))
    assert (said(item), describe(warnings)) == (FOUND, [f"Left out 1 text {note}"])
    broken = {"classes": ["PER"], "annotations": [[ADA, {"entities": []}], [ADA]]}
    with pytest.raises(ValueError, match="annotation 2 is not a text and its entities"):
        read("ner_jsonl", json.dumps(broken))


def test_columns_of_parquet_that_hold_lists():
    """Given Parquet with a list for each field, as datasets stores them, labels are the same."""
    row = {"text": ADA, "entities": {"start": [0, 22], "end": [12, 28], "label": ["PER", "LOC"]}}
    [item], _ = read("ner_jsonl", parquet([row]), "train.parquet")
    assert said(item) == FOUND


def test_a_pipeline_of_hugging_face():
    """Given a piece for each part of a word, they become one label with the mean score.

    Labels with a score are those of a model, so they are suggestions.
    """

    def piece(entity: str, start: int, end: int, word: str, score: float) -> dict[str, Any]:
        return {"entity": entity, "score": score, "start": start, "end": end, "word": word}

    pieces = [
        piece("B-PER", 0, 3, "ada", 0.9),
        piece("I-PER", 4, 8, "love", 0.8),
        piece("I-PER", 8, 12, "##lace", 0.7),
        piece("B-LOC", 22, 28, "london", 0.6),
    ]
    whole = {"entity_group": "PER", "score": 0.5, "word": "Ada Lovelace", "start": 0, "end": 12}
    (first, second), warnings = read(
        "ner_jsonl", lines({"text": ADA, "entities": pieces}, {"text": ADA, "entities": [whole]})
    )
    assert (said(first), said(second), warnings) == (FOUND, FOUND[:1], {})
    assert [round(x.confidence, 3) for x in first.labels] == [0.8, 0.6]
    assert first.is_suggested and second.labels[0].confidence == 0.5


def test_places_that_do_not_fit_are_counted():
    """Given other words than those at the place, and places after the end, none is misplaced."""
    entities = [
        {"start": 0, "end": 3, "label": "PER", "text": "Ada"},
        {"start": 1, "end": 4, "label": "PER", "text": "Ada", "kb_id": "Q7259"},
        {"start": 22, "end": 99, "label": "LOC"},
        {"start": 22, "end": 28, "label": "LOC", "kb_id": "Q84"},
    ]
    [item], warnings = read("ner_jsonl", lines({"text": ADA, "entities": entities}))
    assert said(item) == ["PER: Ada", "LOC: London"]
    assert describe(warnings) == [
        "Left out 1 label, because the text has other words at their place than the file says",
        "Left out 1 label, because the text ends before their place",
        "“kb_id” of 1 label was left out",
    ]


def test_places_without_the_text_are_not_guessed():
    """Given only words and places that can count either, nothing is read, and it says why."""
    row = {"tokens": WORDS, "entities": [{"start": 0, "end": 2, "type": "PER"}]}
    [item], warnings = read("ner_jsonl", lines(row))
    assert (item.labels, item.is_unread) == ([], True)
    assert "whether places count words or characters" in next(iter(warnings))


def test_our_own_files_come_back():
    """Given our export of text labels and that for spaCy, both give the labels again."""
    before = _linked()
    out = write("ner_jsonl", LINKED, before)
    [item], warnings = read("ner_jsonl", out.zipped, "x.zip")
    assert (item.key, item.content, warnings) == ("one", {"text": TEXT}, {})
    *spans, link = fitted(item, LINKED)
    ids = [str(x.id) for x in item.labels[:2]]
    assert spans == given(before, LINKED)[:2]
    assert link == ("works", {"source": ids[0], "target": ids[1]}, {})

    schema, text = NEWS | MOOD, "Ann  Lee\n joined  Acme "
    marked = [label("span", c, start=a, end=b) for c, a, b in (("per", 0, 8), ("org", 18, 22))]
    before = record("text", *marked, answer("mood", "good"), content={"text": text})
    out = write("spacy", schema, before)
    [item], warnings = read("ner_jsonl", out.zipped, "x.zip")
    assert (item.content, warnings) == ({"text": text}, {})
    assert fitted(item, schema) == given(before, schema)


def test_doccano_and_prodigy_leave_what_is_not_theirs(tmp_path):
    """Given rows of other tools, doccano reads none, and each tool still gets its own."""
    ents = {"text": ADA, "ents": [{"start": 0, "end": 3, "label": "PER"}]}
    for row in (ents, {"text": ADA, "mood": "good"}, {"text": ADA, "cats": {"good": 1.0}}):
        with pytest.raises(ValueError, match="no labels in the shape of doccano"):
            read("doccano", lines(row))
    span = {"start": 0, "end": 3, "label": "PER"}
    theirs = {
        "doccano": {"id": 1, "text": ADA, "label": [[0, 3, "PER"]]},
        "prodigy": {"text": ADA, "spans": [span], "_input_hash": 1, "answer": "accept"},
    }
    (tmp_path / "x.jsonl").write_text(lines({"text": ADA, "spans": [{"start": 0, "end": 3}]}))
    with pytest.raises(ValueError, match="in none of the formats"):
        recognize(Source(tmp_path / "x.jsonl", "x.jsonl"))
    offsets = {"id": 1, "label": "PER", "start_offset": 0, "end_offset": 3}
    linked = {"id": 1, "text": ADA, "entities": [offsets], "relations": [], "Comments": []}
    for format_id, row in [*theirs.items(), ("doccano", linked)]:
        (tmp_path / "x.jsonl").write_text(lines(row))
        assert recognize(Source(tmp_path / "x.jsonl", "x.jsonl")).id == format_id


# --- In the product ----------------------------------------------------------------------


async def test_tags_find_the_text_by_what_it_says(world: World):
    """Given numbers for ids that other items have, and a text with other spaces, all fit."""
    schema = {
        "classes": [
            {"id": c.lower(), "name": c, "color": "#2563EB", "kinds": ["span"]}
            for c in ("PER", "LOC")
        ]
    }
    owner = await world.person("owner")
    contents = ({"text": "Bob left"}, {"text": "Ada, in Kiel."})
    project = await world.project(owner, contents=contents, schema=schema)
    row = {"id": "0", "tokens": ["Ada", ",", "in", "Kiel", "."]}
    file = lines(row | {"ner_tags": ["B-PER", "O", "O", "B-LOC", "O"]})
    job = await bring_in(world, owner, project, file, "x.jsonl", format="auto", use_as="final")
    assert (job["result"]["format"], job["result"]["problems"]) == ("ner_jsonl", [])
    found = await labels_by_key(world, owner, project)
    places = sorted((x["data"]["start"], x["data"]["end"]) for x in found["text-1"])
    assert places == [(0, 3), (8, 12)] and not found.get("text-0")
