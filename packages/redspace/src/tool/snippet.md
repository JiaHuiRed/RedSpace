Re-read a previously listed range using the exact ID from `<snippets>` (e.g. `AgentRunner_L12`). The ID stores a line range. Matching names and line numbers can recur across files.

Check the returned path and numbered lines. After edits that shift lines, a missing ID, or an unexpected path, read the intended file again. A fresh `[path#TAG]` identifies the current file version, but the range can still be stale or incomplete.
