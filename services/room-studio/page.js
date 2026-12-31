const {VIEWS,STOPS,ROUNDS,LIGHTS,OPTIONS,KEEP,LOOKS,GROUPS,ADDONS,EMAIL,TITLE,CLIENT,FROM,WALK}=DATA;
const $=q=>document.querySelector(q),all=q=>[...document.querySelectorAll(q)],el=i=>document.getElementById(i),c=i=>!!el(i)?.checked;
const body=document.body,root=document.documentElement,pic=$('.pic'),calm=matchMedia('(prefers-reduced-motion:reduce)');
const money=n=>(n<0?'-$':'$')+Math.abs(n).toLocaleString('en-US');
root.classList.add('js');

const groupNone=Object.fromEntries(Object.entries(GROUPS).map(([g,ks])=>[g,'none_'+g]));
const currentView=()=>(VIEWS.find(v=>c('view_'+v.id))||VIEWS[0]).id;
const isActive=id=>!OPTIONS[id].css||body.matches('body'+OPTIONS[id].css);
const needsMet=id=>!OPTIONS[id].needsCss||body.matches('body'+OPTIONS[id].needsCss);

function readCssNums(){
  const cs=getComputedStyle(root);
  return {
    tot:parseInt(cs.getPropertyValue('--tot'),10)||0,
    days:parseInt(cs.getPropertyValue('--days'),10)||0,
    part:parseInt(cs.getPropertyValue('--part'),10)||0,
    gap:parseInt(cs.getPropertyValue('--gap'),10)||0,
  };
}

let seenTot=0,animId=0;
function updatePrices(){
  const {tot,days,part,gap}=readCssNums();
  const from=seenTot,id=++animId,t0=performance.now();
  const paint=v=>all('.tot,.tot2').forEach(e=>e.textContent=money(seenTot=v));
  if(calm.matches||!from)paint(tot);
  else(function stepAnim(now){
    if(id!==animId)return;
    const q=Math.min(Math.max(now-t0,0)/450,1);
    paint(Math.round(from+(tot-from)*(1-(1-q)**3)));
    if(q<1)requestAnimationFrame(stepAnim);
  })(t0);

  $('.when').textContent=days?`about ${days} working day${days===1?'':'s'}`:'';
  const pp=$('.part-p');if(pp)pp.textContent=money(part);
  const pr=$('.part-row');if(pr)pr.style.display=(part>0)?'flex':'none';
  const gp=$('.gap-p');if(gp)gp.textContent=money(gap);
  const mr=$('.min-row');if(mr)mr.style.display=(gap>0)?'flex':'none';

  for(const id of Object.keys(OPTIONS)){
    const inp=el(id);
    if(inp)inp.disabled=!needsMet(id);
  }

  const activeSet=new Set(Object.keys(OPTIONS).filter(isActive));
  all('.look').forEach((btn,i)=>{
    const want=new Set(LOOKS[i].active);
    const same=want.size===activeSet.size&&[...want].every(k=>activeSet.has(k));
    btn.setAttribute('aria-pressed',same?'true':'false');
  });

  const go=$('.go');
  if(go){
    const lines=Object.keys(OPTIONS).filter(id=>activeSet.has(id)).map(id=>`- ${OPTIONS[id].name}: ${money(OPTIONS[id].price)}`);
    if(part>0)lines.push(`- Rounding up to full days: ${money(part)}`);
    if(gap>0)lines.push(`- Minimum visit: ${money(gap)}`);
    const bodyText=`Hi${FROM?' '+FROM:''},\n\nHere is the room I picked:\n${lines.join('\n')}\nTotal: ${money(tot)}${days?`, about ${days} working day${days===1?'':'s'}`:''}${CLIENT?`\n\n${CLIENT}`:''}`;
    go.href=`mailto:${encodeURIComponent(EMAIL)}?subject=${encodeURIComponent(`${TITLE}: ${money(tot)}`)}&body=${encodeURIComponent(bodyText)}`;
  }
}

