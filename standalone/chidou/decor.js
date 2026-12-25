// Furniture input is separate from pet and ball gestures. All changes go through BeanPlay.
function initDecor({ $, current, playing, point, refresh, cancelGesture }) {
  const { places, furniture, outfits } = BeanPlay
  const names = { window: "窗台", bed: "睡垫", chest: "玩具箱" }
  const labels = { window: "跳上窗台", bed: "去睡垫上打盹", chest: "翻翻玩具箱" }
  const spots = Array.from($("places").children)
  const pieces = $("interior").getContext("2d")
  const ghost = $("ghost")
  const controls = Array.from($("layout").children).filter(el => el.dataset.item)
  const clothes = Array.from($("outfits").children).filter(el => el.dataset.outfit)
  pieces.scale(2, 2)
  let panel = "", selected = "", drag, cached = "", painted = ""

  function endDrag() {
    if (!drag) return
    const old = drag
    drag = null
    if (old.button.hasPointerCapture(old.id)) old.button.releasePointerCapture(old.id)
    ghost.hidden = true
    for (const spot of spots) spot.dataset.hover = "false"
  }
  function close() {
    endDrag()
    panel = selected = ""
    if (current()) current().state.editing = false
  }
  function toggle(key) {
    if (!playing() || current().state.compact || (key === "layout" && !current().inside())) return
    const same = panel === key
    cancelGesture()
    close()
    if (!same) {
      panel = key
      const g = current()
      if (g.state.round || g.state.phase === "hide") g.cancel()
      g.state.editing = true
    }
    refresh()
  }
  function choose(index) {
    if (!playing() || index < 0 || index >= spots.length) return
    const g = current()
    const item = g.state.diary.slots[index]
    if (panel === "layout") {
      if (selected) {
        g.moveItem(selected, index)
        selected = ""
      } else selected = item || ""
    } else if (item && g.inside() && g.state.phase !== "hide") {
      cancelGesture()
      g.approach(item, true)
    }
    refresh()
  }
  spots.forEach((button, i) => {
    button.style.left = places[i]+"px"
    button.onclick = e => {
      if (panel !== "layout" || e.detail === 0) choose(i)
    }
    button.addEventListener("pointerdown", e => {
      if (e.button !== 0 || panel !== "layout" || drag || !playing()) return
      const p = point(e)
      drag = { id:e.pointerId, button, x:p.x, y:p.y, item:current().state.diary.slots[i], moved:false }
      button.setPointerCapture(e.pointerId)
      e.preventDefault()
    })
    button.addEventListener("pointermove", e => {
      if (!drag || e.pointerId !== drag.id || !drag.item) return
      const p = point(e)
      if (!drag.moved) {
        if (Math.hypot(p.x-drag.x, p.y-drag.y)<8) return
        drag.moved = true
        const ctx = ghost.getContext("2d")
        ctx.clearRect(0,0,408,620)
        ctx.drawImage($("interior"), (places[i]-102)*2, 12,408,620, 0,0,408,620)
        ghost.hidden = false
      }
      ghost.style.left = (places[i]+p.x-drag.x)+"px"
      ghost.style.top = (161+p.y-drag.y)+"px"
      spots.forEach((spot,j) => { spot.dataset.hover = String(target(p) === j) })
    })
    button.addEventListener("pointerup", e => {
      if (!drag || e.pointerId !== drag.id) return
      const { moved, item } = drag
      endDrag()
      if (!playing()) return
      if (!moved) return choose(i)
      const slot = target(point(e))
      if (slot >= 0) current().moveItem(item, slot)
      selected = ""
      refresh()
    })
    button.addEventListener("pointercancel", endDrag)
    button.addEventListener("lostpointercapture", endDrag)
  })
  function target(p) {
    if (p.y < 0 || p.y > 365) return -1
    return places.findIndex(x => Math.abs(x-p.x) <= 106)
  }
  function wear(outfit) {
    if (!playing()) return
    current().dress(outfit)
    refresh()
  }
  for (const control of clothes) control.onclick = () => wear(control.dataset.outfit)
  for (const control of controls) control.onclick = () => {
    if (!playing()) return
    selected = selected === control.dataset.item ? "" : control.dataset.item
    refresh()
  }
  $("stow").onclick = () => {
    if (!playing() || !selected) return
    current().moveItem(selected,-1)
    selected = ""
    refresh()
  }
  $("restore").onclick = () => {
    if (!playing()) return
    current().defaultLayout()
    selected = ""
    refresh()
  }
  $("arrange").onclick = $("placed").onclick = () => toggle("layout")
  $("wardrobe").onclick = $("dressed").onclick = () => toggle("outfits")
  $("scene").onclick = () => {
    if (!playing()) return
    cancelGesture()
    close()
    current().switchRoom()
    refresh()
  }
  function shortcut(k) {
    if (!playing() || current().state.compact) return false
    if (k === "x") $("scene").click()
    else if (k === "v") toggle("outfits")
    else if (k === "d") toggle("layout")
    else if (!panel && current().inside() && current().state.phase !== "hide" && ["1","2","3"].includes(k))
      choose(+k-1)
    else if (!panel) return false
    else if (k === "escape") toggle(panel)
    else if (panel === "layout" && ["1","2","3"].includes(k)) choose(+k-1)
    else if (panel === "outfits" && ["1","2","3","4"].includes(k)) wear(outfits[+k-1])
    else if (k === "h") { close(); refresh(); return false }
    else return false
    return true
  }
  function render(night, blocked) {
    const g = current()
    const { diary, phase, compact } = g.state
    const inside = g.inside()
    const arranging = panel === "layout"
    const key = [inside,night,diary.slots.join("|")].join("/")
    if (painted !== key) {
      painted = key
      pieces.clearRect(0,0,960,448)
      if (inside) BeanRoom.pieces(pieces, diary.slots, night)
    }
    const signature = [key, diary.outfit, compact, blocked, panel, selected, !!g.state.round, phase === "hide"].join("/")
    if (signature === cached) return
    cached = signature
    $("homeTitle").textContent = inside ? "赤豆的新家" : "赤豆的小院"
    $("nextScene").textContent = inside ? "去小院" : "回家"
    $("places").hidden = !inside || blocked || !!g.state.round || phase === "hide"
    $("field").classList.toggle("arranging", arranging)
    $("mainNav").hidden = !!panel
    $("layout").hidden = !arranging
    $("outfits").hidden = panel !== "outfits"
    $("arrange").hidden = !inside
    for (const id of ["scene","arrange","wardrobe"]) $(id).disabled = blocked
    for (const control of controls) {
      const item = control.dataset.item
      control.setAttribute("aria-pressed", item === selected)
      control.dataset.away = String(!diary.slots.includes(item))
    }
    for (const control of clothes) control.setAttribute("aria-pressed", control.dataset.outfit === diary.outfit)
    $("stow").disabled = !selected || !diary.slots.includes(selected)
    spots.forEach((spot,i) => {
      const item = diary.slots[i]
      const title = arranging ? (i+1)+" · "+(names[item] || "空位") : labels[item] || ""
      spot.hidden = !item && !arranging
      spot.style.top = (arranging ? 170 : item==="window" ? 119 : 252)+"px"
      spot.style.height = (arranging ? 300 : item==="window" ? 193 : 112)+"px"
      spot.title = title
      spot.setAttribute("aria-label",title)
      spot.setAttribute("aria-pressed",arranging && item === selected)
    })
  }
  function hint() {
    if (panel === "layout") return selected ? "点 1、2、3 号位放下"+names[selected]+"，已有家具会让位。" :
      "拖动摆放，或先选家具再点位置。点「收起」可暂时收好。"
    if (panel === "outfits") return "点一下试穿，也可以按 1 到 4 换装。"
    return ""
  }
  return { close, endDrag, render, shortcut, hint }
}
