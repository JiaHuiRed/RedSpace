// Room coordinates use the same 960 × 448 playfield as the yard. Only wallpaper and floor
// use the full page. The stationary layer is redrawn on a layout, lighting or scene change.
const BeanRoom = (() => {
  const { places, sill, pillow } = BeanPlay
  function tools(c, night) {
    const shapes = BeanArt.shapes(c)
    const { at, oval, curve, paint } = shapes
    const pick = (day, evening) => night ? evening : day
    const ink = pick("#89432f", "#512b42")
    const wood = pick("#c16b3f", "#975060")
    const honey = pick("#ffcb79", "#f3a571")
    const ivory = pick("#fff7dc", "#ffe5be")
    const shade = pick("#97472938", "#30183158")
    function rect(x, y, w, h, r, fill, line, width) {
      const path = new Path2D()
      path.roundRect(x, y, w, h, r)
      paint(path, fill, line, width)
    }
    function star(x, y, r, color = "#ffcf51", edge = "#aa5529") {
      at(x,y,0.13,() => {
        curve("M0 -11L3 -4 11 -3 5 3 7 10 0 6 -7 10 -5 2 -11 -3 -3 -4Z",color,edge,1.6)
        curve("M-5 -2L-2 -2 0 -6",null,"#fff6b9",1.4)
      },r/11,r/11)
    }
    function blossom(x,y,r,color) {
      at(x,y,0.3,() => {
        for (let i=0; i<5; i++) at(0,0,i*1.2566,()=>oval(0,-6,4.5,6.2,color))
        oval(0,0,4,4,"#ffba4e")
      },r/12,r/12)
    }
    function glow(x,y,r,color) {
      const g = c.createRadialGradient(x,y,0,x,y,r)
      g.addColorStop(0,color)
      g.addColorStop(1,"#ffbe5c00")
      oval(x,y,r,r,g)
    }
    function pot(x,y,size) {
      at(x,y,0,() => {
        for (let n=-2; n<=2; n++) {
          at(0,-14,n*0.59,()=>{
            curve("M0 -1Q-20 -14 0 -36Q19 -22 0 -1",n%2 ? "#61af81" : "#8cc672","#426c52",1.5)
            curve("M0 1V-24",null,"#477b58",1.3)
          })
        }
        curve("M-15 -17L-12 0Q0 5 12 0L15 -17Z","#e16f54",ink,1.7)
        rect(-18,-20,36,7,3,ivory,ink,1.5)
        blossom(0,-6,5,ivory)
      },size,size)
    }
    c.lineJoin = c.lineCap = "round"
    return { ...shapes, pick, ink, wood, honey, ivory, shade, rect, star, blossom, glow, pot }
  }

  function wall(c, night) {
    const { at, curve, oval, grad, pick, ink, wood, honey, ivory, rect, star, glow, blossom, pot } = tools(c, night)
    const top = pick("#f8b992", "#493852")
    const pale = pick("#ffe8bd", "#956173")
    c.fillStyle = grad(0,0,0,350,top,pale,pick("#f7ca94","#754958"))
    c.fillRect(0,0,960,640)
    for (let x=0; x<960; x+=36) {
      rect(x,0,13,320,0,"#fff5cd22")
      for (let y=50; y<300; y+=72) {
        at(x+24,y+(x%72 ? 35 : 0),Math.PI/4,()=>{
          rect(-3,-3,6,6,1,"#fff7d867")
        })
      }
    }
    rect(0,0,960,20,0,wood,ink,2)
    rect(0,15,960,6,0,honey)
    // A string of pennants, then a hanging picture over Chi's reading nook.
    curve("M218 0Q526 114 815 -6",null,ink,2.4)
    const flags = ["#ed7462", "#ffd06b", "#6fbaa8", ivory]
    for (let i=0; i<13; i++) {
      const t=(i+1)/14
      at(218+616*t-19*t*t,228*t-234*t*t,(0.37-0.76*t),()=>{
        curve("M-14 0H14L0 26Z", flags[i%4],ink,1.5)
        oval(0,8,3,3,"#fff8ddca")
      })
    }
    at(162,171,-0.045,()=>{
      curve("M-36 -36L0 -64 36 -36",null,ink,2.4)
      oval(0,-64,4,4,wood,ink,1.4)
      rect(-59,-43,118,91,7,"#9d583942")
      rect(-60,-48,120,90,7,wood,ink,2.8)
      rect(-54,-42,108,78,4,honey,ink)
      rect(-49,-37,98,68,2,ivory)
      rect(-42,-30,84,54,1,pick("#87cfda","#505084"))
      oval(21,-17,8,8,ivory)
      curve("M-42 6L-18 -11 5 7 24 -2 42 4V24H-42Z","#569f87")
      curve("M-42 10Q-18 3 0 12T42 10V24H-42Z","#add678")
      curve("M-17 12V-4H4V12Z",ivory,ink,1.3)
      curve("M-21 -4L-7 -18 8 -4Z","#ec6442",ink,1.2)
      rect(-11,1,7,11,2,wood)
      blossom(23,13,4,"#ffffff")
    })
    // Wainscot, planks and rug.
    rect(0,262,960,81,0,grad(0,262,0,343,wood,pick("#e39b57","#aa5c55")))
    for(let i=0; i<960; i+=43){
      rect(i,263,3,80,0,"#662f393b")
      rect(i+3,263,3,80,0,"#ffd88d50")
    }
    for(const y of [259,331]) {
      rect(-5,y,970,14,3,wood,ink,2)
      rect(-5,y+1,970,4,2,honey)
    }
    c.fillStyle = grad(0,345,0,640,pick("#de8951","#9c4f52"),pick("#ffcd87","#ce7966"),pick("#d58355","#7a4357"))
    c.fillRect(0,345,960,295)
    for (let i=-8;i<=8;i++) {
      const x=i*77+480
      curve("M"+x+" 345l"+i*47+" 310",null,"#74383261",2)
      curve("M"+(x+2)+" 345l"+i*47+" 310",null,"#ffd29562",1.7)
    }
    for (let i=0;i<15;i++) {
      const x=i*70+6, y=357+(i%3)*25
      curve("M"+x+" "+y+"q6 16 0 33m7 9q-4 11 -2 28",null,"#75302e26",1.6)
    }
    oval(478,483,453,116,"#60353952")
    oval(478,474,455,116,pick("#dc6f53","#9e4857"),ink,4)
    oval(478,470,447,111,pick("#ffd18c","#ee9564"),"#ffdfb4",3)
    oval(478,470,428,101,pick("#ed8e65","#ab5265"),ink,2)
    oval(478,469,395,85,pick("#ffdaad","#d98072"),ivory,3)
    for (let j=0;j<42;j++) {
      const a = j*Math.PI/21
      const x=478+412*Math.cos(a), y=469+93*Math.sin(a)
      if (j%3===0) blossom(x,y,9,ivory)
      else oval(x,y,3.5,3.5,ivory)
    }
    // Warm light at both times of day.
    if (night) glow(61,150,234,"#ffb64699")
    curve("M56 19V126",null,ink,3.5)
    oval(56,151,17,22,"#fff7a9",ink,2)
    curve("M18 157L34 121Q56 108 78 121L94 157Q55 167 18 157Z",honey,ink,3)
    curve("M43 122L36 159M68 121L76 159",null,ivory,3)
    star(56,137,10)
    if (night) glow(56,162,76,"#fff080ab")
    pot(39,389,2.32)
    pot(926,392,1.85)
    for(const side of [-1,1]) at(side===1?0:960,640,0,()=>{
      for(let j=0;j<7;j++) {
        const a=j*0.21
        oval(Math.sin(a)*57,-Math.cos(a)*54,24,54,j%2?"#447e6e":"#6aa079","#386657",2,a)
      }
      blossom(77,-45,17,"#ff9777")
      blossom(28,-73,20,ivory)
    },side,1)
  }

  function pieces(c, slots, night) {
    const { at, curve, oval, rect, star, blossom, glow, pot, grad, pick, ink, wood, honey, ivory, shade } = tools(c, night)
    const red=pick("#e85849","#ca4a5c")
    const teal=pick("#449d94","#307e82")
    function windowSeat() {
      at(0,sill,0,()=>{
        // Arched bay, sky and a line of hills beyond the panes.
        const arch = "M-88 -4V-116C-88 -215 88 -215 88 -116V-4Z"
        curve(arch,wood,ink,5)
        const pane = "M-78 -11V-116C-78 -200 78 -200 78 -116V-11Z"
        curve(pane,grad(0,-187,0,-11,...(night?["#232245","#575eaf","#ce8aac"]:["#60c7f2","#a5e1ec","#fff6cb"])),honey,5)
        oval(29,-132,21,21,night?"#fff3ab":"#fff4ae")
        if(night) {
          oval(37,-139,18,18,"#3e4080")
          for(let j=0;j<13;j++)oval(-54+(j*27)%110,-100-(j*31)%52,j%2+0.7,1.4,"#fffce1")
          glow(29,-132,66,"#f8da764f")
        } else {
          for (const x of [-29,45]) {
            oval(x,x<0?-116:-86,26,5,ivory)
            oval(x,x<0?-120:-90,13,9,ivory)
          }
        }
        curve("M-77 -60Q-33 -98 11 -65T77 -75V-10H-77Z",pick("#68bb9f","#515695"))
        curve("M-77 -64Q3 -33 77 -48V-10H-77Z",pick("#b1d663","#403f71"))
        curve("M0 -177V-11M-78 -89H78",null,ivory,6)
        for (const side of [-1,1]) at(0,0,0,()=>{
          curve("M17 -177Q60 -185 95 -158Q109 -126 78 -80L101 -18Q89 -12 66 -17Q57 -52 67 -79Q31 -104 17 -177Z",teal,"#31535b",2.4)
          curve("M44 -171Q49 -118 70 -87M73 -163Q82 -120 73 -94M71 -67L78 -24",null,"#8bdbbb",4)
          curve("M61 -86L84 -86 83 -74 64 -74Z",honey,ink,1.6)
          star(72,-79,10)
        },side,1)
        rect(-102,-10,204,17,7,honey,ink,2.5)
        rect(-96,1,192,6,3,wood)
        curve("M-67 8L-58 26 -37 8M67 8L58 26 37 8",wood,ink,2)
        if(night)glow(0,-16,73,"#ffcf5b48")
      })
    }
    function shelf(item) {
      at(0,115,0,()=>{
        rect(-75,0,150,12,5,shade)
        rect(-57,0,9,20,3,wood,ink)
        rect(48,0,9,20,3,wood,ink)
        rect(-84,-6,168,12,4,honey,ink,2.3)
        if (item==="bed") {
          pot(49,-10,1.06)
          // A little red alarm clock.
          at(-31,-31,-0.05,()=>{
            for(const s of [-1,1]) {
              oval(s*17,-20,11,7,red,ink,2,s*0.6)
              oval(s*15,20,3,6,ink)
            }
            oval(0,0,24,24,red,ink,2)
            oval(0,0,19,19,ivory,ink,1.6)
            curve("M0 -12V0L10 5",null,ink,2.8)
            oval(0,0,2.8,2.8,red)
          })
          curve("M30 8V44",null,ink,1.5)
          star(30,49,13)
        } else {
          for(let j=0; j<4; j++){
            const h=32+(j%3)*9, x=-60+15*j
            at(x,-7,j===3?0.21:0,()=>{
              rect(-6,-h,13,h,2,[teal,honey,red,"#86b383"][j],ink,1.7)
              rect(-4,-h+5,9,3,1,ivory)
              rect(-4,-8,9,2,1,ivory)
            })
          }
          // Tiny house.
          rect(19,-40,41,33,4,ivory,ink)
          curve("M12 -38L40 -60 67 -38Z",red,ink)
          rect(32,-26,14,19,5,teal,ink)
          oval(39,-39,4,4,honey,ink,1)
        }
      })
    }
    function bed() {
      at(0,pillow,0,()=>{
        oval(0,11,105,19,shade)
        // The cushion has two ears and a stitched face.
        curve("M-83 -34Q-98 -124 -49 -86Q0 -106 49 -86Q98 -124 83 -34L83 0H-83Z",
          grad(0,-102,0,6,"#ffcc88","#e78052"),ink,3)
        for(const s of [-1,1]) at(s*57,-60,0,()=>{
          oval(s*11,-21,8,14,"#ee785f",null,0,s*0.4)
          oval(-s*31,0,3.6,5,ink)
          oval(-s*20,8,8,4,"#f68064")
        })
        curve("M-10 -53Q-6 -46 0 -54Q6 -46 10 -53",null,ink,2.5)
        oval(0,-56,4,3,ink)
        oval(0,-22,93,28,ivory,ink,2.3)
        oval(0,-12,94,26,"#ff9e82",ink,2.3)
        rect(-94,-21,188,32,16,red,ink,2.6)
        for (const x of [-64,-33,0,33,64]) blossom(x,-5,8,ivory)
      })
    }
    function chest() {
      at(0,303,0,()=>{
        oval(0,3,98,13,shade)
        for (const x of [-56,56]) oval(x,-1,10,9,wood,ink)
        rect(-78,-100,156,78,18,teal,ink,3)
        rect(-69,-90,138,62,12,"#296467",ink,2)
        // Rabbit with mismatched ears and a little wooden train.
        at(-24,-80,-0.15,()=>{
          for(const s of [-1,1]){
            oval(s*13,-24,9,24,ivory,ink,2,s*0.24)
            oval(s*14,-25,4,16,"#ffac9b",null,0,s*0.24)
          }
          oval(0,0,27,23,ivory,ink,2.5)
          for(const s of [-1,1]) {
            oval(s*10,-2,2.5,4,ink)
            oval(s*16,4,4,2.5,"#ff9384")
          }
          oval(0,3,3,2,ink)
          curve("M0 5V8",null,ink)
        })
        at(37,-76,0.16,()=>{
          rect(-15,-19,30,26,4,honey,ink)
          rect(-7,-14,12,10,1,teal,ink,1.6)
          rect(-21,1,51,16,4,red,ink)
          rect(-19,-24,38,7,3,red,ink)
        })
        rect(-77,-62,154,62,10,teal,ink,3)
        rect(-85,-68,170,14,4,"#8ad4ac",ink,2.5)
        for(const x of [-54,54]) rect(x-6,-67,12,66,4,honey,ink,1.7)
        oval(0,-30,23,19,ivory,ink,2)
        star(0,-30,15)
      })
    }
    slots.forEach((item,i) => {
      if (!item) return
      at(places[i],0,0,()=>{
        if (item === "window") windowSeat()
        else {
          shelf(item)
          if (item === "bed") bed()
          else chest()
        }
      })
    })
  }

  function play(c, state, night, reduced) {
    const x = places[state.diary.slots.indexOf("window")]
    if (x === undefined) return
    const { at, oval, curve, glow, star } = tools(c, night)
    const t = reduced ? 0 : state.t
    const watching = state.phase === "lookout"
    // When she climbs up, the visitor loops above the curl and around her ears.
    const arc = Math.sin(t*1.65)
    const px = x + (watching ? 96 : 42)*arc
    const py = watching ? 26 + 90*arc*arc : 126 + Math.sin(t*3)*22
    if (night) {
      if (watching) {
        glow(px,py,29,"#fff79a")
        star(px,py,6)
      } else {
        for(let i=0;i<4;i++) {
          const u=x+42*Math.cos(t*0.72+i*3.7), v=136+25*Math.sin(t+i*5)
          glow(u,v,14,"#ffef83ac")
          oval(u,v,2,2,"#fff6b5")
        }
      }
    } else {
      at(px,py,0.2*Math.cos(t),()=>{
        for (const s of [-1,1]) {
          oval(s*7,0,5.6+2.6*Math.sin(t*16),9,"#f55b57","#ac3a3c",1.5,s*0.5)
          oval(s*5,7,4,5,"#ffd961","#b74232",1.3)
        }
        oval(0,2,1.6,6,"#772c2b")
      })
    }
    if (watching) return { x:px, y:py }
  }

  function blanket(c, s, night, reduced) {
    const { at, curve, star, pick, blossom, ivory, ink } = tools(c, night)
    at(s.dog.x,pillow+(reduced?0:Math.sin(s.t*3)),0,()=>{
      curve("M-84 -17Q-73 -41 -26 -33Q39 -25 69 -41Q90 -36 92 -1Q34 19 -88 -1Z",
        pick("#69baa9","#5399a3"),ink,2.5)
      curve("M-82 -23Q-66 -46 -23 -37Q39 -29 72 -45L78 -32Q31 -18 -20 -26Q-62 -33 -78 -15Z",ivory,ink,1.9)
      for(const x of [-50,0,50]) {
        if(x)blossom(x,-12,7,ivory)
        else star(0,-10,9)
      }
    })
  }
  return { wall, pieces, play, blanket }
})()
