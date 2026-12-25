// A trip lives in memory. Only an explicit return brings one souvenir home.
const BeanTrail = (() => {
  const routes = {
    woods: { title: "苔溪森林", paths: ["brook", "glade"] },
    coast: { title: "风铃海岸", paths: ["sand", "harbor"] },
  }
  const paths = {
    brook: { title: "踏石过溪", gift: "橡果小屋", memory: "我敲了三下门，里面滚出一颗松子。" },
    glade: { title: "萤火树洞", gift: "星光瓶", memory: "萤火虫都回家啦。我只装了它们的光。" },
    sand: { title: "潮间拾贝", gift: "朝霞贝", memory: "贴着耳朵听，里面还有一小截海浪。" },
    harbor: { title: "纸船送信", gift: "小小灯塔", memory: "纸船靠岸的时候，灯塔冲我眨了一下眼。" },
  }
  const stones = [[156,374],[351,333],[536,302],[736,351]]
  const sparks = [[346,213],[534,118],[759,177]]
  const dunes = [[355,363],[550,394],[758,345]]
  const lanes = [172,251]
  const stages = [220,371,557,747]
  const lead = 106
  const ids = Object.keys(paths)
  function collection(value) {
    const found = Array.isArray(value?.found) ? ids.filter(id => value.found.includes(id)) : []
    return { found, shown: found.includes(value?.shown) ? value.shown : null }
  }

  function create(s, { save, random, say, cancel, change }) {
    const { dog, diary } = s
    const allowed = () => !s.paused && !s.compact
    function depart(route) {
      if (!allowed() || s.trip || !Object.hasOwn(routes, route)) return
      cancel()
      s.trip = { route, path: null, done: false, used: [], move: null, time: 0, note: "" }
      dog.x = 167
      dog.dir = 1
      change("hike")
    }
    function branch(i) {
      const r = s.trip
      r.path = routes[r.route].paths[i]
      r.time = 0
      if (r.path === "brook") [dog.x,dog.y] = stones[0]
      if (r.path === "sand") r.shell = Math.floor(random()*3)
      if (r.path === "harbor") {
        dog.x = stages[0] - lead
        const a = random() < 0.5 ? 0 : 1
        r.safe = [a,1-a,random() < 0.5 ? 0 : 1]
      }
      change("hike")
    }
    function select(i) {
      const r = s.trip
      if (!r || !allowed() || r.done || r.move || !Number.isInteger(i) || i < 0 || i > 2) return
      if (!r.path) {
        if (i < 2) branch(i)
        return
      }
      const n = r.used.length
      let x, y = dog.y, duration
      if (r.path === "harbor") {
        if (i > 1) return
        if (i !== r.safe[n]) {
          r.note = "那边有礁石，绕到浮标这一侧吧。"
          return
        }
        x = stages[n+1] - lead
        duration = 0.94
      } else {
        if (r.used.includes(i)) return
        if (r.path === "brook") {
          if (i !== n) {
            r.note = "腿还没那么长呢，先跳最近的那块！"
            return
          }
          x = stones[i+1][0]
          y = stones[i+1][1]
          duration = 0.62
        } else {
          x = (r.path === "sand" ? dunes : sparks)[i][0] - 46
          duration = Math.max(0.28,Math.abs(x-dog.x)/392)
        }
      }
      r.note = ""
      dog.dir = Math.sign(x-dog.x) || 1
      r.move = { i, x, y, startX:dog.x, startY:dog.y, age:0, duration }
      change("hike")
    }
    function step(dt) {
      const r = s.trip
      r.time += dt
      const m = r.move
      if (!m) return
      m.age += dt
      const u = Math.min(1,m.age/m.duration)
      dog.x = m.startX + (m.x-m.startX)*u
      dog.speed = u < 1 ? Math.abs(m.x-m.startX)/m.duration : 0
      dog.y = m.startY + (m.y-m.startY)*u
      if (r.path === "brook") dog.y -= 4*90*u*(1-u)
      if (u < 1) return
      const wait = r.path === "sand" ? 0.78 : r.path === "glade" ? 0.61 : 0
      if (m.age < m.duration + wait) {
        if (r.path === "sand" && s.phase !== "rummage") change("rummage")
        if (r.path === "glade" && s.phase !== "pat") change("pat")
        return
      }
      r.used.push(m.i)
      r.move = null
      r.done = r.path === "sand" ? m.i === r.shell : r.used.length === 3
      if (r.done) {
        r.time = 0
        r.note = paths[r.path].memory
        change("cheer")
      } else {
        if (r.path === "sand") r.note = r.used.length === 1 ?
          "呀，是横着走的小房东。换一处找找！" : "这颗石头圆溜溜的。还剩最后一个沙堆。"
        change("hike")
      }
    }
    function home() {
      const r = s.trip
      if (!r || !allowed()) return
      const prize = r.done ? r.path : null
      s.trip = null
      dog.x = 498
      dog.dir = 1
      cancel()
      const yard = !diary.inside
      diary.inside = true
      if (prize) {
        const { found } = diary.travel
        if (!found.includes(prize)) found.push(prize)
        diary.travel.shown = prize
        const welcome = {
          chi: "赤姐姐，看我带回了什么！",
          apricot: "杏子姐姐，下回坐你的飞机去！",
          aqua: "小澈姐姐，下一趟一起走呀！",
        }
        say(welcome[diary.guest], "bean", 3.6)
      } else say("到家啦。下回再去探路！")
      if (prize || yard) save(diary)
    }
    function display(id) {
      if (!allowed() || s.trip || (id !== null && !diary.travel.found.includes(id))) return
      cancel()
      diary.travel.shown = id
      diary.inside = true
      save(diary)
      if (id) say(paths[id].memory,"bean",4)
    }
    return { depart, select, step, home, display }
  }

  function hint(r) {
    if (r.note) return r.note
    if (!r.path) return "赤豆叼来了地图。选一个路牌，或按 1、2。"
    if (r.move) return ({brook:"嘿咻！",glade:"嘘，伸一下爪子。",sand:"我闻到大海的味道了！",harbor:"风来啦，开船！"})[r.path]
    const count = "　" + r.used.length + " / 3"
    return ({
      brook: "从近到远点石头，别让书包沾水。" + count,
      glade: "点亮三只萤火虫，看看树洞里有什么。" + count,
      sand: "哪个沙堆在冒泡？点一下，赤豆会去挖。",
      harbor: "绕开礁石，选有浮标的航道。" + count,
    })[r.path]
  }
  return { routes, paths, ids, collection, create, hint, stones, sparks, dunes, lanes, stages, lead }
})()
if (typeof module !== "undefined") module.exports = BeanTrail
