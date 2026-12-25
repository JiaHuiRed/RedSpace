// Travel UI uses the existing game clock, pause controls, source and storage.
function initTravel({ $, current, playing, sync, act, closePanel, cancelGesture }) {
  const { routes, paths, ids, stones, sparks, dunes, stages, lanes, hint } = BeanTrail
  const atlas = $("atlas")
  const shell = $("shell")
  const canvas = $("panorama")
  const choices = Array.from($("trailTargets").children)
  const routesList = Array.from($("routes").children)
  let painting, controls, walking = false

  function pick(fn) {
    if (!atlas.open) return
    atlas.close()
    sync()
    act(fn)
  }
  function open() {
    const game = current()
    if (!playing() || game.state.compact || game.state.trip) return
    cancelGesture()
    closePanel()
    const { found, shown } = game.state.diary.travel
    for (const card of routesList) {
      const id = card.dataset.route
      const route = routes[id]
      const preview = card.querySelector("canvas").getContext("2d")
      preview.setTransform(0.5,0,0,0.5,0,22)
      BeanPanorama.paint(preview,id,null,false)
      card.querySelector("small").textContent = route.paths.map(key =>
        (found.includes(key) ? "✓ " : "") + paths[key].title).join(" · ")
      card.onclick = () => pick(() => game.trail.depart(id))
    }
    $("collected").textContent = found.length + " / 4"
    $("cabinet").replaceChildren()
    for (const key of ids) {
      const item = document.createElement("button")
      const icon = document.createElement("canvas")
      const label = document.createElement("span")
      const has = found.includes(key)
      icon.width = 192
      icon.height = 170
      const ctx = icon.getContext("2d")
      BeanTreasures.gift(ctx,key,96,86,1.5)
      item.dataset.path = key
      item.disabled = !has
      item.setAttribute("aria-pressed",key===shown)
      label.textContent = has ? paths[key].gift : paths[key].title
      item.title = has ? "摆到家里 · " + paths[key].memory : "从这里捎回一件礼物"
      item.append(icon,label)
      item.onclick = () => pick(() => game.trail.display(key))
      $("cabinet").append(item)
    }
    $("putAway").hidden = !shown
    $("putAway").onclick = () => pick(() => game.trail.display(null))
    $("shelfHelp").textContent = shown ? "家里摆着" + paths[shown].gift + "。点其他收藏可以换一件。" :
      "每次能捎一件回来。收下后，点收藏就能摆在家里。"
    atlas.showModal()
    atlas.scrollTop = 0
    sync()
  }
  atlas.addEventListener("close",sync)
  atlas.addEventListener("keydown", e => {
    if (!atlas.open || e.repeat || e.metaKey || e.ctrlKey || e.altKey || !["1","2"].includes(e.key)) return
    e.preventDefault()
    e.stopPropagation()
    routesList[Number(e.key)-1].click()
  })
  $("travel").onclick = $("shelf").onclick = open
  $("goHome").onclick = () => act(current().trail.home)
  choices.forEach((button,i) => { button.onclick = () => act(() => current().trail.select(i)) })

  function shortcut(k) {
    if (k==="t" && !current().state.trip) { open(); return true }
    if (!current().state.trip || !playing() || ["p","b"].includes(k)) return false
    if (k==="escape" || k==="x") $("goHome").click()
    else if (["1","2","3"].includes(k)) act(() => current().trail.select(Number(k)-1))
    else if (k==="enter" || k===" ") return false
    return true
  }
  function buttons(r) {
    const signature = [r.route,r.path,r.used.join(""),!!r.move,r.done].join("/")
    if (signature===controls) return
    controls=signature
    const branch=paths[r.path]
    const route=routes[r.route]
    $("travelTitle").textContent = route.title + (branch ? " · " + branch.title : "")
    $("goHome").textContent = r.done ? "带" + branch.gift + "回家" : "回家"
    $("trailStatus").textContent = r.done ? "找到啦！" : !branch ? "想走哪条路？" :
      r.path==="sand" ? "挖一挖" : r.path==="harbor" ? "给纸船引路" : r.path==="brook" ? "跳到下一块石头" : "跟着萤火虫"
    for (const [i,btn] of choices.entries()) {
      btn.hidden = true
      if (r.move || r.done) continue
      let x, y, name, kind="point"
      if (!branch) {
        if (i>1) continue
        x = [405,711][i]
        y = [203,259][i]
        name = paths[route.paths[i]].title
        kind="sign"
      } else if(r.path==="harbor") {
        if (i>1) continue
        x = stages[r.used.length+1] - 49
        y = lanes[i]
        name = (i===0 ? "上方航道" : "下方航道") + (r.safe[r.used.length]===i ? "，浮标" : "，礁石")
      } else {
        if (r.used.includes(i)) continue
        const marks = { brook: stones.slice(1), glade: sparks, sand: dunes }
        const p = marks[r.path][i]
        x = p[0]
        y = p[1] - (r.path==="brook"?12:r.path==="sand"?18:0)
        name = r.path==="brook" ? "跳到石头" : r.path==="sand" ? (r.shell===i?"冒泡的沙堆":"沙堆") : "萤火虫"
        kind = "target"
      }
      btn.className = kind
      btn.textContent = kind==="sign" ? (i+1)+"　"+name : String(i+1)
      btn.setAttribute("aria-label", (i+1)+" · "+name)
      btn.style.left=x+"px"
      btn.style.top=y+"px"
      btn.hidden=false
    }
  }
  function render(c,s,night,reduced,blocked) {
    const r = s.trip
    $("travel").disabled = blocked
    if (walking !== !!r) {
      walking = !!r
      controls = ""
      shell.classList.toggle("traveling",walking)
      $("trailNav").hidden = !walking
      $("travelTitle").hidden = !walking
      canvas.hidden = !walking
      if (!walking) {
        painting = ""
        canvas.width = canvas.height = 1
      }
      $("trailTargets").hidden = !walking
    }
    if (!r) return false
    const ratio = c.canvas.width / 960
    const key = [r.route,r.path,night,ratio].join("/")
    if (painting!==key) {
      painting = key
      if (canvas.width!==c.canvas.width) {
        canvas.width = c.canvas.width
        canvas.height = 1280 * ratio
      }
      const ctx = canvas.getContext("2d")
      ctx.setTransform(ratio,0,0,ratio,0,416*ratio)
      BeanPanorama.paint(ctx,r.route,r.path,night)
    }
    buttons(r)
    const msg = hint(r)
    if ($("hint").textContent!==msg) $("hint").textContent = msg
    $("goHome").disabled = blocked
    $("trailTargets").inert = blocked
    BeanTreasures.paint(c,s,reduced)
    return true
  }
  function shelf(c,s,inside,blocked) {
    const id=s.diary.travel.shown
    const visible=inside && id && !blocked && !s.editing && !s.round && s.phase!=="hide"
    $("shelf").hidden=!visible
    if(visible) BeanTreasures.shelf(c,id)
  }
  return { render, shortcut, shelf }
}
