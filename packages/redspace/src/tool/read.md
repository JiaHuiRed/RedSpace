Read a local file or directory by absolute path.

- Default: 2000 lines. Continue with `offset` (1-based). Lines use `<line>: <content>` and truncate at 2000 characters. For lines 80–99, use `offset: 80, limit: 20`. The limit is a count. Use `expand: true` for folded unchanged lines. Follow the reported next offset if output is capped.
- Directories list one entry per line, subdirectories end in `/`.
- Use grep for specific text or long lines, glob for unknown paths.
- Batch parallel reads and prefer larger windows to tiny slices.
- Images and PDFs return as attachments.
- When present, `<snippets>` lists symbols detected in the returned lines. A partial read can cut off a function.
