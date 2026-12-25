"""Read batches of public profile text from the API process. No network or DB."""
import json
import sys

import torch
from sirius.input_text import prepare_text
from sirius.predict import Predictor


def profile_text(text):
    # A correctly typed Russian tag must not mask a layout error in the bio.
    return ". ".join(prepare_text(field) for field in text.splitlines())


def main():
    torch.set_num_threads(min(4, torch.get_num_threads()))
    model = Predictor()
    clusters = model.clusters
    print(json.dumps({"ready": True}))
    for line in sys.stdin:
        texts = [profile_text(text) for text in json.loads(line)]
        results = []
        for prediction in model.predict_many(texts):
            tags = [entry["tag"] for entry in prediction]
            topics = [group["label"] for group in clusters.group(tags)]
            results.append({"tags": tags, "topics": topics})
        print(json.dumps(results, ensure_ascii=False))


if __name__ == "__main__":
    main()
