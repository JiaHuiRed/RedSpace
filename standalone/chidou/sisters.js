// Draw both the small invitation portraits and the articulated visitors in the yard.
const BeanSisters = (() => {
  const names = { chi: "赤", apricot: "杏子", aqua: "小澈" }
  const hobbies = { chi: "抱一抱", apricot: "飞纸飞机", aqua: "追彩虹泡泡" }

  function guest(c, id, t, wave = 0, proud = false, look = 1) {
    const { at, curve, oval, grad } = BeanArt.shapes(c)
    const orange = id === "apricot"
    const ink = orange ? "#78372c" : "#28375a"
    const deep = orange ? "#9e4131" : "#264367"
    const hair = orange ? "#d96c39" : "#246987"
    const light = orange ? "#ffb452" : "#5abcca"
    const dress = orange ? "#ee6a43" : "#42b5b1"
    const trim = orange ? "#ffb53a" : "#73e5d4"
    const skin = "#ffddbd", white = "#fff8e4"
    const bob = 2.1 * Math.sin(2*t)
    const sway = Math.sin(t*3)
    c.lineCap = c.lineJoin = "round"

    function flower(x, y, size) {
      at(x,y,t ? 0.25 + sway*0.05 : 0, () => {
        for (let n=0; n<8; n++) {
          c.rotate(Math.PI / 4)
          oval(0,-12,6,10,white,ink,1.4)
        }
        oval(0,0,9,9,"#ffc744",ink,2)
        oval(-2,-3,3,2,"#fff79a")
      },size,size)
    }

    function eye(x) {
      at(x,-151,0, () => {
        if (proud || (t + (orange ? 0.4 : 1.6)) % 5.3 > 5.13) {
          curve("M-12 4Q-1 -9 12 2",null,ink,4.4)
          return
        }
        oval(0,0,14,19,"#fffbec")
        oval(look*3,0,11.7,18,grad(0,-11,0,18,ink,orange?"#ad4522":"#175178",trim), ink,2)
        oval(look*3,-3,6.9,11,ink)
        curve("M-9 12Q0 21 10 10Q-1 15 -9 12",trim)
        oval(-3,-8,4.6,5,"white")
        oval(6,5,2.4,2.6,"white")
        curve("M-15 -10Q0 -27 15 -12",null,ink,4.4)
        at(0,0,0,()=>curve("M12 -14L18 -17L14 -10Z",ink,ink,1),Math.sign(x),1)
      })
    }

    // Back locks, socks and shoes sit behind the skirt.
    oval(-3,-154,84,82,deep,ink,3.2)
    if (orange) at(-64,-211,0.13*sway,()=>{
      curve("M0 3C-29 -48 -78 -6 -60 49Q-55 64 -70 76Q-37 84 -23 61Q-25 70 -34 75Q10 58 0 3",grad(-60,-30,-30,78,light,hair,deep),ink,3)
      curve("M-27 -4Q-58 4 -51 33",null,"#ffc576",5)
      oval(-4,6,11,18,trim,ink,2.4)
    })
    else for (const side of [-1,1]) at(68*side,-124,sway*0.06*side,()=>{
      for(let i=0; i<3; i++) oval(i*5,20*i,18-i*2,19,grad(0,20*i-13,8,20*i+12,hair,deep),ink,2.3,0.45*(i%2 ? -1 : 1))
      curve("M8 52Q5 67 17 75Q29 68 21 51Z",light,ink,2)
      oval(14,52,12,6,"#ff8580",ink,2)
    },side,1)
    for (const side of [-1,1]) at(27*side,-30,side*(-0.11 + sway*0.024),()=>{
      oval(0,5,15,24,white,ink,2.6)
      oval(0,13,19,15,dress,ink,3)
      curve("M-16 19Q1 25 17 18Q12 34 -9 28Z",white,ink,1.7)
      oval(-4,9,6,2.4,"#fff6d5")
    })
    at(0,bob,0,()=>{
      curve("M-34 -102Q-36 -62 -61 -34Q0 -9 63 -34Q38 -67 36 -102Z",
        grad(-56,-80,55,-45,deep,dress,dress,trim), ink,3.1)
      curve("M-56 -40Q0 -21 56 -40",null,white,3.2)
      if (orange) {
        curve("M-28 -93L-19 -63L-33 -36Q0 -25 33 -36L18 -63L27 -93Z",white,ink,2)
        curve("M-14 -54Q1 -49 15 -54L14 -43Q2 -35 -13 -43Z","#ffc95d",ink,1.6)
        flower(1,-47,0.3)
      } else {
        curve("M-35 -96L2 -62L37 -96Z",white,ink,2.6)
        curve("M2 -67Q-31 -85 -19 -56L2 -62Q29 -49 23 -72Z","#ff8a71",ink,2)
        oval(2,-65,6,6,"#ffda53",ink,2)
      }
      for (const side of [-1,1]) at(side*36,-85,side*(side>0 ? -0.65-wave : 0.25+sway*0.08),()=>{
        curve("M-10 -10Q-21 2 -10 37Q0 44 13 37Q19 3 11 -10Z",orange?"#ffd684":white,ink,2.8)
        oval(0,45,12,13,skin,ink,2.6)
        oval(0,35,15,6,dress,ink,2)
      },side,1)
      at(0,0,0.023*sway,()=>{
        oval(-64,-144,15,17,skin,ink,2)
        oval(70,-145,14,16,skin,ink,2)
        curve("M-68 -155C-71 -249 73 -247 73 -156Q83 -96 9 -89Q-68 -91 -68 -155Z",
          grad(0,-186,0,-104,"#ffa183",skin,"#ffe8cb"),ink,3)
        for(const side of [-1,1]) {
          const x = 7 + side*47
          oval(x,-132,13,7,"#fc8a796e")
          for (let j=-1;j<=1;j++) curve("M"+(x+j*5)+" -134l-1 4",null,"#e16d66",1.5)
          eye(7+side*30)
        }
        if (orange || proud) curve("M-2 -125Q8 -120 18 -125Q11 -100 -2 -125Z","#ef6d66",ink,2.3)
        else curve("M0 -122Q9 -112 17 -123",null,ink,2.8)
        const bangs = orange
          ? "M-67 -115C-119 -177 -60 -258 0 -239C47 -253 104 -207 73 -129Q72 -173 38 -192L50 -171Q17 -179 1 -208Q5 -185 18 -174Q-13 -178 -27 -201Q-28 -171 -55 -157L-52 -177Q-68 -153 -67 -115Z"
          : "M-63 -114C-115 -168 -73 -239 -13 -240C58 -253 101 -189 71 -129L60 -184L54 -170L24 -174L19 -196L14 -174L-24 -173L-28 -191L-33 -172L-52 -168Z"
        curve(bangs,grad(6,-243,-7,-127,light,hair,hair,deep),ink,3)
        curve("M-54 -203Q-22 -228 24 -212",null,orange?"#ffd678":"#98e4dd",5)
        oval(-60,-194,4,6,"#fff1b7",null,0,0.53)
        if (orange) {
          curve("M-10 -233Q-26 -262 -1 -263Q15 -263 14 -250Q7 -257 -1 -249Z",hair,ink,2.5)
          flower(-62,-190,1.1)
          flower(-42,-204,0.55)
        } else {
          at(-19,-221,-0.27,()=>{
            oval(0,-25,9,7,"#ffb649",ink,2.6)
            curve("M-65 0C-71 -27 58 -51 68 -2L60 11Q2 -6 -56 16Z",grad(0,-32,0,10,white,"#f2c995"),ink,3)
            curve("M-55 10Q0 -11 61 5",null,dress,5)
          })
          at(55,-197,0.25,()=>{
            curve("M0 -17L6 -6L19 -5L10 5L12 18L0 11L-13 17L-10 4L-19 -5L-6 -7Z","#ffd162",ink,2)
            oval(-2,-4,3,3,white)
          })
        }
      })
    })
  }

  function plane(c, x, y, angle, gold, scale=1) {
    const { at, curve } = BeanArt.shapes(c)
    at(x,y,angle,()=>{
      const edge = "#884330"
      curve("M-33 -22L43 0L-30 20L-12 1Z", gold ? "#ffe57d" : "#fffceb",edge,2.6)
      curve("M-12 1L43 0L-17 10L-20 19Z", gold ? "#f7a41a" : "#ffac88",edge,1.8)
      curve("M-25 -16L-12 -3L10 -2Z","#f46c43")
    },scale,scale)
  }
  function bubble(c, x, y, radius, heart) {
    const { at, oval, curve, grad } = BeanArt.shapes(c)
    at(x,y,0,()=>{
      oval(0,0,45,45,grad(-25,-45,20,46,"#a5ecf8e6","#f8feff78","#f9a0dfb8","#82e9ffdf"),"#3989a4",3.6)
      oval(0,0,42,42,null,"#fff9f3",2.8)
      curve("M-34 -8Q-30 -30 -8 -34",null,"#fff",6)
      curve("M12 36Q30 30 34 15",null,"#ffef89",5)
      oval(9,-34,5,4,"#fff")
      if (heart) curve("M25 -14Q9 -21 18 -28Q22 -31 25 -25Q30 -33 34 -26Q36 -21 25 -14","#ff8693","white",1.2)
    },radius/45,radius/45)
  }

  function draw(c, s, reduced) {
    const r = s.round
    const t = reduced ? 0 : s.t
    const { at, oval, curve } = BeanArt.shapes(c)
    const ready = s.phase === "choose"
    const wave = ready ? 1.25 : s.phase === "dash" ? 1.25 - Math.min(1,s.elapsed*4)*0.67 : 0.18
    at(180,388,0,()=>guest(c,s.diary.guest,t,wave,s.phase === "cheer",s.dog.x > 180 ? 1 : -1))
    if (!r) return
    if (ready && r.plane) plane(c,275,275,-0.28,r.familiar,0.78)
    if (!r.plane) {
      if (ready) {
        curve("M260 288L280 231",null,"#246882",6)
        oval(280,231,14,14,"#d5f9fa70","#2f7998",5)
        oval(280,231,11,11,null,"#fff6ba",2)
        bubble(c,304,200,10,false)
        bubble(c,320,177,6,false)
      }
      for (const p of r.targets) if (!r.popped.includes(p.i))
        bubble(c,p.x,p.y,45 + Math.sin(t*3+p.i)*1.6,r.familiar)
    }
  }
  function overlay(c, s, reduced) {
    const r = s.round
    if (!r?.goal) return
    const p = r.goal
    const { at, curve, oval } = BeanArt.shapes(c)
    const caught = r.popped.includes(p.i)
    if (r.plane && !caught) {
      const u = s.phase === "dash" ? Math.min(1,s.elapsed/r.duration) : Math.min(1,1+(s.elapsed-r.half)/r.duration)
      const here = x => [275+(p.x-275)*x,275+(p.y-275)*x-350*x*(1-x)]
      if (!reduced) for(let j=1;j<14 && j*0.028<u;j++) oval(...here(u-j*0.028),4-j*0.23,4-j*0.23,"#fff8d6","#cd703a",1)
      plane(c,...here(u),Math.atan2(p.y-625+700*u,p.x-275),r.familiar)
    }
    if (r.plane && caught) plane(c,s.dog.x-26,s.dog.y-78,2.98,r.familiar,0.85)
    if (!reduced && caught && s.phase === "leap") {
      const u = Math.min(1,(s.elapsed-r.half)/r.half)
      for (let j=0;j<10;j++) at(p.x,p.y,j*Math.PI/5,()=>{
        c.globalAlpha = 1-u
        at(48+u*48,0,u,()=>curve("M-9 0L-2 -3L0 -11L3 -3L10 0L3 3L0 11L-3 3Z",j%2?"#ffcf32":"#58dfdc","white",2))
      })
    }
  }
  return { names, hobbies, guest, draw, overlay }
})()
