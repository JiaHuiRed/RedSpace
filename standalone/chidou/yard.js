// Repaint the whole yard only on a theme or viewport change.
function drawYard(c, night) {
  const { curve, grad, at, oval } = BeanArt.shapes(c)
  const ink = night ? "#493955" : "#874834"
  const light = night ? "#ffce77" : "#fff6d4"
  const pick = (day, dusk) => night ? dusk : day
  let seed = 810
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const sky = night
    ? grad(0,0,0,330,"#1b2450","#495a9c","#ae8bc3","#f2b3a0")
    : grad(0,0,0,318,"#7acfe7","#b7e8ee","#ffefc1")
  c.lineJoin = c.lineCap = "round"
  c.fillStyle = sky
  c.fillRect(0,0,960,640)
  function glow(x,y,r,color) {
    const v = c.createRadialGradient(x,y,0,x,y,r)
    v.addColorStop(0,color)
    v.addColorStop(1,"#fff9cc00")
    oval(x,y,r,r,v)
  }
  function cloud(x,y,s) {
    at(x,y,0,()=>{
      const col = pick("#fffdf0","#d7d0e7")
      c.globalAlpha = night ? 0.19 : 0.82
      curve("M-115 0Q-132 -12 -94 -18Q-87 -37 -60 -27C-51 -72 0 -85 23 -42Q53 -56 74 -20Q125 -22 123 0Q67 9 -115 0",col)
      oval(119,10,40,3,col)
      oval(-50,12,47,3,col)
    },s,s)
  }
  if (night) {
    for (let i=0;i<135;i++) {
      const x=rnd()*960, y=rnd()*230, r=0.3+rnd()*1.6
      oval(x,y,r,r,"#fff3dedd")
      if (i%6===0) at(x,y,0,()=>curve("M0 -5L1 0 5 1 1 2 0 6 -1 2 -5 1 -1 0Z","#fff8cc"))
    }
    glow(668,118,102,"#ffdb88aa")
    oval(668,118,34,34,"#fff4c5")
    oval(678,104,6,8,"#f5dda7")
    oval(651,123,4,4,"#f5dda7")
  } else {
    glow(665,126,218,"#fffadbee")
    oval(665,126,40,40,"#fff9ce")
  }
  cloud(150,117,1.3)
  cloud(464,166,0.76)
  cloud(813,168,1)
  cloud(595,79,0.44)
  cloud(-15,220,1.1)
  curve("M0 301L0 227Q78 155 167 190L250 220Q328 140 421 237Q471 209 516 225Q573 175 657 206Q762 136 839 221Q910 196 960 213V330Z",
    pick("#94cbbd","#766eaa"))
  curve("M0 251Q117 177 229 236Q328 188 416 256Q537 203 675 246Q824 159 960 232V376H0Z",
    pick("#75b6a1","#585d96"))
  const hills=grad(0,239,0,330,...(night?["#535b89","#383f70"]:["#badc85","#81b970"]))
  curve("M0 277Q191 223 313 270Q462 231 598 280Q790 189 960 260V355H0Z",hills)
  for(let i=0;i<45;i++) {
    const x=rnd()*960
    const y=277 + Math.sin(x/86)*10
    const h=rnd()*25+5
    oval(x,y,h*0.38,h,pick("#6baa81","#454b7d"))
    oval(x-1,y-7,h*0.29,h*0.7,pick("#82b884","#505686"))
  }

  function tree(x,y,scale) {
    at(x,y,0,()=>{
      curve("M-14 7Q-8 -59 -21 -118L-5 -109L2 -71L23 -102L11 -65L5 -41L13 6Z",
        pick("#a46641","#46354e"),ink)
      for (let i=0;i<8;i++){
        const a=i*1.5
        const X=Math.sin(a)*32,Y=-111+Math.cos(a)*36
        oval(X,Y,39,44,pick("#508c67","#293f66"))
        oval(X-3,Y-10,34,32,pick("#70af67","#3e5377"))
        oval(X-1,Y-19,30,25,pick("#a8cb5d","#4d607e"))
      }
    },scale,scale)
  }
  tree(55,306,1.42)
  tree(248,297,0.78)
  tree(877,297,1.28)
  tree(965,310,1.82)

  // Windmill on the far bank.
  at(749,216,0,()=>{
    const roof=pick("#ce6850","#754158")
    curve("M-15 -2L-26 60Q0 67 26 60L15 -2Z",pick("#fff6d9","#aaa3bc"),ink,1.4)
    curve("M-24 -3L0 -27L25 -2Z",roof,ink,2)
    curve("M-7 61V48A7 7 0 0 1 7 48V61Z",ink)
    oval(0,25,4,5,light,ink,1)
    for(let i=0;i<4;i++) at(0,0,0.55+i*Math.PI/2,()=>{
      curve("M0 1L0 -58M0 -16L-11 -16L-12 -55H0",pick("#fff8dd","#d9c3c0"),ink,1.7)
      for(let j=0;j<5;j++)curve("M-11 "+(-20-j*7)+"h10",null,ink,0.75)
    })
    oval(0,0,6,6,roof,ink)
  })

  // Cottage with individually drawn roof shingles, chimney and lit windows.
  at(139,302,0,()=>{
    const wall = pick("#ffe1a1","#ac8081")
    const roof = pick("#e45841","#9d3c58")
    const wood = pick("#b56440","#543a59")
    curve("M-69 -76V-148H-43V-78Z",wall,ink,3)
    curve("M-75 -145H-37V-156H-75Z",roof,ink,3)
    curve("M-98 0V-77L-53 -133H32L99 -77V0Z",wall,ink,3)
    curve("M-76 -69L-5 -127L61 -70V0H-76Z",pick("#fff0bd","#d3a587"))
    curve("M-117 -66L-60 -144H40L115 -66Z",roof,ink,3)
    for(let i=0;i<4;i++){
      const y=-137+i*18
      curve("M"+(-61-13*i)+" "+y+"h"+(104+28*i),null,pick("#ff9670","#c9646b"),3)
      for(let j=0;j<=4;j++) curve("M"+(-48-i*13+(22+i*5)*j)+" "+y+"l-5 10",null,"#86283b60",1.3)
    }
    curve("M-87 -68L-13 -142L63 -67V0H-87Z",pick("#ffefc7","#e2ab8f"),ink,3)
    curve("M-103 -62L-14 -151L74 -63",null,ink,16)
    curve("M-103 -65L-14 -154L74 -66",null,roof,12)
    curve("M-91 -80L-13 -158L57 -86",null,pick("#ff9b66","#b84d61"),3)
    curve("M-33 0V-36Q-32 -60 -12 -60Q8 -59 9 -36V0Z",wood,ink,3)
    oval(-1,-26,3.3,3.3,light)
    for (const x of [-59, 36]) {
      curve("M"+(x-13)+" -49h26v29h-26Z",light,wood,4)
      curve("M"+x+" -49v29m-13 -14h26",null,wood,2)
      curve("M"+(x-16)+" -17h32",null,wood,5)
      if(night)glow(x,-35,48,"#ffcd6385")
    }
    oval(-13,-92,18,18,light,wood,5)
    curve("M-29 -92h32m-16 -16v32",null,wood,3)
    if(night)glow(-13,-92,42,"#ffe584aa")
  })
  // Trees, hedges and pickets frame a clearing wide enough to play fetch.
  for (let i=0;i<110;i++){
    const x=rnd()*960, y=311-rnd()*15,r=9+rnd()*22
    oval(x,y,r,r,pick("#458969","#334c69"))
    oval(x,y-7,r*0.9,r*0.72,pick("#7bb868","#42677a"))
  }
  const wood=pick("#efcb8c","#8a6282")
  const edge=pick("#cc9060","#634766")
  for(const y of [303,330]){
    curve("M0 "+y+"h960",null,edge,14)
    curve("M0 "+(y-3)+"h960",null,wood,10)
  }
  for(let x=16;x<960;x+=58) at(x,344,0.025*Math.cos(x),()=>{
    curve("M-10 10V-50L0 -62L10 -50V10Z",wood,edge,1.7)
    curve("M-8 -28V-50L0 -59L8 -50",null,pick("#fff1c6","#cca29d"),3)
    oval(0,-41,1.7,1.7,edge)
  })
  curve("M0 321Q170 346 325 330Q639 302 960 328V650H0Z",
    night?grad(0,317,0,640,"#3e7777","#315562","#1b304a"):grad(0,317,0,640,"#b2d865","#cbe785","#7eba62"))
  oval(503,449,421,64,pick("#e6ed9369","#89aaac20"))
  oval(482,456,361,49,pick("#fff4ab4d","#958eb62b"))
  function flower(x,y,s,color){
    at(x,y,rnd()*2,()=>{
      for(let j=0;j<5;j++) at(0,0,j*1.2566,()=>oval(0,-5,2.9,5,color))
      oval(0,0,3,3,"#ffb344")
    },s,s)
  }
  for(let i=0;i<620;i++){
    const x=rnd()*960, y=331+305*rnd(), r=1+(y-330)/85
    if(x>120&&x<860&&y>392&&y<495&&rnd()>0.08)continue
    oval(x,y,r*(2+rnd()),r*0.65,i%3===0?pick("#7db44366","#8fb69c47"):pick("#ffffab8a","#c6e4c728"))
    if (i%7===0)flower(x,y,0.21+r*0.23,i%14?pick("#fffdec","#b4aeed"):pick("#ffbd4e","#f1aa84"))
  }
  for(const side of [-1,1])at(side===1?0:960,0,0,()=>{
    for(let n=0;n<56;n++) {
      const x=rnd()*200, y=530+x*0.64+rnd()*45
      const a=-0.9+rnd()*1.8
      oval(x,y,16+rnd()*10,60,pick(n%2?"#6aa956":"#488e56",n%2?"#25445c":"#173751"),null,0,a)
      if(n%4===0)flower(x,y-43,1.3+rnd(),n%3===0?"#ff946c":"#fffbdc")
    }
    for(let i=0;i<12;i++){
      const x=rnd()*125, y=rnd()*112-x*0.64-47
      oval(x,y,45,49,pick("#4c9066","#283356"))
      oval(x-1,y-8,43,43,pick("#7bb75b","#354668"))
    }
  },side,1)
  if(night)for(let n=0;n<22;n++){
    const x=rnd()*960,y=310+rnd()*225
    glow(x,y,12,"#ffdb66ac")
    oval(x,y,2,2,"#fff4ad")
  }
}
if (typeof module !== "undefined") module.exports = drawYard
