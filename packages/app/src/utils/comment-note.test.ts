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
  expect(formatCommentNote({ ...base, revision: { source: "latest", side: "additions" } })).toContain(
    "[Latest turn with file edits in this session, after the change]",
  )
  expect(formatCommentNote(base)).not.toContain("[")
})

test.each(["branch", "latest"] as const)("a %s revision survives the round trip through part metadata", (source) => {
  const note: PromptComment = { ...base, revision: { source, side: "deletions" } }
  expect(readCommentMetadata(createCommentMetadata(note))).toMatchObject({
    path: "src/app.ts",
    comment: "keep this",
    revision: { source, side: "deletions" },
  })
})

test("a revision from an unknown source is dropped rather than guessed", () => {
  const raw = {
    RedCodeComment: { path: "src/app.ts", comment: "x", revision: { source: "stash", side: "additions" } },
  }
  expect(readCommentMetadata(raw)?.revision).toBeUndefined()
})
