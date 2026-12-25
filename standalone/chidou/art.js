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

  function pup(c, state, gaze, reduced) {
    const { dog, phase, elapsed, ball } = state
    const { oval, curve, grad, at } = shapes(c)
    const t = reduced ? 0.4 : state.t
    const held = phase === "held" || phase === "fall"
    const rest = phase === "nap"
    const fast = dog.speed > 10
    const hop = dog.y < 386
    const run = fast && !reduced && !hop
    const step = run ? Math.sin(t * (dog.speed > 245 ? 18 : 12)) : 0
    const pawWave = held && !reduced ? Math.sin(t * 21) : step
    const sniff = phase === "inspect" || phase === "help"
    const focus = ["chase", "offer", "roll", "aim", "help"].includes(phase) ? ball : gaze
    const look = focus ? Math.max(-1, Math.min(1, (focus.x - dog.x) / 168)) : fast ? dog.dir : Math.sin(t * 1.6) * 0.24
    const up = focus ? Math.max(-1, Math.min(1, (focus.y - dog.y + 100) / 140)) : 0
    const happy = phase === "pat" || phase === "found" || phase === "shake"
    const ink = "#7d3634", cream = "#fff1d9", wine = "#72142f"
    const fur = grad(0, -72, 0, -3, "#fffcee", cream, "#f1bf98")
    const red = grad(-20, -50, 18, -15, "#fa5850", "#c62436", "#8d1731")
    const w = Math.sin(t * (happy || run ? 15 : 6))
    const breathing = reduced ? 0 : Math.sin(t * 3) * 1.7
    c.save()
    c.lineCap = c.lineJoin = "round"
    c.translate(dog.x, dog.y)
    c.scale(0.82, 0.82)
    if (phase === "shake" && !reduced) c.rotate(Math.sin(elapsed * 42) * (1 - elapsed) * 0.18)

    const bob = run ? Math.abs(step) * -6 : 0
    at(0, bob, 0, () => {
      // Far legs, curved tail and the two separately planted forepaws.
      const side = fast ? -dog.dir : 1
      at(side * 25, -36, -0.25 + w * 0.48, () => {
        curve("M0 7 C44 23 70 -15 41 -28 Q30 -32 29 -20 Q29 -12 36 -11 Q28 0 4 -6Z", cream, ink, 2.6)
        curve("M36 -11 C25 -16 28 -32 41 -28 Q56 -24 54 -7 Q43 -17 36 -11", "#ad2c42")
      }, side, 1)
      for (const s of [-1,1]) {
        at(s * 30, -34, -s * (0.42 + pawWave * 0.79), () => {
          oval(0, 13, 13, 18, "#f3c39d", ink, 2.4)
        })
      }
      oval(0, -41 + breathing / 2, 43, 36, fur, ink, 2.8)
      oval(1, -33, 30, 23, "#fff8e6")
      for (const s of [-1,1]) {
        const swing = held ? 0.86 + pawWave * s * 0.68 : hop ? 0.9 : 0.12 + pawWave * 0.8
        const wave = (phase === "pat" && s === -1) || (phase === "help" && s === dog.dir)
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
        at(-2,-48,0.04*w, () => {
          curve("M1 1 C-38 -12 -8 -57 26 -38 C49 -25 25 -5 23 -18 C13 -35 3 -8 19 -3 Q13 4 1 1Z",
            grad(-15,-30,20,0,"#ff5b4b","#c82336","#891731"),wine,2.8)
          curve("M-13 -16 Q-8 -43 17 -37 Q-4 -34 -13 -16", "#ffb5a0")
          oval(-5,-29,5,2.2,"#fff8ed",null,0,-0.7)
        })
      })
      if (!rest && !sniff) at(0, -44, -0.15, () => {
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

  return { pup, toy, basket, shapes }
})()
if (typeof module !== "undefined") module.exports = BeanArt
