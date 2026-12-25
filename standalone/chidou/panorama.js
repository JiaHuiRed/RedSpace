// Static scenery uses field coordinates, including extra sky and ground for portrait windows.
const BeanPanorama = (() => {
  function paint(c, route, path, night) {
    const { oval, at, curve, grad, paint } = BeanArt.shapes(c)
    const sea = route === "coast", dark = night || path === "glade"
    const shade = (sun, moon) => dark ? moon : sun
    const ink = shade("#774b36","#292349")
    const milk = shade("#fff9d6","#d5def9")
    const coral = shade("#ed5b42","#c44365")
    const mint = shade("#a4d46a","#428083")
    const green = shade("#4b995d","#24556a")
    const pine = shade("#305e4c","#193951")
    const water = shade("#4cbdc8","#316892")
    const foam = shade("#fffde5","#b0e9f8")
    let seed = 914
    const rand = () => (seed=seed*16807%2147483647)/2147483647
    function box(x,y,w,h,r,fill,edge,width=2) {
      const p = new Path2D()
      p.roundRect(x,y,w,h,r)
      paint(p,fill,edge,width)
    }
    function light(x,y,r,col) {
      const g=c.createRadialGradient(x,y,0,x,y,r)
      g.addColorStop(0,col)
      g.addColorStop(1,"#fff8cf00")
      oval(x,y,r,r,g)
    }
    function cloud(x,y,s) {
      at(x,y,0,()=>{
        curve("M-100 7Q-106 -6 -77 -9Q-67 -22 -47 -18Q-29 -57 6 -31Q20 -16 17 -9Q43 -25 59 -5Q99 -8 100 8Q66 21 -94 13Z",shade("#fffcdf","#a7acdf67"))
        oval(-108,21,21,3,milk)
        oval(75,22,37,2.4,milk)
      },s,s)
    }
    function tuft(x,y,s) {
      at(x,y,0,()=>{
        curve("M-13 0Q-25 -19 -6 -6Q-6 -25 2 -7Q20 -25 10 -6Q30 -9 16 3Z",green)
        curve("M-7 0Q-14 -8 -1 -2Q4 -14 6 -1L15 -3L9 2Z",mint)
      },s,s)
    }
    function flower(x,y,s,color) {
      at(x,y,rand(),()=>{
        for (let i=0;i<5;i++) {
          c.rotate(Math.PI*2/5)
          oval(0,-5,4,6,color)
        }
        oval(0,0,4,4,"#ffba46")
      },s,s)
    }
    function fir(x,y,s,tint) {
      at(x,y,0,()=>{
        box(-4,-76,8,83,3,tint)
        for (let i=0;i<3;i++) at(0,-i*32,0,()=>{
          curve("M0 -82Q23 -37 48 -7L32 -10L41 1Q26 -2 19 -6Q8 1 -16 -4L-36 1L-29 -8L-48 -5Q-23 -39 0 -82",tint)
        },1-i*0.19,1)
      },s,s)
    }
    function crown(x,y,s) {
      at(x,y,0,()=>{
        for (let i=0;i<12;i++) {
          const a = i*Math.PI/6, X=73*Math.cos(a), Y=49*Math.sin(a), r=32+23*rand()
          oval(X,Y,r,r,pine)
          oval(X-2,Y-9,r*0.91,r*0.92,green)
          oval(X-3,Y-23,r*0.77,r*0.57,mint)
        }
        oval(0,-20,85,48,green)
        for(let i=0;i<46;i++) oval(rand()*174-87,rand()*80-68,8,4,mint,null,0,rand()-0.4)
      },s,s)
    }
    function oak(x,y,s,hollow) {
      at(x,y,0,()=>{
        const bark=shade("#9e593c","#593859")
        curve("M-85 3Q-28 -11 -42 -128L-111 -194L-102 -201L-41 -162L-51 -260H36L34 -185L109 -241L117 -229L35 -146Q22 -22 85 2Q57 11 21 4L-10 15L-32 3Z",
          grad(-54,-90,38,-87,bark,shade("#ce8050","#885975"),bark),ink,3.4)
        curve("M-43 -13Q-17 -42 -30 -126L-20 -198M-6 -159Q-16 -109 2 -98M24 -139Q5 -119 20 -83M-36 -150L-71 -176M33 -36L53 -7",null,ink,3.2)
        crown(12,-273,1.6)
        crown(-104,-217,0.93)
        crown(124,-250,0.94)
        if (hollow) {
          oval(-6,-51,37,50,bark,ink,3)
          oval(-7,-49,30,41,grad(0,-85,0,-19,"#24182d","#733943"),ink,3)
          oval(-13,-54,3.5,5,"#ffda77")
          oval(3,-54,3.5,5,"#ffda77")
          for(let j=0;j<3;j++)tuft(22*j-30,-8,1)
          for(const k of [-1,1]) at(k*55,-14,0.23*k,()=>{
            box(-6,-21,12,25,5,milk,ink)
            curve("M-21 -16Q-24 -31 -4 -39Q8 -46 22 -17Q2 -11 -21 -16Z",coral,ink,2)
            oval(0,-30,7,5,milk)
            oval(-13,-23,3,3,milk)
          })
        }
      },s,s)
    }
    function lighthouse(x,y,s) {
      at(x,y,0,()=>{
        curve("M-123 3Q-109 -26 -90 -23T-55 -41Q-41 -78 -8 -57Q23 -63 48 -32Q66 -44 84 -19Q117 -20 123 3Z",
          shade("#668782","#4e4d74"),ink,2.6)
        curve("M-75 -35Q-61 -46 -33 -54L37 -54Q72 -50 78 -27Q32 -43 -18 -35T-75 -35",green)
        curve("M-38 -43L-23 -176H22L38 -43Z",milk,ink,3)
        curve("M-31 -110L27 -135L31 -106L-35 -79ZM-26 -157L14 -174H23L25 -160L-29 -136Z",coral,ink,2)
        box(-9,-71,18,28,6,ink)
        box(8,-107,9,15,4,"#ffe47c",ink)
        box(-22,-214,44,40,5,"#ffda65",ink,3)
        curve("M-32 -211L0 -240L32 -211Z",coral,ink,3.2)
        curve("M-12 -209V-180M12 -209V-180M-31 -176V-190H31V-176",null,ink,2.4)
        box(-37,-179,74,10,3,coral,ink)
        oval(0,-239,6,6,"#ffbc47",ink)
        light(0,-198,night ? 74:33,"#fff99cc9")
        oval(0,-197,7,9,"#ffffdf")
        box(38,-48,53,26,2,milk,ink)
        curve("M31 -47L62 -68L98 -47Z",coral,ink,2)
        box(58,-38,10,16,2,ink)
      },s,s)
    }
    function bank(x,y,s) {
      at(x,y,0,()=>{
        for(let i=0;i<28;i++)tuft(i*14,Math.sin(i)*5,1.18)
        curve("M-11 1Q156 -19 307 0Q391 5 371 87C388 160 280 162 370 280L380 640H-15Z",grad(0,0,0,122,green,mint,green),pine,2.5)
        curve("M-4 33Q211 6 337 46Q388 61 351 120Q182 113 -4 225Z",shade("#f3cd82","#746177"))
        for(let i=0;i<27;i++)oval(rand()*324,45+rand()*47,5+rand()*13,2,"#ffebaa6b")
      },s,1)
    }
    c.save()
    c.lineJoin=c.lineCap="round"
    c.fillStyle=dark?grad(0,-100,0,236,"#142146","#46558f","#ed9a8d") :
      grad(0,-93,0,217,sea?"#57bde6":"#77d5cd",sea?"#acebf5":"#bbe8c4","#fff0bb")
    c.fillRect(0,-416,960,1280)
    if (dark) for(let i=0;i<118;i++) oval(rand()*960,rand()*315-177,1.5,1.5,"#fff0c7b0")
    const sun = sea ? 560:457
    light(sun,41,152,"#fff599c9")
    oval(sun,41,37,37,dark?"#fff1b1":"#fff8ca")
    if (dark) oval(sun+12,30,30,30,"#45497f")
    cloud(123,52,1.12)
    cloud(402,81,0.78)
    cloud(773,40,1.28)
    if (sea) {
      curve("M0 172V106Q71 65 123 124Q187 75 252 119L350 166Z",shade("#71afb5","#4b527f"))
      curve("M0 184V119Q90 76 165 148L230 178ZM466 165Q502 126 533 148Q580 117 646 165",shade("#52969b","#384a75"))
      const harbor=path==="harbor", tide=harbor?142:166
      c.fillStyle=grad(0,tide,0,329,shade("#389fc0","#283e74"),water,shade("#97efd2","#59a8b1"))
      c.fillRect(0,tide,960,746)
      for(let i=0;i<160;i++) {
        const x=rand()*960,y=tide+rand()*186
        oval(x,y,4+rand()*22,1+rand()*1.4,Math.abs(x-sun)<65+rand()*67?"#fff6caba":"#edffff63")
      }
      lighthouse(harbor?870:794,harbor?183:213,harbor?0.73:0.92)
      for(let i=0;i<5;i++) at(307+i*69,23+(i*29)%60,Math.sin(i)*0.4,()=>{
        curve("M-12 -5Q-3 -6 0 2Q3 -5 12 -6",null,ink,2.6)
      })
      c.fillStyle=grad(0,303,0,526,shade("#f2bd76","#835c71"),shade("#ffe5a3","#b58a92"),shade("#f2be74","#745779"))
      curve("M0 260Q117 321 262 295T542 307Q633 336 758 309T960 315V879H0Z",c.fillStyle,foam,8)
      curve("M0 277Q117 338 262 312T542 324Q633 353 758 326T960 332",null,"#ffeca680",7)
      for(let i=0;i<306;i++) {
        const x=rand()*960,y=342+rand()*280
        oval(x,y,1+rand()*6,1+rand()*1.6,i%3?"#ae68552f":"#ffffcd99")
      }
      if (!harbor) {
        at(64,302,-0.22,()=>{
          box(-4,-144,8,148,3,milk,ink)
          curve("M-126 -90Q-69 -168 0 -146Q78 -161 126 -90Q97 -63 68 -89Q35 -63 0 -89Q-34 -63 -67 -89Q-103 -67 -126 -90",milk,ink,2)
          curve("M-66 -89Q-36 -145 0 -146Q45 -164 126 -90Q98 -66 68 -89Q36 -143 0 -146V-89Q-31 -66 -66 -89",coral,ink,1.8)
          oval(0,-149,8,6,coral,ink)
        })
        at(896,341,0.28,()=>{
          curve("M-14 -30H14L12 -5Q6 0 -10 -3Z",coral,ink,2)
          box(-19,-34,38,8,4,"#ffd159",ink)
          curve("M-12 -29Q-5 -5 12 -29",null,milk,3)
        },1.45,1.45)
      }
      for (const [j,x] of [38,116,304,711,851,910].entries()) at(x,452+Math.cos(4*j)*32,j*2,()=>{
        curve("M0 -15L4 -4L15 -4L6 3L10 14L0 7L-11 14L-7 3L-15 -4L-4 -5Z",j%2?milk:"#fa9574","#b15b42",1.5)
        oval(0,0,3,3,"#ffd679")
      })
    } else {
      curve("M0 254V118Q132 38 302 147Q373 95 447 139Q523 64 679 141Q830 40 960 124V254Z",shade("#8abfa1","#3a587a"))
      for (let i=0;i<46;i++) fir(i*24,222+Math.sin(i/4)*29,0.48+0.52*rand(),i%2?shade("#669f83","#275175"):shade("#75b996","#345d81"))
      c.fillStyle=grad(0,202,0,512,green,mint,shade("#559c64","#1a3853"))
      c.fillRect(0,200,960,672)
      for(let i=0;i<27;i++) fir(i*42,244+20*rand(),0.56+0.78*rand(),i%3?pine:green)
      if (path==="brook") {
        curve("M435 170Q537 158 592 200Q625 247 764 280L837 357L989 576V887H-34V527Q361 280 421 246Z",
          grad(0,194,0,440,shade("#338da0","#2d4878"),water,shade("#7ce2cf","#618bb2")))
        for (let i=0;i<40;i++) oval(332+320*rand(),262+rand()*200,rand()*28,2,"#e0fff385")
        for(let i=0;i<8;i++) oval(395+i*31,176,27,36,i%2?pine:green)
        curve("M431 150Q505 139 555 153L581 264H406Z",grad(0,154,0,258,water,foam))
        for(let i=0;i<8;i++){
          oval(435+i*16,209,2+rand()*3,28+13*rand(),"#ffffff9c")
          oval(400+i*26,264+rand()*8,32,15+rand()*12,foam)
        }
        for(let k=0;k<18;k++) {
          const x = 392+k*12
          oval(x,275+Math.sin(k*4)*4,7+rand()*9,3+rand()*7,"#fffee9bc")
          oval(x,256-rand()*12,1.3+rand()*4,1.8+rand()*3,"#ffffffb5")
        }
        bank(-180,299,1)
        bank(1148,267,-1)
      } else {
        curve("M552 212C441 245 380 259 523 285Q889 352 1019 564L-75 648V339C133 305 419 310 403 279Q382 246 552 212",
          grad(0,217,0,510,shade("#e4bc76","#69628e"),shade("#ffe29a","#847396"),shade("#e2b271","#4c466e")))
        for(let j=0;j<58;j++) oval(49+870*rand(),350+rand()*113,rand()*16,rand()*4,"#fff1bf55")
      }
      oak(36,250,1.29,false)
      oak(path==="glade"?782:873,285,1.07,true)
      for (let i=0;i<45;i++) {
        const x=rand()*960,y=237+rand()*70
        if(x>219 && x<788) continue
        tuft(x,y,0.9+rand())
        flower(x,y-7,0.55+rand()*0.47,i%3?milk:"#ffad55")
      }
      for(let i=0;i<36;i++) {
        if(path==="brook" && i>6 && i<27) continue
        if(i>6 && i<26 && i%4!==0) continue
        tuft(i*29,466+21*Math.sin(i),1.9)
        flower(i*29,461+21*Math.sin(i),1+rand(),i%2?"#f4936e":"#fff5a6")
      }
      for(let i=0;i<4;i++)at(212+i*210,-65,0.35,()=>{
        curve("M0 0H66L111 407H-40Z",grad(0,0,0,405,"#fff2b500","#fff2b528","#fff5af00"))
      })
    }
    c.restore()
  }
  return { paint }
})()
