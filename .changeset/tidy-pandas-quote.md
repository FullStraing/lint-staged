---
"lint-staged": patch
---

Account for quotes around file paths with spaces when estimating command length on Windows, so chunks do not exceed the `cmd.exe` limit once quoted
