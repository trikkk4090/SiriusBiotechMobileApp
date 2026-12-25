"""Build Android's venue details from LibreDWG ASCII DXF exports.

Run: python tools/import_venue_rooms.py floor-1.dxf floor-2.dxf
"""

import argparse
from bisect import bisect_left, bisect_right
from collections import defaultdict
from dataclasses import dataclass
import json
import math
from pathlib import Path
import re


TEXT_TYPES = {b"TEXT", b"MTEXT", b"ATTRIB"}
WALL_TYPES = {b"LINE", b"LWPOLYLINE", b"ARC"}
MODEL_TYPES = TEXT_TYPES | WALL_TYPES
ROOM_CODE = re.compile(r"[12]\d{3}(?:[./-]?\d+[a-zа-я]?|[. ]?[a-zа-я]|/\d{1,4})?|\d-\d{2}-\d{2}[a-zа-я]?", re.I)
DESIGN_CODE = re.compile(r"\d{3}-2\d{3}(?:-\d{1,2})?")
ROOM_MARK = re.compile(r"\d{1,2}(?:\.\d{1,2}){1,2}[а-яa-z]?|[а-яa-z](?:['’])?", re.I)
WALL_LAYERS = {
    1: {"Стены", "Стены разрез", "Стены внутренние", "АВ Конструктив", "АВ стены Новые",
        "A_PARTITIONS", "A_partitions EXIST", "АР лестница", "АВ лестници"},
    2: {"XrefExteriorWalls", "XrefBearingWalls", "XrefPartitioning", "XrefLadders",
        "Стены внутренние", "Перегородки 5.2", "i 9цс стены возв перегородок"},
}


@dataclass(frozen=True)
class Drawing:
    # Match the source exports traced in VenuePlaces.kt, in those same drawing coordinates.
    left: float
    top: float
    scale: float
    bounds: tuple

    def point(self, x, y):
        return round(self.left + x * self.scale, 1), round(self.top - y * self.scale, 1)

    def contains(self, point):
        left, top, right, bottom = self.bounds
        x, y = point
        return left <= x <= right and top <= y <= bottom


DRAWINGS = {
    1: Drawing(-97, 725, .002386, (186, 64, 844, 517)),
    2: Drawing(65, 954, .00216, (58, 39, 878, 962)),
}


def decode(value):
    try:
        return value.decode("utf-8")
    except UnicodeDecodeError:
        return value.decode("cp1251", "replace")


def model_entities(path):
    section = False
    entity_type = b""
    fields = []
    with path.open("rb", buffering=1024 * 1024) as stream:
        for code, value in zip(stream, stream):
            code = code.strip()
            value = value.rstrip(b"\r\n")
            if code == b"0":
                if fields:
                    yield entity_type, fields
                entity_type, fields = value.strip(), []
                if entity_type == b"ENDSEC":
                    section = False
            elif entity_type == b"SECTION" and code == b"2":
                section = value.strip() == b"ENTITIES"
            elif section and entity_type in MODEL_TYPES:
                fields.append((int(code), value))


def plain_text(text):
    text = re.sub(r"\\U\+([\da-fA-F]{4})", lambda match: chr(int(match[1], 16)), text)
    text = re.sub(r"\\[AacCfFhHqQtTwWp][^;]{0,250};", "", text)
    text = re.sub(r"\\[PLAOlok~]|%%[uUoO]", " ", text)
    return " ".join(text.replace("{", "").replace("}", "").split())


def number_key(value):
    return value.casefold().replace(" ", "").translate(str.maketrans("abcekmoptyx", "авсекмортух"))


def room_number(value, floor):
    return bool(ROOM_CODE.fullmatch(value) and value.startswith(str(floor)))


def table_names(labels, floor):
    names = defaultdict(set)
    table_layers = {1: {"АВ Экспликация", "_FORMAT"}, 2: {"XrefExplication", "Эксплик Таблица"}}
    for layer in table_layers[floor]:
        rows = sorted(labels[layer], key=lambda label: label[1])
        heights = [y for _, y, _ in rows]
        for x, y, value in rows:
            is_number = room_number(value, floor) or (floor == 1 and ROOM_MARK.fullmatch(value))
            if not is_number:
                continue
            tolerance = 370 if layer == "АВ Экспликация" else 85
            start = bisect_left(heights, y - tolerance)
            end = bisect_right(heights, y + tolerance)
            candidates = [
                (other_x - x, abs(other_y - y), title)
                for other_x, other_y, title in rows[start:end]
                if 500 < other_x - x <= (10500 if floor == 1 else 26000)
                and re.search(r"[а-яё]{2}", title, re.I)
                and not title.startswith(("№ пп", "Наименование"))
            ]
            if candidates:
                names[number_key(value)].add(min(candidates)[2])
            else:
                names[number_key(value)]
    return names


