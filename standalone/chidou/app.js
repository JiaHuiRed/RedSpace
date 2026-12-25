(() => {
  "use strict"
  const $ = id => document.getElementById(id)
  const host = window.chidouHost
  const { floor, chi, spots, clamp } = BeanPlay
  const { pup, toy, basket, shapes } = BeanArt
  const shell = $("shell")
  const field = $("field")
  const diary = $("diary")
  const sourceNames = { guest: "自由玩耍", desktop: "正式版", source: "源码版" }
  const problems = {
    missing: ["没找到这份存档", "可以切换来源，或者先在自由小院里玩。"],
    empty: ["还没领养赤豆", "在 RedSpace 领养，或者选自由玩耍。"],
    paused: ["养成已暂停", "在 RedSpace 恢复后，小院会自动跟上。"],
    egg: ["赤豆还在蛋里", "在 RedSpace 和赤一起等她破壳吧。"],
    unsupported: ["目前读不了这版存档", "换个来源，或先选自由玩耍。"],
    damaged: ["存档内容不完整", "原档已保留，可以先用自由玩耍。"],
    unavailable: ["暂时无法读取存档", "请核对文件权限，稍后会自动重试。"],
    busy: ["赤正在收拾小本子", "存档正在使用，稍后自动重试。"],
  }

  function remember(key, value) {
    try { localStorage.setItem("chidou.08." + key, JSON.stringify(value)) }
    catch { $("storage").hidden = false; $("storage").textContent = "暂时无法保存，当前窗口仍可玩。" }
  }
  function recall(key) {
    try {
      // Keep earlier copies intact on upgrade. A saved JSON null is an explicit reset.
      for (const version of ["08","07","06","05"]) {
        const value = localStorage.getItem("chidou." + version + "." + key)
        if (value !== null) return JSON.parse(value)
      }
      return null
    }
    catch { return null }
  }

  const settings = recall("settings") || {}
  const h = new Date().getHours()
  let night = typeof settings.night === "boolean" ? settings.night : h >= 19 || h < 6
  let quiet = settings.quiet === true
  let reduced = settings.less ?? window.matchMedia("(prefers-reduced-motion: reduce)").matches
  let source = host ? (Object.hasOwn(sourceNames, settings.source) ? settings.source : "auto") : "guest"
  let view, game, stopped = false, floating = false, gesture, gaze
  let frame = 0, last = 0, generation = 0, pass = false, previousPhase = ""
  let pollCount = 0
  const button = { dog: $("dog"), ball: $("ball") }
  const c = $("action").getContext("2d")
  const scenery = $("yard").getContext("2d")
  const { oval, at, curve } = shapes(c)
  let background = ""
  const decor = initDecor({
    $, current: () => game, playing, point, cancelGesture,
    refresh: () => { previousPhase = ""; paint() },
  })
  const visitors = initVisitors({ $, current: () => game, playing, act, sync, closePanel: decor.close, cancelGesture })
  const travel = initTravel({ $, current: () => game, playing, sync, act, closePanel: decor.close, cancelGesture })
  c.scale(2,2)
  scenery.scale(2,2)
  function persist() {
    remember("settings", { night, quiet, less: reduced, source })
  }
  function light() {
    document.body.classList.toggle("night", night)
    $("light").querySelector("use").setAttribute("href", night ? "#ico-sun" : "#ico-moon")
    $("light").title = night ? "切换到白天" : "切换到夜晚"
  }
  function backdrop() {
    if (floating) return
    const key = [game.inside(), night].join("/")
    if (background === key) return
    background = key
    if (game.inside()) BeanRoom.wall(scenery,night)
    else drawYard(scenery,night)
  }
  function layout() {
    const scale = Math.min(shell.clientWidth / 960, shell.clientHeight / (floating ? 465 : 635))
    shell.style.setProperty("--scale", scale)
    const ratio = clamp(Math.ceil(scale * (window.devicePixelRatio || 1) * 2) / 2, 1, 2)
    const canvas = $("action")
    if (canvas.width !== 960 * ratio) {
      canvas.width = 960 * ratio
      canvas.height = 448 * ratio
      c.setTransform(ratio,0,0,ratio,0,0)
      if (game) paint()
    }
  }
  function available() {
    return view?.status === "ready"
  }
  function playing() {
    return available() && !stopped && !document.hidden && !diary.open && !$("guests").open && !$("atlas").open
  }
  function createGame() {
    decor.close()
    const id = view.adopted ?? "free"
    const key = "yard." + view.source
    const entries = BeanPlay.habits(available() ? recall(key) : null, id)
    game = BeanPlay.create({
      lessons: view.recent || [], diary: entries, save: d => remember(key, d),
    })
    game.state.quiet = quiet
    game.compact(floating)
    previousPhase = ""
    if (available() && !quiet) game.say(game.inside() ? "我的小书包装好啦！" : "今天玩什么呀？", "bean", 3.6)
  }

  function sourceStatus() {
    if (!available()) return problems[view.status][0]
    return view.source === "guest" ? "自由玩耍" : sourceNames[view.source] + " · 羁绊 " + view.bond
  }
  function details() {
    const { diary: record, lessons } = game.state
    const habits = BeanPlay.preferences(lessons, record)
    const favorite = Object.keys(habits).sort((a,b) => habits[b] - habits[a])[0]
    const descriptions = {
      hug: "最近总往赤身边凑。有时候都睡着了，爪子还搭在姐姐手上。",
      look: "每个角落都得闻一闻。窗台那边好像有东西在发光。",
      joke: "听见球落地，耳朵就先跑过去了。最喜欢你把球扔得远远的！",
    }
    $("habit").textContent = !available() ? problems[view.status][1] :
      habits[favorite] > 1 ? descriptions[favorite] : "还在东瞧西看，今天先来认识一下小院吧。"
    $("fetches").textContent = available() ? record.fetches : "—"
    $("finds").textContent = available() ? record.finds : "—"
    $("travelLog").textContent = available() ?
      "旅行纪念物　" + record.travel.found.length + " / 4" +
      (record.travel.shown ? "　家里摆着" + BeanTrail.paths[record.travel.shown].gift + "。" : "") : ""
    visitors.details(view)
    $("reset").disabled = !available()
    $("auto").checked = !quiet
    $("less").checked = reduced
    $("detail").textContent = sourceStatus() + (source === "guest" ? " · 单独存档，不连接 RedSpace。" : " · 只读，每 6 秒检查变化。")
    if (available() && source !== "guest") $("detail").textContent += view.detached ?
      "已切换到独立陪伴。教学和拆信仍在 RedSpace。" : "可在 RedSpace 的赤豆小本子里切换到独立陪伴。"
    for (const option of $("select").children) option.setAttribute("aria-pressed", option.dataset.id === source)
  }
  for (const button of $("souvenirs").children) {
    const id = button.dataset.key
    button.title = BeanArchive.titles[id]
    button.setAttribute("aria-label",button.title)
    button.onclick = () => act(() => {
      if (!view.archive?.placed.includes(id) || game.inside() || floating) return
      game.cancel()
      game.say(BeanArchive.keepsake(id,view.archive,night),"bean",3.8)
      if (!reduced && id === "pinwheel")
        button.animate([{ transform:"rotate(0deg)" }, { transform:"rotate(720deg)" }],{ duration:1400, easing:"ease-out" })
      if (!reduced && id === "swing")
        button.animate([{ transform:"rotate(0deg)" }, { transform:"rotate(-9deg)" },
          { transform:"rotate(9deg)" }, { transform:"rotate(0deg)" }],{ duration:1200, easing:"ease-in-out" })
    })
  }
  function cancelGesture() {
    decor.endDrag()
    if (gesture) {
      const old = gesture
      gesture = null
      if (old.target.hasPointerCapture(old.id)) old.target.releasePointerCapture(old.id)
      game.cancel()
    }
  }
  function sync() {
    const blocked = !available() || stopped
    if (blocked) decor.close()
    const state = game.state
    state.paused = !playing()
    $("origin").textContent = sourceStatus()
    $("pause").disabled = !available()
    $("float").disabled = !available()
    $("pause").setAttribute("aria-label", stopped ? "继续" : "暂停")
    $("pause").title = stopped ? "继续 (P)" : "暂停 (P)"
    $("pause").querySelector("use").setAttribute("href", stopped ? "#ico-play" : "#ico-pause")
    $("sleep").hidden = !blocked
    if (blocked) {
      $("reason").textContent = !available() ? problems[view.status][0] : "在这儿歇一会儿"
      $("suggest").textContent = !available() ? (view.status === "egg" ? "温度 " + view.warmth + " / 12,000" : problems[view.status][1]) : "小院已经暂停。"
      $("wake").textContent = !available() ? "选择来源" : "继续玩"
    }
    for(const key of ["sisters","pet","fetch","seek","call","ball","dog","chi"]) $(key).disabled = blocked
    for(const item of $("boxes").children) item.disabled = blocked
    for (const button of $("souvenirs").children)
      button.hidden = !view.archive?.placed.includes(button.dataset.key)
    details()
    cancelAnimationFrame(frame)
    last = 0
    paint()
    if (playing()) frame = requestAnimationFrame(loop)
  }
  async function connect(wanted, force = false) {
    const seq = ++generation
    let next
    try {
      next = !host || wanted === "guest" ? { source:"guest", status:"ready", recent:[] } :
        await host.read(wanted,force)
    } catch {
      next = { source: wanted === "auto" ? "desktop" : wanted, status: "unavailable" }
    }
    if (seq !== generation) return
    const changed = !view || next.source !== view.source || next.adopted !== view.adopted || next.status !== view.status
    if (!changed && JSON.stringify(next) === JSON.stringify(view)) return
    if (changed) {
      if ($("atlas").open) $("atlas").close()
      cancelGesture()
      $("decide").hidden = true
      $("reset").hidden = false
    }
    view = next
    source = view.source
    if (changed) {
      createGame()
      if (view.status !== "ready" && floating) await toggleFloat()
    } else game.state.lessons = view.recent || []
    sync()
  }

  function drawChi(s, duo) {
    if (duo && $("duo").naturalWidth) {
      const x = s.elapsed < 0.58 ? 0 : s.elapsed < 3.3 ? 192 : 384
      c.drawImage($("duo"), x, 0, 192, 192, chi-91, floor-236, 250, 250)
      const [a,b] = x === 0 ? [36,127] : x === 192 ? [38,127] : [27,151]
      BeanArt.clip(c,s.diary.outfit,chi-91+a*250/192,floor-236+b*250/192,-0.25,0.65)
    } else if ($("portrait").naturalWidth) {
      const h = 263 + (reduced ? 0 : Math.sin(s.t*2)*2)
      c.drawImage($("portrait"), chi-131.5, floor-h+25, 263, h)
    }
  }
  function decorate(s) {
    if (reduced || floating) return
    // The butterfly follows an ellipse, well above the play surface.
    const t = s.t
    if (!night) {
      at(610 + Math.sin(t*0.53)*110, 185 + 30*Math.cos(t*1.74), Math.cos(t*2)*0.42, () => {
        for (const side of [-1,1]) {
          const flap = 7 + 4 * Math.sin(t * 16)
          oval(side*flap,0,flap,6,"#ffb635","#a94e35",1.4,-side*0.6)
          oval(side*(flap-1),7,flap*0.63,4,"#ff8165","#a94e35",1)
        }
        oval(0,1,1.6,7,"#763638")
      })
    } else {
      for (let i=0;i<16;i++) {
        c.globalAlpha = 0.42 + Math.sin(t*2+i)*0.38
        const x = 90+i*54+Math.sin(i+t)*18, y = 72+(i*47)%178 + Math.cos(i+t)*16
        oval(x,y,6,6,"#ffef8a47")
        oval(x,y,2.2,2.2,"#fffa9a")
      }
      c.globalAlpha = 1
    }
  }
  function react(s) {
    if (reduced) return
    if (s.phase === "nap" || s.phase === "snooze") {
      c.font = "bold 23px sans-serif"
      c.fillStyle = "#564661"
      c.fillText("z ᙆ", s.dog.x+65, s.dog.y-137+Math.sin(s.t*3)*5)
    }
    if (!["cheer","pat","found","carry","help"].includes(s.phase)) return
    const heart = s.phase === "pat" || s.phase === "cheer"
    for (let i=0;i<3;i++) {
      const pct = (s.elapsed * 0.95 + i/3) % 1
      c.globalAlpha = Math.sin(pct*Math.PI)
      at(clamp(s.dog.x + (i-1)*78,20,939), s.dog.y-150-66*pct, (i-1)*0.22, () => {
        if (heart) curve("M0 8Q-22 -6 -9 -11Q-3 -13 0 -6Q8 -17 13 -8Q15 -1 0 8","#f75951","white",2)
        else curve("M0 -13L4 -3L13 0L4 3L0 13L-3 3L-13 0L-4 -3Z","#ffcd44","white",2)
      })
    }
    c.globalAlpha=1
  }
  function label(s) {
    const busy = s.phase === "hide"
    const guest = game.companion()
    const mode = guest + s.phase + (s.editing ? ":edit" : "") + (game.inside() ? ":home" : "")
    if (previousPhase !== mode) {
      previousPhase = mode
      $("seek").querySelector("span").textContent = busy ? "不藏了" : "捉迷藏"
      $("seek").setAttribute("aria-pressed", busy)
      $("fetch").setAttribute("aria-pressed", ["chase","carry","deliver","aim","offer","help"].includes(s.phase))
      $("chi").setAttribute("aria-label", BeanSisters.names[guest] + " · " + BeanSisters.hobbies[guest])
      $("hint").textContent = decor.hint() || ({
        choose: s.round?.plane ? "点一个圈，让杏子把纸飞机飞过去。也可以按 1、2、3。" :
          "点泡泡，帮赤豆把三颗都扑破吧。也可以按 1、2、3。",
        dash: s.round?.plane ? "快跑，纸飞机飞过来啦！" : "盯住这颗，跳！",
        leap: "看她的鼻尖！",
        bring: "叼稳了，送回杏子手里。",
        cheer: "点姐姐或按 J 再来一次，按 G 换个玩伴。",
        idle: guest === "chi" ? "点「旅行」背上小书包，或者按 G 请姐姐来玩。" : "点" + BeanSisters.names[guest] + "再玩一次，按 G 换个玩伴。",
        approach:"她记得家具在哪儿。试试趁她跑过去时挪个位置。",
        lookout:night ? "萤火虫也来串门了。" : "那只蝴蝶又飞回来啦。",
        snooze:"嘘，留一盏小灯给她吧。",
        rummage:"小兔子后面藏了什么？",
        held:"松开手，看她落地。放到姐姐身边试试？",
        aim:"向上或左右甩动，松手把球抛出去。",
        found:"找到啦！再来一局也可以换个地方玩。",
        hide:"注意看，哪只篮子动了？点一下，或按 1、2、3。",
        help:"点一下角落里的小球，帮帮赤豆。",
        chase:"追上啦？轻轻按住小球，还可以再抛一次。",
        cuddle:"让她们靠一会儿吧。",
        carry:"接到了！等她把球叼回来。",
        deliver:"小球还给你啦。",
      })[s.phase] || (game.inside() ? "点窗台、睡垫或玩具箱，也可以把赤豆抱过去。" : "试着把赤豆抱起来，或者拖动小球抛给她。")
    }
    const voice = $("voice")
    voice.hidden = !s.message || !available() || stopped
    if (!voice.hidden) {
      if (voice.textContent !== s.message) voice.textContent = s.message
      const sister = s.speaker === "chi"
      voice.style.left = clamp(sister ? chi : s.dog.x,157,802) + "px"
      voice.style.top = (sister ? (guest === "chi" ? 147 : 114) : Math.max(92,s.dog.y-179)) + "px"
    }
  }
  function move(target,x,y) {
    target.style.left = x + "px"
    target.style.top = y + "px"
  }
  function paint() {
    const s = game.state
    const { dog, ball, phase } = s
    const hide = phase === "hide"
    const hug = phase === "cuddle"
    c.clearRect(0,0,960,448)
    if (travel.render(c,s,night,reduced,!available() || stopped)) {
      previousPhase = ""
      return
    }
    backdrop()
    decor.render(night, !available() || stopped)
    travel.shelf(c,s,game.inside(),!available() || stopped)
    const watch = game.inside() ? BeanRoom.play(c,s,night,reduced) : null
    if (!game.inside()) decorate(s)
    const shadow = night ? "#0e143854" : "#50512538"
    oval(chi+9,floor-1,104,13,shadow)
    if (game.companion() === "chi") drawChi(s,hug)
    else BeanSisters.draw(c,s,reduced)
    visitors.render(s)
    const invisible = !view.archive?.placed.length || floating || game.inside() || stopped || hide || !!s.round
    if ($("souvenirs").hidden !== invisible) $("souvenirs").hidden = invisible
    if (view.status === "egg") {
      const egg = $(view.warmth < 4000 ? "egg0" : view.warmth < 8000 ? "egg1" : "egg2")
      if (egg.naturalWidth) c.drawImage(egg,440,floor-154,140,168)
    }
    button.dog.hidden = hide || hug || !available()
    button.ball.hidden = !!s.round || hide || !available() || phase === "rummage"
    $("chi").hidden = hide
    $("boxes").hidden = !hide
    if (hide) {
      spots.forEach((x,i) => {
        const open = s.attempts.includes(i)
        const peek = i === s.secret && (reduced || (s.elapsed + 1.25) % 3.6 < 0.85)
        basket(c,x,i,open,peek)
        const box = $("boxes").children[i]
        box.style.left = x + "px"
        box.setAttribute("aria-label", "篮子 " + (i+1) + (open ? "，空的" : peek ? "，露出了呆毛" : ""))
      })
    } else if (available()) {
      if (!hug) {
        if (phase !== "snooze" && phase !== "lookout")
          oval(dog.x,floor,Math.max(23,49-(floor-dog.y)*0.12),8,shadow)
        pup(c,s,s.round?.goal || watch || gaze,reduced)
        if (s.round) BeanSisters.overlay(c,s,reduced)
        if (phase === "snooze") BeanRoom.blanket(c,s,night,reduced)
        move(button.dog,dog.x,dog.y-76)
      }
      if (!s.round && phase !== "rummage") {
        if (phase !== "carry") oval(ball.x,floor,23,5,shadow)
        toy(c,ball)
        move(button.ball,ball.x,ball.y)
      }
      react(s)
    }
    label(s)
  }
  function loop(time) {
    if (!playing()) return
    const still = ["idle","nap","snooze","lookout","cuddle","inspect","hide","choose"].includes(game.state.phase)
    if (!last || time - last >= (still ? (reduced ? 145 : 40) : 15)) {
      game.tick(last ? (time - last)/1000 : 0)
      last = time
      paint()
    }
    frame = requestAnimationFrame(loop)
  }

  function point(e) {
    const r = field.getBoundingClientRect()
    return { x: (e.clientX - r.x)*960/r.width, y: (e.clientY - r.y)*448/r.height, t: e.timeStamp }
  }
  function pointerDown(e) {
    if (gesture || !playing() || e.button !== 0 || e.isPrimary === false) return
    const p = point(e)
    const target = e.currentTarget
    const obj = game.state[target.id]
    gesture = { id:e.pointerId, target, start:p, samples:[p], dx:obj.x-p.x, dy:obj.y-p.y, moved:false }
    target.setPointerCapture(e.pointerId)
    e.preventDefault()
  }
  function pointerMove(e) {
    gaze = point(e)
    const g = gesture
    if (!g || g.id !== e.pointerId) return
    if (!g.moved && Math.hypot(gaze.x-g.start.x,gaze.y-g.start.y)<6) return
    g.moved = true
    const x = gaze.x+g.dx, y = gaze.y+g.dy
    if (g.target === button.dog) game.lift(x,y)
    else game.grabBall(x,y)
    g.samples = g.samples.filter(p => gaze.t - p.t < 120)
    g.samples.push(gaze)
    paint()
  }
  function pointerUp(e) {
    const g = gesture
    if (!g || g.id !== e.pointerId) return
    const p = point(e)
    gesture = null
    if (g.target.hasPointerCapture(e.pointerId)) g.target.releasePointerCapture(e.pointerId)
    if (!playing()) return game.cancel()
    if (!g.moved) g.target === button.dog ? game.pat() : game.launch()
    else if (g.target === button.dog) game.drop()
    else {
      const from = g.samples.find(item => p.t - item.t < 125) || p
      const dt = Math.max(0.023,(p.t-from.t)/1000)
      game.launch((p.x-from.x)/dt,(p.y-from.y)/dt)
    }
    paint()
  }
  function act(fn) {
    if (!playing()) return
    cancelGesture()
    fn()
    paint()
  }
  for (const target of Object.values(button)) {
    target.addEventListener("pointerdown", pointerDown)
    target.addEventListener("pointerup", pointerUp)
    target.addEventListener("pointercancel", cancelGesture)
    target.addEventListener("lostpointercapture", cancelGesture)
    target.onclick = e => {
      if (e.detail === 0) act(target === button.dog ? game.pat : game.launch)
    }
  }
  field.addEventListener("pointermove", pointerMove)
  field.onpointerleave = () => { gaze = null }
  Array.from($("boxes").children).forEach((target,i) => { target.onclick = () => act(() => game.find(i)) })
  function pause() {
    if (!available()) return
    cancelGesture()
    stopped = !stopped
    sync()
  }
  function book() {
    cancelGesture()
    if (!game || diary.open) return
    if (floating) return toggleFloat().then(() => { if (!floating) book() })
    decor.close()
    $("reset").hidden = false
    $("decide").hidden = true
    diary.showModal()
    sync()
  }
  async function toggleFloat() {
    if (!host || !game || game.state.trip || !available() && !floating) return
    cancelGesture()
    decor.close()
    floating = await host.float(!floating)
    game.compact(floating)
    pass = false
    host.pass(false)
    document.body.classList.toggle("floating",floating)
    $("float").title = floating ? "回到小院" : "切换桌角模式"
    $("float").setAttribute("aria-label", $("float").title)
    layout()
    sync()
  }
  $("profile").onclick = $("book").onclick = book
  $("light").onclick = () => { night = !night; previousPhase = ""; light(); persist(); if (game) paint() }
  $("pause").onclick = pause
  $("wake").onclick = () => available() ? pause() : book()
  $("float").onclick = toggleFloat
  $("minimize").onclick = () => host.minimize()
  $("exit").onclick = () => host.close()
  $("pet").onclick = () => act(game.pat)
  $("fetch").onclick = () => act(game.launch)
  $("seek").onclick = () => act(game.state.phase === "hide" ? game.cancel : game.hide)
  $("call").onclick = () => act(game.call)
  $("chi").onclick = () => act(game.visit)
  $("auto").onchange = () => {
    quiet = !$("auto").checked
    game.state.quiet = quiet
    if (quiet && !game.state.trip && !game.state.round && !["hide","carry","deliver","chase"].includes(game.state.phase)) game.cancel()
    persist()
  }
  $("less").onchange = () => { reduced = $("less").checked; persist() }
  $("reset").onclick = () => {
    $("decide").hidden = false
    $("reset").hidden = true
    $("keep").focus()
  }
  $("keep").onclick = () => {
    $("decide").hidden = true
    $("reset").hidden = false
  }
  $("erase").onclick = () => {
    if (available() && !$("decide").hidden) {
      remember("yard."+source,null)
      createGame()
      sync()
    }
    $("keep").click()
  }
  diary.addEventListener("close", sync)
  for (const option of $("select").children) {
    option.onclick = async () => {
      await connect(option.dataset.id, true)
      persist()
    }
  }
  window.addEventListener("keydown",e => {
    if (diary.open || $("guests").open || $("atlas").open || !game || e.repeat || e.altKey || e.metaKey || e.ctrlKey || e.isComposing) return
    const k = e.key.toLowerCase()
    if (travel.shortcut(k)) return e.preventDefault()
    if (game.state.trip && !["b","p","escape"].includes(k)) return
    if (k === "g") { visitors.open(); return e.preventDefault() }
    if (k === "j" && !floating && !game.state.editing) { act(game.visit); return e.preventDefault() }
    if (game.state.round && ["1","2","3"].includes(k)) {
      act(() => game.challenge(+k-1))
      return e.preventDefault()
    }
    if (decor.shortcut(k)) return e.preventDefault()
    if (k === "p") pause()
    else if (k === "b") book()
    else if (k === "escape" && floating) toggleFloat()
    else if (k === "escape" && stopped) pause()
    else if (k === "escape") act(game.cancel)
    else if (["1","2","3"].includes(k)) act(() => game.find(+k-1))
    else if (k === "f") act(game.launch)
    else if (k === "c") act(game.call)
    else if (k === "h" && !floating) $("seek").click()
    else if (k === "m") act(game.pat)
    else return
    e.preventDefault()
  })
  window.addEventListener("blur", () => { cancelGesture(); gaze=null })
  document.addEventListener("visibilitychange", () => {
    cancelGesture()
    if (game) sync()
    if (!document.hidden && host && source !== "guest") connect(source, true)
  })
  if (host) {
    document.body.classList.add("desktop")
    // Electron forwards moves over transparent parts on Windows and macOS.
    window.addEventListener("mousemove", e => {
      if (!floating || gesture) return
      const ignore = !e.target.closest("button,.dragbar,#sleep")
      if (pass !== ignore) host.pass(pass = ignore)
    })
    setInterval(() => {
      if (!document.hidden && source !== "guest") connect(source, ++pollCount % 10 === 0)
    },6000)
  }
  new ResizeObserver(layout).observe(shell)
  layout()
  light()
  window.addEventListener("load", () => { if (game) paint() })
  connect(source,true)
})()
