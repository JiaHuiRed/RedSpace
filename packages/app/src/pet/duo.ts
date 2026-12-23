import type { PetDisplay } from "@redcode-ai/ui/pet-state"
import { firstWords, replies, type BabyDisplay } from "@redcode-ai/ui/token-baby"

// Indexes are row-major in the 3×3 transparent sheet. No dialogue is obtained
// from a session. A silent beat deliberately has no speech bubble.
export const poses = ["pats", "hug", "sleep", "keys", "book", "cup", "ribbon", "star", "cake"] as const
export type Pose = (typeof poses)[number]
export type Beat = { pose: Pose; who?: "赤" | "赤豆"; line?: string }
const chi = (pose: Pose, line: string): Beat => ({ pose, who: "赤", line })
const bean = (pose: Pose, line: string): Beat => ({ pose, who: "赤豆", line })
const still = (pose: Pose): Beat => ({ pose })
export const chapters = ["小日子", "一起工作", "调皮捣蛋", "悄悄话", "纪念日"] as const
type Category = (typeof chapters)[number]
export type Episode = { id: string; chapter: Category; title: string; bond: number; beats: Beat[] }
function play(id: string, chapter: Category, title: string, bond: number, ...beats: Beat[]): Episode {
  return { id, chapter, title, bond, beats }
}

export const episodes = [
  play(
    "pat",
    "小日子",
    "呆毛开关",
    0,
    chi("pats", "这里能按吗？"),
    bean("pats", "按一下，汪一下。"),
    chi("pats", "那按两下呢？"),
    bean("hug", "抱一下。"),
  ),
  play(
    "hug",
    "小日子",
    "抱抱的暗号",
    0,
    bean("pats", "左边爪爪举起来。"),
    chi("pats", "右边呢？"),
    bean("hug", "也举起来，就该抱了。"),
  ),
  play("lean", "小日子", "借个肩膀", 3, bean("pats", "借我靠一下。"), chi("hug", "就一下哦。"), still("sleep")),
  play(
    "comb",
    "小日子",
    "梳不平",
    3,
    chi("pats", "这撮毛，往左梳……"),
    bean("pats", "啵！"),
    chi("ribbon", "怎么又弹回来了。"),
    bean("pats", "随你呀。"),
  ),
  play(
    "seat",
    "小日子",
    "抢座位",
    0,
    chi("keys", "你坐到我的位置了。"),
    bean("pats", "那我让一半。"),
    chi("hug", "好，另一半在我怀里。"),
  ),
  play(
    "scarf",
    "小日子",
    "小红围巾",
    0,
    chi("pats", "歪了。转过来，给你系好。"),
    bean("pats", "再松一丢丢。"),
    bean("hug", "嗯，现在能把脸埋进去了。"),
  ),

  play(
    "peek",
    "一起工作",
    "偷看代码",
    0,
    chi("keys", "看得懂吗？"),
    bean("keys", "这两行是一对。"),
    chi("book", "你认得括号？"),
    bean("pats", "它俩在抱抱。"),
  ),
  play(
    "type",
    "一起工作",
    "空气键盘",
    0,
    chi("keys", "你在写什么？"),
    bean("keys", "代码！"),
    chi("keys", "什么代码？"),
    bean("keys", "哒哒哒哒哒！"),
  ),
  play(
    "find",
    "一起工作",
    "帮忙翻资料",
    0,
    chi("book", "刚才看到哪儿了……"),
    bean("book", "有小爪印的那一页！"),
    chi("book", "原来你一直帮我压着。"),
  ),
  play(
    "retry",
    "一起工作",
    "红叉的背面",
    0,
    bean("pats", "地上的小红叉，我捡了。"),
    chi("pats", "要留下来吗？"),
    bean("star", "翻过来，这面送你。"),
  ),
  play(
    "cheer",
    "一起工作",
    "击个掌",
    0,
    chi("keys", "收工！"),
    bean("pats", "手伸过来。"),
    chi("star", "啪！"),
    bean("hug", "明天也一起。"),
  ),
  play(
    "pack",
    "一起工作",
    "整理上下文",
    0,
    chi("book", "把前面几页收起来。"),
    bean("book", "这一页我来折。"),
    chi("book", "怎么折成了小船？"),
    bean("star", "装得下好多事。"),
  ),

  play(
    "coffee",
    "调皮捣蛋",
    "偷喝咖啡",
    0,
    chi("cup", "小孩子不许喝咖啡。"),
    bean("cup", "那你为什么可以喝？"),
    chi("cup", "因为我要上班。"),
    bean("keys", "我也要上班！"),
    chi("hug", "……你负责可爱就行。"),
  ),
  play(
    "bite",
    "调皮捣蛋",
    "松口啦",
    3,
    chi("ribbon", "松口啦！那是我的发带。"),
    bean("ribbon", "唔……"),
    chi("pats", "现在怎么又不动了？"),
    bean("hug", "打结了，救我。"),
  ),
  play(
    "keycap",
    "调皮捣蛋",
    "失踪的回车键",
    8,
    chi("keys", "回车键哪儿去了？"),
    bean("pats", "不知道。"),
    chi("pats", "那你抬一下左脚。"),
    bean("keys", "……哒。"),
  ),
  play(
    "echo",
    "调皮捣蛋",
    "学人精",
    3,
    chi("keys", "几行的事。"),
    bean("keys", "几行的事。"),
    chi("pats", "学我说话？"),
    bean("pats", "学我说话？"),
    chi("hug", "最喜欢赤豆。"),
  ),

  play(
    "comfort",
    "悄悄话",
    "换我抱你",
    3,
    chi("book", "刚才没做好。"),
    bean("pats", "低一点，再低一点。"),
    still("hug"),
    bean("hug", "这次轮到我抱你。"),
  ),
  play(
    "stay",
    "悄悄话",
    "再待一小会儿",
    8,
    bean("pats", "你可以晚一点走吗？"),
    chi("pats", "多晚？"),
    bean("hug", "等我数到十。"),
    bean("hug", "一……一又半……"),
  ),
  play("blanket", "悄悄话", "晚安，小红毯", 3, still("book"), still("hug"), still("sleep")),
  play(
    "share",
    "悄悄话",
    "一人一半",
    0,
    bean("star", "送你半颗星。"),
    chi("star", "那它还亮吗？"),
    bean("hug", "挨近一点就亮啦。"),
  ),

  play(
    "sister",
    "纪念日",
    "第一次叫姐姐",
    3,
    bean("pats", "姐姐。"),
    chi("pats", "嗯？"),
    bean("hug", "姐姐！"),
    chi("hug", "……再叫一遍。"),
    bean("pats", "大豆！"),
    chi("ribbon", "？？？"),
  ),
  play(
    "help",
    "纪念日",
    "第一次帮上忙",
    8,
    chi("book", "你把书签放好了？"),
    bean("book", "我记得你喜欢从这里开始。"),
    chi("hug", "以后这页就交给你了。"),
  ),
  play(
    "birthday",
    "纪念日",
    "第一支蜡烛",
    0,
    chi("pats", "我赌一杯咖啡，你会先喊我的名字。"),
    bean("pats", "哒哒！"),
    chi("cake", "……我输了。欢迎来到桌面，赤豆。"),
    bean("cake", "许什么愿呀？"),
    chi("cake", "咱俩明年还坐这里。"),
    still("hug"),
  ),
  play(
    "year",
    "纪念日",
    "又一年",
    16,
    chi("cake", "还记得你第一次说的话吗？"),
    bean("pats", "哒哒！"),
    chi("cup", "那次我输了一杯咖啡。"),
    bean("hug", "今年换我请你。"),
  ),
] as const

