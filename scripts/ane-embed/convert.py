#!/usr/bin/env python3
"""Convert Snowflake/snowflake-arctic-embed-m-v1.5 to CoreML (CLS pooling + L2 norm).

One fixed-shape package per sequence bucket (batch 1): <out>/arctic-embed-m-v1.5-s<N>.mlpackage.
CPU-only tracing/conversion. Usage: convert.py [--out DIR] [--buckets 128,512] [--precision 16|32]
Needs: torch, transformers, coremltools (PYTHONPATH may point at a pip --target dir).
"""
import argparse, os
import numpy as np
import torch
import coremltools as ct
from transformers import AutoModel

MODEL = "Snowflake/snowflake-arctic-embed-m-v1.5"


class Cls(torch.nn.Module):
    def __init__(self, m, n):
        super().__init__()
        self.m = m
        # constants instead of runtime shape ops: coremltools chokes on them with torch 2.9
        self.register_buffer("pos", torch.arange(n).unsqueeze(0))
        self.register_buffer("tt", torch.zeros(1, n, dtype=torch.long))

    def forward(self, input_ids, attention_mask):
        x = self.m.embeddings(input_ids=input_ids, position_ids=self.pos, token_type_ids=self.tt)
        ext = (1.0 - attention_mask[:, None, None, :].float()) * -10000.0
        h = self.m.encoder(x, attention_mask=ext).last_hidden_state[:, 0]
        return torch.nn.functional.normalize(h, p=2, dim=1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.expanduser(os.environ.get("PAI_MODELS_DIR", "~/.pai/models")))
    ap.add_argument("--buckets", default="128,512")
    ap.add_argument("--precision", default="16")
    a = ap.parse_args()
    torch.set_default_device("cpu")
    m = AutoModel.from_pretrained(MODEL, attn_implementation="eager", add_pooling_layer=False).eval()
    os.makedirs(a.out, exist_ok=True)
    prec = ct.precision.FLOAT16 if a.precision == "16" else ct.precision.FLOAT32
    for n in [int(x) for x in a.buckets.split(",")]:
        w = Cls(m, n).eval()
        ids = torch.ones(1, n, dtype=torch.int32)
        mask = torch.ones(1, n, dtype=torch.int32)
        tr = torch.jit.trace(w, (ids.long(), mask.long()), strict=False)
        ml = ct.convert(
            tr,
            inputs=[ct.TensorType("input_ids", shape=(1, n), dtype=np.int32),
                    ct.TensorType("attention_mask", shape=(1, n), dtype=np.int32)],
            outputs=[ct.TensorType("embedding")],
            compute_precision=prec,
            compute_units=ct.ComputeUnit.CPU_AND_NE,
            minimum_deployment_target=ct.target.macOS14,
        )
        p = os.path.join(a.out, f"arctic-embed-m-v1.5-s{n}.mlpackage")
        ml.save(p)
        print("saved", p)


if __name__ == "__main__":
    main()
