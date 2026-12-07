import { expect, test } from "bun:test"
import { createCommentMetadata, formatCommentNote, readCommentMetadata, type PromptComment } from "./comment-note"

const base: PromptComment = { path: "src/app.ts", comment: "keep this", preview: "+ kept" }

test("a comment note names which diff the user was looking at", () => {
  expect(formatCommentNote({ ...base, revision: { source: "worktree", side: "additions" } })).toContain(
    "[Working tree diff, after the change]",
  )
  expect(formatCommentNote({ ...base, revision: { source: "session", side: "deletions" } })).toContain(
    "[Session snapshot, before the change]",
  )
  expect(formatCommentNote({ ...base, revision: { source: "branch", side: "additions" } })).toContain(
    "[Diff against the default branch, after the change]",
  )
  expect(formatCommentNote(base)).not.toContain("[")
})

test("a branch revision survives the round trip through part metadata", () => {
  const note: PromptComment = { ...base, revision: { source: "branch", side: "deletions" } }
  expect(readCommentMetadata(createCommentMetadata(note))).toMatchObject({
    path: "src/app.ts",
    comment: "keep this",
    revision: { source: "branch", side: "deletions" },
  })
})

test("a revision from an unknown source is dropped rather than guessed", () => {
  const raw = {
    RedCodeComment: { path: "src/app.ts", comment: "x", revision: { source: "stash", side: "additions" } },
  }
  expect(readCommentMetadata(raw)?.revision).toBeUndefined()
})