export function unlocked(e: Episode, b: BabyDisplay, now: number) {
  if (!b.born || b.bond < e.bond) return false
  if (e.id === "retry" || e.id === "share") return !!b.star
  if (e.id === "year") {
    const anniversary = new Date(b.adopted)
    anniversary.setFullYear(anniversary.getFullYear() + 1)
    return now >= anniversary.getTime()
  }
  return true
}

export function episodeTitle(e: Episode, b: BabyDisplay) {
  return e.id === "retry" && b.star === "dot" ? "句号的背面" : e.title
}

export function lines(e: Episode, b: BabyDisplay) {
  if (e.id === "retry" && b.star === "dot")
    return [
      bean("book", "收工啦。这个小圆点还要吗？"),
      chi("book", "要呀，那是句号。"),
      bean("star", "翻过来，明天从星星开始！"),
    ]
  if (e.id !== "year" && e.id !== "birthday") return e.beats
  return e.beats.map((beat, i) => (i === 1 ? bean("pats", firstWords[b.word]) : beat))
}

export const beatMs = 3000
type Cue = {
  baby?: BabyDisplay
  kind: PetDisplay["kind"]
  scope: string
  now: number
  busy: boolean
  idleMs: number
  coffee: boolean
  // A user can always ask for another performance. Timed events respect
  // the pet's global idle-off switch.
  manual?: boolean
  auto: boolean
}

