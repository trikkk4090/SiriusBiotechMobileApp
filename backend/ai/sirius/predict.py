"""Local inference on two independent text fields with one shared model."""
import argparse
import json
from pathlib import Path
import torch
from transformers import AutoTokenizer

from .runtime import InferenceTagger, best_metadata, default_checkpoint, load_best, resolve_device
from .input_text import prepare_text
from .clusters import load_clusters


class Predictor:
    def __init__(self, directory=None, device="cpu", eager=False):
        self.directory = Path(directory) if directory else default_checkpoint()
        self.device = resolve_device(device)
        self.meta = best_metadata(self.directory)
        self.tags = self.meta["tags"]
        self.thresholds = self.meta["thresholds"]
        self.max_length = self.meta["max_length"]
        if len(self.tags) != len(self.thresholds) or not all(0 <= t <= 1 for t in self.thresholds):
            raise ValueError("Invalid tag thresholds in checkpoint")
        self.tokenizer = AutoTokenizer.from_pretrained(
            self.directory / "tokenizer", local_files_only=True, trust_remote_code=False
        )
        self.model = InferenceTagger.from_local_config(
            self.directory / "encoder_config", len(self.tags), self.meta["dropout"], eager=eager
        )
        load_best(self.directory, self.model)
        self.model.to(self.device).eval()

    @torch.inference_mode()
    def predict_many(self, texts):
        texts = list(texts)
        if any(not isinstance(t, str) for t in texts):
            raise TypeError("Expected list[str]")
        texts = [prepare_text(t) for t in texts]
        results = [[] for _ in texts]
        nonempty = [(i,t) for i,t in enumerate(texts) if t.strip()]
        if not nonempty:
            return results
        indices, values = zip(*nonempty)
        encoded = self.tokenizer(
            list(values), padding=True, truncation=True, max_length=self.max_length,
            return_tensors="pt", return_token_type_ids=False
        )
        probs = self.model(
            encoded["input_ids"].to(self.device),
            encoded["attention_mask"].to(self.device)
        ).float().sigmoid().cpu().tolist()
        for i, scores in zip(indices, probs):
            results[i] = sorted(
                [{"tag": tag, "score": round(score, 6)}
                 for tag, score, threshold in zip(self.tags, scores, self.thresholds)
                 if score >= threshold],
                key=lambda item: (-item["score"], item["tag"])
            )
        return results

    def predict(self, text):
        return self.predict_many([text])[0]

    @property
    def clusters(self):
        return load_clusters(tuple(self.tags))

    def analyze(self, text):
        tags = self.predict(text)
        return {"tags": tags, "clusters": self.clusters.group(t["tag"] for t in tags)}

    def predict_profile(self, skills, learning, *, include_clusters=False):
        a, b = self.predict_many([skills, learning])
        profile = {"skills": [item["tag"] for item in a], "learning": [item["tag"] for item in b]}
        if include_clusters:
            profile["clusters"] = {key: self.clusters.group(ids) for key, ids in profile.items()}
        return profile


def main():
    p = argparse.ArgumentParser()
    p.add_argument("text", nargs="?")
    p.add_argument("--skills")
    p.add_argument("--learning")
    p.add_argument("--directory", type=Path)
    p.add_argument("--device", default="cpu")
    p.add_argument("--tags-only", action="store_true", help="Use the original output without clusters")
    a = p.parse_args()
    if a.text is not None and (a.skills is not None or a.learning is not None):
        p.error("Use text OR --skills/--learning")
    model = Predictor(a.directory, a.device)
    analyze = model.predict if a.tags_only else model.analyze
    if a.skills is not None or a.learning is not None:
        print(json.dumps(model.predict_profile(a.skills or "", a.learning or "",
                                               include_clusters=not a.tags_only), ensure_ascii=False))
    elif a.text is not None:
        print(json.dumps(analyze(a.text), ensure_ascii=False))
    else:
        while True:
            try:
                text = input("> ")
            except (EOFError, KeyboardInterrupt):
                break
            if text.strip().lower() == '/exit':
                break
            print(json.dumps(analyze(text), ensure_ascii=False))

if __name__ == "__main__":
    main()

