import { homedir } from "node:os";
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { decideWorkerGuard, type WorkerGuardContext } from "./worker-guard.js";
import { ownWorktreeDir, launchCwdWithoutWorktree, resolveLaunchCwd } from "./own-worktree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideWorkerGitGuard, workerGitGuardMessage, PRIVATE_CLONE_MARKER } from "./worker-git-guard.js";

const CWD = "/repo";
const WORKTREES_ROOT = "/repo/.workers/worktrees";
const WORKTREE_CWD = "/repo/.workers/worktrees/abc123";

const DENIED_COMMANDS = [
  "git stash",
  "git stash pop",
  "git stash push -m wip",
  "git stash apply",
  "git stash drop",
  "git stash clear",
  "git stash save wip",
  "git stash branch new-branch",
  "git stash create",
  "git stash store stash@{0}",
  "git reset --hard",
  "git reset --hard HEAD~1",
  "git reset HEAD",
  "git clean -fd",
  "git clean -fdx",
  "git checkout -- src/file.ts",
  "git checkout HEAD -- src/file.ts",
  "git checkout .",
  "git checkout main",
  "git checkout -b feature",
  "git checkout -B feature origin/main",
  "git checkout --detach HEAD",
  "git restore src/file.ts",
  "git restore --staged src/file.ts",
  "git switch main",
  "git switch -c feature",
  "git rebase main",
  "git rebase -i HEAD~3",
  "git merge feature-branch",
  "git merge --no-ff worker/abc",
];

const ALLOWED_COMMANDS = [
  "git status",
  "git diff",
  "git diff --name-only HEAD",
  "git log --oneline -5",
  "git show HEAD",
  "git rev-parse HEAD",
  "git ls-files --others --exclude-standard",
  "git blame src/file.ts",
  "git add -A",
  "git add src/file.ts",
  "git commit -m 'wip'",
  "git checkout",
  "git stash list",
  "git stash list --oneline",
  "git stash show",
  "git stash show -p",
  "git stash show stash@{0}",
];

describe("decideWorkerGitGuard", () => {
  for (const cmd of DENIED_COMMANDS) {
    it(`denies "${cmd}" for an in-place worker`, () => {
      const r = decideWorkerGitGuard(cmd, true, CWD, WORKTREES_ROOT);
      expect(r.blocked).toBe(true);
    });
  }

  for (const cmd of ALLOWED_COMMANDS) {
    it(`allows "${cmd}" for an in-place worker`, () => {
      expect(decideWorkerGitGuard(cmd, true, CWD, WORKTREES_ROOT).blocked).toBe(false);
    });
  }

  it("allows read-only git plumbing that shares a verb prefix", () => {
    const cmd = 'git merge-base --is-ancestor 1e9d57ed HEAD && echo "IN HEAD" || echo no';
    expect(decideWorkerGitGuard(cmd, true, "/repo", "/wt").blocked).toBe(false);
    expect(decideWorkerGitGuard("git merge main", true, "/repo", "/wt").blocked).toBe(true);
  });
  it("detects a denied command inside a compound line (&&)", () => {
    expect(decideWorkerGitGuard("npm test && git stash", true, CWD, WORKTREES_ROOT).blocked).toBe(
      true
    );
  });

  it("detects a denied command inside a compound line (;)", () => {
    expect(decideWorkerGitGuard("cd /tmp; git reset --hard", true, CWD, WORKTREES_ROOT).blocked).toBe(
      true
    );
  });

  it("detects a denied command inside a compound line (|)", () => {
    expect(
      decideWorkerGitGuard("echo apply | git stash apply", true, CWD, WORKTREES_ROOT).blocked
    ).toBe(true);
  });

  it("detects a denied command behind a `git -C <dir>` prefix", () => {
    expect(
      decideWorkerGitGuard("git -C /repo stash", true, CWD, WORKTREES_ROOT).blocked
    ).toBe(true);
  });

  it("allows every denied command for a worker whose cwd is inside the worktrees root", () => {
    for (const cmd of DENIED_COMMANDS) {
      expect(decideWorkerGitGuard(cmd, true, WORKTREE_CWD, WORKTREES_ROOT).blocked).toBe(false);
    }
  });

  it("allows every denied command for a non-worker session", () => {
    for (const cmd of DENIED_COMMANDS) {
      expect(decideWorkerGitGuard(cmd, false, CWD, WORKTREES_ROOT).blocked).toBe(false);
    }
  });

  it("allows read-only git regardless of worker status or cwd", () => {
    for (const cmd of ALLOWED_COMMANDS) {
      expect(decideWorkerGitGuard(cmd, true, WORKTREE_CWD, WORKTREES_ROOT).blocked).toBe(false);
      expect(decideWorkerGitGuard(cmd, false, CWD, WORKTREES_ROOT).blocked).toBe(false);
    }
  });

  it("blocks when the worktrees root could not be resolved — cannot prove cwd is a worktree", () => {
    expect(decideWorkerGitGuard("git stash", true, CWD, null).blocked).toBe(true);
  });

  it("names the matched command in the result", () => {
    expect(decideWorkerGitGuard("git stash", true, CWD, WORKTREES_ROOT).cmd).toBe("git stash");
    expect(decideWorkerGitGuard("git checkout .", true, CWD, WORKTREES_ROOT).cmd).toBe(
      "git checkout"
    );
  });
});

