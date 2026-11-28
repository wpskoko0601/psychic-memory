// @ts-nocheck
// 决策核心 · JevTorus 信息球（托罗斯圆环）—— 零依赖 canvas 实现。
// 移植自菜园 dashboard_src.html @ commit 6641e29；2026-10-31 从原型 HTML 恢复并修复：
//   ① 容器隐藏时空转 rAF 白烧 CPU → 改 setTimeout 降频重试；
//   ② resize 监听注册后从不解绑 → 存句柄，destroy 里 removeEventListener。
// mount 第一个参数必须是 <canvas> 元素本体，传容器 div 会抛 getContext is not a function。
const JevTorus = (function(){

  const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));

  /* ── 环面几何常量 ── */
  const TU = 84;              // 大圆分段（越多越圆滑，代价是四边形数）
  const TV = 26;              // 截面分段
  const R2K = 0.26;           // 管半径 / 大圆半径（管细 → 环洞更大）

  /* ── 电流脉冲参数（3 条，沿环带同向推进）── */
  const PULSE_N  = 3;
  const PULSE_SP = 0.55;      // 圈/秒，与自转独立 → "数据在球面上流动"
  const PULSE_LEAD = 0.030;   // 亮前沿宽度
  const PULSE_TAIL = 0.16;    // 拖尾长度
  const PULSE_GAIN = 0.92;    // 亮度增益上限

  /* ── 热力配色：青 → 绿 → 黄 → 橙 → 红（中心核/高光用）── */
  const HEAT = [
    [0.00,   8, 120, 170],
    [0.25,  34, 211, 238],
    [0.45,   0, 224, 138],
    [0.65, 251, 191,  36],
    [0.82, 251, 146,  60],
    [1.00, 255,  51,  85],
  ];
  function heat(t){
    t = clamp(t,0,1);
    for(let i=1;i<HEAT.length;i++){
      if(t<=HEAT[i][0]){
        const a=HEAT[i-1], b=HEAT[i];
        const k=(t-a[0])/Math.max(1e-6,(b[0]-a[0]));
        return [ a[1]+(b[1]-a[1])*k, a[2]+(b[2]-a[2])*k, a[3]+(b[3]-a[3])*k ];
      }
    }
    return [HEAT[5][1],HEAT[5][2],HEAT[5][3]];
  }

  /* ── 环面色带（循环彩虹）：色相沿大圆铺开，缓慢漂移 ── */
  const BAND = [
    [0.00,   0,229,255],
    [0.18,   0,255,157],
    [0.38, 168,255, 60],
    [0.56, 255,160, 40],
    [0.74, 255, 70, 60],
    [0.90, 255, 60,160],
  ];
  function bandCol(t){
    t -= Math.floor(t);
    for(let k=0;k<BAND.length;k++){
      const a=BAND[k], b=BAND[(k+1)%BAND.length];
      const t0=a[0], t1=(k===BAND.length-1)?1.0:b[0];
      if(t>=t0 && t<=t1){
        const k2=(t-t0)/((t1-t0)||1);
        let r,g,bl;
        if(k===BAND.length-1){
          r=a[1]+(BAND[0][1]-a[1])*k2; g=a[2]+(BAND[0][2]-a[2])*k2; bl=a[3]+(BAND[0][3]-a[3])*k2;
        }else{
          r=a[1]+(b[1]-a[1])*k2; g=a[2]+(b[2]-a[2])*k2; bl=a[3]+(b[3]-a[3])*k2;
        }
        return [r,g,bl];
      }
    }
    return [BAND[0][1],BAND[0][2],BAND[0][3]];
  }

  /* 确定性相位函数（非随机：决定浮标出现角度，内容全为真实数据） */
  const rndA=(x)=>{ const s=Math.sin(x*12.9898)*43758.5453; return (s-Math.floor(s))*Math.PI*2; };

  /* ── 预分配缓存（避免每帧 new → 减少 GC 抖动）── */
  const GRID = [];
  for(let i=0;i<=TU;i++){
    GRID.push([]);
    for(let j=0;j<=TV;j++) GRID[i].push({x:0,y:0,z:0,sx:0,sy:0,d:0,h:0.5});
  }
  const QUADS = [];
  for(let i=0;i<TU;i++){
    const uu = i/TU;
    for(let j=0;j<TV;j++) QUADS.push({i:i, j:j, u:uu, d:0, a:null,b:null,c:null,dd:null});
  }

  /* ── 3D 彗尾流粒子池：6 颗沿管面螺旋绕飞 ── */
  const COMETS=[];
  for(let i=0;i<6;i++){
    COMETS.push({
      th: (i/6)*6.283,
      phi: (i*2.399)%6.283,
      vth: 1.85+(i%3)*0.52,
      vphi: 1.15+(i%2)*0.75,
      mag: i>=4, trail: []
    });
  }

  function mount(canvas, opts){
    opts = opts || {};
    const tg = canvas.getContext("2d");

    /* ── 内部状态 ── */
    const ST = {
      conf: 0.5,
      dd: 0,
      running: opts.running !== false,
      names: [],
      sector: [0.5],
      zval:   [0],
    };
    const TAGS = [];              // HUD 浮标池
    let tagQueue = (opts.tags||[]).slice();
    let tagAt = -9, tagSeq = 0;
    let tNow = 0, tRot = 0;
    let alive = true;
    let SPIN = 0;              // 容器隐藏时的降频重试句柄（destroy 要清）
    const DIM = {W:0, H:0, dpr:0};

    function setItems(items){
      items = items || [];
      ST.names  = items.map(it=>it.name||"");
      ST.sector = items.length ? items.map(it=>clamp(it.heat!=null?it.heat:0.5,0,1)) : [0.5];
      ST.zval   = items.length ? items.map(it=>clamp(it.z||0,-1,1)) : [0];
      ST.N = items.length || 1;
    }
    setItems(opts.items);

    function update(patch){
      if(!patch) return;
      if(patch.items) setItems(patch.items);
      if(patch.conf!=null) ST.conf = clamp(patch.conf,0,1);
      if(patch.dd!=null)   ST.dd   = clamp(patch.dd,0,1);
      if(patch.running!=null) ST.running = !!patch.running;
      if(patch.tags) tagQueue = patch.tags.slice();
      if(patch.title!=null) opts.title = patch.title;
      if(patch.sub!=null)   opts.sub   = patch.sub;
      if(patch.subColor!=null) opts.subColor = patch.subColor;
    }

    /* ═══════════════ 主渲染 ═══════════════ */
    function draw(){
      if(!alive) return;
      /* 【修复 2026-10-31】容器隐藏（clientWidth=0）时不能 requestAnimationFrame 空转：
         那样等于每帧一次无意义的回调，页面切走后仍在白烧 CPU。改成 setTimeout 降频重试。 */
      if(!canvas.clientWidth){ if(alive) SPIN = setTimeout(draw, 100); return; }
      const dpr=Math.min(window.devicePixelRatio||1,2);
      const parentEl = canvas.parentElement;
      const cssW=Math.round((parentEl ? parentEl.clientWidth : canvas.clientWidth) - 2);
      const wide = window.innerWidth>=820;
      /* 【2026-11-01 变形修复】fit 模式：画布宽高都取容器实测值，
         位图 = 显示像素（1:1），再也不会被外层 CSS 的 max-width / 固定 height
         二次缩放 ⇒ 圆柱被压成椭圆的那种「球形变形」消失。
         R1 仍按 min(宽,高) 等比推算 ⇒ 只变大小、不变形状。 */
      const fitH = opts.fit && parentEl ? Math.round(parentEl.clientHeight) : 0;
      const H = fitH > 80 ? fitH : (opts.height || (wide ? 400 : 232));
      const W = cssW>0 ? cssW : canvas.clientWidth;

      if(W!==DIM.W || H!==DIM.H || dpr!==DIM.dpr){
        DIM.W=W; DIM.H=H; DIM.dpr=dpr;
        canvas.width=W*dpr; canvas.height=H*dpr;
        canvas.style.width=W+"px"; canvas.style.height=H+"px";
      }
      tg.setTransform(dpr,0,0,dpr,0,0); tg.clearRect(0,0,W,H);

      tNow += 1/60;
      tRot += ST.running ? 0.045 : 0.008;      // 圆环转速：原 0.026≈4秒一圈，提到 0.045≈2.3秒一圈（甲方 2026-11-03 要更带感）

      const NSYM = ST.N;
      const conf = ST.conf;
      const beatHz = 0.18 + (conf-0.5)*0.55;
      const beatPh = (tNow*beatHz) % 1;
      const beat   = Math.exp(-Math.pow((beatPh-0.10)*8, 2));
      const spread = 1 + clamp(ST.dd,0,0.35)*0.5;

      const sizeK = window.innerWidth < 700 ? 0.72 : 0.96;
      /* bottomRoom：画布底部预留空间（v1.1.69 新增，2026-10-31 恢复原版时按 CHANGELOG 1.1.69 补回）。
         原版按 R1 上下对称居中（cy=H/2），但透视把近端（屏幕下方）放大，
         地光椭圆又画在 cy + R1*1.02、垂直半轴 R1*0.714（比环体更低）→ 下半截天然更重，底部被裁。
         只加 height 无效：H 一涨 R1 等比涨，超出比例不变。必须从 H 里先扣掉预留量。 */
      const bottomRoom = opts.fit ? 0 : (opts.bottomRoom != null ? opts.bottomRoom : 0);
      /* fit 模式的球径：整颗球（含轨道环 + 地光）纵向占 2.58R1、重心比几何中心低 0.31R1，
         实测（alpha bbox 量）：整颗球占 2.07R1 高、重心比 cy 低 0.46R1，
         要让「上下都不裁 + 不留大片空边」，R1 取 0.452H、球心上移 0.46R1。
         横向再按 0.60W 兜一道，防止窄栏时轨道环贴边。 */
      const R1 = opts.fit
        ? Math.min(W*0.60, H*1.02) * 0.5 / (1 + R2K)
        : Math.min(W*0.62, H*sizeK - bottomRoom) * 0.5 / (1 + R2K);
      const R2 = R1 * R2K;

      const cx = opts.fit
        ? W/2
        : W/2 + (opts.offsetX != null ? opts.offsetX : (window.innerWidth<700 ? 0 : 28));
      /* fit 模式画布正好等于容器，不再有「下半截被裁」的问题 ⇒ 依上面算好的重心摆球心。 */
      const LIFT = opts.lift != null ? opts.lift : (window.innerWidth<700 ? 14 : 16);
      const cy = opts.fit
        ? H*0.5 - 0.46*R1
        : H/2 + (window.innerWidth<700 ? -8 : 0) - LIFT - bottomRoom/2;

      /* ── 相机：偏航(绕 y) + 斜俯视 ≈33° ── */
      const camYaw   = tRot + 0.62;
      const camPitch = 0.58 + 0.05*Math.sin(tNow*0.23);
      const CAM_Z = 2.95;
      const FOV   = 2.42;
      const cyC = Math.cos(camYaw),   syC = Math.sin(camYaw);
      const cpC = Math.cos(camPitch), spC = Math.sin(camPitch);
      const invR1 = 1 / R1;
      function project(x,y,z){
        const X = x*invR1, Y = y*invR1, Z = z*invR1;
        const rx =  X*cyC + Z*syC;
        const rz = -X*syC + Z*cyC;
        const ry =  Y*cpC - rz*spC;
        const dz =  Y*spC + rz*cpC;
        const zc = dz + CAM_Z;
        const per = FOV / zc;
        return { sx: cx + rx*per*R1, sy: cy + ry*per*R1, d: zc };
      }

      /* ═══ 0.5) 地光 ═══ */
      {
        tg.save();
        tg.translate(cx, cy + R1*1.02); tg.scale(1, 0.34);
        const pool = tg.createRadialGradient(0,0,R1*0.2, 0,0,R1*1.7);
        pool.addColorStop(0,"rgba(255,47,110,0.13)");
        pool.addColorStop(1,"rgba(255,47,110,0)");
        tg.fillStyle=pool; tg.beginPath(); tg.arc(0,0,R1*1.7,0,6.3); tg.fill();
        tg.restore();
      }

      /* ═══ 0.55) 扫描波纹 ═══ */
      {
        for(let w=0;w<2;w++){
          const ph=((tNow%2.6)/2.6+w*0.5)%1;
          const rr=R1*(0.55+ph*1.35);
          const al=0.26*(1-ph)*(ph>0.06?1:ph/0.06);
          if(al>0.005){
            tg.lineWidth=1.2;
            tg.strokeStyle="rgba(120,225,255,"+al.toFixed(3)+")";
            tg.beginPath();
            tg.ellipse(cx,cy,rr,rr*0.42,0,0,6.3);
            tg.stroke();
          }
        }
      }

      /* ═══ 0.6) 平躺轨道环（土星式，球体自然遮挡后半）═══ */
      {
        const RK=1.55, NSEG=96, pts=[];
        for(let k=0;k<=NSEG;k++){
          const a=k/NSEG*Math.PI*2;
          pts.push(project(RK*Math.cos(a)*R1, 0, RK*Math.sin(a)*R1));
        }
        tg.lineWidth=1; tg.strokeStyle="rgba(255,79,160,.20)";
        tg.beginPath();
        for(let k=0;k<=NSEG;k++){ const p=pts[k]; k?tg.lineTo(p.sx,p.sy):tg.moveTo(p.sx,p.sy); }
        tg.stroke();
        tg.strokeStyle="rgba(255,79,160,.09)";
        tg.beginPath();
        for(let k=0;k<=NSEG;k++){
          const a=k/NSEG*Math.PI*2, p=project(RK*1.09*Math.cos(a)*R1, 0, RK*1.09*Math.sin(a)*R1);
          k?tg.lineTo(p.sx,p.sy):tg.moveTo(p.sx,p.sy);
        }
        tg.stroke();
        const canLab = W>=460;
        for(let s=0;s<NSYM && ST.names.length;s++){
          const a0=(s+0.14)/NSYM*Math.PI*2, a1=(s+0.86)/NSYM*Math.PI*2;
          const h=ST.sector[s % ST.sector.length];
          if(h>0.42){
            tg.strokeStyle="rgba(255,60,110,"+(0.22+h*0.55).toFixed(3)+")";
            tg.lineWidth=2.2;
            tg.beginPath();
            let first=true;
            for(let k=0;k<=NSEG;k++){
              const a=k/NSEG*Math.PI*2;
              if(a>=a0 && a<=a1){
                const p=pts[k];
                first? tg.moveTo(p.sx,p.sy) : tg.lineTo(p.sx,p.sy);
                first=false;
              }
            }
            tg.stroke();
          }
          if(canLab && NSYM<=12){
            const am=(s+0.5)/NSYM*Math.PI*2;
            const lp=project(RK*1.13*Math.cos(am)*R1, 0, RK*1.13*Math.sin(am)*R1);
            const dep=clamp(1-(lp.d-(CAM_Z-1.15))/2.30,0,1);
            tg.font="7.5px ui-monospace,SFMono-Regular,monospace";
            tg.textAlign="center"; tg.textBaseline="middle";
            tg.fillStyle="rgba(255,150,190,"+(0.16+dep*0.42).toFixed(3)+")";
            tg.fillText(ST.names[s], lp.sx, lp.sy);
          }
        }
      }

      /* ═══ 0.65) 雷达扫掠 ═══ */
      {
        const sA=tNow*0.42*Math.PI*2;
        const SPAN=1.05, RIN=1.10, ROUT=1.50, NSEG=22;
        for(let k=0;k<NSEG;k++){
          const f1=(k+1)/NSEG;
          const a0=sA-SPAN*(1-k/NSEG), a1=sA-SPAN*(1-f1);
          const pI0=project(RIN*Math.cos(a0)*R1,0,RIN*Math.sin(a0)*R1);
          const pO0=project(ROUT*Math.cos(a0)*R1,0,ROUT*Math.sin(a0)*R1);
          const pI1=project(RIN*Math.cos(a1)*R1,0,RIN*Math.sin(a1)*R1);
          const pO1=project(ROUT*Math.cos(a1)*R1,0,ROUT*Math.sin(a1)*R1);
          tg.fillStyle="rgba(90,235,255,"+(Math.pow(f1,2.0)*0.20).toFixed(3)+")";
          tg.beginPath();
          tg.moveTo(pI0.sx,pI0.sy); tg.lineTo(pO0.sx,pO0.sy);
          tg.lineTo(pO1.sx,pO1.sy); tg.lineTo(pI1.sx,pI1.sy);
          tg.closePath(); tg.fill();
        }
        const hI=project(RIN*Math.cos(sA)*R1,0,RIN*Math.sin(sA)*R1);
        const hO=project(ROUT*Math.cos(sA)*R1,0,ROUT*Math.sin(sA)*R1);
        tg.strokeStyle="rgba(160,248,255,0.55)"; tg.lineWidth=1.4;
        tg.beginPath(); tg.moveTo(hI.sx,hI.sy); tg.lineTo(hO.sx,hO.sy); tg.stroke();
        tg.fillStyle="rgba(220,252,255,0.9)";
        tg.beginPath(); tg.arc(hO.sx,hO.sy,2.2,0,6.3); tg.fill();
      }

      /* ═══ 1) 生成网格点（每 1/NSYM 扇区 = 一只标的）═══ */
      for(let i=0;i<=TU;i++){
        const u = i/TU*Math.PI*2;
        const cu=Math.cos(u), su=Math.sin(u);
        const sec = Math.floor(i/TU*NSYM) % NSYM;
        const heatV = ST.sector[sec];
        const zv    = ST.zval[sec];
        for(let j=0;j<=TV;j++){
          const v = j/TV*Math.PI*2;
          const cv=Math.cos(v), sv=Math.sin(v);
          const rr = R1 + R2*cv;
          const g = GRID[i][j];
          g.x = rr*cu;
          g.y = R2*sv;
          g.z = rr*su;
          const bias = 0.5 + 0.42*cv + zv*0.16 + 0.16*sv*spread;
          g.h = clamp(heatV*0.70 + bias*0.38 - 0.10, 0, 1);
          const pr=project(g.x,g.y,g.z);
          g.sx=pr.sx; g.sy=pr.sy; g.d=pr.d;
        }
      }

      /* ═══ 2) 深度排序（画家算法）═══ */
      for(const q of QUADS){
        const a=GRID[q.i][q.j], b=GRID[q.i+1][q.j],
              c=GRID[q.i+1][q.j+1], d=GRID[q.i][q.j+1];
        q.d = (a.d+b.d+c.d+d.d)*0.25;
        q.a=a; q.b=b; q.c=c; q.dd=d;
      }
      QUADS.sort((p,q)=>q.d-p.d);

      /* ═══ 2.5) 细电流：沿大圆相对而行的两条细线 ═══ */
      {
        const CSN = 2, CSPD = 0.62, CTL = 0.26, CHEAD = 0.045, CSTEP = 100;
        for(let ci=0; ci<CSN; ci++){
          const cph = (tNow*CSPD + ci*0.5) % 1;
          let prev = null;
          for(let k=0;k<=CSTEP;k++){
            const f = k/CSTEP;
            const a = cph*Math.PI*2 - CTL*2*Math.PI*f;
            const p = project(R1*Math.cos(a), 0, R1*Math.sin(a));
            if(prev && Math.max(prev.d, p.d) < CAM_Z){
              const tailF = 1 - f;
              const headF = f < CHEAD ? Math.exp(-Math.pow((CHEAD-f)/CHEAD*2.6,2)) : 0;
              const al = Math.max(0.03*tailF, headF) * 0.90;
              tg.strokeStyle="rgba(190,204,255,"+al.toFixed(3)+")";
              tg.lineWidth = 0.7 + (f<CHEAD?1.5:0) + tailF*0.7;
              tg.beginPath(); tg.moveTo(prev.sx,prev.sy); tg.lineTo(p.sx,p.sy); tg.stroke();
            }
            prev = p;
          }
          const hp = project(R1*Math.cos(cph*Math.PI*2), 0, R1*Math.sin(cph*Math.PI*2));
          if(hp.d < CAM_Z + 0.25){
            tg.fillStyle="rgba(245,252,255,0.95)";
            tg.beginPath(); tg.arc(hp.sx,hp.sy,2.4,0,6.3); tg.fill();
            tg.fillStyle="rgba(180,235,255,0.30)";
            tg.beginPath(); tg.arc(hp.sx,hp.sy,5.5,0,6.3); tg.fill();
          }
        }
      }

      /* ═══ 3) 逐格描网（屏幕空间光照 + 电流脉冲）═══ */
      const LX = -0.52, LY = -0.62;
      const pulseT = tNow * PULSE_SP;
      const pulsePh = [
        (pulseT          ) % 1,
        (pulseT + 1/3    ) % 1,
        (pulseT + 2/3    ) % 1,
      ];

      for(const q of QUADS){
        const a=q.a,b=q.b,c=q.c,d=q.dd;
        const e1x=b.sx-a.sx, e1y=b.sy-a.sy;
        const e2x=d.sx-a.sx, e2y=d.sy-a.sy;
        const sN = e1x*e2y - e1y*e2x;
        const m  = Math.hypot(e1x,e1y) || 1;
        const nX = -e1y/m, nY = e1x/m;
        const isFront = sN < 0;
        const facing = isFront ? 1 : 0.45;
        let diff = clamp(nX*LX + nY*LY, -1, 1);
        diff = clamp(diff*0.5+0.5, 0, 1);
        const shade = (0.78 + diff*0.52) * facing;

        const hAvg = (a.h+b.h+c.h+d.h)*0.25;
        const band = bandCol(q.u + tNow*0.006);
        const hotK = 0.78 + 0.60*clamp((ST.sector[Math.floor(q.u*NSYM)%ST.sector.length]-0.45)/0.55,0,1);
        const col = [ band[0]*hotK, band[1]*hotK, band[2]*hotK ];
        const zN = clamp((q.d - (CAM_Z-1.15)) / 2.30, 0, 1);
        const depthFade = 1.0 - zN*0.60;

        /* 电流脉冲：陡亮前沿 + 平方拖尾 */
        let pk = 0;
        for(let k=0;k<PULSE_N;k++){
          let du = q.u - pulsePh[k];
          du -= Math.round(du);
          if(du >= 0){
            if(du < PULSE_LEAD){ pk = Math.max(pk, 1 - du/PULSE_LEAD); }
          }else{
            const t = -du / PULSE_TAIL;
            if(t < 1){ pk = Math.max(pk, (1-t)*(1-t)); }
          }
        }
        const cur = isFront ? pk*PULSE_GAIN*depthFade : 0;

        const alpha = clamp(0.92*depthFade, 0, 1);
        const lineA = clamp((0.035 + hAvg*0.085 + cur*0.85) * depthFade, 0, 0.96);
        const nearF = q.d < CAM_Z ? 1 : 0.42;
        let lr=(col[0]*0.6)|0, lg=(col[1]*0.6)|0, lb=(col[2]*0.6)|0;
        if(cur>0.004){ lr = clamp(lr+(255-lr)*cur,0,255)|0;
                       lg = clamp(lg+(255-lg)*cur,0,255)|0;
                       lb = clamp(lb+(255-lb)*cur,0,255)|0; }
        tg.strokeStyle="rgba("+lr+","+lg+","+lb+","+(lineA*nearF).toFixed(3)+")";
        tg.lineWidth = 0.5 + cur*1.1;
        tg.beginPath();
        tg.moveTo(a.sx,a.sy); tg.lineTo(b.sx,b.sy);
        tg.lineTo(c.sx,c.sy); tg.lineTo(d.sx,d.sy);
        tg.closePath();
        tg.stroke();
      }

      /* ═══ 4) 表面高光 ═══ */
      tg.globalCompositeOperation="lighter";
      for(let k=0;k<3;k++){
        const ang = tNow*(0.22+k*0.07) + k*2.1;
        const px = cx + Math.cos(ang)*R1*0.55;
        const py = cy + Math.sin(ang*0.7)*R1*0.30 - R1*0.18;
        const gs = tg.createRadialGradient(px,py,1,px,py,R1*0.62);
        const cc = [185,245,255];
        gs.addColorStop(0,"rgba("+(cc[0]|0)+","+(cc[1]|0)+","+(cc[2]|0)+",0.14)");
        gs.addColorStop(1,"rgba(0,0,0,0)");
        tg.fillStyle=gs; tg.beginPath(); tg.arc(px,py,R1*0.62,0,6.3); tg.fill();
      }
      tg.globalCompositeOperation="source-over";

      /* ═══ 5.5) 3D 彗尾流 ═══ */
      tg.globalCompositeOperation="lighter";
      for(const cm of COMETS){
        cm.th  = (cm.th  + cm.vth *0.016)%6.283;
        cm.phi = (cm.phi + cm.vphi*0.016)%6.283;
        const rr = R1 + R2*1.06*Math.cos(cm.phi);
        const pr = project(rr*Math.cos(cm.th), R2*1.06*Math.sin(cm.phi), rr*Math.sin(cm.th));
        cm.trail.push({x:pr.sx, y:pr.sy, d:pr.d});
        if(cm.trail.length>56) cm.trail.shift();
        const cr = cm.mag? [255,79,160] : [125,249,255];
        for(let k=1;k<cm.trail.length;k++){
          const p0=cm.trail[k-1], p1=cm.trail[k];
          const dep=clamp(1-(p1.d-(CAM_Z-1.15))/2.30,0,1);
          const kFade=k/cm.trail.length;
          tg.strokeStyle="rgba("+cr[0]+","+cr[1]+","+cr[2]+","+(Math.pow(kFade,1.4)*(0.18+dep*0.65)).toFixed(3)+")";
          tg.lineWidth=0.5+kFade*2.6*dep;
          tg.beginPath(); tg.moveTo(p0.x,p0.y); tg.lineTo(p1.x,p1.y); tg.stroke();
        }
        const hd=cm.trail[cm.trail.length-1];
        const depH=clamp(1-(hd.d-(CAM_Z-1.15))/2.30,0,1);
        const hgr=tg.createRadialGradient(hd.x,hd.y,0,hd.x,hd.y,7+depH*8);
        hgr.addColorStop(0,"rgba(255,255,255,"+(0.85*depH+0.10).toFixed(3)+")");
        hgr.addColorStop(0.35,"rgba("+cr[0]+","+cr[1]+","+cr[2]+","+(0.45*depH).toFixed(3)+")");
        hgr.addColorStop(1,"rgba(0,0,0,0)");
        tg.fillStyle=hgr; tg.beginPath(); tg.arc(hd.x,hd.y,7+depH*8,0,6.3); tg.fill();
      }
      tg.globalCompositeOperation="source-over";

      /* ═══ 6) 中心核 + 洞中铭牌 ═══ */
      {
        const coreC = heat(clamp(0.35+conf*0.55,0,1));
        const coreA = clamp(0.06+(conf-0.5)*0.22+beat*0.12, 0, 0.34);
        const coreG=tg.createRadialGradient(cx,cy,1,cx,cy,R1*0.40);
        coreG.addColorStop(0,"rgba("+(coreC[0]|0)+","+(coreC[1]|0)+","+(coreC[2]|0)+","+coreA.toFixed(3)+")");
        coreG.addColorStop(1,"rgba(0,0,0,0)");
        tg.fillStyle=coreG; tg.beginPath(); tg.arc(cx,cy,R1*0.40,0,6.3); tg.fill();

        if(opts.title || opts.sub){
          const ny = cy + clamp(R1*0.07, 6, 12);
          const pw = clamp(R1*0.72, 50, 118), ph = clamp(R1*0.27, 20, 32);
          const bgG = tg.createRadialGradient(cx, ny, 1, cx, ny, pw*0.62);
          bgG.addColorStop(0,"rgba(10,6,18,0.14)");
          bgG.addColorStop(1,"rgba(10,6,18,0)");
          tg.fillStyle=bgG;
          tg.beginPath();
          if(tg.roundRect){ tg.roundRect(cx-pw/2, ny-ph/2, pw, ph, 6); }
          else{ tg.rect(cx-pw/2, ny-ph/2, pw, ph); }
          tg.fill();
          tg.strokeStyle="rgba(255,79,160,"+(0.07+0.04*beat).toFixed(3)+")";
          tg.lineWidth=1;
          tg.beginPath();
          if(tg.roundRect){ tg.roundRect(cx-pw/2, ny-ph/2, pw, ph, 6); }
          else{ tg.rect(cx-pw/2, ny-ph/2, pw, ph); }
          tg.stroke();
          tg.textAlign="center"; tg.textBaseline="middle";
          if(opts.title){
            tg.font="700 "+clamp(R1*0.20,9.5,15)+"px ui-monospace,SFMono-Regular,monospace";
            tg.fillStyle="rgba(255,255,255,0.44)";
            tg.fillText(opts.title, cx, ny-ph*0.16);
          }
          if(opts.sub){
            tg.font="700 "+clamp(R1*0.10,6.5,8.5)+"px ui-monospace,SFMono-Regular,monospace";
            const nCol = opts.subColor || "170,180,196";
            tg.shadowColor="rgba("+nCol+",0.85)";
            tg.shadowBlur=4;
            tg.fillStyle="rgba("+nCol+",0.92)";
            tg.fillText(opts.sub, cx, ny+ph*0.26);
            tg.shadowBlur=0;
          }
        }
      }

      /* ═══ 3.5) HUD 数据浮标 ═══ */
      {
        const DMAX = window.innerWidth<700 ? 2 : 4;
        if(tagQueue.length && tNow-tagAt>0.9 && TAGS.length<DMAX){
          tagAt=tNow;
          const f = tagQueue[(tagSeq++ % tagQueue.length)];
          if(f && f.txt){
            const ang=rndA(tNow*0.7+tagSeq*1.7), rr=1.32+0.42*((Math.sin(tNow*1.1+tagSeq)*0.5)+0.5);
            const px=cx+Math.cos(ang)*rr*R1, py=cy+Math.sin(ang)*rr*R1*0.46;
            if(px>4 && px<W-100 && py>16 && py<H-18){   /* 窄卡适配：留足文字宽度，浮标不贴边裁切 */
              TAGS.push({txt:f.txt,col:f.col||"34,211,238",x:px,y:py,born:tNow,life:2.6+0.4*((Math.sin(tNow*0.9+tagSeq)*0.5)+0.5)});
            }
          }
        }
        for(let i=TAGS.length-1;i>=0;i--){
          const d=TAGS[i], ag=tNow-d.born;
          if(ag>d.life){ TAGS.splice(i,1); continue; }
          const fin=Math.min(1,ag/0.28)*Math.min(1,(d.life-ag)/0.55);
          const al=fin*0.58;
          if(al<=0.01) continue;
          const dy=-ag*5.5;
          tg.font="8px ui-monospace,SFMono-Regular,monospace";
          tg.textAlign="left"; tg.textBaseline="middle";
          tg.strokeStyle="rgba("+d.col+","+(al*0.5).toFixed(3)+")"; tg.lineWidth=1;
          tg.beginPath(); tg.moveTo(d.x-16,d.y+dy); tg.lineTo(d.x-5,d.y+dy); tg.stroke();
          tg.fillStyle="rgba("+d.col+","+(al*0.95).toFixed(3)+")";
          tg.fillRect(d.x-4.5,d.y+dy-1,2,2);
          tg.fillStyle="rgba("+d.col+","+al.toFixed(3)+")";
          tg.fillText(d.txt,d.x,d.y+dy);
        }
      }

      requestAnimationFrame(draw);
    }

    requestAnimationFrame(draw);

    /* 【修复 2026-10-31】原来这行注册了一个空回调且从不 remove —— 每次 mount 都往
       window 上多挂一个监听，组件反复挂载就一路泄漏。现在存句柄，destroy 里解绑。
       （回调体保持为空：DIM 缓存本就在下一帧按实测尺寸失效重建，不需要这里做什么。） */
    const onResize = ()=>{ /* 尺寸缓存会在下一帧自动失效重建 */ };
    addEventListener("resize", onResize);

    return {
      update: update,
      destroy: function(){
        alive = false;
        if(SPIN){ clearTimeout(SPIN); SPIN = 0; }
        removeEventListener("resize", onResize);
      },
      _state: ST,
    };
  }

  return { mount: mount };
})();

/* CommonJS / ESM 兼容导出（给打包器用） */

export default JevTorus;