// Layer visibility animations + 360 refresh
let wasShown=new Set(),anims=[];
function currentShown(){
  const v=currentView(),wrap=$('.v-'+v);
  if(!wrap)return new Set();
  return new Set([...wrap.querySelectorAll('.ly')].filter(e=>getComputedStyle(e).visibility==='visible').map(e=>e.dataset.k));
}
function syncLayers(){
  const now=currentShown(),v=currentView(),wrap=$('.v-'+v);
  anims.forEach(a=>a.finish());anims=[];
  if(!calm.matches&&!c('look')&&wrap&&wasShown.size){
    for(const k of now){
      if(wasShown.has(k))continue;
      const img=wrap.querySelector(`.ly[data-k="${CSS.escape(k)}"]`);
      if(img&&!img.classList.contains('on'))anims.push(img.animate([{opacity:0},{opacity:1}],{duration:260,easing:'ease-out'}));
    }
  }
  wasShown=now;
  around.refresh();
}

function setOptions(ids){
  const want=new Set(ids);
  for(const [g,ks] of Object.entries(GROUPS)){
    const pick=ks.find(k=>want.has(k))||groupNone[g];
    const inp=el(pick);if(inp)inp.checked=true;
  }
  for(const k of ADDONS){
    const inp=el(k);if(inp)inp.checked=want.has(k);
  }
}

// Walk animation
const walkCtrl=(()=>{
  const btn=$('.walk-btn');
  if(!WALK||!btn)return{onOptionsChange(){},onViewChange(){}};
  const wrap=$('.v-'+WALK.view);
  const cvP=wrap?.querySelector('.walk-person'),cvS=wrap?.querySelector('.walk-shadow');
  if(!wrap||!cvP||!cvS)return{onOptionsChange(){},onViewChange(){}};
  const ctxP=cvP.getContext('2d'),ctxS=cvS.getContext('2d');
  let shown=false,playing=false,walkGen=0,sheetsP=null,lastFrame=-1;

  const decodeImg=src=>{const i=new Image();i.src=src;return i.decode().then(()=>i)};
  const loadSheets=()=>{if(!sheetsP)sheetsP=Promise.all([decodeImg(WALK.person),decodeImg(WALK.shadow)]);return sheetsP};

  function drawFrame(idx,imP,imS){
    const cols=WALK.columns,rows=Math.ceil(WALK.frames/cols);
    const cw=imP.naturalWidth/cols,ch=imP.naturalHeight/rows;
    if(cvP.width!==cw||cvP.height!==ch){cvP.width=cw;cvP.height=ch}
    if(cvS.width!==cw||cvS.height!==ch){cvS.width=cw;cvS.height=ch}
    const cx=(idx%cols)*cw,cy=Math.floor(idx/cols)*ch;
    ctxS.globalCompositeOperation='source-over';
    ctxS.clearRect(0,0,cw,ch);
    ctxS.drawImage(imS,cx,cy,cw,ch,0,0,cw,ch);
    ctxP.globalCompositeOperation='source-over';
    ctxP.clearRect(0,0,cw,ch);
    ctxP.drawImage(imP,cx,cy,cw,ch,0,0,cw,ch);

    const [wx0,wy0,wx1,wy1]=WALK.box,sx=cw/(wx1-wx0),sy=ch/(wy1-wy0);
    for(const [oid,frames] of Object.entries(WALK.nearer||{})){
      if(!frames.includes(idx))continue;
      for(const item of (WALK.layers?.[oid]||[])){
        const optImg=[...wrap.querySelectorAll(`.ly.over[data-k="${CSS.escape(item.k)}"],.ly.over[data-k="${CSS.escape(item.k+'-lit')}"]`)]
          .find(im=>getComputedStyle(im).visibility==='visible');
        if(!optImg||!optImg.complete||!optImg.naturalWidth)continue;
        const [lx0,ly0,lx1,ly1]=item.box;
        const dx=(lx0-wx0)*sx,dy=(ly0-wy0)*sy,dw=(lx1-lx0)*sx,dh=(ly1-ly0)*sy;
        ctxP.globalCompositeOperation='destination-out';
        ctxP.drawImage(optImg,dx,dy,dw,dh);
        ctxP.globalCompositeOperation='source-over';
        ctxS.globalCompositeOperation='destination-out';
        ctxS.drawImage(optImg,dx,dy,dw,dh);
        ctxS.globalCompositeOperation='source-over';
      }
    }
    lastFrame=idx;
  }

  function hide(){
    walkGen++;shown=false;playing=false;lastFrame=-1;
    btn.textContent='Show someone walking in';
    btn.setAttribute('aria-pressed','false');
    cvP.classList.remove('on');cvS.classList.remove('on');
    ctxP.clearRect(0,0,cvP.width,cvP.height);
    ctxS.clearRect(0,0,cvS.width,cvS.height);
  }

  async function play(){
    const tab=el('view_'+WALK.view);
    if(tab&&(!tab.checked||c('look'))){tab.checked=true;wasShown=currentShown();around.refresh()}
    el('today').checked=false;
    shown=true;playing=true;lastFrame=-1;
    btn.textContent='Hide the person';
    btn.setAttribute('aria-pressed','true');
    cvP.classList.add('on');cvS.classList.add('on');
    const my=++walkGen;
    let imP,imS;
    try{[imP,imS]=await loadSheets()}catch{if(my===walkGen)hide();return}
    if(my!==walkGen||!shown)return;
    const endIdx=WALK.frames-1;
    if(calm.matches){playing=false;drawFrame(endIdx,imP,imS);return}
    const fps=WALK.fps||15,t0=performance.now();
    (function step(now){
      if(my!==walkGen||!shown)return;
      const idx=Math.min(endIdx,Math.floor(Math.max(now-t0,0)*fps/1000));
      if(idx!==lastFrame)drawFrame(idx,imP,imS);
      if(idx<endIdx)requestAnimationFrame(step);
      else playing=false;
    })(t0);
  }

  btn.addEventListener('click',()=>shown?hide():play());

  return{
    async onOptionsChange(){
      if(!shown)return;
      walkGen++;playing=false;
      const my=walkGen;
      try{
        const [imP,imS]=await loadSheets();
        if(my===walkGen&&shown)drawFrame(WALK.frames-1,imP,imS);
      }catch{if(my===walkGen)hide()}
    },
    onViewChange(){
      if(shown&&(c('look')||currentView()!==WALK.view))hide();
    },
  };
})();

