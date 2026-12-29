import type { BabyLetter, MailSubject } from "@redcode-ai/ui/token-baby"
import { activityName } from "./work-report"

export const titles: Record<MailSubject, string> = {
  hello: "寄给下次见面",
  bell: "回车键门铃",
  picnic: "双人野餐垫",
  pinwheel: "小风车",
  lights: "星星灯串",
  swing: "红色秋千",
  steps: "小脚印石板",
  bookmark: "爪印书签",
  bottle: "玻璃漂流瓶",
  star: "折纸星星",
  secret: "秘密收藏",
  draft: "上下文书签",
}

const count = (n: number) => n.toLocaleString("en-US")

export function letterText(l: BabyLetter): string {
  const s = l.stamp
  const voice = (hug: string, look: string, joke: string) => ({ hug, look, joke })[l.tone]
  const output = s ? `上次${activityName(s)}，那一轮输出了 ${count(s.output)} Token。` : ""
  const tools = s ? `上次${activityName(s)}，工具一共跑了 ${count(s.tools)} 次。` : ""
  switch (l.subject) {
    case "hello":
      return output + "我把「明天」划掉，写「下次见面」。" + voice(
        "这样你哪天打开 RedSpace，都刚好赶上我张开手。",
        "你猜信封上写的地址是哪儿？是你下一句话开头，光标一闪一闪的地方。",
        "这下好了，哪怕你关掉窗口又立刻打开，也得算咱俩久别重逢！",
      )
    case "bell":
      return output + voice(
        "回车键上那个 Return，我偷偷读成了「回家」。你一敲门铃，我就把脸贴到输入框这边来。",
        "Return 是回去，那回车键弯弯的箭头通到哪儿呢？我顺着它走到下一行，原来这里也能回家。",
        "我把回车键改名叫门铃了，Return 就是回家。要是你只想换行，门口那团冲出来的红毛请假装没看见。",
      )
    case "picnic":
      return tools + voice(
        "我把野餐垫铺在任务清单底下了。不用等最后一格打上勾，你现在就能挨着我坐。",
        "等工具回消息的空当，够不够咱俩剥个橘子？我在野餐垫上留了块空地，专门摊开来数它有几瓣。",
        "野餐垫只坐得下咱俩，工具箱请在草地上等。今天的活儿我来分，你负责吃，我负责不偷吃。",
      )
    case "pinwheel": {
      const wind = s?.tps === undefined ? output : `上次最后一条回复，风车记下了 ${s.tps} Token/秒。`
      return wind + voice(
        "我把小风车插在回复框边上。字来的时候看风，等字的时候就靠着你。",
        "要是每个 Token 都吹一口气，小风车会怎么转呢？我想瞧瞧，思考时的风跟写字时是不是一个方向。",
        "我宣布，回复框旁的小风车可以下班了。至于还在转的那个，咳，是我的尾巴。",
      )
    }
    case "lights": {
      const light = s?.hit === undefined ? output : `那一轮缓存命中率是 ${s.hit}%。`
      const wick = s?.hit === 0 ? "这回从头点灯。" : "我想把对话的开头串成星星灯。"
      return light + wick + voice(
        "你只管往下写，我替你照着来时那条路。",
        "要是能看见每次读到哪儿才遇上新句子，那盏交界处的灯会是什么颜色呢？",
        "万一末尾有颗星星打起了闪，那是我正踮脚拧灯泡！",
      )
    }
    case "swing": {
      const distance = s?.total === undefined ? output : `写信时，主会话已经累计了 ${count(s.total)} Token。`
      return distance + voice(
        "聊着聊着又绕回原来的问题也没关系。红秋千荡回来，正好落进我怀里。",
        "坐在红秋千上往回看，最初的问题会不会跟现在长得不一样？我想把两句话并排放着瞧瞧。",
        "红秋千来回荡的路也得算路吧？那咱们反复琢磨一句话的时候，谁也不许叫它原地踏步。",
      )
    }
    case "steps":
      return tools + voice(
        "我把小脚印印在工作台前的石板上。哪天你改着改着想退回去，就踩着我的脚印走，我陪你。",
        "要是把每次修改都拓在石板上，哪儿的脚印会最密？我猜是那个让你停下来想了又想的地方。",
        "要是代码里多出一串小脚印，先别急着撤销。看看石板上少了几枚，说不定只是我下班抄了近路。",
      )
    case "bookmark":
      return tools + voice(
        "下回查资料查得眼睛发酸，就把这一页夹在我的爪印里。你闭会儿眼，我不翻页。",
        "查东西的时候，你会不会也被旁边一句话勾走？我想用爪印夹住岔路口，等正事忙完再去探险。",
        "我想给每条有用的线索都盖个爪印。要是哪页只剩一团红，恭喜，这页可太有用了！",
      )
    case "bottle":
      return output + voice(
        "有些话打到一半，还不知道怎么问，就先装进玻璃瓶吧。瓶口朝我这边，我听得见。",
        "要是把问题放进玻璃瓶，让它在对话里漂一夜，明早捞起来会多出什么？我猜是一种更好问的办法。",
        "太长的问题塞不进玻璃瓶怎么办？我试过了，把瓶子横过来，先塞标点！",
      )
    case "star":
      return (s?.recovered ? `上次编辑重试完成，那一轮工具一共跑了 ${count(s.tools)} 次。` : output) + voice(
        "要是改了一遍还得再来，就把上一稿给我吧。我顺着旧折痕，给你捏一颗星星。",
        "我拆开一颗纸星星，发现每道折痕都还在。改稿时把前后两版叠在一起看，能不能也看见思路拐弯的地方？",
        "草稿纸归我，折坏了的星星也归我。谁说重来就得从零开始，我这儿明明已经有折痕了！",
      )
    case "secret":
      return output + voice(
        "告诉你一个秘密，我最想收藏的，是你说「咱们」时那个「们」。那么小一个字，刚好够我住进去。",
        "你猜我最想从工作台上收藏什么？是问号下面那颗小圆点，我想掀开看看，底下是不是还藏着一个问题。",
        "嘘，我在任务清单背面偷偷加了一项：夸夸你。故意没画勾选框，这样明天还能再做一遍。",
      )
    case "draft": {
      const page = s?.context === undefined ? output : `上次最后一份上下文有 ${count(s.context)} Token。`
      return page + voice(
        "咱们把下一步写在书签上吧。这样合上长长的对话，你就不用抱着整本书睡觉了。",
        "要是书签上只能写一个问题，你想留哪句？我想留「还有什么没验证」，下回一翻开就知道先看哪儿。",
        "我试着把整段对话夹进书签，差点把自己夹扁。还是写上目标、进度和下一步吧，给我的耳朵留条缝。",
      )
    }
  }
}
