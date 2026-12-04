# Splash (model runtime)

Splash is an Apache-2.0 inference server with its own Metal engine and DFlash2 speculative decoding. It speaks the Anthropic `/v1/messages` API and passes undeclared tool calls (>= 1.7.5).

## Install

```
brew install incoai/tap/splash
```

## Drafts

The draft model is chosen automatically for supported models: Inkling, Qwen3.6-35B-A3B, Qwen3.8-27B, Qwen3.8-Flash-Next, Ornith-1.5-122B and Flint. Qwen4-35B-A3B uses `RadixArk/Qwen4-35B-A3B-Dflash2`. Pass `--draft-model <dir>` to pin one explicitly.

## Runtime `inkling-splash`

A model runtime under `models.runtimes` in `~/.pai/config.yaml`, beside `inkling-exl3`. It reuses port 8049 and the served name `Inkling-2-Mini-EXL3`, so existing provider entries keep working when you switch runtimes. Both runtimes share one `exclusive` group, so only one can run; `pai models switch inkling-splash` swaps them. `autostart: false`.

```yaml
inkling-splash:
  start: exec splash serve --model local/inkling-2-mini
    --model-dir "$HOME/models/inkling-2-mini/Inkling-2-Mini-UD-Q4_K_XL.gguf"
    --draft-model "$HOME/models/Inkling-2-Mini-DFlash2" --port 8049
    --served-model-name Inkling-2-Mini-EXL3 --announce-served-name
    --max-concurrent-requests 4 --max-context 256K --offline
  stop: kill $(lsof -nP -iTCP:8049 -sTCP:LISTEN -t)
  ready: http://127.0.0.1:8049/v1/models
  autostart: false
  label: Splash
  exclusive: inkling-8049
```

`splash` lives in `/opt/homebrew/bin`, which runtime commands get on PATH.

## Benchmark (2026-12-04, Inkling-2-Mini UD-Q4_K_XL + DFlash2 draft)

- Per-task hard set: 38/40 in 9.3 min on 2 lanes, 37/40 in 7.8 min on 4 lanes.
- Decode 133 tok/s per request at 2 concurrent, 101 at 4; 0 loops; TTFT 0.1-0.3 s warm.
- Inkling EXL3 on TensorFold ran 64-106 tok/s.
