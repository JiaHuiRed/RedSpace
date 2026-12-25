// 功能版本随赤豆玩法发布，独立于本机存档的 schema 版本和宿主版本。
export const TOKEN_BABY_VERSION = "0.4"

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
export const keepsakes = ["bell", "picnic", "pinwheel", "lights", "swing", "steps"] as const
export type Keepsake = (typeof keepsakes)[number]
export const mailSubjects = ["hello", "bookmark", "bottle", "star", "draft", "secret", ...keepsakes] as const
export type MailSubject = (typeof mailSubjects)[number]
export type BabyReport = {
  output: number
  tools: number
  context?: number
  limit?: number
  tps?: number
  hit?: number
  total?: number
}
export type WorkStamp = BabyReport & { activity: Activity; recovered: boolean }
export type BabyLetter = { subject: MailSubject; tone: Lesson; bond: number; stamp?: WorkStamp }
export const wishes = ["lamp", "quilt", "sea"] as const
export type Wish = (typeof wishes)[number]
export type Postcard = { wish: Wish; via?: Activity }
export type BabyCommand = "adopt" | "pause" | "resume" | "release" | Lesson | "open" | Keepsake | Wish | "morning" | "detach" | "attach"
export type BabyAction = { command: BabyCommand; revision: number }
export type BabyTurn = {
  output: number
  activity: Activity
  failed: boolean
  recovered: boolean
  report?: BabyReport
}

export type Baby = {
  version: 2
  revision: number
  adopted: number
  since: number
  paused: boolean
  // Display routing only. A missing field keeps pre-0.7 installations unchanged.
  detached?: boolean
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
  // Additive v2 fields: an older host can still read the pet and preserve the mailbox.
  last?: WorkStamp
  post?: { album: BabyLetter[]; inbox?: BabyLetter; sent: number; placed: Keepsake[] }
  night?: { waiting?: Postcard; album: Postcard[] }
}

export type BabyBridge = {
  read(): Promise<Baby | null>
  change(action: BabyAction): Promise<Baby | null>
  onChange(refresh: () => void): () => void
}

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
}

export function isKeepsake(value: string): value is Keepsake {
  return keepsakes.some((name) => name === value)
}

function isWish(value: string): value is Wish {
  return wishes.some((name) => name === value)
}

function validNight(night: NonNullable<Baby["night"]>) {
  const card = (c: Postcard) => !!c && isWish(c.wish) &&
    (c.via === undefined || (typeof c.via === "string" && Object.hasOwn(firstWords, c.via)))
  return (
    !!night && (night.waiting === undefined || card(night.waiting)) &&
    Array.isArray(night.album) && night.album.length <= wishes.length * (1 + Object.keys(firstWords).length) &&
    night.album.every(card) &&
    new Set(night.album.map((c) => c.wish + ":" + c.via)).size === night.album.length
  )
}

function validStamp(stamp: WorkStamp) {
  return (
    !!stamp &&
    typeof stamp.activity === "string" &&
    Object.hasOwn(firstWords, stamp.activity) &&
    typeof stamp.recovered === "boolean" &&
    count(stamp.output) &&
    count(stamp.tools) &&
    (stamp.context === undefined || count(stamp.context)) &&
    (stamp.limit === undefined || (count(stamp.limit) && stamp.limit > 0)) &&
    (stamp.total === undefined || count(stamp.total)) &&
    (stamp.tps === undefined || (Number.isFinite(stamp.tps) && stamp.tps >= 0)) &&
    (stamp.hit === undefined || (Number.isFinite(stamp.hit) && stamp.hit >= 0 && stamp.hit <= 100))
  )
}

