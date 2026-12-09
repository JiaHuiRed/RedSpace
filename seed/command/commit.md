---
description: git commit and push
model: opencode/kimi-k2.5
subtask: true
---

commit and push

make sure it includes a prefix like
docs:
tui:
core:
ci:
ignore:
wip:

For anything in the packages/web use the docs: prefix.

prefer to explain WHY something was done from an end user perspective instead of
WHAT was done.

do not do generic messages like "improved agent experience" be very specific
about what user facing changes were made

if there are conflicts DO NOT FIX THEM. notify me and I will fix them

Follow the repository's changelog policy before pushing. In RedSpace, check each substantive commit and record notable changes in the top `### [Unreleased]` section of `CHANGELOG.md`. Create the section above the newest numbered version if missing. Include the entry in the implementation commit when possible; if already committed, make a follow-up changelog commit rather than rewriting it. Update the existing bullet for the same change, do not backfill numbered release sections, and do not log the changelog edit itself.

## GIT DIFF

!`git diff`

## GIT DIFF --cached

!`git diff --cached`

## GIT STATUS --short

!`git status --short`