$('form').addEventListener('change',()=>{
  el('today').checked=false;
  updatePrices();
  syncLayers();
  walkCtrl.onOptionsChange();
});

all('.look').forEach((btn,i)=>btn.addEventListener('click',()=>{
  el('today').checked=false;
  setOptions(LOOKS[i].options);
  updatePrices();
  syncLayers();
  walkCtrl.onOptionsChange();
}));

for(const v of VIEWS){
  const tab=el('view_'+v.id);
  if(tab)tab.addEventListener('change',()=>{anims.forEach(a=>a.finish());anims=[];wasShown=currentShown();walkCtrl.onViewChange()});
}

// 360 WebGL Panorama viewer with stop-to-stop arrows
const around=(()=>{
  const cv=$('.around'),gl=cv?.getContext('webgl');
  if(!gl||!STOPS.length)return{refresh(){},open(){},setStop(){}};
  root.classList.add('gl');
  const RAD=Math.PI/180,HALF=Math.tan(40*RAD),[LOW,HIGH]=[-55*RAD,45*RAD];
  let curStop=0,pen,at,room=[],top=0,mix=1,reqId=0,yaw=0,pitch=-6*RAD,spin=0,held=null,due=0,lastT=0;

  function start(){
    const [w,h]=STOPS[0].size;
    pen=Object.assign(document.createElement('canvas'),{width:w,height:h}).getContext('2d');
    const prog=gl.createProgram();
    const compile=(type,src)=>{const s=gl.createShader(type);gl.shaderSource(s,src);gl.compileShader(s);gl.attachShader(prog,s)};
    compile(gl.VERTEX_SHADER,'attribute vec2 q;varying vec2 p;void main(){p=q;gl_Position=vec4(q,0.,1.);}');
    compile(gl.FRAGMENT_SHADER,`precision highp float;varying vec2 p;uniform sampler2D a,b;uniform vec2 half_;uniform vec3 v;
      void main(){vec3 d=normalize(vec3(p*half_,1.));float c=cos(v.y),s=sin(v.y);
      d=vec3(d.x,d.y*c+d.z*s,d.z*c-d.y*s);
      vec2 t=vec2(fract(.5+(atan(d.x,d.z)+v.x)/6.2831853),(1.5707963-asin(clamp(d.y,-1.,1.)))/3.14159265);
      gl_FragColor=mix(texture2D(a,t),texture2D(b,t),v.z);}`);
    gl.linkProgram(prog);gl.useProgram(prog);at=n=>gl.getUniformLocation(prog,n);
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);gl.bindAttribLocation(prog,0,'q');
    gl.vertexAttribPointer(gl.getAttribLocation(prog,'q'),2,gl.FLOAT,false,0,0);
    room=[0,1].map(i=>{
      const t=gl.createTexture();gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,t);
      for(const[k,x]of[['WRAP_S','CLAMP_TO_EDGE'],['WRAP_T','CLAMP_TO_EDGE'],['MIN_FILTER','LINEAR'],['MAG_FILTER','LINEAR']])
        gl.texParameteri(gl.TEXTURE_2D,gl['TEXTURE_'+k],gl[x]);
      return t;
    });
  }

  function updateArrows(){
    const box=$('.stop-arrows'),nav=$('.stop-nav');
    if(!box)return;
    if(STOPS.length<=1){box.textContent='';if(nav)nav.textContent='';return}
    if(nav&&!nav.children.length){
      STOPS.forEach((s,i)=>{
        const b=document.createElement('button');
        b.type='button';b.className='stop-btn';b.dataset.stop=i;b.textContent=s.name;
        nav.appendChild(b);
      });
      nav.addEventListener('click',e=>{const b=e.target.closest('[data-stop]');if(b)setStop(+b.dataset.stop)});
    }
    if(nav)[...nav.children].forEach((b,i)=>b.setAttribute('aria-current',i===curStop?'true':'false'));
    const cur=STOPS[curStop],w=cv.clientWidth,h=cv.clientHeight;
    if(!w||!h)return;
    const halfY=HALF*h/w,cp=Math.cos(pitch),sp=Math.sin(pitch);
    box.textContent='';
    STOPS.forEach((st,i)=>{
      if(i===curStop)return;
      const dx=st.eye[0]-cur.eye[0],dy=st.eye[1]-cur.eye[1],dz=st.eye[2]-cur.eye[2];
      const dist=Math.hypot(dx,dy,dz);if(dist<1e-3)return;
      const az=Math.atan2(dx,dy),elAngle=Math.atan2(dz-12,Math.hypot(dx,dy));
      const da=az-yaw,ce=Math.cos(elAngle),se=Math.sin(elAngle);
      const rx=Math.sin(da)*ce,ry=se*cp-Math.cos(da)*ce*sp,rz=se*sp+Math.cos(da)*ce*cp;
      if(rz>0.2){
        const sx=(0.5+0.5*(rx/rz)/HALF)*100,sy=(0.5-0.5*(ry/rz)/halfY)*100;
        if(sx>8&&sx<92&&sy>12&&sy<88){
          const b=document.createElement('button');
          b.type='button';b.className='stop-arrow';b.dataset.stop=i;
          b.style.left=sx.toFixed(1)+'%';b.style.top=sy.toFixed(1)+'%';
          b.textContent='Go to '+st.name;
          box.appendChild(b);
        }
      }
    });
  }

  $('.stop-arrows')?.addEventListener('click',e=>{const b=e.target.closest('[data-stop]');if(b)setStop(+b.dataset.stop)});

  function frame(now){
    due=0;if(!c('look')||!pen)return;
    const dt=Math.min(now-lastT,50);lastT=now;
    if(!held&&spin){yaw+=spin*dt;spin*=.995**dt;if(Math.abs(spin)<2e-5)spin=0}
    if(mix<1)mix=calm.matches?1:Math.min(1,mix+dt/350);
    const w=Math.min(2048,Math.round(cv.clientWidth*Math.max(1,devicePixelRatio))),h=Math.round(w*cv.clientHeight/cv.clientWidth);
    if(w&&h&&(cv.width!==w||cv.height!==h)){cv.width=w;cv.height=h}
    gl.viewport(0,0,cv.width,cv.height);
    gl.uniform1i(at('a'),1-top);gl.uniform1i(at('b'),top);
    gl.uniform2f(at('half_'),HALF,HALF*cv.height/Math.max(1,cv.width));
    gl.uniform3f(at('v'),yaw,pitch,mix);
    gl.drawArrays(gl.TRIANGLES,0,3);
    updateArrows();
    if(spin||mix<1)ask();
  }
  const ask=()=>{if(!due){lastT=performance.now();due=requestAnimationFrame(frame)}};
  const turn=(dx,dy)=>{yaw=(yaw+dx)%(2*Math.PI);pitch=Math.max(LOW,Math.min(HIGH,pitch+dy));ask()};
  const load=async src=>{const i=new Image();i.src=src;await i.decode();return i};

  async function refresh(){
    if(!c('look'))return;
    const my=++reqId;if(!pen)start();
    const stop=STOPS[curStop],P=ROUNDS[stop.id];
    const [W,H]=stop.size;
    if(pen.canvas.width!==W||pen.canvas.height!==H){pen.canvas.width=W;pen.canvas.height=H}
    const today=c('today');
    const keepOn=Object.keys(KEEP||{}).filter(k=>today||!KEEP[k]||body.matches('body'+KEEP[k]));
    const active=today?new Set(keepOn):new Set([...Object.keys(OPTIONS).filter(isActive),...keepOn]);
    const lit=!today&&LIGHTS.some(l=>active.has(l));
    for(const [name,how,ids] of stop.stack){
      if(!ids.every(i=>active.has(i)))continue;
      const {src,box:[x0,y0,x1,y1]}=lit&&P[name+'-lit']||P[name];
      const im=await load(src);if(my!==reqId)return;
      pen.globalCompositeOperation=how==='over'?'source-over':how;pen.drawImage(im,x0,y0,x1-x0,y1-y0);
    }
    top=1-top;gl.activeTexture(gl.TEXTURE0+top);gl.bindTexture(gl.TEXTURE_2D,room[top]);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGB,gl.RGB,gl.UNSIGNED_BYTE,pen.canvas);
    mix=cv.dataset.ready?0:1;cv.dataset.ready='1';ask();
  }

  function setStop(i){
    if(i<0||i>=STOPS.length||i===curStop)return;
    const a=STOPS[curStop].eye,b=STOPS[i].eye;
    yaw=Math.atan2(b[0]-a[0],b[1]-a[1]);
    curStop=i;spin=0;refresh();
  }

  cv.addEventListener('pointerdown',e=>{cv.setPointerCapture(e.pointerId);held={x:e.clientX,y:e.clientY,t:e.timeStamp};spin=0});
  cv.addEventListener('pointermove',e=>{
    if(!held)return;
    const k=2*HALF/Math.max(1,cv.clientWidth),dx=(held.x-e.clientX)*k,dt=e.timeStamp-held.t;
    turn(dx,(e.clientY-held.y)*k);
    if(dt)spin=calm.matches?0:dx/dt;
    held={x:e.clientX,y:e.clientY,t:e.timeStamp};
  });
  for(const t of ['pointerup','pointercancel'])cv.addEventListener(t,e=>{if(held&&e.timeStamp-held.t>80)spin=0;held=null;ask()});
  cv.addEventListener('keydown',e=>{const d={ArrowLeft:[-.12,0],ArrowRight:[.12,0],ArrowUp:[0,.08],ArrowDown:[0,-.08]}[e.key];if(d){e.preventDefault();turn(...d)}});
  addEventListener('resize',ask);
  return{refresh,setStop,async open(){
    const st=STOPS[curStop],v0=VIEWS[0];
    let initYaw=0;
    if(st&&v0&&v0.look_at){initYaw=Math.atan2(v0.look_at[0]-st.eye[0],v0.look_at[1]-st.eye[1])}
    yaw=calm.matches?initYaw:initYaw-0.45;pitch=-6*RAD;spin=0;await refresh();if(!calm.matches){spin=0.002;ask()}
  }};
})();

el('look')?.addEventListener('change',()=>{walkCtrl.onViewChange();around.open()});

// Before/after slider
const X=el('x'),grip=$('.grip');
const putX=v=>{X.value=v=Math.max(0,Math.min(100,v));pic.style.setProperty('--x',v+'%')};
el('today')?.addEventListener('change',()=>{
  around.refresh();
  if(!c('today')||c('look'))return;
  putX(100);pic.offsetWidth;pic.classList.add('sweep');putX(50);
  setTimeout(()=>pic.classList.remove('sweep'),1100);
});
X?.addEventListener('input',()=>putX(+X.value));
const dragX=e=>{const r=pic.getBoundingClientRect();pic.classList.remove('sweep');putX((e.clientX-r.left)/r.width*100)};
let dragging=false;
grip?.addEventListener('pointerdown',e=>{grip.setPointerCapture(e.pointerId);dragging=true;dragX(e)});
grip?.addEventListener('pointermove',e=>{if(dragging)dragX(e)});
grip?.addEventListener('pointerup',()=>dragging=false);
grip?.addEventListener('pointercancel',()=>dragging=false);

wasShown=currentShown();
updatePrices();
