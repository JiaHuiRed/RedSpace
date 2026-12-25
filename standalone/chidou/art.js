// Articulated pup and toys. The paws meet the logical floor at y=0.
const BeanArt = (() => {
  function shapes(c) {
    function paint(path, fill, stroke, w = 2) {
      if (fill) {
        c.fillStyle = fill
        c.fill(path)
      }
      if (stroke) {
        c.strokeStyle = stroke
        c.lineWidth = w
        c.stroke(path)
      }
    }
    function oval(x, y, rx, ry, color, edge, w = 2, angle = 0) {
      const path = new Path2D()
      path.ellipse(x, y, rx, ry, angle, 0, 2 * Math.PI)
      paint(path, color, edge, w)
    }
    function curve(d, fill, edge, w) {
      paint(new Path2D(d), fill, edge, w)
    }
    function grad(x, y, X, Y, ...stops) {
      const v = c.createLinearGradient(x, y, X, Y)
      stops.forEach((color, i) => v.addColorStop(i / (stops.length - 1), color))
      return v
    }
    function at(x, y, angle, draw, sx = 1, sy = 1) {
      c.save()
      c.translate(x, y)
      c.rotate(angle)
      c.scale(sx, sy)
      draw()
      c.restore()
    }
    return { oval, curve, grad, at, paint }
  }

  // The same small ear clip is anchored to each pose in the older, painted hug sequence.
  function clip(c, style, x, y, turn, size) {
    if (style === "red") return
    const { at, oval, curve, grad } = shapes(c)
    at(x,y,turn,()=>{
      if (style === "berry") {
        curve("M-1 -10C-26 -20 -17 11 0 18C18 10 25 -21 -1 -10Z",
          grad(0,-12,0,17,"#ff8e86","#f83148","#aa103d"),"#821936",2.4)
        curve("M-15 -10L-5 -13 -7 -19 0 -15 8 -21 7 -14 16 -12 6 -8 4 -4 -1 -8 -8 -5 -7 -9Z","#9acf69","#376638",1.7)
        for (const [a,b] of [[-7,-2],[2,-2],[9,-4],[5,5],[-3,5],[0,11]]) oval(a,b,1.1,2,"#fff39a")
      } else if (style === "sailor") {
        oval(0,0,15,15,"#fffbde","#412957",2.3)
        oval(0,0,10,10,"#395eb7")
        curve("M0 -15A15 15 0 0 1 15 0M0 15A15 15 0 0 1 -15 0",null,"#f57463",3)
        curve("M0 -5V6M-4 -2H4M-6 2Q0 11 6 2",null,"#fff4b7",2)
        oval(0,-6,1.9,2,null,"#fff4b7",1.5)
      } else {
        for (let i=0;i<7;i++) at(0,0,i*0.8976,()=>oval(0,-9,5,8,"#fffcef","#a74f21",1.6))
        oval(0,0,7.5,7.5,"#ffb637","#a74f21",1.6)
      }
    },size,size)
  }

  function hat(c, style, w, still) {
    const { at, curve, oval, grad } = shapes(c)
    if (style === "sailor") at(24,-51,0.24+w*0.03,()=>{
      curve("M-23 -3Q-39 -25 -12 -28Q3 -42 27 -29Q42 -21 26 -3Z",
        grad(0,-29,0,0,"#fffef5","#ccddff"),"#372e69",2.6)
      curve("M-21 -7Q0 -12 27 -6L26 2Q6 -1 -19 3Z","#355cb4","#34295e",2)
      oval(4,-4,5.8,5.8,"#fec640","#75451a",1.4)
      curve("M26 0Q42 3 50 17L44 13 43 21Q34 12 22 6","#3967cc","#382666",2)
    })
    if (style === "berry") at(0,-46,0.06,()=>{
      curve("M-48 7Q-46 -28 -14 -32Q10 -38 41 -26Q66 -19 73 16Q61 1 42 -2L45 9Q0 -5 -48 7Z",
        grad(0,-37,0,13,"#ffafb8","#f95d81","#cf315a"),"#842644",2.8)
      for (const [x,y] of [[-33,-8],[-16,-20],[4,-13],[20,-25],[38,-11],[56,-7]]) oval(x,y,2.4,3.6,"#fff4b9")
      curve("M-50 1Q-23 -16 21 -5Q46 -6 51 3L48 13Q0 1 -47 15Z","#fff5d7","#9b394c",2.3)
      at(53,-4,still?0:w*0.2,()=>{
        curve("M0 0Q21 8 17 24",null,"#9e3655",3)
        oval(17,24,10,10,"#fff0ca","#863a4a",2)
      })
    })
    if (style === "bee") for (const side of [-1,1]) {
      at(side*23,-45,side*(0.43+w*0.08),()=>{
        curve("M0 0Q-2 -21 7 -31",null,"#60301f",4.4)
        oval(7,-33,8,8,"#ffce3f","#6b391c",2.5)
        oval(5,-36,2.3,2.3,"#fff6d7")
      })
    }
  }

  function pup(c, state, gaze, reduced) {
    const { dog, phase, elapsed, ball } = state
    const { oval, curve, grad, at } = shapes(c)
    const t = reduced ? 0.4 : state.t
    const held = phase === "held" || phase === "fall"
    const style = state.diary.outfit
    const rest = phase === "nap" || phase === "snooze"
    const fast = dog.speed > 10
    const hop = state.trip ? state.trip.path === "brook" && !!state.trip.move : dog.y < 386 && !rest && phase !== "lookout"
    const run = fast && !reduced && !hop
    const step = run ? Math.sin(t * (dog.speed > 245 ? 18 : 12)) : 0
    const pawWave = held && !reduced ? Math.sin(t * 21) : step
    const sniff = phase === "inspect" || phase === "help" || phase === "rummage"
    const focus = ["chase", "offer", "roll", "aim", "help"].includes(phase) ? ball : gaze
    const look = focus ? Math.max(-1, Math.min(1, (focus.x - dog.x) / (phase === "lookout" ? 42 : 168))) : fast ? dog.dir : Math.sin(t * 1.6) * 0.24
    const up = focus ? Math.max(-1, Math.min(1, (focus.y - dog.y + 100) / 140)) : 0
    const happy = phase === "cheer" || phase === "pat" || phase === "found" || phase === "shake"
    const ink = "#7d3634", cream = "#fff1d9", wine = "#72142f"
    const fur = grad(0, -72, 0, -3, "#fffcee", cream, "#f1bf98")
    const cloth = {
      red: ["#fa5850", "#c62436", "#8d1731"], sailor: ["#83c8fd", "#4072c5", "#203672"],
      berry: ["#ffadbd", "#f9688f", "#be3458"], bee: ["#fff69a", "#ffcc32", "#df7221"],
    }[style]
    const red = grad(-20, -50, 18, -15, ...cloth)
    const w = Math.sin(t * (happy || run || phase === "rummage" ? 15 : 6))
    const breathing = reduced ? 0 : Math.sin(t * 3) * 1.7
    c.save()
    c.lineCap = c.lineJoin = "round"
    c.translate(dog.x, dog.y)
    c.scale(0.82, 0.82)
    if (phase === "rummage" && !reduced) {
      c.translate(6*w, -Math.abs(19*w))
      c.rotate(w*0.14)
    }
    if (phase === "shake" && !reduced) c.rotate(Math.sin(elapsed * 42) * (1 - elapsed) * 0.18)

    const bob = run ? Math.abs(step) * -6 : 0
    at(0, bob, 0, () => {
      // Far legs, curved tail and the two separately planted forepaws.
      const side = state.trip ? -dog.dir : fast ? -dog.dir : 1
      at(side * 25, -36, -0.25 + w * 0.48, () => {
        curve("M0 7 C44 23 70 -15 41 -28 Q30 -32 29 -20 Q29 -12 36 -11 Q28 0 4 -6Z", cream, ink, 2.6)
        curve("M36 -11 C25 -16 28 -32 41 -28 Q56 -24 54 -7 Q43 -17 36 -11", "#ad2c42")
      }, side, 1)
      for (const s of [-1,1]) {
        at(s * 30, -34, -s * (0.42 + pawWave * 0.79), () => {
          oval(0, 13, 13, 18, "#f3c39d", ink, 2.4)
        })
      }
      if (state.trip) at(side*56,-40,-0.1*side + w*0.045,()=>{
        curve("M-18 -35Q-7 -48 13 -39Q32 -35 32 -14V12Q32 25 17 26H-15Z",
          grad(-8,-34,25,25,"#ffc94f","#f08737","#cb5633"),ink,3)
        curve("M-10 -33Q8 -51 26 -32L33 -16Q24 0 -4 -5Z","#5db6a0","#365958",2.8)
        curve("M5 3H33V19Q18 27 7 19Z","#ffc655",ink,2)
        curve("M13 -14L23 -15L24 2L14 3Z","#fff0ac",ink,2)
        oval(19,-5,2,2,ink)
        oval(19,15,4.6,3.8,"#b14b35")
        for (let i=-1;i<=1;i++) oval(19+i*5,9+2*Math.abs(i),1.8,2.2,"#b14b35")
        at(6,-38,0.1,()=>{
          curve("M-31 -9H25Q35 -9 35 2Q35 14 24 14H-31Z","#ef6857",ink,2.6)
          oval(24,2,11,11,"#fff0ce",ink,2.4)
          curve("M26 4Q19 6 20 0T32 3M6 -8V13",null,"#ba563e",2.7)
        })
      },side,1)
      if (style === "bee" && !rest) {
        const flap = Math.sin(t * (run || hop ? 26 : 7))
        for (const s of [-1,1]) at(s*30,-38,s*(1.08+flap*0.2),()=>{
          oval(0,-24,13,28,"#e9fcffef","#794042",2.1)
          oval(9,-20,10,21,"#baeffbed","#794042",2)
          oval(-5,-35,2.4,6,"white")
        })
      }
      oval(0, -41 + breathing / 2, 43, 36, fur, ink, 2.8)
      oval(1, -33, 30, 23, "#fff8e6")
      if(style!=="red") {
        curve("M-41 -58Q-52 -6 0 -9Q52 -6 41 -58Z",red,ink,2)
        const stripe = style === "bee" ? "#704029" : "#fff3d6"
        curve("M-37 -35Q0 -18 37 -35M-29 -22Q0 -11 29 -22",null,stripe,style==="bee"?6:2)
      }
      if (state.trip) {
        curve("M-37 -58Q-40 -38 -27 -22M37 -58Q40 -38 27 -22",null,ink,10)
        curve("M-37 -58Q-40 -38 -27 -22M37 -58Q40 -38 27 -22",null,"#ffb63d",6)
      }
      for (const s of [-1,1]) {
        const swing = held ? 0.86 + pawWave * s * 0.68 : hop ? 0.9 : 0.12 + pawWave * 0.8
        const wave = (phase === "rummage" && s*w > 0) || (phase === "pat" && s === -1) || (phase === "help" && s === dog.dir)
        at(s * 20, -42, wave ? -s * (1.7 + w * 0.23) : -s * swing, () => {
          curve("M-11 0 Q-17 17 -14 29 C-13 47 15 47 14 29 Q12 15 10 1", grad(0, 10, 2, 40, cream, "#fff7e2", "#f3c59f"), ink, 2.5)
          if (wave || held || hop) {
            oval(0, 31, 6, 4.7, "#c43a40")
            for (const n of [-1,0,1]) oval(n * 6, 35 - Math.abs(n)*1.7, 2, 2, "#dd504a")
          } else curve("M-5 39L-5 35 M3 40L3 36", null, "#cf8d73", 1.5)
        })
      }
      at(20 * side, -55, w * 0.15, () => {
        curve("M0 4Q31 -20 55 -7L41 0L51 8Q34 4 9 14Z", red, wine, 2)
      }, side, 1)
      curve("M-42 -68 Q-4 -48 42 -67 L38 -47 Q0 -28 -39 -48 Z", red, wine, 2.5)
      curve("M-34 -51 Q-20 -43 -9 -44", null, "#ff8370", 2.3)
      const lean = sniff ? 15 + 2 * w : rest ? 32 : 0
      const tilt = (held ? Math.sin(t * 5) * 0.105 : look * 0.105) + (happy ? 0.1 : 0)
      at((sniff ? 10 * dog.dir : 0) + look * 5, -99 + breathing + lean, tilt, () => {
        const face = grad(0, -41, 0, 52, "#fffefa", "#fff3de", "#ffd5ae")
        curve("M-63 0 C-63 -33 -37 -54 0 -54 C37 -54 63 -31 63 -1 C83 67 -78 68 -63 0Z", face, ink, 2.8)
        curve("M-59 20 Q-23 58 58 22 C35 61 -43 54 -59 20", "#f4b89285")
        for (const s of [-1,1]) {
          at(44 * s, -31, s * (0.02 + w * 0.048 + (hop ? -0.62 : 0) + Math.abs(step) * -0.27), () => {
            curve("M0 7 C9 -11 25 5 34 19 C65 66 12 80 2 48 Q-7 23 0 7Z",
              grad(12, 2, 28, 64, "#d43c47", "#9d1d38", "#72132f"), wine, 2.7)
            curve("M2 12 Q6 -2 19 10 Q1 9 4 36 Q-2 28 2 12", "#fb6c5f")
            oval(11, 9, 4, 2.5, "#ffa08a")
            if (s === -1) clip(c,style,21,21,-0.18+w*0.08,0.83)
          }, s, 1)
          oval(s * 39, 17, 12.5, 7, "#fa978676")
          for (let n=0; n<3; n++) {
            const x = s*40 + (n-1)*5
            curve("M"+x+" 14l-2 4", null, "#de76689c", 1.3)
          }
          at(s * 24 + look * 5, 3 + up * 3, 0, () => {
            curve("M-6 -21 Q0 -27 6 -21", null, "#984136", 2.8)
            if (happy || rest || (!reduced && t % 3.71 < 0.115)) {
              curve(rest ? "M-11 0Q0 11 11 0" : "M-12 4Q0 -10 12 4", null, "#60242b", 4.6)
            } else {
              oval(0, 1, 11.7, 15, grad(0,-10,0,15,"#471323","#772529","#df7231"), "#5b1e26", 1.5)
              oval(0, 10, 6, 3, "#ffb343")
              oval(-4, -5, 4.6, 5.3, "#fffbe3")
              oval(4,-1,2.1,2.1,"#fffef0")
            }
          })
        }
        at(look * 5, up * 2 + 15, 0, () => {
          if (!rest && !sniff && phase !== "carry") {
            curve("M-9 3 Q-8 29 0 26 Q10 26 10 3Z","#872738","#641f29",2.2)
            curve("M-7 16 Q-1 10 7 15 C6 28 -5 28 -7 16","#fc806c")
          }
          curve("M-12 1Q-8 7 0 0Q8 7 12 1",null,"#622129",2.5)
          curve("M-4 -3Q0 -5 4 -3Q4 0 0 1Q-4 0 -4 -3","#562129")
        })
        hat(c,style,w,reduced)
        at(style==="sailor"?-14:-2,style==="berry"?-67:-48,0.04*w, () => {
          curve("M1 1 C-38 -12 -8 -57 26 -38 C49 -25 25 -5 23 -18 C13 -35 3 -8 19 -3 Q13 4 1 1Z",
            grad(-15,-30,20,0,"#ff5b4b","#c82336","#891731"),wine,2.8)
          curve("M-13 -16 Q-8 -43 17 -37 Q-4 -34 -13 -16", "#ffb5a0")
          oval(-5,-29,5,2.2,"#fff8ed",null,0,-0.7)
        },style==="berry"?0.7:1,style==="berry"?0.7:1)
      })
      if (!rest && !sniff && style === "sailor") at(0,-43,w*0.055,()=>{
        curve("M-15 -4L-24 13 0 6 21 13 14 -5 0 2Z","#ff6657",ink,2)
        oval(0,4,6,6,"#ffb33a",ink,2)
      })
      else if (!rest && !sniff) at(0, -44, -0.15, () => {
        curve("M0 -12 L4 -4 13 -2 6 4 8 12 0 8 -8 12 -6 4 -12 -2 -4 -4Z",
          grad(0,-9,0,11,"#fff7af","#ffb629","#ef7423"),"#9e4a26",1.9)
        curve("M0 -8L-1 -1 -7 -1 -3 -3Z", "white")
      })
    })
    c.restore()
  }

  function toy(c, ball) {
    const { oval, curve, at } = shapes(c)
    at(ball.x, ball.y, ball.spin, () => {
      const v = c.createRadialGradient(-8,-11,3, 0,0,27)
      v.addColorStop(0,"#ff8f66")
      v.addColorStop(0.55,"#f04a40")
      v.addColorStop(1,"#af2432")
      oval(0,0,26,26,v,"#842836",2)
      curve("M-24 -7Q0 9 24 -8L25 0Q0 19 -25 2Z","#ffe99f")
      curve("M-21 14Q-5 -4 0 -25L8 -24 Q2 -1 -16 19Z","#fff0b9")
      oval(-10,-14,7,3,"#ffefd2cd",null,0,-0.6)
    })
  }

  function basket(c, x, i, open, peek) {
    const { oval, curve, at, grad } = shapes(c)
    const colors = [["#ff9768","#c74235"],["#ffdc77","#db862e"],["#84d4b6","#278573"]][i]
    at(x, 383, 0, () => {
      oval(0, -3, 95, 13, "#623c3342")
      if (peek) {
        curve("M-18 -98Q-37 -152 7 -141Q28 -128 5 -119Q14 -136 -4 -128Q-8 -110 15 -103", "#d72e37","#811c34",3)
      }
      curve("M-85 -93L-72 -14Q-70 0 -54 0H54Q70 0 72 -14L85 -93Z",
        grad(0,-84,0,0,...colors), "#874531",3)
      curve("M-76 -77H76L74 -67H-74Z","#77382a3b")
      for(let j=-2;j<=2;j++) oval(j*24,-28,4,4,"#fff5c877")
      at(open ? 2 : 0, open ? -148 : peek ? -107 : -101, open ? -0.19 : peek ? -0.07 : 0, () => {
        curve("M-88 -10 Q-96 -9 -94 1L-91 13H91L94 1Q96 -9 88 -10Z",colors[0],"#894635",3)
        curve("M-84 -6H81",null,"#fff5cbab",3)
      })
      c.fillStyle = "#fffbe9"
      c.font = "bold 32px sans-serif"
      c.textAlign = "center"
      c.fillText(open ? "· · ·" : String(i + 1), 0, -39)
    })
  }

  return { pup, toy, basket, shapes, clip }
})()
if (typeof module !== "undefined") module.exports = BeanArt
