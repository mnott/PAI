#!/bin/sh
# Install the PAI Obsidian plugin into a vault.
# Usage: scripts/install-obsidian-pai.sh <vault-path>
# Copies main.js, manifest.json, styles.css to <vault>/.obsidian/plugins/pai/, adds "pai" to
# community-plugins.json and removes "pai-chat" from it (its folder is left alone).
# Never overwrites an existing aibroker.json.
set -eu
if [ $# -ne 1 ] || [ ! -d "$1" ]; then
  echo "usage: $0 <vault-path>" >&2
  exit 2
fi
here=$(cd "$(dirname "$0")/.." && pwd)
src="$here/obsidian/pai"
dest="$1/.obsidian/plugins/pai"
mkdir -p "$dest"
for f in main.js manifest.json styles.css; do
  cp "$src/$f" "$dest/$f"
  echo "copied $f"
done
if [ -e "$dest/aibroker.json" ]; then
  echo "kept existing aibroker.json"
else
  echo "no aibroker.json: the plugin imports it from pai-chat or rolodex-views on first start, or create it (url, app, token, session)"
fi
cp_file="$1/.obsidian/community-plugins.json"
[ -f "$cp_file" ] || echo '[]' > "$cp_file"
node -e '
const fs = require("fs");
const p = process.argv[1];
let a = [];
try { a = JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { process.stderr.write("community-plugins.json unreadable, not touched\n"); process.exit(1); }
if (!Array.isArray(a)) process.exit(1);
a = a.filter((x) => x !== "pai-chat");
if (!a.includes("pai")) a.push("pai");
fs.writeFileSync(p, JSON.stringify(a, null, 2) + "\n");
' "$cp_file"
echo "community-plugins.json: pai enabled, pai-chat removed from the list (folder kept)"
echo "restart Obsidian; remove .obsidian/plugins/pai-chat once the plugin reports the import"
