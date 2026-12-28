Read an absolute file or directory path. Batch independent reads.
- Lines are numbered from 1 and clipped at 2000 characters. For 80–99 use offset=80, limit=20. Follow the returned next offset. Use expand=true for folded unchanged lines. A <snippets> range may be partial.
- Directories end in /. Use glob for unknown paths and grep for text.
- Images and PDFs return as attachments. For pdf: references and large PDFs (up to 32 MiB) use pages. Known-length PDFs default to the first 10 pages.
