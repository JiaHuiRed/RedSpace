Fetch one fully qualified HTTP or HTTPS URL per call. For two pages, issue two independent calls, each with a single `url` string. Prefer HTTPS when available. The tool uses the supplied scheme.

HTML defaults to Markdown. Choose `text` for plain text or `html` for markup. Supported images return as attachments. Responses over 5 MiB are rejected. If output is truncated, follow the returned file path when provided.