describe("workerGitGuardMessage", () => {
  it("names the command and the --worktree escape hatch", () => {
    const msg = workerGitGuardMessage("git stash");
    expect(msg).toContain("git stash");
    expect(msg).toContain("rewrites the shared checkout and is blocked");
    expect(msg).toContain("--worktree");
  });
});

describe("private clone marker", () => {
  const mk = (marked: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "pcg-"));
    execFileSync("git", ["init", "-q", dir]);
    if (marked) writeFileSync(join(dir, ".git", PRIVATE_CLONE_MARKER), "");
    return dir;
  };
  const marked = mk(true);
  const unmarked = mk(false);
  const plain = mkdtempSync(join(tmpdir(), "pcg-plain-"));

  it("allows tree-rewriting git in a marked clone", () => {
    expect(decideWorkerGitGuard("git merge x", true, marked, WORKTREES_ROOT).blocked).toBe(false);
    expect(decideWorkerGitGuard("git stash", true, marked, null).blocked).toBe(false);
  });
  it("blocks in an unmarked git dir and in a non-git dir", () => {
    expect(decideWorkerGitGuard("git merge x", true, unmarked, WORKTREES_ROOT).blocked).toBe(true);
    expect(decideWorkerGitGuard("git merge x", true, plain, WORKTREES_ROOT).blocked).toBe(true);
  });
  it("blocks with a null worktrees root unless marked", () => {
    expect(decideWorkerGitGuard("git reset --hard", true, unmarked, null).blocked).toBe(true);
    expect(decideWorkerGitGuard("git reset --hard", true, marked, null).blocked).toBe(false);
  });
  it("does not let git -C or cd borrow the marker of cwd", () => {
    expect(decideWorkerGitGuard("git -C /some/shared/checkout merge x", true, marked, null).blocked).toBe(true);
    expect(decideWorkerGitGuard("cd /some/shared/checkout && git merge x", true, marked, null).blocked).toBe(true);
  });
});

