"""Build anonymous, ranked recommendations for the API. No network or DB."""
from collections import defaultdict
import json
import sys

import torch
from sirius.input_text import prepare_text
from sirius.predict import Predictor


def profile_text(text):
    # A correctly typed Russian tag must not mask a layout error in the bio.
    return ". ".join(prepare_text(field) for field in text.splitlines())


def normalize(value):
    return value.strip().lower().replace("ё", "е")


def encode(model, previous, inputs):
    """Integers reuse slots in the last completed snapshot. Only edits need inference."""
    profiles = [None] * len(inputs)
    pending = []
    for slot, item in enumerate(inputs):
        if isinstance(item, int):
            profiles[slot] = previous[item]
            continue
        interests, about = item
        text = "\n".join(filter(None, [*interests, about]))[:2500]
        if text:
            pending.append((slot, profile_text(text)))
        else:
            profiles[slot] = ([], (), ())
    for start in range(0, len(pending), 8):
        chunk = pending[start:start + 8]
        predictions = model.predict_many([text for _, text in chunk])
        for (slot, _), prediction in zip(chunk, predictions, strict=True):
            tags = tuple(entry["tag"] for entry in prediction)
            topics = tuple(group["label"] for group in model.clusters.group(tags))
            profiles[slot] = (inputs[slot][0], tags, topics)
        print(json.dumps({"indexed": len(chunk)}), flush=True)
    return profiles


def rankings(profiles):
    """Stream one ordered list per slot. Keep reserves for blocked or booked matches."""
    interests_index = defaultdict(list)
    topics_index = defaultdict(list)
    reasons = {}
    for slot, (interests, _, topics) in enumerate(profiles):
        for interest in interests:
            interests_index[normalize(interest)].append(slot)
        for topic in topics:
            topics_index[topic].append(slot)

    for slot, (interests, tags, topics) in enumerate(profiles):
        declared = set(map(normalize, interests))
        candidates = set()
        for key in declared:
            candidates.update(interests_index[key])
        for topic in topics:
            candidates.update(topics_index[topic])
        candidates.discard(slot)
        matches = []
        my_tags = set(tags)
        my_topics = set(topics)
        for other in candidates:
            peer_interests, peer_tags, peer_topics = profiles[other]
            common = [t for t in peer_interests if normalize(t) in declared]
            related = [t for t in peer_topics if t in my_topics]
            score = 4 * len(common) + 2 * len(my_tags.intersection(peer_tags)) + min(2, len(related))
            reason = ("common_interest", "Общий интерес · " + common[0]) if common else (
                "related_topic", "Близкая тема · " + related[0])
            matches.append((-score, other, reasons.setdefault(reason, len(reasons))))
        # Stable slot order breaks ties. Repeated labels are transmitted only once.
        matches.sort()
        yield {"cold": not interests and not tags,
               "ranked": [v for neg, other, reason in matches for v in (other, -neg, reason)]}
    yield {"reasons": list(reasons)}


def main():
    torch.set_num_threads(min(4, torch.get_num_threads()))
    model = Predictor()
    profiles = []
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        profiles = encode(model, profiles, json.loads(line))
        for row in rankings(profiles):
            print(json.dumps(row, ensure_ascii=False, separators=(",", ":")))
        sys.stdout.flush()


if __name__ == "__main__":
    main()
