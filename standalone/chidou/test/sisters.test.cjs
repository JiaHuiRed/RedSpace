const test = require("node:test")
const assert = require("node:assert/strict")
const { create, habits, floor } = require("../play.js")
const { pages, poses } = require("../archive.js")

function run(g, seconds) {
  for (let i = 0; i < seconds * 60; i++) g.tick(1 / 60)
}

test("0.6 keeps the room and outfit, 0.7 tracks visitors per adoption with bounded records", () => {
  const old = {
    version: 2,
    id: 1,
    inside: false,
    slots: ["bed", null, "chest"],
    outfit: "bee",
    memories: ["joke"],
    fetches: 7,
    finds: 3,
  }
  const diary = habits(old, 1)
  assert.deepEqual(diary, { ...old, version: 4, travel: { found: [], shown: null }, guest: "chi", friends: { apricot: 0, aqua: 0 } })
  const carried = { ...diary, guest: "aqua", friends: { apricot: 7, aqua: 99999 } }
  assert.deepEqual(habits(carried, 1), carried)
  assert.deepEqual(habits(carried, 2), habits(null, 2))
  assert.deepEqual(habits({ ...carried, guest: "__proto__", friends: { apricot: Infinity, aqua: -1 } }, 1), diary)
})

test("apricot catches at each mark with one return, interruption and repeated input cannot score twice", () => {
  for (const x of [94, 498, 864])
    for (const i of [0, 1, 2]) {
      const game = create()
      const { dog, diary } = game.state
      dog.x = x
      game.state.quiet = true
      game.inviteGuest("apricot")
      game.challenge(7)
      assert.equal(game.state.phase, "choose")
      game.challenge(i)
      game.challenge((i + 1) % 3)
      assert.equal(game.state.round.goal.i, i)
      run(game, 0.4)
      game.cancel()
      assert.equal(diary.friends.apricot, 0)
      game.visit()
      game.challenge(i)
      let returned = false
      for (let n = 0; n < 280; n++) {
        game.tick(1 / 60)
        if (game.state.phase === "bring") returned = true
        assert.ok(dog.y <= floor && dog.y >= 200)
      }
      assert.ok(returned)
      assert.equal(dog.x, 320)
      assert.equal(dog.y, floor)
      assert.deepEqual(diary.friends, { apricot: 1, aqua: 0 })
      assert.deepEqual(diary.memories, ["look"])
      assert.equal(diary.fetches, 0)
      game.visit()
      assert.equal(game.state.round.familiar, true)
    }
})

test("bubbles wait, pause, reject repeats and finish only after all three in any order", () => {
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ]) {
    const game = create()
    const s = game.state
    game.inviteGuest("aqua")
    run(game, 38)
    assert.equal(s.phase, "choose")
    for (const i of order) {
      game.challenge(i)
      s.paused = true
      const before = structuredClone(s)
      run(game, 4)
      assert.deepEqual(s, before)
      s.paused = false
      run(game, 2.5)
      game.challenge(i)
      if (i !== order[2]) {
        assert.equal(s.phase, "choose")
        assert.equal(s.diary.friends.aqua, 0)
      }
    }
    assert.equal(s.round, null)
    assert.deepEqual(s.diary.friends, { apricot: 0, aqua: 1 })
    assert.deepEqual(s.diary.memories, ["joke"])
    game.inviteGuest("apricot")
    assert.equal(s.round.familiar, false)
    game.inviteGuest("aqua")
    assert.equal(s.round.familiar, true)
  }
})

test("changing guests, room, compact mode and picking up the puppy cancel safely", () => {
  const g = create()
  const s = g.state
  for (const interrupt of [
    g.switchRoom,
    () => g.inviteGuest("chi"),
    () => g.lift(404, 218),
    g.hide,
    g.launch,
    () => g.compact(true),
  ]) {
    g.inviteGuest("aqua")
    g.challenge(1)
    run(g, 0.44)
    interrupt()
    assert.equal(s.round, null)
    assert.equal(s.diary.friends.aqua, 0)
  }
  assert.equal(g.companion(), "chi")
  g.compact(false)
  assert.equal(g.companion(), "aqua")
  g.inviteGuest("unknown")
  assert.equal(s.round, null)
})

test("archive follows the original birthday, work star, anniversary and bond gates", () => {
  const free = pages({ source: "guest" })
  assert.ok(free.length > 0 && free.length < 32)
  assert.equal(
    free.some((e) => /红叉|句号|生日|周年|收工 ·|来信 ·/.test(e.title)),
    false,
  )
  assert.deepEqual(pages({ source: "desktop", status: "paused" }), [])
  const adopted = new Date(2025, 9, 13).getTime()
  const view = {
    source: "desktop",
    adopted,
    bond: 100,
    recent: [],
    archive: { born: adopted + 10000, word: "searching", star: "dot" },
  }
  const all = pages(view, new Date(2026, 9, 13).getTime())
  assert.equal(all.length, 33)
  assert.equal(pages({ ...view, bond: 99 }, new Date(2026, 9, 13).getTime()).length, 32)
  assert.equal(pages(view, new Date(2026, 9, 12).getTime()).length, 32)
  assert.ok(all.some((e) => e.title.includes("句号的背面")))
  assert.ok(all.some((e) => e.beats.some((b) => b.line === "找到啦！")))
  assert.ok(all.every((e) => e.beats.every((b) => poses.includes(b.pose))))
  view.archive.star = null
  assert.equal(pages(view, new Date(2026, 9, 13).getTime()).length, 31)
})
