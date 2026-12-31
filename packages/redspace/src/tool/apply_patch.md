Group related changes between `*** Begin Patch` and `*** End Patch`. Start each with an Add, Update or Delete header. Prefix added lines with `+` (including every new file line), removed lines with `-` and unchanged context with a space. For a rename put Move immediately after Update. Delete takes only a header.

Use one Update header per file with `@@` sections in source order. For repeated text, include distinguishing context. `@@ <existing line>` starts the search below it. A `+`-only section inserts there, or appends with bare `@@`. End a section with `*** End of File` to match at EOF.

Move requires an unused destination. Add can overwrite an existing file. Read before deleting or replacing a whole file. After a partial write failure, inspect affected paths and retry only the outstanding edits.

```
*** Begin Patch
*** Add File: hello.txt
+Hello world
*** Update File: src/app.py
*** Move to: src/main.py
@@ def greet():
-    print("Hi")
+    print("Hello, world!")
*** Delete File: obsolete.txt
*** End Patch
```
