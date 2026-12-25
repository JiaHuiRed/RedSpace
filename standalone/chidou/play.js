// Shared between the small desktop window, the yard and the offline edition.
// Logical points, seconds, and positive Y down. All random choices are injectable.
const BeanPlay = (() => {
  const travel = typeof module !== "undefined" ? require("./trail.js") : BeanTrail
  const floor = 388
  const radius = 26
  const ground = floor - radius
  const chi = 180
  const spots = [362, 591, 820]
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x))
  const types = ["hug", "look", "joke"]
  const guests = ["chi", "apricot", "aqua"]
  const furniture = ["window", "bed", "chest"]
  const places = [385, 600, 815]
  const outfits = ["red", "sailor", "berry", "bee"]
  const sill = 213
  const pillow = 308
  const validCount = n => Number.isSafeInteger(n) && n >= 0 && n <= 99999

  function habits(value, id) {
    const old = [1, 2, 3, 4].includes(value?.version) && value.id === id ? value : {}
    const home = old.version >= 2 ? old : {}
    const visits = old.version >= 3 ? old : {}
    const slots = home.slots
    const valid = Array.isArray(slots) && slots.length === places.length &&
      slots.every((item, i) => item === null || (furniture.includes(item) && slots.indexOf(item) === i))
    return {
      version: 4, id,
      travel: travel.collection(old.version === 4 ? old.travel : null),
      guest: guests.includes(visits.guest) ? visits.guest : "chi",
      friends: Object.fromEntries(guests.slice(1).map(key => [key,
        validCount(visits.friends?.[key]) ? visits.friends[key] : 0])),
      inside: home.inside !== false,
      slots: valid ? slots.slice() : furniture.slice(),
      outfit: outfits.includes(home.outfit) ? home.outfit : "red",
      memories: Array.isArray(old.memories) ? old.memories.filter(x => types.includes(x)).slice(-12) : [],
      fetches: validCount(old.fetches) ? old.fetches : 0,
      finds: validCount(old.finds) ? old.finds : 0,
    }
  }

  function preferences(lessons, diary) {
    const weights = { hug: 1, look: 1, joke: 1 }
    for (const key of lessons) if (types.includes(key)) weights[key] += 2
    diary.memories.forEach((key, i) => { weights[key] += 1 + i / 12 })
    return weights
  }

  function choose(weights, random, previous) {
    const choices = [
      ["visit", weights.hug * 2], ["sniff", weights.look * 2], ["offer", weights.joke * 2],
      ["nap", 1 + weights.hug / 3], ["stroll", 1 + weights.look / 2],
    ].filter(([key]) => key !== previous)
    let pick = random() * choices.reduce((sum, [, weight]) => sum + weight, 0)
    for (const [key, weight] of choices) {
      pick -= weight
      if (pick <= 0) return key
    }
    return choices[0][0]
  }

  function create({ random = Math.random, lessons = [], diary = habits(null, "guest"), save = () => {} } = {}) {
    const dog = { x: 498, y: floor, dir: 1, speed: 0, vy: 0 }
    const ball = { x: 745, y: ground, vx: 0, vy: 0, spin: 0 }
    const state = {
      trip: null, round: null, compact: false, editing: false, destination: null,
      dog, ball, diary, lessons, t: 0, phase: "idle", elapsed: 0, next: 8,
      quiet: false, paused: false, message: "", speaker: "bean", messageEnd: 0,
      attempts: [], secret: -1, playerThrow: false,
      targetX: dog.x, assisted: false, previous: "",
    }
    const trail = travel.create(state, { save, random, say, cancel, change })
    let lastTouch = -Infinity
    let returnX = 575
    let landing
    function change(phase) {
      state.elapsed = 0
      state.phase = phase
      dog.speed = 0
    }
    function say(message, speaker = "bean", duration = 2.6) {
      state.message = message
      state.speaker = speaker
      state.messageEnd = state.t + duration
    }
    function remember(key, score) {
      if (score) diary[score] = Math.min(99999, diary[score] + 1)
      if (score || state.t - lastTouch >= 1.5) {
        diary.memories = [...diary.memories.slice(-11), key]
        lastTouch = state.t
        save(diary)
      }
    }
    function settleBall() {
      ball.x = clamp(ball.x, 56, 904)
      if (Math.abs(ball.x - dog.x) < 106) ball.x = dog.x <= 710 ? dog.x + 132 : dog.x - 132
      ball.y = ground
      ball.vy = ball.vx = 0
    }
    function inside() {
      return diary.inside && !state.compact
    }
    function position(item) {
      return inside() && furniture.includes(item) ? places[diary.slots.indexOf(item)] : undefined
    }
    function rest(delay = 9 + random() * 11) {
      change("idle")
      state.next = state.t + delay
      dog.y = floor
      dog.vy = 0
      state.destination = null
      state.round = null
      state.secret = -1
      state.attempts = []
      state.playerThrow = false
      settleBall()
    }
    function cancel() {
      rest()
      say("")
    }
    function switchRoom() {
      if (state.paused || state.compact) return
      cancel()
      diary.inside = !diary.inside
      save(diary)
    }
    function compact(on) {
      if (state.compact === on || state.trip) return
      if (state.round || state.destination || state.phase === "hide") cancel()
      state.compact = on
    }
    function dress(outfit) {
      if (!outfits.includes(outfit) || state.paused || outfit === diary.outfit) return
      diary.outfit = outfit
      save(diary)
    }
    function approach(item, byHand = false) {
      const x = position(item)
      if (x === undefined || state.paused) return
      if (byHand && state.destination === item) return cancel()
      cancel()
      state.destination = item
      state.targetX = x
      change("approach")
      if (byHand) remember(({ window: "look", bed: "hug", chest: "joke" })[item])
    }
    function layout(slots) {
      if (state.paused || !inside()) return
      const item = state.destination
      const old = position(item)
      diary.slots = slots
      save(diary)
      if (!item || old === position(item)) return
      state.targetX = position(item) ?? dog.x
      if (position(item) === undefined) state.destination = null
      say("")
      if (dog.y < floor) {
        dog.vy = 0
        change("descend")
      } else if (state.destination) change("approach")
      else rest()
    }
    // A destination belongs to the piece of furniture, not to a coordinate.
    function moveItem(item, slot) {
      if (!furniture.includes(item) || !Number.isInteger(slot) || slot < -1 || slot >= places.length) return
      const next = diary.slots.slice()
      const from = next.indexOf(item)
      if (from === slot) return
      if (from !== -1) next[from] = next[slot] ?? null
      if (slot !== -1) next[slot] = item
      layout(next)
    }
    function defaultLayout() {
      layout(furniture.slice())
    }
    function walkTo(x, speed, dt) {
      const delta = x - dog.x
      dog.dir = Math.sign(delta) || dog.dir
      dog.speed = Math.min(speed, Math.abs(delta) / dt)
      dog.x += dog.dir * dog.speed * dt
      return Math.abs(dog.x - x) < 0.01
    }
    function invite() {
      cancel()
      state.assisted = false
      state.targetX = dog.x < 460 ? 900 : 60
      change("offer")
    }
    function autonomous() {
      const next = choose(preferences(state.lessons, diary), random, state.previous)
      state.previous = next
      const item = ({ sniff: "window", nap: "bed", offer: "chest" })[next]
      if (position(item) !== undefined) return approach(item)
      if (next === "offer") return invite()
      if (next === "visit") {
        state.targetX = chi + (companion() === "chi" ? 73 : 146)
        if (companion() !== "chi") return change("greet")
      }
      if (next === "sniff" || next === "stroll")
        state.targetX = dog.x < 530 ? 635 + random() * 190 : 320 + random() * 160
      change(next)
    }
    function pat() {
      if (state.paused) return
      rest()
      change("pat")
      remember("hug")
      say(["嘿嘿，再摸一下！", "这边耳朵也要。", "呼噜呼噜……"][Math.floor(random() * 3)])
    }
    function call() {
      if (state.paused) return
      cancel()
      state.targetX = dog.x > 580 ? 455 : 662
      change("come")
      say("来啦！")
    }
    function companion() {
      return state.compact ? "chi" : diary.guest
    }
    function inviteGuest(id) {
      if (state.paused || state.compact || !guests.includes(id)) return
      cancel()
      if (id !== diary.guest) {
        diary.guest = id
        save(diary)
      }
      visit()
    }
    function startRound(id) {
      const plane = id === "apricot"
      const familiar = diary.friends[id] > 0
      state.round = {
        id, plane, familiar, goal: null, popped: [],
        targets: places.map((x, i) => ({ x, y: (plane ? [171, 108, 153] : [157, 107, 186])[i], i })),
      }
      change("choose")
      say(plane ? (familiar ? "这次折了金色的，飞哪儿？" : "我是杏子。挑个圈，我来飞！") :
        (familiar ? "看，泡泡里藏着小爱心。" : "我是小澈。先扑哪颗泡泡？"), "chi", 3.4)
    }
    function challenge(i) {
      const r = state.round
      if (state.paused || state.phase !== "choose" || ![0,1,2].includes(i) || r.popped.includes(i)) return
      r.goal = r.targets[i]
      r.duration = Math.max(0.95, Math.abs(r.goal.x - dog.x) / 445 + 0.52)
      r.half = r.plane ? 0.4 : Math.sqrt(2 * (floor - r.goal.y - 100) / 1380)
      say("")
      change("dash")
    }
    function finishRound(r) {
      diary.friends[r.id] = Math.min(99999, diary.friends[r.id] + 1)
      diary.memories = [...diary.memories.slice(-11), r.plane ? "look" : "joke"]
      lastTouch = state.t
      save(diary)
      rest()
      change("cheer")
      say(r.plane ? (r.familiar ? "金飞机上多了一枚爪印！" : "姐姐，换我飞给你！") :
        (r.familiar ? "小爱心，送你一颗！" : "鼻尖上还剩一颗！"))
    }
    function visit() {
      if (state.paused) return
      cancel()
      if (companion() !== "chi") return startRound(companion())
      state.targetX = chi + 73
      change("visit")
      say("赤豆，过来靠一会儿。", "chi")
      remember("hug")
    }
    function lift(x, y) {
      if (state.paused) return
      if (state.phase !== "held") {
        cancel()
        change("held")
      }
      dog.x = clamp(x, 93, 867)
      dog.y = clamp(y, 176, floor - 8)
    }
    function drop() {
      if (state.phase !== "held") return
      const near = furniture.find(item => Math.abs(dog.x - position(item)) < 82 &&
        Math.abs(dog.y - (item === "window" ? sill : pillow)) < 58)
      if (near && dog.x > chi + 100) {
        state.destination = near
        state.targetX = position(near)
        dog.vy = 0
        change("descend")
        remember(near === "bed" ? "hug" : near === "window" ? "look" : "joke")
        return
      }
      landing = dog.x < chi + 100 ? (companion() === "chi" ? "cuddle" : "pat") : "shake"
      change("fall")
      remember("hug")
    }
    function grabBall(x, y) {
      if (state.paused) return
      if (state.phase !== "aim") {
        cancel()
        change("aim")
      }
      dog.dir = x < dog.x ? -1 : 1
      ball.x = clamp(x, 30, 930)
      ball.y = clamp(y, 36, ground)
    }
    function launch(vx, vy) {
      if (state.paused) return
      const held = state.phase === "aim"
      if (!held) cancel()
      state.assisted = false
      const direction = ball.x < 480 ? 1 : -1
      returnX = clamp(ball.x, 56, 904)
      ball.vx = clamp(vx ?? direction * 625, -1020, 1020)
      ball.vy = clamp(vy ?? -685, -895, 650)
      state.playerThrow = true
      change("chase")
    }
    function hide() {
      if (state.paused) return
      cancel()
      change("hide")
      state.secret = Math.floor(random() * 3)
      say("她藏好啦，注意那撮呆毛。", "chi")
    }
    function find(i) {
      if (state.paused || state.phase !== "hide" || ![0,1,2].includes(i)) return
      if (i === state.secret) {
        dog.x = spots[i]
        change("found")
        dog.vy = -485
        say(state.attempts.length ? "嘿嘿，你找到我啦！" : "咦！一下就找到了？")
        remember("look", "finds")
      } else if (!state.attempts.includes(i)) {
        state.attempts.push(i)
        say(state.attempts.length === 1 ? "刚刚好像听到了尾巴声。" : "还剩最后一个！", "chi", 1.7)
      }
    }

    function bounce(dt) {
      ball.vy += dt * 1440
      ball.y += ball.vy * dt
      ball.x += ball.vx * dt
      ball.spin += ball.vx * dt / radius
      if (ball.x < radius || ball.x > 960 - radius) {
        ball.x = clamp(ball.x, radius, 960 - radius)
        ball.vx *= -0.68
      }
      if (ball.y < radius) {
        ball.y = radius
        ball.vy = Math.abs(ball.vy) * 0.65
      }
      if (ball.y >= ground) {
        ball.y = ground
        ball.vy = ball.vy > 92 ? -ball.vy * 0.57 : 0
        ball.vx *= Math.exp(-dt * (ball.vy === 0 ? 3.3 : 8))
        if (Math.abs(ball.vx) < 3) ball.vx = 0
      }
    }
    function fall(dt) {
      dog.vy += 1380 * dt
      dog.y += dog.vy * dt
      if (dog.y < floor) return false
      dog.y = floor
      dog.vy = 0
      return true
    }
    function step(dt) {
      state.t += dt
      state.elapsed += dt
      if (state.t >= state.messageEnd) state.message = ""
      if (state.trip) return trail.step(dt)
      const age = state.elapsed
      switch (state.phase) {
        case "greet":
          if (walkTo(state.targetX, 240, dt)) {
            change("pat")
            say(companion() === "apricot" ? "我的纸飞机呢？" : "想吹泡泡啦。")
          }
          break
        case "choose": break
        case "dash": {
          const r = state.round
          const arrived = walkTo(r.goal.x, 445, dt)
          if (arrived && (!r.plane || age >= r.duration - r.half)) {
            dog.dir = r.plane ? -1 : 1
            change("leap")
          }
          break
        }
        case "leap": {
          const r = state.round
          // A ballistic jump with the nose at the selected target at its apex.
          const height = floor - r.goal.y - 100
          const u = Math.min(2, age / r.half)
          dog.y = floor - height * u * (2 - u)
          if (u >= 1 && !r.popped.includes(r.goal.i)) r.popped.push(r.goal.i)
          if (u === 2) {
            if (r.plane) change("bring")
            else if (r.popped.length === 3) finishRound(r)
            else change("choose")
          }
          break
        }
        case "bring":
          if (walkTo(320, 350, dt)) finishRound(state.round)
          break
        case "cheer": if (age > 2.7) rest(); break
        case "idle":
          if (!state.quiet && !state.editing && state.t >= state.next) autonomous()
          break
        case "approach":
          if (walkTo(state.targetX, 263, dt)) {
            if (state.destination === "chest") change("rummage")
            else change("climb")
          }
          break
        case "climb": {
          const high = state.destination === "window"
          const t = Math.min(1, age / (high ? 0.56 : 0.37))
          dog.y = floor - (floor - (high ? sill : pillow)) * t - (high ? 237 : 136) * t * (1 - t)
          if (t === 1) {
            change(high ? "lookout" : "snooze")
            if (!high) say("就睡一小会儿……", "bean", 2)
          }
          break
        }
        case "lookout":
        case "snooze":
          if (age > (state.phase === "lookout" ? 6 : 8)) {
            state.destination = null
            dog.vy = -92
            change("descend")
          }
          break
        case "descend":
          if (fall(dt)) {
            if (state.destination) change("approach")
            else rest()
          }
          break
        case "rummage":
          if (age > 1.05) {
            state.destination = null
            state.assisted = false
            state.playerThrow = false
            returnX = dog.x
            ball.x = dog.x
            ball.y = 198
            ball.vx = dog.x > 500 ? -430 : 430
            ball.vy = -523
            change("chase")
            say("翻到啦！")
          }
          break
        case "pat": if (age > 2.4) rest(); break
        case "nap": if (age > 7) rest(); break
        case "visit":
          if (walkTo(state.targetX, 210, dt)) change("cuddle")
          break
        case "cuddle":
          if (age > 4.2) { state.targetX = 445; change("stroll") }
          break
        case "come":
          if (walkTo(state.targetX, 395, dt)) change("pat")
          break
        case "sniff":
        case "stroll":
          if (walkTo(state.targetX, state.phase === "sniff" ? 142 : 94, dt)) {
            if (state.phase === "sniff") change("inspect")
            else rest()
          }
          break
        case "inspect": if (age > 3.6) rest(); break
        case "fall":
          if (fall(dt)) {
            change(landing)
            if (landing === "pat") { dog.x = chi + 138; say("稳稳接住！", "chi") }
            if (landing === "cuddle") { dog.x = chi + 73; say("接住啦！", "chi") }
          }
          break
        case "shake":
          if (age > 0.86) {
            if (state.quiet) rest()
            else { change("tell"); say("姐姐！刚刚飞起来啦！") }
          }
          break
        case "tell":
          if (walkTo(chi + 76, 312, dt)) { change("back"); say("还想再飞一次？","chi",1.8) }
          break
        case "back":
          if (age > 1.8 && walkTo(545, 282, dt)) { rest(); say("再来一次！") }
          break
        case "offer": {
          const dir = Math.sign(state.targetX - ball.x) || 1
          if (walkTo(clamp(ball.x - dir * 55, 85, 875), 240, dt)) {
            dog.dir = dir
            ball.vx = dir * 455
            ball.vy = -188
            change("roll")
          }
          break
        }
        case "roll":
          ball.x += ball.vx * dt
          ball.spin += ball.vx * dt / radius
          ball.vy += 1250 * dt
          ball.y = Math.min(ground, ball.y + ball.vy * dt)
          walkTo(clamp(ball.x - Math.sign(ball.vx) * 80, 148, 812), 240, dt)
          if (ball.x <= 38 || ball.x >= 922) {
            ball.x = ball.vx > 0 ? 923 : 37
            ball.y = ground
            ball.vx = ball.vy = 0
            say("……够不到。")
            change("help")
          }
          break
        case "help":
          if (age > 4.5) {
            state.assisted = true
            state.playerThrow = false
            returnX = 515
            say("我来拨一下。", "chi")
            ball.vx = ball.x > 480 ? -475 : 475
            ball.vy = -325
            change("chase")
          }
          break
        case "chase": {
          bounce(dt)
          const dx = ball.x - dog.x
          const target = clamp(ball.x - Math.sign(dx) * 28, 88, 872)
          if (age > 0.17) walkTo(target, 388, dt)
          if (dog.y === floor && age > 0.24 && Math.abs(dx) < 125 && ball.y < 232 && ball.vy > -100)
            dog.vy = -415
          if (dog.y < floor || dog.vy) fall(dt)
          if (age > 0.26 && Math.abs(dx) < 62 && ball.y > dog.y - 148 && ball.y <= dog.y + 34) {
            change("carry")
            ball.vx = ball.vy = 0
          }
          break
        }
        case "carry": {
          if (dog.y < floor || dog.vy) fall(dt)
          // Leave room to put the ball back at the release point, even by a wall.
          const side = returnX < 500 ? -1 : 1
          const arrived = walkTo(returnX - side * 117, 254, dt)
          ball.x = dog.x + dog.dir * 17
          ball.y = dog.y - 62
          if (age > 0.65 && arrived && dog.y === floor) {
            dog.dir = side
            ball.vx = (returnX - ball.x) / 0.36
            change("deliver")
          }
          break
        }
        case "deliver": {
          const t = Math.min(1, age / 0.36)
          ball.x = returnX - ball.vx * 0.36 * (1 - t)
          ball.y = ground - (1 - t) * (36 + 44 * t)
          ball.spin += ball.vx * dt / radius
          if (t === 1) {
            if (state.playerThrow) {
              remember("joke", "fetches")
              say("叼回来啦！")
            }
            rest()
          }
          break
        }
        case "found":
          fall(dt)
          if (age > 2.35) rest()
          break
      }
    }

    function tick(seconds) {
      if (state.paused || !Number.isFinite(seconds)) return
      let left = Math.min(0.1, seconds)
      while (left > 0.000001) {
        const dt = Math.min(1 / 120, left)
        step(dt)
        left -= dt
      }
    }
    return {
      state, trail, tick, cancel, companion, inviteGuest, challenge, pat, call, visit, lift, drop, grabBall, launch, hide, find, invite, say,
      inside, switchRoom, compact, dress, approach, moveItem, defaultLayout, position,
    }
  }

  return { create, guests, preferences, choose, habits, floor, ground, spots, chi, clamp, furniture, places, outfits, sill, pillow }
})()
if (typeof module !== "undefined") module.exports = BeanPlay
