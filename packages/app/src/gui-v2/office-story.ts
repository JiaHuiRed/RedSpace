export type Page = { body: string; choices: string[] }
export type Chapter = Page & { action: string; note: string }
export type Choice = number | string

export const shortPrompts = [
  "也可以给原声附上一句你自己的留言……",
  "也可以走到江遥身边，自己说一句……",
  "或者，亲手给这班船写一句片尾词……",
]

// A number follows a printed branch. A string is the reader's line, kept in this story only.
export function shortStory(path: readonly Choice[]): Page {
  const [sent, met, end] = path
  if (sent === undefined)
    return {
      body: `八月十四日，晚上十一点。江遥在电台加班，问我能不能录一声开可乐。她做的那期《夏天的声音》，还差最后两秒。

我叫林然，二十六岁了，开易拉罐前还要敲两下。小时候爸说，里面住着人，开门以前得先敲门。

我戴上耳机。录音开头，两声很轻的「笃、笃」。`,
      choices: ["剪掉前两声，只发开罐的声音", "把整段发过去", "发原声，再讲讲我爸的规矩", "只发那两声敲罐，等她接下去"],
    }

  if (met === undefined) {
    const reply =
      typeof sent === "string"
        ? `我把原声和一句话一起发了过去。\n\n「${sent}」\n\n第二天，江遥发来一张照片。那句话被她抄在了录音带的标签上。`
        : [
            "江遥回了个「收到」。第二天我在出租车里听见了自己的可乐。两秒，正好填满片尾。",
            "「前面有人敲门？」她问。\n\n我睡着了，没回。第二天播出的片尾里，那两声居然还在。",
            "她发来一条语音。先是两下，然后才是笑声。\n\n「请问里面的住户，介意上一次广播吗？」",
            "过了一会儿，耳机里有人敲了三下。我又敲两下。\n\n那晚我俩聊到十二点，谁也没说话。",
          ][sent]
    return {
      body:
        reply +
        `\n\n六周后，我在即将停运的江北轮渡上认出了她。江遥蹲在舷梯边，举着话筒等最后一声汽笛。我手里刚好有两罐可乐。`,
      choices: ["在话筒旁边，轻轻敲两下", "冲她晃晃手里的另一罐可乐", "站到上风口，替她挡风", "指指耳机，想借一边听听"],
    }
  }

  if (end === undefined) {
    // Jiang Yao can recognize the sound without knowing why Lin Ran makes it.
    const recording = typeof sent === "string" ? 4 : sent
    const greeting =
      typeof met === "string"
        ? `我绕到她跟前，等她推开一边耳机。\n\n「${met}」\n\n她按下了暂停键。「等等，刚才那句是说给我听的，可不能播出去。」`
        : [
            [
              "她抬头往舱门看了一眼。「谁呀？」\n\n我举起手里的可乐。她盯着我看了两秒，忽然笑了。「林然？你怎么也在这儿？」",
              "她把耳机往下一拉。「破案了！那晚敲门的就是你啊。等等，为什么要敲它？」",
              "她没摘耳机，凑到罐口小声说，「您好，今天要搬去江对岸吗？」",
              "她头也没回，伸手在铁栏杆上敲了三下。\n\n隔着六个星期，我们把那晚没聊完的天，接上了。",
              "她从背包里摸出那盘磁带，贴着我的罐子晃了晃。「听出来了，原唱来了。」",
            ][recording],
            [
              "她说了声谢谢，拉开拉环，喝了一口才发现是我。「哎，林然！上回那期节目你听了吗？」",
              "她拨了一下拉环，手停住了。「对了，上次录音里敲门的那个人，你后来去给他开门了吗？」",
              "她接过罐子，先郑重其事地敲了两下。我笑出了声。六个星期，她居然还记得。",
              "她接过去敲了三下，笑眯眯地等着。我也敲了两下。\n\n「行，暗号没错。」",
              "她低头看那罐可乐。「我还以为你会把那句话也写在罐子上。」说着，她从兜里摸出一支笔。",
            ][recording],
            "风把我外套吹得鼓起一大块。她冲我比了个拇指，又把话筒挪近了些。\n\n「这段沙沙声也要。以后我就知道那天风有多大了。」",
            "她把左耳让给我。我听见远处的引擎、水拍在船底的声音，还有一个很近很近的老太太在数硬币。\n\n「她每天坐这班船去给女儿送饭。」",
          ][met]
    return {
      body: greeting + "\n\n汽笛响了。江遥低头收线，指了指岸上拆了一半的候船室。「明天一早，渡口的牌子也要摘了。」",
      choices: [
        "问她明早几点来，我带早饭",
        "借一下话筒，录个片尾",
        "把可乐送去驾驶室，和船长道别",
        "约她去对岸，等第一班过江巴士",
      ],
    }
  }

  const heard = sent === 2 || sent === 3 || met === 0
  const endings = [
    `「五点四十。我要一个糯米饭团，别放糖。」\n\n第二天我提前了十分钟。江遥已经在了，坐在石阶上，两杯豆浆中间给我空了个位置。\n\n${heard ? "她在纸杯盖上轻轻敲了两下。" : "我坐下时，她把靠江的那杯推给了我。"}\n\n「嘘，听。」\n\n岸上有个老人正一颗一颗地拧下螺丝。原来一个渡口消失的时候，声音这么小。`,
    `我把话筒贴到舱门上，敲了两下。里面的老师傅也敲了两下。\n\n我和江遥怔了一秒，一起笑起来。${sent === 2 ? "她对着话筒说，「叔叔，这回里面真的有人。」" : "她没问我为什么。她把那四下又放了一遍。"}\n\n一周后，电台寄来一盘磁带。A 面写着《最后一班船》，B 面空着，贴了一张纸条。\n\n「林然，冬天的声音，咱俩去哪儿录？」`,
    `我把可乐递给船长，江遥问他，开了三十七年的船，最想留下什么声音。\n\n他想了想，把话筒递给我，自己跑下舷梯。\n\n「麻烦你俩，等我走远一点，一起喊一声。」\n\n于是那期节目的最后，江两岸都能听见我和江遥扯着嗓子喊。\n\n「师傅，等一等——还有人没上船！」`,
    `第一班车来的时候，天已经亮了。司机打开车门，愣了一下。「你俩坐过站了吧？这车要开回去的。」\n\n${met === 3 ? "数硬币的老太太从后面挤上来，手里那只饭盒冒着热气。江遥碰了碰我的胳膊。" : "江遥把车票翻过来，画了一只小船，塞进我手心。"}\n\n「没错，我们就是要回去。」\n\n江面上还留着两道白线。从桥上看，正好够画一副五线谱的开头。`,
  ]
  const body =
    typeof end === "string"
      ? `我把片尾词写在船票背面，递给江遥。\n\n「${end}」\n\n播出的那一晚，她把话筒推到了我面前。红灯亮起，我照着船票念了一遍。\n\n${typeof sent === "string" ? "隔着玻璃，她举起了那盘磁带。八月写下的那句「" + sent + "」，还在标签上。" : "耳机里，末班船又一次离开了码头。"}`
      : endings[end]
  return { body, choices: [] }
}

