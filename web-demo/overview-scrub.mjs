import {scrubSpeed,releaseScrubSpeed} from "./scrub-kinetics.mjs";

// Shared whole-track pointer lifecycle. Consumer owns transport, selection,
// display state and material revision. Only this owner calculates velocity,
// movement threshold, hold timer and release. A tap never calls onStart.
export function mountOverviewScrub({canvas,getMaterial,canTrack=()=>true,
  onFallback=()=>{},onPress=()=>{},onStart=()=>{},onMotion=()=>{},
  onPosition=()=>{},onTap=()=>{},now=()=>performance.now()}){
  let gesture=null;
  function point(e,m){
    const rect=canvas.getBoundingClientRect();
    if(!(rect.width>0))return null;
    const fraction=Math.max(0,Math.min(.999999,(e.clientX-rect.left)/rect.width));
    return {frame:Math.min(m.frames-1,Math.round(fraction*m.frames)),fraction,event:e};
  }
  const current=g=>{
    const m=getMaterial();
    return m&&m.key===g.material.key&&m.frames===g.material.frames&&m.sampleRate===g.material.sampleRate;
  };
  function clear(g){
    clearTimeout(g.idle);gesture=null;
    try{if(canvas.hasPointerCapture(g.id))canvas.releasePointerCapture(g.id);}catch{}
  }
  function cancel(notify=true){
    const g=gesture;if(!g)return;
    clear(g);if(notify)onMotion(0,"cancel",g.frame);
  }
  function down(e){
    if(gesture||(e.pointerType==="mouse"&&e.button!==0))return;
    const m=getMaterial();
    if(!m||!Number.isSafeInteger(m.frames)||m.frames<1||!Number.isFinite(m.sampleRate)||m.sampleRate<=0)return;
    const p=point(e,m);if(!p)return;
    if(!canTrack(e)){onFallback(p);return;}
    const g={id:e.pointerId,material:m,x:e.clientX,frame:p.frame,time:now(),movedAt:-Infinity,speed:0,drag:false,idle:null};
    gesture=g;
    try{canvas.setPointerCapture(g.id);}catch{}
    onPress(p);
    if(gesture===g)onPosition(p,"press");
  }
  function move(e){
    const g=gesture;if(!g||g.id!==e.pointerId)return;
    if(!current(g)){cancel();return;}
    if(!g.drag&&Math.abs(e.clientX-g.x)<=3)return;
    const p=point(e,g.material);if(!p)return;
    const t=now();
    if(!g.drag){
      // A sub-sample displacement or a clamped edge does not start audio.
      if(p.frame===g.frame)return;
      g.drag=true;onStart(p);
      if(gesture!==g)return;
    }
    const speed=scrubSpeed(g.frame,p.frame,t-g.time,g.material.sampleRate);
    g.speed=speed;g.frame=p.frame;g.time=g.movedAt=t;
    clearTimeout(g.idle);
    g.idle=setTimeout(()=>{if(gesture!==g)return;if(!current(g)){cancel();return;}g.speed=0;onMotion(0,"hold",g.frame);},90);
    onMotion(speed,"move",p.frame);
    if(gesture===g)onPosition(p,"move");
    e.preventDefault();
  }
  function finish(e){
    const g=gesture;if(!g||g.id!==e.pointerId)return;
    if(e.type!=="pointerup"||!current(g)){cancel();return;}
    const p=point(e,g.material);
    if(!p){cancel();return;}
    clearTimeout(g.idle);
    onPosition(p,"release");
    if(gesture!==g)return;
    if(g.drag)onMotion(releaseScrubSpeed(g.speed,now()-g.movedAt),"release",g.frame);
    else onTap(p);
    if(gesture===g)clear(g);
  }
  const listeners=[["pointerdown",down],["pointermove",move],["pointerup",finish],["pointercancel",finish],["lostpointercapture",finish]];
  for(const [type,handler] of listeners)canvas.addEventListener(type,handler);
  return {get active(){return !!gesture;},cancel,dispose(){cancel();for(const [type,handler] of listeners)canvas.removeEventListener(type,handler);}};
}
