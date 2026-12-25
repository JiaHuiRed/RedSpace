const test = require("node:test")
const assert = require("node:assert/strict")
const { create, habits, floor } = require("../play.js")
const { routes, paths, stones, ids } = require("../trail.js")

function advance(game, seconds=3) {
  for(let i=0; i<seconds*60; i++) game.tick(1/60)
}
function setup(route, i, roll=0.55) {
  const writes = []
  const game = create({ random:()=>roll, save: d=>writes.push(structuredClone(d)) })
  game.trail.depart(route)
  game.trail.select(i)
  return { game, s:game.state, r:game.state.trip, trail:game.trail, writes }
}

test("a 0.7 adoption retains both sisters and its furniture, and a shelf belongs to one adoption", () => {
  const old = { version:3, id:33, guest:"aqua", friends:{ apricot:7, aqua:1 }, inside:false,
    slots:["chest","window",null], outfit:"bee", fetches:5, finds:1, memories:["joke"] }
  const upgraded = habits(old,33)
  assert.deepEqual(upgraded,{ ...old, version:4, travel:{ found:[],shown:null } })
  const data = { ...upgraded, travel:{ found:["sand","sand","__proto__","unknown",null,"brook"], shown:"harbor" } }
  assert.deepEqual(habits(data,33).travel,{ found:["brook","sand"],shown:null })
  assert.deepEqual(habits(data,34),habits(null,34))
  assert.equal(old.version,3)
})

test("the brook uses actual jumps, respects pause and allows turning back mid-jump", () => {
  const { game, s, r, trail, writes } = setup("woods",0)
  trail.select(2)
  assert.ok(r.note)
  assert.equal(r.move,null)
  trail.select(0)
  trail.select(1)
  advance(game,0.3)
  assert.ok(s.dog.y < stones[1][1]-50)
  assert.ok(s.dog.x > stones[0][0] && s.dog.x < stones[1][0])
  s.paused = true
  const before = structuredClone(s)
  trail.home()
  advance(game,10)
  assert.deepEqual(s,before)
  s.paused = false
  advance(game)
  assert.equal(s.dog.y,stones[1][1])
  assert.deepEqual(r.used,[0])
  trail.select(1)
  advance(game,0.25)
  trail.home()
  advance(game)
  assert.equal(s.trip,null)
  assert.equal(s.dog.y,floor)
  assert.equal(writes.length,0)
})

test("four branches finish only by input and returning twice cannot give two awards", () => {
  for (const [route, info] of Object.entries(routes)) for(const [i,id] of info.paths.entries()) {
    const { game, s, r, trail, writes } = setup(route,i)
    assert.equal(r.path,id)
    advance(game,60)
    assert.equal(r.done,false)
    assert.equal(r.move,null)
    assert.equal(writes.length,0)
    const moves = { brook:[0,1,2], glade:[2,0,1], sand:[0,2,1], harbor:r.safe }[id]
    for (const step of moves) {
      trail.select(step)
      advance(game)
    }
    assert.ok(r.done, id)
    assert.deepEqual(s.diary.travel.found,[])
    assert.equal(writes.length,0)
    trail.home()
    trail.home()
    assert.equal(writes.length,1)
    assert.equal(s.trip,null)
    assert.equal(game.inside(),true)
    assert.deepEqual(writes[0].travel,{ found:[id], shown:id })
    assert.deepEqual(s.diary.memories,[])
    assert.equal(s.diary.finds+s.diary.fetches,0)
    assert.ok(paths[id].memory)
  }
})

test("repeated fireflies, rock lanes and digging the same sand pile cannot advance", () => {
  for(const roll of [0,0.51,0.999]) {
    const { game, r, trail }=setup("coast",1,roll)
    for (const good of r.safe) {
      trail.select(1-good)
      assert.equal(r.move,null)
      assert.match(r.note,/礁石/)
      trail.select(good)
      advance(game)
    }
    assert.equal(r.done,true)
    const sand=setup("coast",0,roll)
    sand.trail.select(Math.floor(roll*3))
    advance(sand.game)
    assert.equal(sand.r.done,true)
  }
  for(const [route,i] of [["woods",1],["coast",0]]) {
    const { game,r,trail }=setup(route,i)
    trail.select(0)
    advance(game)
    trail.select(0)
    advance(game)
    assert.deepEqual(r.used,[0])
    assert.equal(r.done,false)
  }
})

test("trip replaces games safely and the shelf can be changed, put away and restored", () => {
  const g=create()
  const s=g.state
  g.inviteGuest("apricot")
  g.challenge(1)
  g.trail.depart("woods")
  assert.equal(s.round,null)
  assert.equal(s.diary.friends.apricot,0)
  g.trail.depart("coast")
  g.trail.select(7)
  assert.equal(s.trip.route,"woods")
  assert.equal(s.trip.path,null)
  g.trail.home()
  g.trail.depart("missing")
  assert.equal(s.trip,null)
  g.compact(true)
  g.trail.depart("coast")
  assert.equal(s.trip,null)
  g.compact(false)
  for(const id of [0,1,0]){
    g.trail.depart("woods")
    g.trail.select(id)
    for (let j=0;j<3;j++) {
      g.trail.select(j)
      advance(g)
    }
    g.trail.home()
  }
  assert.deepEqual(s.diary.travel.found,ids.slice(0,2))
  g.trail.display("sand")
  assert.equal(s.diary.travel.shown,"brook")
  g.trail.display("glade")
  assert.equal(habits(s.diary,s.diary.id).travel.shown,"glade")
  g.trail.display(null)
  assert.equal(habits(s.diary,s.diary.id).travel.shown,null)
  assert.equal(s.diary.travel.found.length,2)
})