def wall_points(entity_type, fields, data):
    if entity_type == b"LINE":
        return [(float(data[10]), float(data[20])), (float(data[11]), float(data[21]))]
    if entity_type == b"ARC":
        x, y, radius = (float(data[key]) for key in (10, 20, 40))
        start, end = (math.radians(float(data[key])) for key in (50, 51))
        sweep = (end - start) % math.tau
        count = max(2, min(32, math.ceil(sweep / .18)))
        return [(x + radius * math.cos(start + sweep * i / count),
                 y + radius * math.sin(start + sweep * i / count)) for i in range(count + 1)]
    points = list(zip((float(value) for key, value in fields if key == 10),
                      (float(value) for key, value in fields if key == 20)))
    if points and int(data.get(70, 0)) & 1:
        points.append(points[0])
    return points


def extract(path, floor):
    drawing = DRAWINGS[floor]
    labels = defaultdict(list)
    walls = set()
    for entity_type, fields in model_entities(path):
        data = dict(fields)
        if int(data.get(67, 0)) != 0:
            continue
        layer = decode(data.get(8, b""))
        if entity_type in TEXT_TYPES and 10 in data and 20 in data:
            value = plain_text(decode(b"".join(value for key, value in fields if key in (1, 3))))
            if value and "\ufffd" not in value:
                labels[layer].append((float(data[10]), float(data[20]), value))
        elif entity_type in WALL_TYPES and layer.rsplit("$", 1)[-1] in WALL_LAYERS[floor]:
            points = [drawing.point(x, y) for x, y in wall_points(entity_type, fields, data)]
            for a, b in zip(points, points[1:]):
                if drawing.contains(a) and drawing.contains(b) and math.dist(a, b) >= .9:
                    walls.add(tuple(sorted((a, b))))

    names = table_names(labels, floor)
    rooms = defaultdict(list)

    def add(number, title, point, alternate=False):
        key = number_key(number or title)
        if alternate and key in rooms:
            return
        if any(math.dist(point, old_point) < 3 for _, _, old_point in rooms[key]):
            return
        rooms[key].append((number, title, point))

    if floor == 1:
        numbered_layers = sorted(layer for layer in labels if re.search(r"(?:^|\$)М (?:100|200|500)$", layer))
        for layer in numbered_layers + ["Марки помещений"]:
            for x, y, value in labels[layer]:
                point = drawing.point(x, y)
                if drawing.contains(point) and (room_number(value, floor) or
                                                 (layer == "Марки помещений" and ROOM_MARK.fullmatch(value))):
                    add(value, "", point)
        title_layers = ("зоны", "1-8 BIOLAB 12-05_$0$Z_DIM")
        for x, y, value in labels["Defpoints"]:
            point = drawing.point(x, y)
            if drawing.contains(point) and re.search(r"эскалатор|лифтовой холл|инфостенд", value, re.I):
                add("", value, point)
        for layer in (layer for layer in labels if layer.endswith("$АВ лифты текст")):
            for x, y, value in labels[layer]:
                number = re.fullmatch(r"(\d+)\s+\d+\s*кг", value, re.I)
                point = drawing.point(x, y)
                if number and drawing.contains(point):
                    add("", f"Лифт №{number[1]}", point)
    else:
        for layer in ("XrefRoomNumber", "Стены внутренние", "XrefPartitioning", "i 9 и 15  размеры перегородки", "_BIG-TEXT"):
            for x, y, value in labels[layer]:
                point = drawing.point(x, y)
                if drawing.contains(point) and (room_number(value, floor) or DESIGN_CODE.fullmatch(value)):
                    alternate = layer == "_BIG-TEXT" and not DESIGN_CODE.fullmatch(value)
                    add(value, "", point, alternate)
        title_layers = ("Зоны проектирования", "Названия помещ")
        for x, y, value in labels["XrefMarks"]:
            point = drawing.point(x, y)
            if drawing.contains(point) and value.startswith("Пандус"):
                add("", "Пандус", point)

    for layer in title_layers:
        for x, y, title in labels[layer]:
            point = drawing.point(x, y)
            if drawing.contains(point) and re.search(r"[а-яё]{2}", title, re.I) and not re.fullmatch(r"\d+ чел.*", title):
                add("", title[0].upper() + title[1:], point)

    entries = []
    for key, locations in rooms.items():
        name = " / ".join(sorted(names.get(key, ())))
        for number, title, point in locations:
            entries.append([number, title or name, *point])
    entries.extend([key, " / ".join(sorted(titles))] for key, titles in names.items() if key not in rooms)
    entries.sort(key=lambda entry: (not entry[0], entry[0], entry[1], entry[2:]))
    return {"places": entries, "walls": [[*a, *b] for a, b in sorted(walls)]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("floor_1", type=Path)
    parser.add_argument("floor_2", type=Path)
    args = parser.parse_args()
    output = Path(__file__).resolve().parents[1] / "app/src/main/assets/venue"
    for floor, path in enumerate((args.floor_1, args.floor_2), start=1):
        result = extract(path, floor)
        (output / f"details-{floor}.json").write_text(
            json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8",
        )
        entries = result["places"]
        print(f"Floor {floor}: {len(entries)} entries, {sum(len(entry) == 4 for entry in entries)} mapped, "
              f"{len(result['walls'])} wall segments")


if __name__ == "__main__":
    main()
