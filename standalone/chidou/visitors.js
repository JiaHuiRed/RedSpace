// Invitations pause the current round. Cancelling the dialog leaves it intact.
function initVisitors({ $, current, playing, sync, act, closePanel, cancelGesture }) {
  const guests = $("guests")
  const { hobbies, names } = BeanSisters
  const targets = Array.from($("targets").children)
  const cards = $("cards")
  const album = $("album")
  const chapters = $("chapters")
  let entries = [], index = 0, previous
  function open() {
    if (!playing() || current().state.compact) return
    cancelGesture()
    closePanel()
    const game = current()
    const record = game.state.diary
    cards.replaceChildren()
    for (const id of BeanPlay.guests) {
      const card = document.createElement("button")
      card.dataset.id = id
      card.setAttribute("aria-pressed", record.guest === id)
      const icon = document.createElement("canvas")
      icon.width = icon.height = 300
      const c = icon.getContext("2d")
      if (id === "chi") {
        if ($("portrait").naturalWidth) c.drawImage($("portrait"),-6,-5,320,320)
      } else {
        c.translate(150,285)
        BeanSisters.guest(c,id,0,1)
      }
      const title = document.createElement("b")
      title.textContent = names[id]
      const action = document.createElement("span")
      action.textContent = hobbies[id]
      const note = document.createElement("small")
      const count = record.friends[id]
      note.textContent = id === "chi" ? "一直都在家" : !count ? "初次见面" :
        (id === "apricot" ? "金飞机" : "爱心泡泡") + " · " + count + " 回"
      card.append(icon,title,action,note)
      card.onclick = () => {
        guests.close()
        sync()
        if (current() === game) act(() => game.inviteGuest(id))
      }
      cards.append(card)
    }
    guests.showModal()
    sync()
  }
  guests.addEventListener("close",sync)
  $("sisters").onclick = open
  targets.forEach((button,i) => { button.onclick = () => act(() => current().challenge(i)) })
  let visibleRound, remaining
  function render(s) {
    const r = s.phase === "choose" ? s.round : null
    if (visibleRound === r && remaining === r?.popped.length) return
    visibleRound = r
    remaining = r?.popped.length
    $("targets").hidden = !r
    if (!r) return
    $("targets").className = r.plane ? "rings" : "bubbles"
    for (const p of r.targets) {
      const item = targets[p.i]
      item.hidden = r.popped.includes(p.i)
      item.style.left = p.x + "px"
      item.style.top = p.y + "px"
      item.setAttribute("aria-label", (r.plane ? "飞到圆圈 " : "扑泡泡 ") + (p.i+1))
    }
  }
  function show(i) {
    const beats = entries[chapters.selectedIndex]?.beats ?? []
    if (!beats.length) return
    index = (i + beats.length) % beats.length
    const beat = beats[index]
    const tile = BeanArchive.poses.indexOf(beat.pose)
    const c = $("pose").getContext("2d")
    c.clearRect(0,0,192,192)
    if (tile >= 0 && $("duo").naturalWidth)
      c.drawImage($("duo"),tile%3*192,Math.floor(tile/3)*192,192,192,0,0,192,192)
    $("line").textContent = (beat.who ? beat.who + "　" : "") + (beat.line || "……")
    $("page").textContent = (index+1) + " / " + beats.length
    $("turn").hidden = beats.length < 2
  }
  $("duo").addEventListener("load", () => show(index))
  $("prev").onclick = () => show(index-1)
  $("next").onclick = () => show(index+1)
  chapters.onchange = () => show(0)
  function details(view) {
    const { friends } = current().state.diary
    const ready = view.status === "ready"
    $("friendLog").textContent = ready ? [
      friends.apricot ? "杏子教我看落点，纸飞机接回来 " + friends.apricot + " 次。" : "杏子说要教我接纸飞机。",
      friends.aqua ? "跟小澈学会了用鼻尖顶泡泡，玩了 " + friends.aqua + " 回。" : "小澈带了一瓶泡泡水。",
    ].join(" ") : ""
    if (previous === view) return
    const same = ready && previous?.source === view.source && previous?.adopted === view.adopted
    if (!same && guests.open) guests.close()
    const title = same ? chapters.selectedOptions[0]?.text : ""
    previous = view
    entries = ready ? BeanArchive.pages(view) : []
    chapters.replaceChildren(...entries.map(entry => new Option(entry.title)))
    album.hidden = !entries.length
    if (!same) album.open = false
    $("pose").getContext("2d").clearRect(0,0,192,192)
    $("line").textContent = ""
    const matching = entries.findIndex(entry => entry.title === title)
    chapters.selectedIndex = Math.max(0,matching)
    show(matching >= 0 ? index : 0)
  }
  return { open, render, details }
}
