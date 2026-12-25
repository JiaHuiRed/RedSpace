// Snapshot of RedSpace 0.4's authored scenes, letters and receipts (MIT).
// Deliberately local. No host packages or work data are bundled here.
const BeanArchive = (() => {
  const firstWords = { coding: "哒哒！", searching: "找到啦！", chat: "在呢。" }
  const poses = ["pats", "hug", "sleep", "keys", "book", "cup", "ribbon", "star", "cake"]
  const chi = (pose, line) => ({
    pose,
    who: "赤",
    line,
  })
  const bean = (pose, line) => ({
    pose,
    who: "赤豆",
    line,
  })
  const still = (pose) => ({
    pose,
  })
  const chapters = ["小日子", "一起工作", "调皮捣蛋", "悄悄话", "纪念日", "赤豆邮局"]
  function play(id, chapter, title, bond, ...beats) {
    return {
      id,
      chapter,
      title,
      bond,
      beats,
    }
  }
  const episodes = [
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
    play(
      "post",
      "赤豆邮局",
      "寄给下次见面",
      8,
      bean("book", "姐姐，怎么寄信呀？"),
      chi("book", "写上收信人的名字。"),
      bean("book", "那我要寄给明天的他。"),
      chi("pats", "万一他明天没来呢？"),
      bean("book", "那就把「明天」划掉。"),
      bean("hug", "改成「下次见面」。"),
    ),
    play(
      "return",
      "赤豆邮局",
      "回车键门铃",
      16,
      chi("keys", "你把我的回车键安门上了？"),
      bean("keys", "它上面写着 Return 呀。"),
      chi("pats", "所以呢？"),
      bean("hug", "他一按，我们就知道他回来啦。"),
    ),
    play(
      "stamp",
      "赤豆邮局",
      "缓存邮票",
      8,
      chi("book", "这封信，开头跟上封一样。"),
      bean("pats", "那就盖一枚「缓存命中」！"),
      chi("book", "慢着，得等供应商报数。"),
      bean("pats", "那我先盖个「我读过」！"),
    ),
    play(
      "windmill",
      "赤豆邮局",
      "从哪一秒开始",
      16,
      bean("ribbon", "我负责拿风车测 TPS！"),
      chi("keys", "那你怎么还不转？"),
      bean("book", "还在等第一个分片呀。"),
      chi("keys", "来了！"),
      bean("ribbon", "呼——耳朵也跟着转啦！"),
    ),
    play(
      "garden",
      "赤豆邮局",
      "会开花的信",
      30,
      chi("book", "信封里怎么全是土？"),
      bean("pats", "我想寄一座花园给他。"),
      chi("cup", "那咱们先把种子种下。"),
      bean("book", "信里写什么呀？"),
      chi("hug", "请到窗台上收信。"),
    ),
    play(
      "swing",
      "赤豆邮局",
      "秋千的里程表",
      30,
      bean("book", "累计用量比窗口还大，怎么装下的？"),
      chi("pats", "秋千摆了一百趟，荡出去多远？"),
      bean("ribbon", "加起来，可以到山那头！"),
      chi("pats", "那你现在在哪儿？"),
      bean("hug", "还在你怀里。"),
    ),
    play(
      "secret",
      "赤豆邮局",
      "秘密收藏",
      60,
      chi("book", "这盒子里，怎么全是信封？"),
      bean("book", "信都寄出去啦。"),
      chi("pats", "那这些是……"),
      bean("book", "你写歪了，换下来的那些呀。"),
      bean("hug", "我舍不得扔你写的「赤豆」。"),
    ),
    play(
      "nightmail",
      "赤豆邮局",
      "上下文折叠术",
      60,
      chi("book", "压缩上下文，你留了哪几行？"),
      bean("book", "目标，进度，还有没验完的。"),
      chi("hug", "最后这行「晚安」呢？"),
      bean("sleep", "那是……给你的。"),
      still("sleep"),
    ),
    play(
      "home",
      "纪念日",
      "我们家",
      100,
      bean("pats", "姐姐，我们什么时候搬家呀？"),
      chi("pats", "搬去哪儿？"),
      bean("book", "不知道。以前我们不是住在桌子角上吗？"),
      chi("book", "嗯。"),
      bean("ribbon", "后来有了房子，有了秋千，"),
      bean("keys", "还有他装的门铃。"),
      bean("pats", "是不是还会搬去更大的地方呀？"),
      chi("hug", "不用啦。"),
      bean("pats", "为什么？"),
      chi("hug", "因为他每次回来，都知道上哪儿找我们了。"),
      {
        pose: "hug",
        who: "一起",
        line: "回来啦！",
      },
    ),
  ]
  function unlocked(e, b, now) {
    if (!b.born || b.bond < e.bond) return false
    if (e.id === "retry" || e.id === "share") return !!b.star
    if (e.id === "year") {
      const anniversary = new Date(b.adopted)
      anniversary.setFullYear(anniversary.getFullYear() + 1)
      return now >= anniversary.getTime()
    }
    return true
  }
  function episodeTitle(e, b) {
    return e.id === "retry" && b.star === "dot" ? "句号的背面" : e.title
  }
  function lines(e, b) {
    if (e.id === "retry" && b.star === "dot")
      return [
        bean("book", "收工啦。这个小圆点还要吗？"),
        chi("book", "要呀，那是句号。"),
        bean("star", "翻过来，明天从星星开始！"),
      ]
    if (e.id !== "year" && e.id !== "birthday") return e.beats
    return e.beats.map((beat, i) => (i === 1 ? bean("pats", firstWords[b.word]) : beat))
  }
  const activityName = (s) =>
    s.recovered
      ? "编辑重试"
      : s.activity === "coding"
        ? "编写"
        : s.activity === "searching"
          ? "查找"
          : s.tools
            ? "工具协作"
            : "对话"
  const number = (n) => n.toLocaleString("en-US")
  function workFacts(s, tone = "hug") {
    const voice = (hug, look, joke) =>
      ({
        hug,
        look,
        joke,
      })[tone]
    const facts = [
      {
        key: "work",
        label: "本轮输出",
        value: number(s.output),
        chi: `上次${activityName(s)}，${s.tools ? `工具完成 ${s.tools} 次` : `输出 ${number(s.output)} Token`}。`,
        bean: s.recovered
          ? "编辑重试完成！测试结果还要另外看。"
          : s.tools
            ? voice("工具跑一趟，我就盖一枚爪印。", "工具次数和改了几个文件可不一样。", "我也有工具，四只爪子！")
            : voice("只聊一会儿，我也陪着。", "这是输出，不算单列的思考哦。", "这次键盘没响，尾巴倒挺忙。"),
      },
    ]
    if (s.context !== undefined) {
      const percent = s.limit ? Math.round((s.context / s.limit) * 100) : undefined
      facts.push({
        key: "context",
        label: "末次上下文",
        value: number(s.context) + (percent === undefined ? "" : ` · ${percent}%`),
        chi: percent === undefined ? `末次上下文 ${number(s.context)} Token。` : `末次上下文占了窗口的 ${percent}%。`,
        bean:
          percent !== undefined && percent >= 80
            ? voice(
                "长任务先夹好书签，记下目标和进度吧。",
                "压缩前，别忘了标出还没验的事。",
                "书包快鼓起来啦！先记好下一步。",
              )
            : voice(
                "这是刚摊开的那一页，不是整本书。",
                "我只量最后一次送去的提示词。",
                "这个窗口，可不是咱家那两扇窗！",
              ),
      })
    }
    if (s.tps !== undefined)
      facts.push({
        key: "tps",
        label: "末条解码",
        value: `${s.tps} TPS`,
        chi: `上次收工，解码 ${s.tps} Token/秒。`,
        bean: voice(
          "等第一个字的工夫，我没算进去。",
          "从首个分片开始数，思考也算哦。",
          "我跟着数，尾巴都摇成风车啦！",
        ),
      })
    if (s.hit !== undefined)
      facts.push({
        key: "hit",
        label: "本轮缓存命中",
        value: `${s.hit}%`,
        chi: `上次收工，本轮缓存命中 ${s.hit}%。`,
        bean:
          s.hit === 0
            ? "这回从头读。一次没命中，不一定是故障。"
            : voice("有些开头能接着读啦。", "我把每一步的输入合在一起算。", "前面那几页，我爪子还夹着呢！"),
      })
    if (s.total !== undefined)
      facts.push({
        key: "total",
        label: "主会话累计",
        value: number(s.total),
        chi: `上次的主会话累计 ${number(s.total)} Token。`,
        bean: voice(
          "这是一路的脚印，不是现在的窗口。",
          "含输入、解码和缓存，不含子代理。",
          "走了这么远，书包可没这么大！",
        ),
      })
    return facts
  }
  const titles = {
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
  const count = (n) => n.toLocaleString("en-US")
  function letterText(l) {
    const s = l.stamp
    const voice = (hug, look, joke) =>
      ({
        hug,
        look,
        joke,
      })[l.tone]
    const output = s ? `上次${activityName(s)}，那一轮输出了 ${count(s.output)} Token。` : ""
    const tools = s ? `上次${activityName(s)}，工具一共跑了 ${count(s.tools)} 次。` : ""
    switch (l.subject) {
      case "hello":
        return (
          output +
          "我把「明天」划掉，写「下次见面」。" +
          voice(
            "这样你哪天打开 RedSpace，都刚好赶上我张开手。",
            "你猜信封上写的地址是哪儿？是你下一句话开头，光标一闪一闪的地方。",
            "这下好了，哪怕你关掉窗口又立刻打开，也得算咱俩久别重逢！",
          )
        )
      case "bell":
        return (
          output +
          voice(
            "回车键上那个 Return，我偷偷读成了「回家」。你一敲门铃，我就把脸贴到输入框这边来。",
            "Return 是回去，那回车键弯弯的箭头通到哪儿呢？我顺着它走到下一行，原来这里也能回家。",
            "我把回车键改名叫门铃了，Return 就是回家。要是你只想换行，门口那团冲出来的红毛请假装没看见。",
          )
        )
      case "picnic":
        return (
          tools +
          voice(
            "我把野餐垫铺在任务清单底下了。不用等最后一格打上勾，你现在就能挨着我坐。",
            "等工具回消息的空当，够不够咱俩剥个橘子？我在野餐垫上留了块空地，专门摊开来数它有几瓣。",
            "野餐垫只坐得下咱俩，工具箱请在草地上等。今天的活儿我来分，你负责吃，我负责不偷吃。",
          )
        )
      case "pinwheel": {
        const wind = s?.tps === undefined ? output : `上次末条回复的解码速度是 ${s.tps} Token/秒。`
        return (
          wind +
          voice(
            "我把小风车插在回复框边上。字来的时候看风，等字的时候就靠着你。",
            "要是每个 Token 都吹一口气，小风车会怎么转呢？我想瞧瞧，思考时的风跟写字时是不是一个方向。",
            "我宣布，回复框旁的小风车可以下班了。至于还在转的那个，咳，是我的尾巴。",
          )
        )
      }
      case "lights": {
        const light = s?.hit === undefined ? output : `那一轮缓存命中率是 ${s.hit}%。`
        const wick = s?.hit === 0 ? "这回从头点灯。" : "我想把对话的开头串成星星灯。"
        return (
          light +
          wick +
          voice(
            "你只管往下写，我替你照着来时那条路。",
            "要是能看见每次读到哪儿才遇上新句子，那盏交界处的灯会是什么颜色呢？",
            "万一末尾有颗星星打起了闪，那是我正踮脚拧灯泡！",
          )
        )
      }
      case "swing": {
        const distance = s?.total === undefined ? output : `写信时，主会话已经累计了 ${count(s.total)} Token。`
        return (
          distance +
          voice(
            "聊着聊着又绕回原来的问题也没关系。红秋千荡回来，正好落进我怀里。",
            "坐在红秋千上往回看，最初的问题会不会跟现在长得不一样？我想把两句话并排放着瞧瞧。",
            "红秋千来回荡的路也得算路吧？那咱们反复琢磨一句话的时候，谁也不许叫它原地踏步。",
          )
        )
      }
      case "steps":
        return (
          tools +
          voice(
            "我把小脚印印在工作台前的石板上。哪天你改着改着想退回去，就踩着我的脚印走，我陪你。",
            "要是把每次修改都拓在石板上，哪儿的脚印会最密？我猜是那个让你停下来想了又想的地方。",
            "要是代码里多出一串小脚印，先别急着撤销。看看石板上少了几枚，说不定只是我下班抄了近路。",
          )
        )
      case "bookmark":
        return (
          tools +
          voice(
            "下回查资料查得眼睛发酸，就把这一页夹在我的爪印里。你闭会儿眼，我不翻页。",
            "查东西的时候，你会不会也被旁边一句话勾走？我想用爪印夹住岔路口，等正事忙完再去探险。",
            "我想给每条有用的线索都盖个爪印。要是哪页只剩一团红，恭喜，这页可太有用了！",
          )
        )
      case "bottle":
        return (
          output +
          voice(
            "有些话打到一半，还不知道怎么问，就先装进玻璃瓶吧。瓶口朝我这边，我听得见。",
            "要是把问题放进玻璃瓶，让它在对话里漂一夜，明早捞起来会多出什么？我猜是一种更好问的办法。",
            "太长的问题塞不进玻璃瓶怎么办？我试过了，把瓶子横过来，先塞标点！",
          )
        )
      case "star":
        return (
          (s?.recovered ? `上次编辑重试完成，那一轮工具一共跑了 ${count(s.tools)} 次。` : output) +
          voice(
            "要是改了一遍还得再来，就把上一稿给我吧。我顺着旧折痕，给你捏一颗星星。",
            "我拆开一颗纸星星，发现每道折痕都还在。改稿时把前后两版叠在一起看，能不能也看见思路拐弯的地方？",
            "草稿纸归我，折坏了的星星也归我。谁说重来就得从零开始，我这儿明明已经有折痕了！",
          )
        )
      case "secret":
        return (
          output +
          voice(
            "告诉你一个秘密，我最想收藏的，是你说「咱们」时那个「们」。那么小一个字，刚好够我住进去。",
            "你猜我最想从工作台上收藏什么？是问号下面那颗小圆点，我想掀开看看，底下是不是还藏着一个问题。",
            "嘘，我在任务清单背面偷偷加了一项：夸夸你。故意没画勾选框，这样明天还能再做一遍。",
          )
        )
      case "draft": {
        const page = s?.context === undefined ? output : `上次最后一份上下文有 ${count(s.context)} Token。`
        return (
          page +
          voice(
            "咱们把下一步写在书签上吧。这样合上长长的对话，你就不用抱着整本书睡觉了。",
            "要是书签上只能写一个问题，你想留哪句？我想留「还有什么没验证」，下回一翻开就知道先看哪儿。",
            "我试着把整段对话夹进书签，差点把自己夹扁。还是写上目标、进度和下一步吧，给我的耳朵留条缝。",
          )
        )
      }
    }
  }
  const stories = {
    lamp: {
      night: [
        "最小的那盏灯",
        "sleep",
        "窗边那盏，亮度调到刚好能看见家门。",
        "再往左一点点……嗯，枕头上也有一颗星星了。",
      ],
      home: ["一颗小太阳", "star", "昨晚留的灯，早上怎么也关不掉。", "我爬到窗台一看，原来太阳来接班啦。"],
      coding: ["会眨眼的灯", "keys", "赤豆守着光标，跟着它一眨一眨的。", "它也在给你留灯！我眨了三十下就睡着了。"],
      searching: [
        "借光的书签",
        "book",
        "找来找去，灯下那本书里夹着一条小尾巴。",
        "我在替你记住这一页。好啦，现在可以翻了。",
      ],
      chat: ["两扇窗", "cup", "隔壁的窗灯闪了一下，赤豆就跑去打招呼。", "后来才发现是玻璃里的我。她也跟我说晚安了！"],
    },
    quilt: {
      night: ["一人一角", "sleep", "赤豆占了一角，我占了一角。", "最软的那个角，折起来给你当枕头。"],
      home: ["多出来的一角", "hug", "昨晚说好一人一角，怎么还有一角空着？", "那是给尾巴的。它睡觉也怕冷呀。"],
      coding: [
        "空格键的被子",
        "keys",
        "键盘底下怎么露出了一截红毛线？",
        "空格是最长的，脚丫总露在外面。我给它接了一小截。",
      ],
      searching: [
        "藏起来的山",
        "book",
        "我在地图上找了半天，也没找到昨晚那座小山。",
        "我从毯子里钻出来，山就不见啦。再给你变一次？",
      ],
      chat: ["悄悄话口袋", "hug", "赤豆听完悄悄话，把毯子对折了两次。", "这样翻身的时候，好听的话就不会掉出去了。"],
    },
    sea: {
      night: ["明早的船票", "ribbon", "我折了一只纸船，搁在窗台上。", "票我画好啦。两张手印，一张爪印，不许少一个。"],
      home: ["床边的潮水", "cup", "听见海浪了吗？有一阵，没一阵的。", "是我在摇小水壶。海还没到，浪先来接你啦。"],
      coding: ["第一行海浪", "keys", "这艘纸船怎么从屏幕右边跑回左边了？", "按一下回车，就有下一排浪来接它呀。"],
      searching: [
        "地图的蓝边",
        "book",
        "地图翻到最后一页，蓝色就到头了。",
        "我把第二张地图拼上了。这回可以一直开到你那边。",
      ],
      chat: [
        "装得下海的杯子",
        "cup",
        "赤豆把空杯子扣在耳朵上，说能听见海。",
        "你也听听。刚才那声“回来啦”，是岸上的我。",
      ],
    },
  }
  function reply(card) {
    return stories[card.wish][card.via ?? "home"]
  }

  function keepsake(id, book, night) {
    const last = book.last
    const facts = last && workFacts(last)
    const fact = (key) => facts?.find((f) => f.key === key)
    switch (id) {
      case "bell":
        return night ? "嘘，把门铃留到明早吧。" : firstWords[book.word]
      case "picnic":
        return (night ? "陪我数星星吧。" : "苹果分你一半！") + (fact("context")?.chi ?? "")
      case "pinwheel":
        return fact("tps") ? "上次的风速，" + fact("tps").value + "！" : "吹一口试试？"
      case "lights":
        return fact("hit")?.chi ?? "点盏灯等你。"
      case "swing":
        return (night ? "轻轻靠一会儿。" : "荡回来啦！") + (fact("total")?.chi ?? "")
      case "steps":
        return last ? "上次工具完成 " + last.tools + " 次。跟着爪印回家吧！" : "猜猜这是谁的小脚印？"
    }
  }

  function favorite(recent) {
    const votes = { hug: 0, joke: 0, look: 0 }
    let best = "hug"
    for (const key of recent) if (++votes[key] >= votes[best]) best = key
    return best
  }

  function pages(view, now = Date.now()) {
    const book = view.archive
    const pages = []
    if (book?.last) {
      const facts = workFacts(book.last, favorite(view.recent))
      pages.push({
        title: "收工 · " + activityName(book.last),
        beats: facts.map((f) => ({
          pose: "keys",
          line: f.label + "　" + f.value + "\n赤　" + f.chi + "\n赤豆　" + f.bean,
        })),
      })
    }
    for (const letter of book?.letters ?? []) {
      const beats = [bean("book", letterText(letter))]
      if (letter.stamp)
        for (const f of workFacts(letter.stamp, letter.tone))
          beats.push({ pose: "keys", line: f.label + "　" + f.value + "\n赤　" + f.chi + "\n赤豆　" + f.bean })
      pages.push({ title: "来信 · " + titles[letter.subject] + " · 羁绊 " + letter.bond, beats })
    }
    for (const card of book?.cards ?? []) {
      const [title, pose, a, b] = reply(card)
      pages.push({ title: "晚安 · " + title, beats: [chi(pose, a), bean(pose, b)] })
    }
    const story = book && { ...book, bond: view.bond, adopted: view.adopted }
    const free = { born: 1, bond: 0, star: null, adopted: now }
    for (const e of episodes) {
      if (
        story ? unlocked(e, story, now) : view.source === "guest" && unlocked(e, free, now) && e.id !== "birthday"
      ) {
        pages.push({
          title: e.chapter + " · " + (story ? episodeTitle(e, story) : e.title),
          beats: story ? lines(e, story) : e.beats,
        })
      }
    }
    return pages
  }
  return { pages, poses, keepsake, titles }
})()
if (typeof module !== "undefined") module.exports = BeanArchive
