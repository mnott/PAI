# Skills over MCP

Forge issue APPS/PAI#32. How an MCP server tells a model how to use it: `instructions`, skill text, prompts, whispers.

## Inventory

`?` = not verifiable from this repo (the other servers' sources are separate checkouts; `~/.claude.json` is private).

| server | instructions (initialize) | skill text (SKILL.md) | whisper (hook-injected hint) | where the text lives |
|---|---|---|---|---|
| pai | yes, `PAI_INSTRUCTIONS` plus the skill, capped at 2000 chars | yes, `skills/PAI/SKILL.md`; prompt `pai-skill`, resource `skill://pai/SKILL.md` | user rules in `whisper-rules.md` (`pai whisper`), injected per prompt; no pai-MCP-specific hint | `src/daemon-mcp/instructions.ts`, `src/daemon-mcp/skill.ts`, `skills/PAI/SKILL.md`, `src/mcp/skill-text.ts` |
| clickr (desktop controls, `mcp_sets.desktop`) | ? | ? | ? | separate repo (?) |
| scribe (MCP server, named in `docs/memory.md`) | ? | ? | ? | separate repo (?) |
| aibroker (WhatsApp/Telegram/PAILot bridge, `aibroker_*` tools) | ? | ? | channel messages arrive as `[Whazaa]`/`[Telex]` text; no hint known | AIBroker repo (?) |
| whazaa | ? | ? | ? | Whazaa repo (?) |
| telex | ? | ? | ? | Telex repo (?) |
| coogle (Google Workspace) | ? | ? | ? | Coogle repo (?) |
| devonthink-mcp | ? | ? | ? | devonthink-mcp repo (?) |

Sources checked: `pai-plugin.json`, `gemini-extension.json` (only `pai` is declared), `src/daemon-mcp/*`, `docs/workers-config.md`, `docs/README.md`, `docs/features.md`.

## Pilot: pai

`src/mcp/skill-text.ts` is the reusable helper:

- `skillFromFile(name, description, path)` builds a skill source that reads the file per call.
- `registerSkillPrompt(server, skill)` exposes it as MCP prompt `<name>` (prompts/list, prompts/get).
- `withSkillInstructions(base, skill, cap = 2000)` appends the skill to the `instructions` string. Longer text is cut and ends with a pointer to the prompt.

`src/daemon-mcp/index.ts` wires `skills/PAI/SKILL.md` through it. Tests: `src/mcp/skill-text.test.ts` (list, get, cap) and `src/daemon-mcp/skill.test.ts` (over stdio).

## Decision

- Skill text lives in the server's own repo (`skills/<Name>/SKILL.md`), one source, read at request time.
- It is exposed as an MCP prompt (and for pai also a resource) where the client supports prompts.
- It is always summarised in `instructions`: short essentials plus the capped skill text, so clients without prompt support still get it. Cap 2000 chars, with a pointer to the prompt.
- A whisper is only for per-turn nudges (a rule to repeat on every prompt), never for the skill itself.

## Rollout checklist (per server)

For each of clickr, scribe, aibroker, whazaa, telex, coogle, devonthink-mcp:

- [ ] Fill the inventory row from the server's own repo (replace `?`).
- [ ] Write `skills/<Name>/SKILL.md` in that repo.
- [ ] Copy or import the `skill-text` helper (or the same three functions) and register the prompt.
- [ ] Set `instructions` to essentials plus the capped skill text.
- [ ] Test: prompts/list, prompts/get equals the file, instructions under the cap.
- [ ] Decide whether a per-turn whisper is needed; if not, none.
- [ ] Update this table.
