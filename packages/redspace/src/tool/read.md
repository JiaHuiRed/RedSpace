Read a local file or directory by absolute path.

- Default: 2000 lines. Continue with `offset` (1-based). Lines use `<line>: <content>` and truncate at 2000 characters.
- Directories list one entry per line, subdirectories end in `/`.
- Use grep for specific text or long lines, glob for unknown paths.
- Batch parallel reads and prefer larger windows to tiny slices.
- Images and PDFs return as attachments.
- TS/JS, Python, Go and Rust include `<snippets>`. Use `snippet` to re-read one symbol.
