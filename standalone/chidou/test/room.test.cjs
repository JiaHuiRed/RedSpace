const test = require("node:test")
const assert = require("node:assert/strict")
const { create, habits, floor, places, furniture, sill, pillow, outfits } = require("../play.js")

function advance(game, seconds) {
  for (let i = 0; i < Math.round(seconds * 60); i++) game.tick(1 / 60)
}

test("0.5 records retain the memories and scores, and an invalid layout is repaired separately", () => {
  const legacy = Object.freeze({ version: 1, id: 12, memories: ["look", "hug"], fetches: 23, finds: 4 })
  const current = habits(legacy, 12)
  assert.deepEqual(current, { ...legacy, version: 4, travel: { found: [], shown: null }, guest: "chi", friends: { apricot: 0, aqua: 0 }, inside: true, slots: furniture, outfit: "red" })
  const broken = { ...current, outfit: "../bad", slots: ["bed", "bed", null] }
  assert.deepEqual(habits(broken, 12), current)
  assert.deepEqual(habits(broken, 13), habits(null, 13))
  assert.equal(legacy.version, 1)
})

test("walking, climbing and sleeping target furniture through swaps, removal and replacement", () => {
  const game = create()
  const s = game.state
  s.quiet = true
  game.approach("window")
  advance(game, 0.18)
  game.moveItem("window", 2)
  assert.equal(s.targetX, places[2])
  advance(game, 2.2)
  assert.equal(s.phase, "lookout")
  assert.equal(s.dog.y, sill)
  game.moveItem("window", 1)
  advance(game, 2.4)
  assert.equal(s.phase, "lookout")
  assert.equal(s.dog.x, places[1])
  game.moveItem("window", -1)
  advance(game, 0.8)
  assert.equal(s.dog.y, floor)
  assert.equal(s.phase, "idle")
  game.approach("window")
  assert.equal(s.phase, "idle")
  game.moveItem("window", 1)
  game.approach("bed")
  advance(game, 1.8)
  assert.equal(s.phase, "snooze")
  assert.equal(s.dog.y, pillow)
  game.defaultLayout()
  advance(game, 2)
  assert.equal(s.dog.x, places[1])
  assert.equal(s.phase, "snooze")
  game.moveItem("bed", -1)
  advance(game, 0.6)
  assert.equal(s.dog.y, floor)
  game.approach("window")
  advance(game, 1.05)
  assert.equal(s.phase, "climb")
  game.moveItem("window", -1)
  advance(game, 0.8)
  assert.equal(s.phase, "idle")
})

test("autonomous activities visit the home without awarding a game or teaching a habit", () => {
  for (const [roll, item] of [[0.34, "window"], [0.75, "bed"], [0.5, "chest"]]) {
    const game = create({ random: () => roll })
    advance(game, 8.1)
    assert.equal(game.state.destination, item)
    advance(game, 11)
    assert.equal(game.state.phase, "idle")
    assert.equal(game.state.diary.fetches, 0)
    assert.equal(game.state.diary.memories.length, 0)
  }
})

test("no phantom furniture in yard or compact mode, no changes during pause", () => {
  const game = create()
  for (const value of [true, false]) {
    game.approach("window", true)
    advance(game, 1.4)
    if (value) game.compact(true)
    else game.switchRoom()
    assert.equal(game.state.dog.y, floor)
    for (const item of furniture) game.approach(item, true)
    assert.equal(game.state.phase, "idle")
    if (value) game.compact(false)
    else game.switchRoom()
  }
  game.approach("chest")
  advance(game, 1.85)
  assert.equal(game.state.phase, "rummage")
  game.state.paused = true
  const before = JSON.stringify(game.state)
  game.moveItem("chest", -1)
  game.dress("bee")
  game.switchRoom()
  advance(game, 2)
  assert.equal(JSON.stringify(game.state), before)
  game.state.paused = false
  game.moveItem("chest", -1)
  advance(game, 2)
  assert.equal(game.state.phase, "idle")
})

test("drop onto each item, dress while moving, and round-trip the local record", () => {
  let saved
  const game = create({ diary: habits(null, 71), save: data => { saved = structuredClone(data) } })
  for (const item of furniture) {
    game.lift(game.position(item), item === "window" ? sill : pillow)
    game.drop()
    advance(game, 1)
    assert.equal(game.state.destination, item)
    for (const outfit of outfits) {
      const phase = game.state.phase
      game.dress(outfit)
      assert.equal(game.state.phase, phase)
      assert.equal(game.state.diary.outfit, outfit)
    }
    game.cancel()
  }
  game.moveItem("window", -1)
  game.moveItem("chest", 0)
  game.switchRoom()
  assert.deepEqual(habits(saved, 71), game.state.diary)
  assert.equal(saved.inside, false)
  assert.deepEqual(saved.slots, ["chest", "bed", null])
  assert.equal(saved.outfit, "bee")
  assert.deepEqual(habits(saved, 82), habits(null, 82))
})