function validPost(post: NonNullable<Baby["post"]>, bond: number) {
  const letter = (l: BabyLetter) =>
    !!l &&
    mailSubjects.includes(l.subject) &&
    typeof l.tone === "string" &&
    Object.hasOwn(lessons, l.tone) &&
    count(l.bond) && l.bond >= 8 && l.bond <= post.sent &&
    (l.stamp === undefined || validStamp(l.stamp))
  return (
    !!post && count(post.sent) && post.sent <= bond &&
    Array.isArray(post.album) && post.album.length <= mailSubjects.length * Object.keys(lessons).length &&
    post.album.every(letter) &&
    new Set(post.album.map((l) => l.subject + ":" + l.tone)).size === post.album.length &&
    (post.inbox === undefined || letter(post.inbox)) &&
    Array.isArray(post.placed) && post.placed.length <= keepsakes.length &&
    new Set(post.placed).size === post.placed.length &&
    post.placed.every((id) => isKeepsake(id) && post.album.some((l) => l.subject === id))
  )
}

export function isBabyAction(action: unknown): action is BabyAction {
  if (!action || typeof action !== "object") return false
  const { command, revision } = action as BabyAction
  return (
    count(revision) &&
    typeof command === "string" &&
    (["adopt", "pause", "resume", "release", "open", "morning", "detach", "attach"].includes(command) ||
      isWish(command) || isKeepsake(command) || Object.hasOwn(lessons, command))
  )
}