export const actionLimit = 500
const bodyLimit = 1800
export const openingPage: Page = {
  body: "今天，想从哪一句开始？\n\n点一句就能开篇，也可以自己写下人物、地点和故事的起点。",
  choices: [
    "末班地铁停在一座早已拆掉的站台。",
    "她约我明天见，顺手发来了明天的合照。",
    "出海第七天，灯塔用我的名字发出求救信号。",
    "我继承了一间只在下雨时营业的书店。",
  ],
}

export function storyPrompt(chapters: readonly Chapter[], action: string) {
  // Only the current book belongs in this request. Never include chat, profiles or workspace metadata.
  const opening = chapters[0]?.action
  const previous = chapters.slice(-5).map(({ action, body }) => ({ action, body }))
  const step = action.trim().slice(0, actionLimit)
  return [
    "写一段中文互动小说。用玩家第一人称，约 200 字，只推进一个场景，不替玩家作关键决定。",
    "让人物有自己的日程和动机，只知道亲历或被告知的事。用细节回应过去的选择，不展示数值。",
    "玩家可以自由行动，不必限定在上一页的选项内。正文后给出四个符合当前场景、走向不同的具体行动，每行以 > 开头，不编号。最后以 @ 开头写一行 250 字内的累计故事笔记，保留时间、承诺、物件和谁知道什么。",
    JSON.stringify(opening ? { opening, note: chapters.findLast((chapter) => chapter.note)?.note, previous, action: step } : { opening: step }),
  ].join("\n")
}

// A short provider response should never require another paid request to populate buttons.
const alternatives = [
  "仔细观察刚才忽略的细节",
  "试着问出心里最大的疑惑",
  "回想此前的经历，找一处对不上的地方",
  "先不表态，等事情有新的变化",
]

const numberedChoice = /^[1-9A-D][、.．)）](?!\d)\s*/u

export function readChapter(action: string, text: string): Chapter | undefined {
  const choices = new Set<string>()
  const paragraphs: string[] = []
  let note = ""
  for (const raw of text.slice(0, 4000).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith("@") || line.startsWith("＠")) {
      note = line.slice(1).trim().slice(0, 500)
      continue
    }
    const unmarked = line.replace(/^[>＞]\s*/u, "")
    const choice = unmarked.replace(numberedChoice, "").trim()
    if (choice === line) {
      paragraphs.push(line)
      continue
    }
    if (choice && choices.size < 4) choices.add(choice.slice(0, 100))
  }
  const body = paragraphs.join("\n\n").slice(0, bodyLimit)
  if (!body) return
  for (const choice of alternatives) {
    if (choices.size === 4) break
    choices.add(choice)
  }
  return { action: action.trim().slice(0, actionLimit), body, choices: [...choices], note }
}
