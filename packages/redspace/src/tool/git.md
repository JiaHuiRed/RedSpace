Prefer this read-only Git tool for repository inspection. Check status before editing to protect existing work. A diff compares the working tree to a ref and may omit or truncate the patch. Use the shell for path-specific diffs, unsupported queries and authorized writes, including commits and pushes.

To read the committed file use `{"operation":"show","ref":"HEAD","path":"src/view.ts"}`. For just that tracked file's changes against HEAD use `git diff HEAD -- "src/view.ts"` in the shell. Passing `path` to this tool's diff still returns the wider comparison.
