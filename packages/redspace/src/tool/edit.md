Edit an existing file after reading it. Choose one mode.

Hashline (preferred): pass `input` with the Read header.
```
[path#A1B2]
replace 3..4:
+   const x = 1
+   return x
insert before 9:
+ new line
delete 12..15
```
All operations use original 1-based lines. For one line use `replace 7..7`. Body lines start with `+ `, so N leading spaces require N+1 spaces after `+`. On TAG mismatch retry with the returned content and TAG. Read again if content is missing.

Classic: filePath, oldString, newString. Match exact text after the line-number prefix. Resolve multiple matches with context or replaceAll. Use the suggested match after a miss.
