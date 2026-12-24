Search by regex, or use `literal: true` or `or: ["other"]` for case-sensitive literals (declarations may rank first). For surrounding lines use `context` with the default content mode. For matching lines per file use `"output_mode":"count"` and omit `context`. A count marked `+` is a lower bound. `maxResults` limits hits or files. Pass `nextCursor` as `cursor` with unchanged filters.

For a literal like `a.b`, set `literal: true` so the dot matches itself. On a stale cursor restart without it.
