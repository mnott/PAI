import io

path = "src/workers/render.ts"
with io.open(path, encoding="utf8") as f:
    lines = f.readlines()

# 1) insert preservedMark after scanMark's closing brace (line 603 in 1-based -> index 602)
anchor_idx = None
for i, ln in enumerate(lines):
    if "const scanMark" in ln:
        # find the closing "  };" of that function
        for j in range(i + 1, len(lines)):
            if lines[j].rstrip() == "  };":
                anchor_idx = j
                break
        break
assert anchor_idx is not None, "scanMark not found"

insert = [
    '  // "findings: N" when the run\'s report files (*.md under .pai-scratch/) were\n',
    '  // copied out to <logDir>/findings/ before the worktree was removed (worktree.ts)\n',
    '  const preservedMark = (s: WorkerStatus): string =>\n',
    '    s.reportFiles?.length ? "  " + c("dim", `findings: ${s.reportFiles.length}`) : "";\n',
]
lines[anchor_idx + 1:anchor_idx + 1] = insert

# 2) wire it into the row template after scanMark(s)
done = False
for i, ln in enumerate(lines):
    if "${scanMark(s)}" in ln and "reportMark(s)" in ln:
        lines[i] = ln.replace("${scanMark(s)}", "${scanMark(s)}${preservedMark(s)}")
        done = True
        break
assert done, "row template not found"

with io.open(path, "w", encoding="utf8") as f:
    f.writelines(lines)
print("patched")