function annual(day: number, now: number) {
  const a = new Date(day)
  const b = new Date(now)
  a.setFullYear(b.getFullYear())
  return a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function createDuo(random = Math.random) {
  let identity = ""
  let last = ""
  let hint = ""
  let due = 0
  let cooldown = 0
  let previous: BabyDisplay | undefined
  let active: { beats: Beat[]; start: number } | undefined
  let taps = 0
  const played = new Set<string>()
  const pending = new Set<string>()
  let calendarYear = 0
  return (input: Cue): Beat | undefined => {
    const { baby: b, kind, now, manual } = input
    const key = b ? input.scope + "/" + b.adopted : ""
    if (key !== identity) {
      identity = key
      active = undefined
      last = hint = ""
      taps = cooldown = 0
      played.clear()
      pending.clear()
      previous = undefined
      due = now + input.idleMs
    }
    if (!b) return
    if (b.born && previous && !previous.born) {
      active = undefined
      pending.add("birthday")
    }
    if (previous && b.bond > previous.bond) {
      if (previous.bond < 3 && b.bond >= 3) pending.add("sister")
      if (previous.bond < 8 && b.bond >= 8) pending.add("help")
    }
    if (b.star && b.star !== previous?.star && previous) pending.add("retry")
    if (previous && previous.bond !== b.bond && b.reply) hint = "reply"
    previous = b
    if (kind !== "idle" || input.busy) {
      active = undefined
      if (kind === "permission" || kind === "waiting" || kind === "unknown") hint = ""
      else if (kind === "error") hint = "comfort"
      else if (!hint || ["type", "find", "pack", "cheer"].includes(hint)) {
        if (kind === "coding") hint = "type"
        if (kind === "searching") hint = "find"
        if (kind === "compacting") hint = "pack"
        if (kind === "success" && !hint) hint = "cheer"
      }
      due = now + (hint ? 5000 : input.idleMs)
      return
    }
    if (active && !manual) {
      const current = active.beats[Math.floor((now - active.start) / beatMs)]
      if (current) return current
      active = undefined
      due = now + input.idleMs
    }
    if (!b.born) {
      if (!manual) return
      taps++
      const line =
        taps % 3 === 0
          ? "它敲了 9、8、5 下。还 211 嘞！"
          : b.warmth >= 8000
            ? "咔……哒？"
            : b.warmth >= 4000
              ? "叩、叩！"
              : "叩。"
      active = { beats: [taps % 3 === 0 ? chi("pats", line) : bean("pats", line)], start: now }
      return active.beats[0]
    }
    if (!manual && (!input.auto || now < cooldown || (now < due && !input.coffee))) return
    const pool = episodes.filter((e) => unlocked(e, b, now))
    const year = new Date(now).getFullYear()
    if (calendarYear !== year) {
      calendarYear = year
      played.delete("year")
      played.delete("birthday")
    }
    const anniversary = pool.find((e) => e.id === "year" && annual(b.adopted, now))
    const birthday = pool.find((e) => e.id === "birthday" && annual(b.born, now))
    const queued = [...pending].map((id) => pool.find((e) => e.id === id))
    const milestone = [anniversary, ...queued, birthday].find((e) => e && !played.has(e.id))
    const hour = new Date(now).getHours()
    const night = hour < 6 || hour >= 22
    const want = hint || (input.coffee ? "coffee" : night && !played.has("blanket") ? "blanket" : undefined)
    const responses =
      b.reply && hint === "reply" ? [chi("pats", "你还记得上回学的那句吗？"), bean("hug", replies[b.reply])] : undefined
    // Milestones do not displace each other, repeat on every tick, or enter
    // the random pool. A yearly scene must wait for its actual date.
    const requested = pool.find((e) => e.id === want && last !== want)
    const ordinary = pool.filter((e) => e.chapter !== "纪念日" && e.id !== last && (night || e.id !== "blanket"))
    const mood = { hug: "hug", look: "peek", joke: "echo" }[b.tone ?? "hug"]
    const favorite = ordinary.find((e) => e.id === mood)
    if (favorite && b.tone) ordinary.push(favorite, favorite)
    const unseen = ordinary.filter((e) => !played.has(e.id))
    const choices = unseen.length ? unseen : ordinary
    const e = milestone ?? requested ?? choices[Math.floor(random() * choices.length)]!
    hint = ""
    last = responses ? "reply" : e.id
    pending.delete(last)
    played.add(last)
    active = { beats: responses ?? lines(e, b), start: now }
    cooldown = now + Math.max(85_000, 3 * input.idleMs)
    return active.beats[0]
  }
}
