"""Compare the model's output on the public demo fixtures, without opening the user DB."""
import json
from pathlib import Path

import torch
from sirius.input_text import prepare_text
from sirius.predict import Predictor
from worker import profile_text


def main():
    fixtures = Path(__file__).resolve().parents[1] / "fixtures/recommendation-profiles.json"
    profiles = json.loads(fixtures.read_text(encoding="utf-8"))
    inputs = {
        p["key"]: profile_text("\n".join([*p["interests"], p["about"]]))
        for p in profiles
    }
    nika = next(p for p in profiles if p["key"] == "nika")
    layout, typos = nika["about"].splitlines()
    print("layout:", layout, "=>", prepare_text(layout))
    inputs["corrected"] = inputs["nika"].replace("програмираванием", "программированием").replace(
        "Хачу научится", "Хочу научиться")
    inputs["without_layout_line"] = profile_text("\n".join([*nika["interests"], typos]))
    inputs["layout_line_only"] = layout
    inputs["typos_only"] = "Хачу научится програмираванию на Python и играт на гитаре"
    inputs["correct_spelling"] = "Хочу научиться программированию на Python и играть на гитаре"
    torch.set_num_threads(min(4, torch.get_num_threads()))
    model = Predictor()
    for key, result in zip(inputs, model.predict_many(inputs.values())):
        print(key, json.dumps({item["tag"]: item["score"] for item in result}, ensure_ascii=False))


if __name__ == "__main__":
    main()
