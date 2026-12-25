const test = require("node:test")
const assert = require("node:assert/strict")
const { create, choose, habits, preferences, ground, floor } = require("../play.js")

function run(game, seconds) {
  for (let i = 0; i < seconds * 30; i++) game.tick(1 / 30)
}

test("fast, slow, downward, ceiling and edge throws finish exactly once", () => {
  for (const x of [28, 426, 935]) for (const y of [35, ground]) {
    for (const vx of [-1200, 0, 730, 1400]) for (const vy of [-900, 0, 700]) {
      const game = create()
      const { state } = game
      state.quiet = true
      game.grabBall(x, y)
      game.launch(vx, vy)
      run(game, 9)
      assert.equal(state.phase, "idle", JSON.stringify({ x, y, vx, vy }))
      assert.equal(state.diary.fetches, 1)
      assert.equal(state.ball.y, ground)
      assert.equal(state.ball.x, Math.max(56, Math.min(x, 904)))
    }
  }
})

test("the edge scene allows a rescue and completes on its own without awarding a player catch", () => {
  const game = create()
  game.invite()
  run(game, 4)
  assert.equal(game.state.phase, "help")
  run(game, 10)
  assert.ok(game.state.assisted)
  assert.equal(game.state.diary.fetches, 0)
  game.invite()
  run(game, 4)
  assert.equal(game.state.phase, "help")
  game.launch()
  run(game, 6)
  assert.equal(game.state.diary.fetches, 1)
  assert.equal(game.state.assisted, false)
})

test("drop, interruption, pause, time discontinuity, and hands-free quiet", () => {
  const game = create()
  const s = game.state
  game.lift(-50, -600)
  assert.equal(s.dog.y, 176)
  game.drop()
  game.tick(2 * 3600)
  assert.ok(s.dog.y < 200)
  run(game, 1)
  assert.equal(s.phase, "cuddle")
  game.lift(900, 185)
  game.drop()
  run(game, 1)
  assert.equal(s.phase, "shake")
  run(game, 7)
  assert.equal(s.phase, "idle")
  game.grabBall(600, 40)
  game.cancel()
  assert.ok(s.dog.y === floor && s.ball.y === ground)
  game.launch()
  s.paused = true
  const snap = JSON.stringify(s)
  run(game, 5)
  assert.equal(JSON.stringify(s), snap)
  s.paused = false
  game.cancel()
  s.quiet = true
  run(game, 90)
  assert.equal(s.phase, "idle")
})

test("hide and seek tolerates repeated misses and only scores a revealed dog once", () => {
  const game = create({ random: () => 0.55 })
  game.hide()
  game.find(0)
  game.find(0)
  game.find(-1)
  assert.deepEqual(game.state.attempts, [0])
  game.find(1)
  game.find(1)
  assert.equal(game.state.diary.finds, 1)
  run(game, 4)
  assert.equal(game.state.phase, "idle")
  game.hide()
  game.cancel()
  assert.equal(game.state.secret, -1)
})

test("recent habits are bounded, change the idle mix, and never cross adoptions", () => {
  const old = { version: 1, id: 12, memories: Array(30).fill("look"), fetches: 5, finds: 2 }
  const diary = habits(old, 12)
  assert.equal(diary.memories.length, 12)
  assert.equal(habits(old, 13).fetches, 0)
  assert.deepEqual(habits(old, 13).memories, [])
  const chooseOnce = key => choose(preferences(Array(5).fill(key), habits(null, 14)), () => 0.4, "")
  assert.deepEqual(["hug","look","joke"].map(chooseOnce), ["visit","sniff","offer"])
  const game = create({ diary })
  game.state.quiet = true
  for (let i = 0; i < 14; i++) { game.pat(); run(game, 2) }
  assert.deepEqual(diary.memories, Array(12).fill("hug"))
  assert.notEqual(choose(preferences([], diary), () => 0, "visit"), "visit")
})
