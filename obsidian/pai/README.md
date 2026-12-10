# PAI (Obsidian plugin)

PAI in Obsidian: chat with PAI sessions through the AIBroker app channel (session picker, presenting/private modes, chat notes under `Chat/`). AIBroker is only the connection layer; the connection settings (`aibroker.json`: url, app, token, session) live in this plugin.

On first load it imports `data.json` and `aibroker.json` from the former `pai-chat` plugin (or chat state from `rolodex-views`) and says when `pai-chat` can be removed. It never deletes it.

Install: `scripts/install-obsidian-pai.sh <vault-path>`, then restart Obsidian.
