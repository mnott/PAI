# Working in this repo (workers)

- Find code with the MCP tools first: code_callers, code_impact, code_explore, code_search.
  Use Grep only when they do not answer.
- Run only the test files you touched: `npx vitest run <files>`. Never `bun test`.
- Read a failing test and its error message before rerunning anything.
- Never pipe test output to `| head` or `| grep` and then rerun to see more.
  Run once and keep the full output.
- Run `npx tsc --noEmit` once, at the end, not after every edit.
- Extend an existing test file next to the code you change. A new test file
  needs a tests/KEPT.md entry (`pai tests keep ...`) before you create it.
- Changed CLI help text under src/cli/commands: also run
  `npx tsx scripts/regen-docs.ts`.
- Commit on your own branch; never switch branches, merge or push.
- Keep private data (names, accounts, home paths) out of code, docs, commits.
