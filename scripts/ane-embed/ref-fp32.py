"""HF torch fp32 CPU reference vectors for check-fp32.ts. Usage: python3 ref-fp32.py out.json"""
import json, sys, torch, transformers
torch.set_num_threads(4)
name = "Snowflake/snowflake-arctic-embed-m-v1.5"
tok = transformers.AutoTokenizer.from_pretrained(name)
m = transformers.AutoModel.from_pretrained(name).eval()
texts = [f"Sample {i}: the daemon records accelerator capability per host, and routing prefers the ANE, then a free GPU, then the CPU. " + "Memory retrieval uses embeddings. " * (i % 5) for i in range(20)]
out = []
with torch.no_grad():
    for t in texts:
        e = tok(t, return_tensors="pt", truncation=True, max_length=512)
        h = m(**e).last_hidden_state[:, 0]
        out.append(torch.nn.functional.normalize(h, dim=-1)[0].tolist())
json.dump(out, open(sys.argv[1], "w"))