describe("worktree escape", () => {
  const deny = (c: string) => decideWorkerGitGuard(c, true, WORKTREE_CWD, WORKTREES_ROOT).blocked;
  it("blocks git writes aimed at the main checkout", () => {
    expect(deny("cd /Users/x/dev/PAI && git commit -m x")).toBe(true);
    expect(deny("git -C /Users/x/dev/PAI add -A")).toBe(true);
  });
  it("keeps substitutions as one token so `git -C $(...) log` is read-only", () => {
    expect(deny("git -C $(jq -r .worktreeDir ~/x.status) log --oneline -2")).toBe(false);
    expect(deny("echo a; git -C $(jq -r .worktreeDir ~/x.status) log --oneline -2")).toBe(false);
    expect(deny('git -C "$(pwd)" status')).toBe(false);
    expect(deny("git -C $(echo $(pwd)) log")).toBe(false);
    expect(deny("git -C `pwd` log")).toBe(false);
    expect(deny("git -C $(cat a | head -1) log")).toBe(false);
    expect(deny("git -C $(jq -r .worktreeDir ~/x.status) commit -m x")).toBe(true);
    expect(deny("git -C $(echo $(pwd)) commit -m x")).toBe(true);
  });
  it("allows read-only plumbing aimed at another repo; writes stay blocked", () => {
    const other = "/Users/x/dev/PAI";
    expect(deny(`git -C ${other} check-ignore -v x`)).toBe(false);
    expect(deny(`git -C ${other} check-attr -a x`)).toBe(false);
    expect(deny(`git -C ${other} show-ref`)).toBe(false);
    expect(deny(`git -C ${other} ls-remote`)).toBe(false);
    expect(deny(`git -C ${other} reflog`)).toBe(false);
    expect(deny(`git -C ${other} reflog show`)).toBe(false);
    expect(deny(`git -C ${other} count-objects -v`)).toBe(false);
    expect(deny(`git -C ${other} verify-commit HEAD`)).toBe(false);
    expect(deny(`git -C ${other} verify-tag v1`)).toBe(false);
    expect(deny(`git -C ${other} whatchanged --oneline -1`)).toBe(false);
    expect(deny(`git -C ${other} diff-tree HEAD`)).toBe(false);
    expect(deny(`git -C ${other} diff-files`)).toBe(false);
    expect(deny(`git -C ${other} diff-index HEAD`)).toBe(false);
    expect(deny(`git -C ${other} show-branch`)).toBe(false);
    expect(deny(`git -C ${other} var GIT_DIR`)).toBe(false);
    expect(deny(`git -C ${other} commit -m x`)).toBe(true);
    expect(deny(`git -C ${other} reflog expire --expire=now`)).toBe(true);
  });
  it("allows relative work, scratch and own-worktree targets", () => {
    expect(deny("git add -A && git commit -m x")).toBe(false);
    expect(deny("cd /var/folders/ab/cd/T/pai-scratch/abc123/s && git add f")).toBe(false);
    expect(deny("cd /var/folders/ab/cd/T/pai-scratch/other/s && git add f")).toBe(true);
    expect(deny("cd ../other && git commit -m x")).toBe(true);
    expect(deny(`cd ${WORKTREE_CWD}/src && git commit -m x`)).toBe(false);
    expect(deny("cd /Users/x/dev/PAI && npx tsc --noEmit")).toBe(false);
    expect(deny("cd /Users/x/dev/PAI && git log --oneline -1")).toBe(false);
  });
  it("treats branch/tag --list with patterns as read-only, writes still blocked", () => {
    expect(deny("cd ~/.pai/logs/workers/worktrees; for i in 18489 18490; do git -C 20261108-103802-$i branch --show-current; git -C 20261108-103802-$i log --oneline -1; done; cd - >/dev/null; git branch --list 'worker/20261108-1038*'")).toBe(false);
    expect(deny("cd /main && git tag -l 'v1.*'")).toBe(false);
    expect(deny("cd /main && git branch -D x --list")).toBe(true);
    expect(deny("git -C /elsewhere branch newbranch")).toBe(true);
    expect(deny("cd /main && git tag -d v1 --list")).toBe(true);
  });
  it("allows a fresh clone into scratch, blocks clones into existing content", () => {
    const tmp = mkdtempSync(join(tmpdir(), "wgg-clone-"));
    writeFileSync(join(tmp, "f"), "x");
    expect(deny("cd /tmp/x && git clone --depth 1 https://github.com/o/r pngx")).toBe(false);
    expect(deny('git clone https://github.com/o/r "$TMPDIR/r"')).toBe(false);
    expect(deny(`git clone https://github.com/o/r ${tmp}`)).toBe(true);
    expect(deny(`git clone https://github.com/o/r ${join(process.cwd(), "wgg-new")}`)).toBe(true);
    expect(deny("cd /Users/x/dev/PAI && git clone https://github.com/o/r pngx")).toBe(true);
    expect(deny("git clone --separate-git-dir /main/.git https://github.com/o/r /tmp/r")).toBe(true);
    expect(deny("cd /tmp/x && git -C /main commit -m x")).toBe(true);
  });
  it("allows read-only tag queries aimed at another repo; tag writes there stay blocked", () => {
    const outside = "/Users/x/Daten/Cloud/Development/apps/PAILot";
    expect(deny(`git -C ${outside} tag --points-at 3222992`)).toBe(false);
    expect(deny(`git -C ${outside} rev-parse v1.1.25^{}`)).toBe(false);
    expect(deny(`git -C ${outside} log --oneline -1 HEAD`)).toBe(false);
    expect(deny(`git -C ${outside} tag`)).toBe(false);
    expect(deny(`git -C ${outside} tag -l 'v1.*'`)).toBe(false);
    expect(deny(`git -C ${outside} tag --contains 3222992`)).toBe(false);
    expect(deny(`git -C ${outside} tag -l`)).toBe(false);
    expect(deny(`git -C ${outside} tag --list`)).toBe(false);
    expect(deny(`git -C ${outside} tag --sort=-v:refname`)).toBe(false);
    expect(deny(`git -C ${outside} tag -n`)).toBe(false);
    expect(deny(`git -C ${outside} tag --points-at=HEAD`)).toBe(false);
    expect(deny(`git -C ${outside} tag --contains=abc`)).toBe(false);
    expect(deny(`git -C ${outside} tag v9`)).toBe(true);
    expect(deny(`git -C ${outside} tag -d v9`)).toBe(true);
    expect(deny(`git -C ${outside} tag -a v9 -m msg`)).toBe(true);
    expect(deny(`git -C ${outside} tag -f v9`)).toBe(true);
  });

  it("blocks relative and env/flag retargeting", () => {
    expect(deny("git -C ../../main commit -am x")).toBe(true);
    expect(deny("cd ../../main && git commit -am x")).toBe(true);
    expect(deny("GIT_DIR=/main/.git git commit -am x")).toBe(true);
    expect(deny("git --git-dir=/main/.git commit -am x")).toBe(true);
    expect(deny("git --work-tree=/main commit -am x")).toBe(true);
    expect(deny("export GIT_DIR=/main/.git; git commit -am x")).toBe(true);
    expect(deny("cd /main; git push")).toBe(true);
  });
  it("judges each command segment on its own", () => {
    expect(deny("git push && cd /main")).toBe(false);
    expect(deny("git commit -m 'a && cd /main'")).toBe(false);
    expect(deny("cd src && git commit -am x")).toBe(false);
    expect(deny("git -C . add f")).toBe(false);
    expect(deny("cd /main && git log; git commit -m x")).toBe(true);
  });
});

