const BeanTreasures = (() => {
  const { stones, sparks, dunes, stages, lanes } = BeanTrail
  const ink = "#713c35", cream = "#fff3c8", gold = "#ffbf39"
  function glow(c,x,y,r,fill) {
    const g = c.createRadialGradient(x,y,0,x,y,r)
    g.addColorStop(0,fill)
    g.addColorStop(1,"#ffeb9400")
    BeanArt.shapes(c).oval(x,y,r,r,g)
  }
  function star(c,x,y,size,color) {
    const { at, curve } = BeanArt.shapes(c)
    at(x,y,0,()=>curve("M0 -13L3 -4L12 0L3 3L0 13L-3 3L-12 0L-3 -4Z",color,"#fffad9",1.6),size,size)
  }
  function gift(c,id,x,y,size=1) {
    const { at, curve, grad, oval } = BeanArt.shapes(c)
    at(x,y,0,()=>{
      c.lineJoin=c.lineCap="round"
      if (id==="brook") {
        curve("M0 -23Q-7 -52 3 -53L8 -51L4 -23", "#a66133",ink,2.7)
        curve("M1 -40Q18 -61 39 -40Q22 -24 1 -40", "#92bd4f","#475742",2.3)
        curve("M-34 -14Q-42 26 0 42Q41 24 33 -14Z",grad(-30,-4,35,21,"#f39a44","#ffce6a","#c86832"),ink,3)
        curve("M-41 -11C-47 -49 44 -49 41 -11Q37 -2 30 -10Q20 0 10 -10Q1 0 -10 -10Q-20 0 -29 -10Q-35 -4 -41 -11Z",
          grad(0,-38,0,-5,"#a7643a","#834131"),ink,3)
        curve("M-24 -22L-13 -16L0 -25L12 -16L23 -24",null,"#d79757",3)
        curve("M-11 33V15C-11 -2 12 -2 12 15V33Z","#a45332",ink,2.4)
        oval(5,20,2.5,2.5,gold)
        oval(-20,6,6,6,cream,ink,2)
        oval(21,6,6,6,cream,ink,2)
      } else if (id==="glade") {
        glow(c,0,4,65,"#fff16ed9")
        curve("M-16 -36L-16 -19C-46 -6 -41 43 -5 43H9C44 43 44 -8 16 -19V-36Z",
          grad(-31,-8,33,24,"#b9feea","#316b99","#443c87","#62e2cb"),"#3c385f",3)
        curve("M-13 -32L-15 -48H15L12 -32","#ce7e4e",ink,2.5)
        curve("M-21 -35Q-22 -40 -11 -39H16Q24 -37 19 -28H-18Z",cream,ink,2)
        curve("M-27 0L-22 -9M-22 28Q-15 36 0 36",null,"#fffce5",3.2)
        star(c,2,6,1.1,gold)
        star(c,18,20,0.46,cream)
        star(c,-12,-9,0.52,cream)
        oval(-12,20,3,3,gold)
      } else if (id==="sand") {
        for(let j=-3;j<=3;j++) at(0,27,j*0.355,()=>{
          curve("M-6 3C-9 -12 -30 -62 -4 -66C25 -72 9 -12 5 2Z",
            grad(0,-66,0,0,j%2?"#ffe7ab":"#fff0d4","#ff9380","#eb6279"),"#a1464e",2.4)
          oval(-3,-54,3,7,"#fffce6")
        })
        curve("M-27 26Q-5 15 27 26Q14 47 -27 26Z","#ed657c",ink,2)
        oval(0,21,13,13,grad(-5,13,6,32,"#ffffff","#ffe9c1","#d899b9"),"#9e4b55",2)
        oval(-3,17,4,4,"white")
      } else if (id==="harbor") {
        curve("M-40 33Q-25 16 0 23Q33 16 40 33Q-4 54 -40 33Z","#5794a4",ink,2.7)
        curve("M-20 31L-12 -14H12L21 31Z",cream,ink,3)
        curve("M-16 5L13 -8L16 7L-19 20Z","#eb4c48",ink,2)
        curve("M-15 -13V-35H15V-12Z",gold,ink,2.5)
        curve("M-23 -34L0 -53L23 -34Z","#e75346",ink,3)
        curve("M-20 -13H20M0 30V22",null,ink,6)
        glow(c,0,-24,27,"#ffffb9")
        oval(0,-24,6,6,"#fffed9")
      }
    },size,size)
  }

  function shelf(c,id) {
    const { at, curve, oval } = BeanArt.shapes(c)
    at(162,97,0,()=>{
      curve("M-69 -51Q-69 -60 -58 -60H58Q69 -60 69 -51V42H-69Z","#ffcf85",ink,3)
      curve("M-61 -51H61V36H-61Z","#fff2ce","#ad633b",2)
      oval(0,29,49,7,"#a2593638")
      curve("M-80 31H80V40L72 45H-73L-80 39Z","#d68343",ink,3)
      curve("M-78 34H78",null,"#ffdd8b",4)
      gift(c,id,0,-6,0.81)
      star(c,-44,-23,0.57,gold)
      star(c,43,-5,0.44,gold)
    })
  }
  function boat(c,x,y,a) {
    const {at,oval,curve}=BeanArt.shapes(c)
    at(x,y,a,()=>{
      oval(0,16,56,5,"#e6ffebbc")
      curve("M-41 -8L-25 15H24L42 -8L20 -2L2 -33L-18 -3Z","#fffadc",ink,2.5)
      curve("M-41 -8L13 7L41 -8L24 15H-25Z","#ffc17c",ink,2)
      curve("M-12 -7L6 -13L10 -1L-8 4Z","#f36259",ink,1.7)
      curve("M-10 -7L-1 -4L6 -12",null,cream,2)
    })
  }
  function paint(c,s,reduced) {
    const r = s.trip, m = r.move, id = r.path
    const t = reduced ? 0 : s.t
    const {at,oval,curve,grad} = BeanArt.shapes(c)
    const n = r.used.length
    c.save()
    c.lineJoin=c.lineCap="round"
    if (r.route==="woods") {
      for(let j=0;j<15;j++) {
        const x=(221+j*139+Math.sin(t*0.8+j)*38)%940
        const y=85+(j*37)%228+18*Math.cos(t+j)
        if (id==="glade") {
          glow(c,x,y,14,"#fff469ac")
          oval(x,y,2.5,2.5,"#fff8a3")
        } else at(x,y,t+j,()=>oval(0,0,6,2.6,j%2?"#ffca58b0":"#fff9bbc0"))
      }
    } else {
      for(let i=0;i<10;i++) {
        const x=55+i*92, y=209+Math.sin(i*8)*49+Math.sin(t*1.6+i)*5
        oval(x,y,18+Math.cos(i+t*2)*11,1.7,"#fffbe7bb")
      }
    }
    if (id==="brook") {
      for (let i=0;i<24;i++) {
        const u = (t*0.56+i*0.177)%1
        const spread = i%2 ? 1 : -1
        oval(500+spread*(35+(i%6)*13+72*u),267+u*164,4+(i%5)*3,2,"#e7ffff80")
      }
      stones.forEach(([x,y],j)=>{
        at(x,y,0,()=>{
          oval(0,15,83+Math.sin(t*3+j)*5,13,"#e7fff59c")
          curve("M-62 8Q-66 -10 -32 -17Q16 -27 51 -12Q68 -7 63 11Q50 25 -42 22Z",
            grad(0,-9,0,25,"#abba99","#507779"),"#3c605e",2.8)
          oval(0,-6,62,14,j<=n?"#a6ca70":"#e9e4b8","#456555",2.2)
          oval(-20,-11,26,3,"#ffffd0a8")
          if(j>0 && j<=n) {
            oval(0,-4,8,5,"#638354")
            for(let k=-1;k<=1;k++)oval(k*9,-12+2*Math.abs(k),3,3,"#638354")
          }
        })
      })
    } else if (id==="glade") {
      for(let i=0;i<3;i++) {
        const [x,y]=sparks[i]
        const done = r.used.includes(i)
        const u = done ? 1 : m?.i===i ? Math.max(0,(m.age-m.duration)/0.61) : 0
        const X = x + (766+(i-1)*43-x)*u
        const Y = y + (126+Math.abs(i-1)*26-y)*u - 267*u*(1-u)
        glow(c,X,Y,70+Math.sin(t*4+i)*13,"#fff06bba")
        at(X,Y+4*Math.sin(t*3+i),0,()=>{
          if(done || u>0) return star(c,0,0,1.5,gold)
          for(const d of [-1,1]) oval(d*17,-8,16,9,"#dcfff6c9","#5eb1a0",2,d*(-0.35+0.23*Math.cos(t*17)))
          oval(0,8,12,14,"#ffe967",ink,2)
          oval(0,-8,11,9,"#513444",ink,2)
          for(const d of [-1,1])oval(d*4,-8,2,2,"white")
          oval(-3,4,4,4,"#ffffc9")
        })
      }
    } else if (id==="sand") {
      dunes.forEach(([x,y],i)=>at(x,y,0,()=>{
        const j=r.used.indexOf(i)
        const dig=m?.i===i && m.age>=m.duration
        if (j>=0 || dig) {
          oval(0,6,58,13,"#c88552",ink)
          oval(2,10,47,8,"#f9c576")
          if(dig) for(let k=0;k<9;k++){
            const u=(t*2+k/9)%1
            oval(20+55*u,6-180*u*(1-u),6*(1-u),5*(1-u),"#f3b25e","#c58545",1)
          }
          else if (i===r.shell) gift(c,id,8,-22,0.64)
          else if (j===0) {
            for(const d of [-1,1]) {
              curve("M0 -11L"+d*26+" -24M0 -3L"+d*26+" 6",null,ink,3)
              oval(d*26,-23+3*Math.cos(t*6),9,8,"#ff7654",ink,2)
              oval(d*8,-22,5,8,cream,ink,2)
              oval(d*8,-25,2,3,ink)
            }
            oval(0,-8,20,11,"#ff6451",ink,2)
            curve("M-5 -9Q0 -3 5 -9",null,ink,2)
          } else oval(8,-2,20,14,"#97abaf",ink)
        } else {
          oval(0,5,63,10,"#c57c4778")
          curve("M-58 5Q-25 -60 21 -34Q37 -25 58 4Q-9 17 -58 5",
            grad(0,-37,0,12,"#ffecb3","#f3ad5c"),"#ae5e32",2.6)
          for (let k=0;k<5;k++)oval(k*11-20,-5-Math.sin(k)*7,2,2,"#d88541")
          if(i===r.shell) for(let k=0;k<3;k++){
            const u=(0.55*t+k/3)%1
            oval(13*Math.sin(7*u),-38-43*u,5+3*u,5+3*u,"#d7ffff8c","#fff",2)
          }
        }
      }))
    } else if(id==="harbor") {
      for(let j=0;j<3;j++) {
        const x=stages[j+1], good=r.safe[j]
        at(x,lanes[1-good],0,()=>{
          oval(0,5,44,6,"#d2fff6")
          curve("M-32 5L-16 -21L1 -29L13 -18L19 -22L34 6Z","#62717c","#3a4858",2.8)
          curve("M-27 -2L-15 -20L-2 -25L-9 -14Z","#afb1aa")
        })
        if(j>=n) at(x+19,lanes[good]+3*Math.sin(t*3+j),0,()=>{
          oval(0,14,21,4,"#d4fdf4")
          curve("M-12 11L-8 -15H7L14 11Z","#ff6857",ink,2)
          curve("M-7 -4H7",null,cream,6)
          oval(0,-19,5,5,"#fff35d",ink,2)
        })
      }
      const u=m?m.age/m.duration:0
      const start=n?lanes[r.used[n-1]]:209
      const y=m?start+(lanes[m.i]-start)*u:start
      boat(c,s.dog.x+BeanTrail.lead,y+Math.sin(t*4)*3,Math.sin(t*3)*0.08)
    }
    const dog=s.dog
    const base=id==="brook" && m ? m.startY+(m.y-m.startY)*m.age/m.duration:dog.y
    oval(dog.x,base,Math.max(24,48-(base-dog.y)*0.22),8,"#5234264a")
    const focus = m && (id==="glade" ? {x:m.x+46,y:sparks[m.i][1]} : {x:m.x+45,y:m.y-62})
    BeanArt.pup(c,s,focus,reduced)
    if(r.done) {
      const x = dog.x>495 ? dog.x-155 : dog.x+155, y=dog.y-119+4*Math.sin(t*3)
      const k = reduced ? 1 : Math.min(1,r.time*4)
      at(x,y,0,()=>{
        glow(c,0,0,95,"#ffef83dd")
        oval(0,0,63,63,"#fff8ddee","#a45c39",3)
        oval(0,0,56,56,null,"#f2c367",2)
        gift(c,id,0,1)
        for (let i=0;i<6;i++) star(c,76*Math.cos(i*1.047),76*Math.sin(i*1.047),0.75+Math.sin(t*3+i)*0.26,gold)
      },k,k)
    }
    c.restore()
  }
  return { paint, gift, shelf }
})()
