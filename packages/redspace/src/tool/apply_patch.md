Enclose all file operations in one patch. Start each with an Add, Update or Delete header. Prefix added lines with `+` (including every new file line), removed lines with `-` and unchanged context with a space. For a rename put Move immediately after Update. Delete takes only a header.

```
*** Begin Patch
*** Add File: hello.txt
+Hello world
*** Update File: src/app.py
*** Move to: src/main.py
@@ def greet():
-print("Hi")
+print("Hello, world!")
*** Delete File: obsolete.txt
*** End Patch
```
