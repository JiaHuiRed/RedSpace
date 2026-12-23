// 只有本地回合的结算能改变成长。摸头、看回放、切换桌宠来源都不推进。
export const HATCH = 12_000
export const TURN_CAP = 4_000
export const firstWords = { coding: "哒哒！", searching: "找到啦！", chat: "在呢。" }
export const lessons = { hug: "抱抱她", look: "仔细瞧瞧", joke: "逗她一下" }
export const replies = {
  hug: "手伸过来。上次是你抱我，今天换我抱你。",
  look: "我先看过背面啦。你猜，这次藏了什么？",
  joke: "你说只改一处的时候，我还是一颗蛋呢。",
}
export type Lesson = keyof typeof lessons
export type Activity = keyof typeof firstWords
export type BabyCommand = "adopt" | "pause" | "resume" | "release" | Lesson
export type BabyAction = { command: BabyCommand; revision: number }
export type BabyTurn = {
  output: number
  activity: Activity
  failed: boolean
  recovered: boolean
}

export type Baby = {
  version: 2
  revision: number
  adopted: number
  since: number
  paused: boolean
  warmth: number
  votes: Record<Activity, number>
  word: Activity
  born: number
  bond: number
  streak: number
  star: "cross" | "dot" | null
  taughtAt: number
  firstLesson: Lesson | null
  recent: Lesson[]
}

export type BabyBridge = {
  read(): Promise<Baby | null>
  change(action: BabyAction): Promise<Baby | null>
  onChange(refresh: () => void): () => void
}

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
}

export function isBabyAction(action: unknown): action is BabyAction {
  if (!action || typeof action !== "object") return false
  const { command, revision } = action as BabyAction
  return (
    count(revision) &&
    typeof command === "string" &&
    (["adopt", "pause", "resume", "release"].includes(command) || Object.hasOwn(lessons, command))
  )
}

export function isBaby(value: unknown): value is Baby {
  if (!value || typeof value !== "object") return false
  const b = value as Baby
  return (
    b.version === 2 &&
    typeof b.paused === "boolean" &&
    !!b.votes &&
    [
      b.revision,
      b.adopted,
      b.since,
      b.born,
      b.warmth,
      b.bond,
      b.streak,
      b.votes.coding,
      b.votes.searching,
      b.votes.chat,
    ].every(count) &&
    b.warmth <= HATCH &&
    b.streak <= 3 &&
    Boolean(b.born) === (b.warmth === HATCH) &&
    typeof b.word === "string" &&
    Object.hasOwn(firstWords, b.word) &&
    (b.star === null || b.star === "cross" || b.star === "dot") &&
    (b.taughtAt === -1 || (count(b.taughtAt) && b.taughtAt <= b.bond)) &&
    (b.firstLesson === null || (typeof b.firstLesson === "string" && Object.hasOwn(lessons, b.firstLesson))) &&
    Array.isArray(b.recent) &&
    b.recent.length <= 5 &&
    b.recent.every((v) => typeof v === "string" && Object.hasOwn(lessons, v))
  )
}

export function adoptBaby(now: number): Baby {
  return {
    version: 2,
    revision: now,
    adopted: now,
    since: now,
    paused: false,
    warmth: 0,
    votes: { coding: 0, searching: 0, chat: 0 },
    word: "chat",
    born: 0,
    bond: 0,
    streak: 0,
    star: null,
    taughtAt: -1,
    firstLesson: null,
    recent: [],
  }
}

export function teachBaby(current: Baby | null, action: BabyAction, now: number): Baby | null {
  if (!isBabyAction(action) || (current?.revision ?? 0) !== action.revision)
    throw new Error("赤豆的记录已更新，请刷新后重试")
  const command = action.command
  if (command === "adopt" && !current) return adoptBaby(now)
  if (!current || command === "adopt") throw new Error("请先确认领养状态")
  if (command === "release") return null
  const b = { ...current, revision: current.revision + 1 }
  if (command === "pause" || command === "resume") {
    if (current.paused === (command === "pause")) throw new Error("重复操作")
    return { ...b, paused: command === "pause", since: now }
  }
  if (!b.star || b.paused || b.bond === b.taughtAt) throw new Error("等下次收工再教她吧")
  return { ...b, taughtAt: b.bond, firstLesson: b.firstLesson ?? command, recent: [...b.recent, command].slice(-5) }
}

export function settleBaby(current: Baby, turn: BabyTurn, now: number): Baby {
  if (current.paused || !count(turn.output) || !turn.output) return current
  const b = { ...current, revision: current.revision + 1 }
  if (!b.born) {
    const key = turn.activity
    const votes = { ...b.votes, [key]: b.votes[key] + 1 }
    const warmth = Math.min(HATCH, b.warmth + Math.min(TURN_CAP, turn.output))
    return { ...b, warmth, votes, word: votes[key] >= votes[b.word] ? key : b.word, born: warmth === HATCH ? now : 0 }
  }
  b.bond++
  b.streak = turn.failed ? 0 : Math.min(3, b.streak + 1)
  b.star ??= turn.recovered ? "cross" : b.streak === 3 ? "dot" : null
  return b
}

export function favorite(b: Baby): Lesson | undefined {
  const counts = { hug: 0, look: 0, joke: 0 }
  let best: Lesson | undefined
  for (const key of b.recent) {
    counts[key]++
    if (!best || counts[key] >= counts[best]) best = key
  }
  return best
}

export function babyStage(b: Baby) {
  if (!b.born) return b.warmth >= 8000 ? "裂开" : b.warmth >= 4000 ? "轻响" : "暖蛋"
  return b.bond >= 16 ? "一家人" : b.bond >= 8 ? "好搭档" : b.bond >= 3 ? "跟屁虫" : "初相识"
}

// 宿主只向透明窗传展示所需的字段。短句、素材路径都由渲染端枚举决定。
export type BabyDisplay = Pick<Baby, "warmth" | "word" | "bond" | "star" | "born" | "adopted"> & {
  tone?: Lesson
  reply?: Lesson
}

export function babyDisplay(b?: Baby | null): BabyDisplay | undefined {
  if (!b || b.paused) return
  return {
    warmth: b.warmth,
    word: b.word,
    bond: b.bond,
    star: b.star,
    born: b.born,
    adopted: b.adopted,
    tone: favorite(b),
    reply: b.taughtAt >= 0 && b.bond === b.taughtAt + 1 ? b.recent.at(-1) : undefined,
  }
}
