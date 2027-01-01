"""Measurements: a table with the size of every label in medical images, for the program of a study.

What the numbers mean is in measuring.py.
"""

from dataclasses import replace
from functools import cache
from typing import Any

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    Record,
    register,
)
from openannotate_server.formats.common import AREAS, csv_row, leave_out, warn_about_canary
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality
from openannotate_server.measuring import (
    MEASURES,
    Agreement,
    Measured,
    Reading,
    agreement,
    measure,
)

_COLUMNS = [
    *("item", "series", "patient", "days_since_first_scan", "class", "label", "reader", "role"),
    *("is_final", "slice", "slices", "length_mm", "width_mm", "area_mm2", "volume_ml"),
    *("mean", "lowest", "highest", "unit", "suv_mean", "suv_lowest", "suv_highest"),
    "suv_from",
]
_COMPARED = ["length_mm", "width_mm", "area_mm2", "volume_ml", "mean", "highest"]


def _short(value: float | None) -> Any:
    return "" if value is None else float(f"{value:.6g}")


class Writer:
    """Writes the tables. readings has what readers measured by themselves."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        """Start the table with the names of its columns."""
        warn_about_canary(archive, info)
        self._archive, self._info = archive, info
        self.names = unique_names(info.schema.classes)
        self._skeletons = {c.id: c.skeleton for c in info.schema.classes}
        self._table = archive.open("measurements.csv")
        self._table.write(csv_row(_COLUMNS))
        self.readings: list[Reading] = []

    def add(self, record: Record) -> None:
        """Write a row for each label of an item, and with everybody's labels for each reader."""
        item = record.item
        if item.copy:  # all labels of the item look at the same scans, which are large
            beside = [replace(other, copy=cache(other.copy)) for other in item.beside]
            record = replace(record, item=replace(item, copy=cache(item.copy), beside=beside))
        sources = [
            (s.labels, s.user or s.origin or "", s.stage, s.is_final) for s in record.everybody
        ]
        for labels, who, stage, is_final in sources or [(record.labels, "", "", True)]:
            for label in labels:
                if not (found := self._measure(record, label)):
                    continue
                self._table.write(csv_row(self._row(record, label, found, who, stage, is_final)))
                if stage == "annotate" and who:
                    self.readings.append(Reading(str(record.item.id), label.class_id, who, found))

    def _measure(self, record: Record, label: ExportLabel) -> Measured | None:
        if label.kind in (Kind.ANSWER, Kind.RELATION):
            leave_out(self._archive, label.kind)
            return None
        found = measure(label, record.item, self._skeletons.get(label.class_id))
        if found is None and not (record.item.origin and record.item.origin.spacing):
            self._archive.leave_out("Left out {n labels} of scans that do not say their size in mm")
        elif found is None:
            self._archive.leave_out("Left out {n labels} without a size, such as points")
        return found

    def _row(
        self,
        record: Record,
        label: ExportLabel,
        found: Measured,
        who: str,
        stage: str,
        is_final: bool,
    ) -> list[Any]:
        item, numbers = record.item, found.numbers
        return [
            *(item.key, item.series_name or "", item.metadata.get("patient", "")),
            *(item.metadata.get("days_since_first_scan", ""), self.names[label.class_id]),
            *(label.id, who, stage, "yes" if is_final else "no", found.slice + 1, found.slices),
            *(_short(numbers.get(n)) for n in ("length_mm", "width_mm", "area_mm2", "volume_ml")),
            *(_short(numbers.get(n)) for n in ("mean", "lowest", "highest")),
            (found.unit or "") if "mean" in numbers else "",
            *(_short(numbers.get(n)) for n in ("suv_mean", "suv_lowest", "suv_highest")),
            found.suv_from or "",
        ]

    def finish(self) -> None:
        """Write how far readers agree, when several of them measured the same things."""
        if found := agreement(self.readings, _COMPARED):
            table = self._archive.open("agreement.csv")
            table.write(csv_row(_AGREEMENT))
            for one in found:
                self._write_agreement(table, one)

    def _write_agreement(self, table: Any, one: Agreement) -> None:
        start = [self.names[one.class_id], one.measure, MEASURES[one.measure]]
        kind = "ICC(2,1)" if one.same_readers else "ICC(1,1)"
        ends = map(_short, (one.correlation, one.low, one.high))
        table.write(csv_row([*start, kind, "", "", one.things, *ends, "", "", ""]))
        for pair in one.pairs:
            limits = map(_short, (pair.bias, pair.low, pair.high))
            who = pair.first, pair.second, len(pair.points)
            table.write(csv_row([*start, "difference", *who, "", "", "", *limits]))


_AGREEMENT = [
    *("class", "measure", "unit", "kind", "first_reader", "second_reader", "things"),
    *("icc", "icc_low", "icc_high", "mean_difference", "limit_low", "limit_high"),
]


register(
    Format(
        id="measurements",
        name="Measurements (CSV)",
        description="For studies: a row for each label, with its length, width, area, volume and "
        "values in the units of the scan. With everybody's labels, a row for each reader.",
        modalities=frozenset({Modality.VOLUME}),
        kinds=AREAS | {Kind.POLYLINE, Kind.KEYPOINTS},
        writer=Writer,
        holds_everybody=True,
        needs_values=True,
        how_to_load=(
            "measurements.csv has a row for each label. slice counts from 1 as in the editor, and\n"
            "is where the label was measured: for outlines and masks the slice where they are\n"
            "largest. slices says on how many they are.\n\n"
            "length_mm and width_mm are the two diameters that were drawn. Of an outline or a\n"
            "mask they are the longest diameter on that slice, from edge to edge, and how wide it\n"
            "is across that. volume_ml counts every slice with the distance between them.\n\n"
            "mean, lowest and highest are of all voxels inside, in the unit of the scan. Of a PET\n"
            "that says enough about the dose, suv_mean, suv_lowest and suv_highest are the same\n"
            "by body weight. Of another scan with such a PET beside it, like a CT, they are the\n"
            "values of the PET at the same places, between its voxels. suv_from names the PET.\n\n"
            "patient is a code, the same for all scans of a person, and days_since_first_scan\n"
            "counts from the first of them.\n\n"
            "agreement.csv is there when at least two readers measured the same three things. It\n"
            "has the intraclass correlation with a range that 95 of 100 samples of these things\n"
            "fall into, ICC(2,1) where all readers measured everything and ICC(1,1) otherwise.\n"
            "Then, for each two readers, the mean difference and its limits of agreement after\n"
            "Bland and Altman.\n\n"
            "    import pandas\n"
            '    lesions = pandas.read_csv("measurements.csv")'
        ),
    )
)