export function isBaby(value: unknown): value is Baby {
  if (!value || typeof value !== "object") return false
  const b = value as Baby
  return (
    b.version === 2 &&
    typeof b.paused === "boolean" &&
    (b.detached === undefined || typeof b.detached === "boolean") &&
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
    b.recent.every((v) => typeof v === "string" && Object.hasOwn(lessons, v)) &&
    (b.last === undefined || validStamp(b.last)) &&
    (b.post === undefined || validPost(b.post, b.bond)) &&
    (b.night === undefined || (!!b.born && validNight(b.night)))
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
  // Switching displays must not change the settlement cutoff, even mid-turn.
  if (command === "detach" || command === "attach") {
    const detached = command === "detach"
    if (!!current.detached === detached) return current
    return { ...b, detached }
  }
  if (command === "pause" || command === "resume") {
    if (current.paused === (command === "pause")) throw new Error("重复操作")
    return { ...b, paused: command === "pause", since: now }
  }
  if (b.paused) throw new Error("养成已暂停")
  if (isWish(command)) {
    if (!b.born) throw new Error("等赤豆破壳再说晚安吧")
    if (b.night?.waiting) throw new Error("还有一张回信没拆")
    return { ...b, night: { waiting: { wish: command }, album: b.night?.album ?? [] } }
  }
  if (command === "morning") {
    if (!b.night?.waiting) throw new Error("没有待拆的晚安回信")
    const { waiting: card, album } = b.night
    const rest = album.filter((c) => c.wish !== card.wish || c.via !== card.via)
    return { ...b, night: { album: [card, ...rest] } }
  }
  if (command === "open") {
    if (!b.post?.inbox) throw new Error("信箱里没有新信")
    const { album, inbox } = b.post
    const saved = album.some((l) => l.subject === inbox.subject && l.tone === inbox.tone)
    return { ...b, post: { ...b.post, inbox: undefined, album: saved ? album : [...album, inbox] } }
  }
  if (isKeepsake(command)) {
    if (!b.post?.album.some((l) => l.subject === command)) throw new Error("先拆开这件纪念物的来信吧")
    const { placed } = b.post
    const next = placed.includes(command) ? placed.filter((id) => id !== command) : [...placed, command]
    return { ...b, post: { ...b.post, placed: next } }
  }
  if (!b.star || b.bond === b.taughtAt) throw new Error("等下次收工再教她吧")
  return { ...b, taughtAt: b.bond, firstLesson: b.firstLesson ?? command, recent: [...b.recent, command].slice(-5) }
}

// Each subject gets a first delivery before any reruns. The job changes the
// order, never the price of admission: a chat-only pet can see every story.
function deliver(b: Baby) {
  if (b.bond < 8 || b.post?.inbox) return
  const post = b.post ?? { album: [], placed: [], sent: 0 }
  if (b.bond - post.sent < (post.album.length < 2 ? 8 : 10)) return
  const seen = new Set(post.album.map((l) => l.subject))
  const preferred: MailSubject[] = ["hello", "bell"]
  const s = b.last
  if (b.bond >= 60) preferred.push("secret")
  if (s?.recovered) preferred.push("star")
  if (s?.context && s.limit && s.context >= s.limit * 0.8) preferred.push("draft")
  if (s?.activity === "searching") preferred.push("bookmark")
  if (s?.activity === "chat") preferred.push("bottle")
  if (s?.activity === "coding") preferred.push("steps")
  if (s?.hit !== undefined && s.hit > 0) preferred.push("lights")
  if (s?.tps !== undefined) preferred.push("pinwheel")
  if (s?.tools) preferred.push("picnic")
  if (s?.total) preferred.push("swing")
  const available = [...preferred, ...mailSubjects].filter((id) =>
    !seen.has(id) && (id !== "secret" || b.bond >= 60) && (!isKeepsake(id) || id === "bell" || b.bond >= 30),
  )
  const tone = favorite(b) ?? "hug"
  const subject = available[0] ?? mailSubjects[Math.floor(b.bond / 10) % mailSubjects.length]
  // A reprint in the same voice reopens the original stamp, never overwrites it.
  const original = post.album.find((l) => l.subject === subject && l.tone === tone)
  const inbox = original ?? { subject, tone, bond: b.bond, stamp: s }
  b.post = { ...post, inbox, sent: b.bond }
}

export function settleBaby(current: Baby, turn: BabyTurn, now: number): Baby {
  if (current.paused || !count(turn.output) || !turn.output) return current
  const b = { ...current, revision: current.revision + 1 }
  const stamp = turn.report && { ...turn.report, activity: turn.activity, recovered: turn.recovered }
  b.last = stamp && validStamp(stamp) ? stamp : undefined
  if (!b.born) {
    const key = turn.activity
    const votes = { ...b.votes, [key]: b.votes[key] + 1 }
    const warmth = Math.min(HATCH, b.warmth + Math.min(TURN_CAP, turn.output))
    return { ...b, warmth, votes, word: votes[key] >= votes[b.word] ? key : b.word, born: warmth === HATCH ? now : 0 }
  }
  b.bond++
  b.streak = turn.failed ? 0 : Math.min(3, b.streak + 1)
  b.star ??= turn.recovered ? "cross" : b.streak === 3 ? "dot" : null
  // 首次顺利收工定格回信。直接回家也能拆信，无需为此开启会话。
  if (b.night?.waiting && !b.night.waiting.via && (!turn.failed || turn.recovered)) {
    b.night = { ...b.night, waiting: { ...b.night.waiting, via: turn.activity } }
  }
  deliver(b)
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
export type BabyDisplay = Pick<Baby, "warmth" | "word" | "bond" | "star" | "born" | "adopted" | "last"> & {
  tone?: Lesson
  reply?: Lesson
  night?: "sleeping" | "postcard"
}

export function hasUnreadMail(b: Baby | null) {
  return !!(b?.post?.inbox || b?.night?.waiting)
}

export function nightState(b: Baby) {
  if (b.night?.waiting) return b.night.waiting.via ? "postcard" : "sleeping"
}

export function babyDisplay(b?: Baby | null): BabyDisplay | undefined {
  if (!b || b.paused || b.detached) return
  return {
    warmth: b.warmth,
    word: b.word,
    bond: b.bond,
    star: b.star,
    born: b.born,
    adopted: b.adopted,
    last: b.last,
    night: nightState(b),
    tone: favorite(b),
    reply: b.taughtAt >= 0 && b.bond === b.taughtAt + 1 ? b.recent.at(-1) : undefined,
  }
}