describe("worktree guard expands ~ and $HOME", () => {
  const home = homedir();
  const root = `${home}/.pai/logs/workers/worktrees`;
  const cwd = `${root}/20261123-160738-87282`;
  const blocked = (c: string) => decideWorkerGitGuard(c, true, cwd, root).blocked;
  it("allows cd ~/... into the own worktree", () => {
    expect(blocked('cd ~/.pai/logs/workers/worktrees/20261123-160738-87282 && git add papers/p && git commit -qm "x"')).toBe(false);
    expect(blocked("cd ~/.pai/logs/workers/worktrees/20261123-160738-87282/papers/p/experiments/structurer && git add . && git commit -qm x")).toBe(false);
    expect(blocked("cd $HOME/.pai/logs/workers/worktrees/20261123-160738-87282 && git commit -qm x")).toBe(false);
  });
  it("still blocks another repo", () => {
    expect(blocked('cd ~/dev/ai/PAI && git commit -qm "x"')).toBe(true);
    expect(blocked('cd ~/.pai/logs/workers/worktrees/other-id && git commit -qm "x"')).toBe(true);
    expect(blocked('cd ~/.pai/logs/workers/worktrees/20261123-160738-87282/../other && git commit -qm "x"')).toBe(true);
  });
});

describe("nested fixture repo inside the worker's worktree", () => {
  const nbase = realpathSync(mkdtempSync(join(tmpdir(), "nested-")));
  const nmain = join(nbase, "main");
  const nlog = join(nbase, "logs");
  const W = join(nlog, "worktrees", "w1");
  const fixture = join(W, ".pai-scratch", "fixture");
  mkdirSync(fixture, { recursive: true });
  const nenv = { PAI_WORKER: "1", PAI_WORKER_ID: "w1", PAI_WORKER_LOOP_DIR: nlog, TMPDIR: join(nbase, "tmp") };
  const nctx = (cwd: string, root: string): WorkerGuardContext => ({
    cwd, home: "/home/x", worktreeRoot: root, inWorktree: true, mainCheckout: nmain, testScript: () => null,
  });
  const write = (file: string, root: string) =>
    decideWorkerGuard({ tool_name: "Write", cwd: fixture, tool_input: { file_path: file, content: "x" } }, nenv, () => nctx(fixture, root)).decision;
  const bash = (command: string, root: string) =>
    decideWorkerGuard({ tool_name: "Bash", cwd: fixture, tool_input: { command } }, nenv, () => nctx(fixture, root)).decision;

  it("ownWorktreeDir takes the root from the worker's status, whatever repo cwd is in", () => {
    execFileSync("git", ["init", "-q", fixture]);
    writeFileSync(join(nlog, "w1.status"), JSON.stringify({ id: "w1", worktreeDir: W }));
    expect(ownWorktreeDir(fixture, nenv, nlog)).toBe(W);
    expect(ownWorktreeDir(nbase, nenv, nlog)).toBe(null);
  });

  it("launchCwdWithoutWorktree: absolute stored cwd and legacy relative \".\" both fence the launch dir", () => {
    const launch = realpathSync(mkdtempSync(join(tmpdir(), "launch-")));
    const wnt = (id: string, cwd: string, pid?: number) => writeFileSync(join(nlog, id + ".status"), JSON.stringify({ id, cwd, worktreeDir: null, ...(pid ? { pid } : {}) }));
    wnt("abs1", launch);
    expect(launchCwdWithoutWorktree({ ...nenv, PAI_WORKER_ID: "abs1" }, nlog)).toBe(launch);
    // legacy ".": resolved against the worker process's cwd (this test process), not a hook cwd
    wnt("leg1", ".", process.pid);
    expect(launchCwdWithoutWorktree({ ...nenv, PAI_WORKER_ID: "leg1" }, nlog)).toBe(realpathSync(process.cwd()));
    expect(resolveLaunchCwd(".", undefined, launch)).toBe(launch);
    const ctxL = (l: string | null): WorkerGuardContext => ({ cwd: launch, home: "/home/x", worktreeRoot: launch, launchCwd: l, inWorktree: false, mainCheckout: null, testScript: () => null });
    const w = (l: string | null) => decideWorkerGuard({ tool_name: "Write", cwd: launch, tool_input: { file_path: join(launch, "x", "a.ts"), content: "x" } }, nenv, () => ctxL(l)).decision;
    expect(w(resolveLaunchCwd(".", undefined, launch))).toBe("allow");
    expect(w(resolveLaunchCwd(launch))).toBe("allow");
  });

  it("with the root fixed to the worktree: scratch, src, fixture git allowed; outside paths and main-checkout git blocked", () => {
    expect(write(join(W, ".pai-scratch", "x.ts"), W)).toBe("allow");
    expect(write(join(W, "src", "a.ts"), W)).toBe("allow");
    expect(bash("git init -q && git add -A && git commit -qm x", W)).toBe("allow");
    expect(write("/tmp/elsewhere-repo/a.ts", W)).toBe("deny");
    expect(bash(`cd ${nmain}`, W)).toBe("deny");
  });

  it("git guard: nested repo writes allowed, -C at the main checkout blocked", () => {
    const wr = join(nlog, "worktrees");
    expect(decideWorkerGitGuard("git commit -qm x", true, fixture, wr).blocked).toBe(false);
    expect(decideWorkerGitGuard(`git -C ${nmain} commit -qm x`, true, fixture, wr).blocked).toBe(true);
    // Relative paths resolve against the hook's cwd; an absolute scratch path is the worker's own.
    expect(decideWorkerGitGuard("git add .pai-scratch/fixture/a.txt && git commit -m y", true, W, wr).blocked).toBe(false);
    expect(decideWorkerGitGuard(`git add ${fixture}/a.txt && git commit -m y`, true, W, wr).blocked).toBe(false);
  });
});

describe("worker git guard: $(git rev-parse --show-toplevel) in cd", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wgg-top-")));
  const wr = join(root, "worktrees");
  const wt = join(wr, "w1");
  const sub = join(wt, "20 - Web", "Notes");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(wt, ".git"), "gitdir: /nowhere\n");
  const blocked = (c: string) => decideWorkerGitGuard(c, true, sub, wr).blocked;
  it("resolves the own toplevel", () => {
    expect(blocked('cd "$(git rev-parse --show-toplevel)/20 - Web/Notes"; git add x; git commit -m y')).toBe(false);
    expect(blocked('cd "`git rev-parse --show-toplevel`/20 - Web"; git commit -m y')).toBe(false);
  });
  it("still fails closed otherwise", () => {
    expect(blocked('cd "$(some-other-cmd)/x"; git commit -m y')).toBe(true);
    expect(blocked("cd /elsewhere; git commit -m y")).toBe(true);
    expect(blocked('cd "$(git rev-parse --show-toplevel)/../other"; git commit -m y')).toBe(true);
  });
});
