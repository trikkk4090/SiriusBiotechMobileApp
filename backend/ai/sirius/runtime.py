"""Shared inference code. All model files are read locally."""
import json
import hashlib
from tempfile import NamedTemporaryFile
from pathlib import Path

import torch
from safetensors import safe_open
from safetensors.torch import load_file
from torch import nn
from transformers import AutoConfig, AutoModel


def default_checkpoint():
    root = Path(__file__).resolve().parents[1]
    cfg = json.loads((root / "config.json").read_text(encoding="utf-8"))
    directory = root / cfg["output_dir"]
    target = directory / "best.safetensors"
    if not target.is_file():
        expected = next(line.split()[0] for line in (root / "SHA256SUMS").read_text().splitlines()
                        if line.endswith("  model/best.safetensors"))
        digest = hashlib.sha256()
        with NamedTemporaryFile(dir=directory, suffix=".safetensors.tmp", delete=False) as output:
            temp = Path(output.name)
        try:
            with temp.open("wb") as output:
                for part in sorted(directory.glob("best.safetensors.part-*")):
                    with part.open("rb") as source:
                        while chunk := source.read(1024 * 1024):
                            digest.update(chunk)
                            output.write(chunk)
            if digest.hexdigest() != expected:
                raise ValueError("Incomplete or corrupt SiriusAI weights. Extract the entire project.")
            temp.replace(target)
        finally:
            temp.unlink(missing_ok=True)
    return directory


def resolve_device(name="auto"):
    if name == "auto":
        name = "cuda" if torch.cuda.is_available() else "cpu"
    device = torch.device(name)
    if device.type == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA requested, but PyTorch cannot see the GPU")
    return device


def best_metadata(directory):
    path = Path(directory) / "best.safetensors"
    with safe_open(str(path), framework="pt", device="cpu") as f:
        meta = json.loads(f.metadata()["sirius"])
    if meta["format"] != "sirius-rubert-v2":
        raise ValueError("Invalid checkpoint format")
    return meta


def load_best(directory, model):
    model.load_state_dict(load_file(str(Path(directory) / "best.safetensors"), device="cpu"))


class ClassificationHead(nn.Module):
    def __init__(self, hidden_size, num_tags, dropout):
        super().__init__()
        self.dropout = nn.Dropout(dropout)
        self.linear = nn.Linear(hidden_size, num_tags)

    def forward(self, cls_vector):
        return self.linear(self.dropout(cls_vector))


class InferenceTagger(nn.Module):
    def __init__(self, encoder, num_tags, dropout=0.1):
        super().__init__()
        self.encoder = encoder
        self.classification_head = ClassificationHead(
            encoder.config.hidden_size, num_tags, dropout
        )

    @classmethod
    def from_local_config(cls, directory, num_tags, dropout=0.1, eager=False):
        config = AutoConfig.from_pretrained(directory, local_files_only=True, trust_remote_code=False)
        kwargs = {"attn_implementation": "eager"} if eager else {}
        encoder = AutoModel.from_config(config, add_pooling_layer=False, **kwargs)
        return cls(encoder, num_tags, dropout)

    def forward(self, input_ids, attention_mask):
        hidden = self.encoder(
            input_ids=input_ids, attention_mask=attention_mask,
            return_dict=True
        ).last_hidden_state
        # CLS attends to the full sequence. The head learns tag-specific logits.
        return self.classification_head(hidden[:, 0, :])
