import test from "node:test";
import assert from "node:assert/strict";
import {createPlayerWaveEditor,sourceRulerTicks} from "./player-wave-editor.mjs";

function makeDrawingContext(segments,getWidth=()=>320,previewRects=[],guides=[],guideLabels=[],channelSegments=[]){
  let lastPoint=null,fullClears=0,dash=[];
  return new Proxy({}, {get:(target,key)=>{
    if(key==="clearRect")return (x,_y,width)=>{
      if(x<=0&&width>=getWidth()){
        segments.length=0;channelSegments.length=0;guides.length=0;guideLabels.length=0;fullClears++;
      }
      else for(let i=segments.length-1;i>=0;i--)
        if(segments[i].x>=x&&segments[i].x<x+width)segments.splice(i,1);
      if(x>0||width<getWidth())for(let i=channelSegments.length-1;i>=0;i--)
        if(channelSegments[i].x>=x&&channelSegments[i].x<x+width)channelSegments.splice(i,1);
      for(let i=previewRects.length-1;i>=0;i--)
        if(previewRects[i].x<x+width&&previewRects[i].x+previewRects[i].width>x)previewRects.splice(i,1);
      lastPoint=null;
    };
    if(key==="fillRect")return (x,y,width,height)=>{
      if(target.fillStyle==="#75d9c5")previewRects.push({x,y,width,height});
    };
    if(key==="setLineDash")return value=>{dash=value.slice();};
    if(key==="strokeText")return (label,x,y)=>guideLabels.push({label,x,y,outlined:true});
    if(key==="fillText")return (label,x,y)=>{
      guideLabels.push({label,x,y,color:target.fillStyle});
    };
    if(key==="fullClears")return fullClears;
    if(key==="beginPath")return ()=>{lastPoint=null;};
    if(key==="moveTo")return (x,y)=>{lastPoint={x,y};};
    if(key==="lineTo")return (x,y)=>{
      if(["#75d9c5","#ffb8fa"].includes(target.strokeStyle)&&lastPoint)
        channelSegments.push({color:target.strokeStyle,x:lastPoint.x,x2:x,y1:lastPoint.y,y2:y});
      if(target.strokeStyle==="#75d9c5"&&lastPoint)
        segments.push({x:lastPoint.x,x2:x,y1:lastPoint.y,y2:y});
      if(target.strokeStyle==="#ffffff1a"&&lastPoint)
        guides.push({x1:lastPoint.x,y1:lastPoint.y,x2:x,y2:y,minor:dash.length>0,dash:dash.slice()});
      lastPoint={x,y};
    };
    return target[key]??(()=>{});
  },
    set:(target,key,value)=>(target[key]=value,true)});
}

function makeEditor(source,position=.5,callbacks={}){
  const noop=()=>{};
  let currentPosition=position;
  const waveSegments=[],previewRects=[],guides=[],guideLabels=[];let canvas;
  const channelSegments=[];
  const context=makeDrawingContext(waveSegments,()=>canvas.width,previewRects,guides,guideLabels,channelSegments);
  const listeners=new Map(),pressedPointers=new Set();
  canvas={isConnected:true,clientWidth:320,clientHeight:120,width:0,height:0,
    addEventListener:(name,handler)=>listeners.set(name,handler),
    getContext:()=>context,getBoundingClientRect:()=>({left:0,width:320}),
    setAttribute:noop,hasPointerCapture:()=>false,releasePointerCapture:noop,
    setPointerCapture:noop};
  context.canvas=canvas;
  const node=()=>{
    const handlers=new Map();
    const attributes={};
    return {hidden:false,style:{},textContent:"",dataset:{},attributes,
      addEventListener:(name,handler)=>handlers.set(name,handler),
      setAttribute:(name,value)=>{attributes[name]=value;},
      dispatch:(name,event)=>handlers.get(name)?.(event),
      click:()=>handlers.get("click")?.({detail:0})};
  };
  const zoomIn=node(),zoomOut=node();
  const channelToggle=node();
  const wrap={dataset:{},removeAttribute:noop};
  const overviewSelection={style:{}};
  const markerNode=edge=>{
    const el=node();
    el.offsetWidth=27;
    el.getBoundingClientRect=()=>{
      const x=parseFloat(el.style.left||"0"),top=edge==="b"&&wrap.dataset.abOverlap==="true"?81:54;
      return {left:x-13.5,right:x+13.5,top,bottom:top+27,width:27,height:27};
    };
    return el;
  };
  const editor=createPlayerWaveEditor({canvas,wrap,overviewSelection,
    markerA:markerNode("a"),markerB:markerNode("b"),zoomIn,zoomOut,zoomLabel:node(),
    channelToggle,onChannelViewChange:callbacks.onChannelViewChange,
    isDisplayActive:callbacks.isDisplayActive,
    continuousRefresh:callbacks.continuousRefresh,
    visibleStart:node(),visibleEnd:node(),getPosition:()=>currentPosition,
    onPosition:(value,options)=>{
      currentPosition=value;callbacks.onPosition?.(value,options);
    },onStart:callbacks.onStart??noop,
    onAB:callbacks.onAB??(()=>({a:0,b:source.sourceFrames??source?.[0]?.length,enabled:false})),
    onScrubState:callbacks.onScrubState??noop,
    onScrubMotion:callbacks.onScrubMotion??noop});
  editor.setSource(source,48000);
  return {editor,zoomIn,zoomOut,waveSegments,channelSegments,previewRects,guides,guideLabels,wrap,channelToggle,
    pointer(type,id,x,y=60){
      const handler=listeners.get(type);
      assert.ok(handler,"missing pointer listener "+type);
      const isPrimary=type==="pointerdown"&&!pressedPointers.size;
      if(type==="pointerdown")pressedPointers.add(id);
      if(type==="pointerup"||type==="pointercancel")pressedPointers.delete(id);
      handler({pointerId:id,pointerType:"touch",button:0,isPrimary,
        clientX:x,clientY:y,buttons:type==="pointerup"?0:1,
        preventDefault:noop});
    },
    setPosition(value){currentPosition=value;},
    get fullClears(){return context.fullClears;}};
}

test("endpoint badges own their actual 2D hit region and remain separately selectable at one sample",async()=>{
  const sourceFrames=100_000,reads=[];
  const source={sourceFrames,maxReadFrames:262144,overviewPeaks:[],activeReads:0,
    async read(startFrame,frameCount){reads.push({startFrame,frameCount});
      return {startFrame,channels:[new Float32Array(frameCount)]};}};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let ab={a:24000,b:24001,enabled:false};const edits=[];
  const rig=makeEditor(source,.5,{onAB:(edge,frame)=>{
    if(!edge)return {...ab};edits.push({edge,frame});ab={...ab,[edge]:frame};
  }});
  try{
    assert.equal(rig.wrap.dataset.abOverlap,"true");
    rig.pointer("pointerdown",1,160,115);
    assert.equal(rig.wrap.dataset.interaction,"pan","wave body at same x does not capture A/B");
    rig.pointer("pointercancel",1,160,115);
    assert.equal(edits.length,0);
    rig.pointer("pointerdown",2,160,65);
    assert.equal(rig.wrap.dataset.interaction,"a");
    rig.pointer("pointermove",2,140,65);
    rig.pointer("pointercancel",2,140,65);
    assert.equal(edits.at(-1).edge,"a");
    const count=edits.length;
    rig.pointer("pointermove",2,120,65);
    assert.equal(edits.length,count,"cancel ends endpoint editing");
    ab={a:24000,b:24001,enabled:false};rig.editor.refresh(true);
    rig.pointer("pointerdown",3,160,90);
    assert.equal(rig.wrap.dataset.interaction,"b");
    rig.pointer("pointermove",3,180,90);
    rig.pointer("pointerup",3,180,90);
    assert.equal(edits.at(-1).edge,"b");
    assert.equal(ab.a,24000);assert.ok(ab.b>24001);
    ab={a:0,b:1,enabled:false};rig.setPosition(1.9);
    rig.editor.refresh(true);
    rig.pointer("pointerdown",4,0,65);
    assert.equal(rig.wrap.dataset.interaction,"pan","offscreen endpoints cannot capture the edge");
    rig.pointer("pointercancel",4,0,65);
  }finally{
    rig.editor.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;
  }
});

test("pinch holds playback at the shared frame and only scrubs when its midpoint moves",async()=>{
  const sourceFrames=100_000,reads=[];let activeReads=0;
  const source={sourceFrames,maxReadFrames:262_144,overviewPeaks:[],
    async read(startFrame,frameCount){
      activeReads++;
      try{reads.push({startFrame,frameCount});
        return {startFrame,channels:[new Float32Array(frameCount).fill(.2)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const originalRatio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  const states=[],motions=[];
  const rig=makeEditor(source,1,{
    onScrubState:value=>states.push(value),
    onScrubMotion:(speed,phase,frame)=>motions.push({speed,phase,frame})
  });
  try{
    await waitForReadQuiet(source,reads);
    rig.pointer("pointerdown",1,64);
    assert.equal(rig.wrap.dataset.interaction,"pan");
    assert.deepEqual(states,[true]);
    rig.pointer("pointerdown",2,256);
    assert.deepEqual(states,[true],
      "adding a second finger must keep the transport held instead of restarting play");
    assert.deepEqual(motions.at(-1),{speed:0,phase:"hold",frame:48_000},
      "a two-finger gesture starts from the held source frame");

    // Symmetric finger movement changes zoom only; it cannot make the audio
    // cursor oscillate between pointer events.
    rig.pointer("pointermove",1,40);
    rig.pointer("pointermove",2,280);
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(motions.every(motion=>motion.phase!=="move"||motion.speed===0),motions);

    // Moving the pinch midpoint deliberately scratches the shared clock.
    rig.pointer("pointermove",1,56);
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(motions.at(-1).phase,"move");
    assert.notEqual(motions.at(-1).frame,48_000);

    // Releasing one finger keeps the remaining finger in the held gesture;
    // releasing the last finger returns to normal transport/inertia.
    const handoffFrame=motions.at(-1).frame;
    rig.pointer("pointerup",2,280);
    assert.deepEqual(states,[true]);
    await new Promise(resolve=>setTimeout(resolve,120));
    assert.deepEqual(motions.at(-1),{speed:0,phase:"hold",frame:handoffFrame},
      "a stationary finger after pinch must re-arm the source-clock hold");
    rig.pointer("pointermove",1,40);
    assert.equal(motions.at(-1).phase,"move",
      "the remaining finger must continue scrubbing without ending the hold");
    assert.deepEqual(states,[true]);
    rig.pointer("pointerup",1,40);
    assert.deepEqual(states,[true,false]);
    assert.equal(motions.at(-1).phase,"release");
  }finally{
    rig.editor.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(originalRatio)Object.defineProperty(globalThis,"devicePixelRatio",originalRatio);
    else delete globalThis.devicePixelRatio;
  }
});

test("high-zoom pinch accumulates sub-sample midpoint movement",async()=>{
  const sourceFrames=100_000,reads=[];let activeReads=0;
  const source={sourceFrames,maxReadFrames:262_144,overviewPeaks:[],
    async read(startFrame,frameCount){
      activeReads++;
      try{reads.push({startFrame,frameCount});
        return {startFrame,channels:[new Float32Array(frameCount).fill(.2)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const originalRatio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  const motions=[];
  const rig=makeEditor(source,1,{onScrubMotion:(speed,phase,frame)=>
    motions.push({speed,phase,frame})});
  try{
    await waitForReadQuiet(source,reads);
    for(let i=0;i<20;i++)rig.zoomIn.click();
    rig.pointer("pointerdown",1,200);
    rig.pointer("pointerdown",2,280);
    assert.deepEqual(motions.at(-1),{speed:0,phase:"hold",frame:48_000});
    for(let i=1;i<=160;i++){
      rig.pointer("pointermove",1,200-i);
      rig.pointer("pointermove",2,280-i);
      await new Promise(resolve=>setTimeout(resolve,1));
    }
    assert.ok(motions.some(motion=>motion.phase==="move"&&motion.frame===48_001),motions);
    assert.equal(motions.at(-1).frame,48_001,
      "160px midpoint travel across a 2-frame view must accumulate to one source sample");
  }finally{
    rig.pointer("pointerup",2,120);
    rig.pointer("pointerup",1,40);
    rig.editor.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(originalRatio)Object.defineProperty(globalThis,"devicePixelRatio",originalRatio);
    else delete globalThis.devicePixelRatio;
  }
});

async function waitForReadQuiet(source,reads,{quietMs=400,timeoutMs=10_000}={}){
  const started=Date.now();
  let lastCount=reads.length,quietSince=Date.now();
  while(Date.now()-started<timeoutMs){
    await new Promise(resolve=>setTimeout(resolve,10));
    if(source.activeReads===0&&reads.length===lastCount){
      if(Date.now()-quietSince>=quietMs)return;
    }else{
      lastCount=reads.length;quietSince=Date.now();
    }
  }
  throw Error(`waveform reads did not settle: ${JSON.stringify({
    activeReads:source.activeReads,readCount:reads.length})}`);
}

test("stereo channel selector keeps channel identity without rereading or moving transport",async()=>{
  const reads=[],motions=[],positions=[],views=[];let activeReads=0;
  const source={sourceFrames:32,channelCount:2,maxReadFrames:32768,overviewPeaks:[],
    get activeReads(){return activeReads;},
    async read(startFrame,frameCount){
      activeReads++;reads.push({startFrame,frameCount});
      try{return {startFrame,channels:[new Float32Array(frameCount).fill(.25),
        new Float32Array(frameCount).fill(-.5)]};}
      finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,12/48000,{
      onPosition:value=>positions.push(value),
      onScrubMotion:(...args)=>motions.push(args),
      onChannelViewChange:()=>views.push(rig.editor.getChannelView())
    });
    await waitForReadQuiet(source,reads);
    assert.equal(rig.channelToggle.hidden,false);
    assert.equal(rig.editor.getChannelView(),"LR");
    assert.deepEqual(new Set(rig.channelSegments.map(segment=>segment.color)),
      new Set(["#75d9c5","#ffb8fa"]));
    assert.ok(rig.channelSegments.filter(segment=>segment.color==="#75d9c5")
      .every(segment=>Math.abs(segment.y1-48)<.01&&Math.abs(segment.y2-48)<.01),
      "left samples retain their measured positive amplitude");
    assert.ok(rig.channelSegments.filter(segment=>segment.color==="#ffb8fa")
      .every(segment=>Math.abs(segment.y1-84)<.01&&Math.abs(segment.y2-84)<.01),
      "right samples retain their measured negative amplitude");
    const completedReads=reads.length;
    rig.channelToggle.click();await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(rig.editor.getChannelView(),"L");
    assert.equal(rig.channelToggle.attributes["aria-label"],"波形表示: 左");
    assert.deepEqual(new Set(rig.channelSegments.map(segment=>segment.color)),new Set(["#75d9c5"]));
    rig.channelToggle.click();await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(rig.editor.getChannelView(),"R");
    assert.deepEqual(new Set(rig.channelSegments.map(segment=>segment.color)),new Set(["#ffb8fa"]));
    rig.channelToggle.click();await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(rig.editor.getChannelView(),"LR");
    assert.deepEqual(views,["L","R","LR"]);
    assert.equal(reads.length,completedReads,"switching views reuses the existing bounded PCM cache");
    assert.deepEqual(positions,[],"channel display does not seek");
    assert.deepEqual(motions,[],"channel display does not alter playback or scrub state");
  }finally{
    rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;
  }
});

test("mono source hides the channel selector and does not fabricate a right channel",async()=>{
  const reads=[];let activeReads=0;
  const source={sourceFrames:32,channelCount:1,maxReadFrames:32768,overviewPeaks:[],
    get activeReads(){return activeReads;},
    async read(startFrame,frameCount){
      activeReads++;reads.push({startFrame,frameCount});
      try{return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};}
      finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,12/48000);
    await waitForReadQuiet(source,reads);
    assert.equal(rig.channelToggle.hidden,true);
    assert.equal(rig.editor.getChannelView(),"aggregate");
    assert.ok(rig.channelSegments.length>0);
    assert.ok(rig.channelSegments.every(segment=>segment.color==="#75d9c5"));
  }finally{
    rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;
  }
});

test("decoded stereo buffers retain separate left and right waveform traces",()=>{
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    const channels=[new Float32Array(32).fill(.25),new Float32Array(32).fill(-.5)];
    rig=makeEditor(channels,12/48000);
    assert.equal(rig.channelToggle.hidden,false);
    assert.equal(rig.editor.getChannelView(),"LR");
    assert.deepEqual(new Set(rig.channelSegments.map(segment=>segment.color)),
      new Set(["#75d9c5","#ffb8fa"]));
  }finally{
    rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;
  }
});

test("short-source detail waveform reads fixed-size PCM chunks and sharpens on zoom",async()=>{
  const sourceFrames=100_000,reads=[];let activeReads=0;
  const source={sourceFrames,maxReadFrames:262_144,overviewPeaks:[],
    async read(startFrame,frameCount){
      activeReads++;
      try{
        reads.push({startFrame,frameCount});
        return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor,zoomIn;
  try{
    ({editor,zoomIn}=makeEditor(source));
    await waitForReadQuiet(source,reads);
    const initialReads=reads.length;
    for(let i=0;i<6;i++)zoomIn.click();
    await waitForReadQuiet(source,reads);
    assert.ok(reads.length>initialReads,"zooming should request finer waveform peaks");
  }finally{
    editor?.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
  assert.ok(reads.length>1,"detail PCM must be summarized in bounded pieces");
  assert.ok(reads.every(read=>read.frameCount<=32_768),reads);
  assert.ok(reads.every(read=>read.frameCount<sourceFrames),reads);
});

test("zooming out within cached one-frame peaks repaints the entire current-resolution signal",async()=>{
  const sourceFrames=48_000*12,reads=[];let activeReads=0;
  const source={sourceFrames,maxReadFrames:262_144,overviewPeaks:[],
    async read(startFrame,frameCount){
      activeReads++;
      try{
        reads.push({startFrame,frameCount});
        return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const originalRatio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  const originalDocument=Object.getOwnPropertyDescriptor(globalThis,"document");
  const rasterCanvases=[];
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  Object.defineProperty(globalThis,"document",{configurable:true,value:{
    createElement(){
      const segments=[];
      const raster={width:0,height:0,id:"",getContext:()=>
        makeDrawingContext(segments,()=>raster.width)};
      rasterCanvases.push({raster,segments});
      return raster;
    }
  }});
  let editor,zoomIn,zoomOut;
  try{
    ({editor,zoomIn,zoomOut}=makeEditor(source));
    await waitForReadQuiet(source,reads);
    for(let step=0;step<11;step++)zoomIn.click();
    await waitForReadQuiet(source,reads);
    assert.equal(editor.spanFrames,281.25,"wide view uses 1-frame peak bins");
    const cachedReadCount=reads.length;

    zoomIn.click();
    await waitForReadQuiet(source,reads);
    assert.equal(editor.spanFrames,140.625,"narrow view keeps the same peak resolution");
    assert.equal(reads.length,cachedReadCount,"narrow view uses already cached peaks");

    zoomOut.click();
    await waitForReadQuiet(source,reads);
    assert.equal(editor.spanFrames,281.25);
    assert.equal(reads.length,cachedReadCount,
      "zooming out within the same cached peak resolution must not reread PCM");
    const segments=rasterCanvases[0].segments;
    // One-frame bins now draw the actual consecutive source samples, not
    // a repeated vertical min/max segment at every output pixel. Inspect
    // connected geometry over the full viewport, including newly exposed
    // edges and the overlap, rather than the retired column primitive.
    const visible=segments.filter(segment=>segment.x2>0&&segment.x<320);
    const span=editor.spanFrames,center=24000,spacing=320/span;
    assert.ok(visible.length>=Math.floor(span)&&visible.length<=Math.ceil(span)+2);
    assert.ok(visible[0].x<=0&&visible.at(-1).x2>=320,
      "cached PCM covers both newly exposed strips with exact sample connections");
    for(let i=0;i<visible.length;i++){
      const segment=visible[i],sourceFrame=center+(segment.x/320-.5)*span;
      assert.ok(Math.abs(sourceFrame-Math.round(sourceFrame))<1e-8);
      assert.ok(Math.abs(segment.x2-segment.x-spacing)<1e-8);
      assert.ok(Math.abs(segment.y1-48)<1e-8&&Math.abs(segment.y2-48)<1e-8);
      if(i)assert.ok(Math.abs(segment.x-visible[i-1].x2)<1e-8,
        "no missing or repeated source-sample connection within cached visible PCM");
    }
  }finally{
    editor?.setSource(null,48_000);
    await waitForReadQuiet(source,reads);
    if(originalRatio)Object.defineProperty(globalThis,"devicePixelRatio",originalRatio);
    else delete globalThis.devicePixelRatio;
    if(originalDocument)Object.defineProperty(globalThis,"document",originalDocument);
    else delete globalThis.document;
  }
});

test("zooming out across peak resolutions shows preview then refreshes from bounded coarse PCM",async()=>{
  const sourceFrames=48_000*60,reads=[];let activeReads=0,coarseRequested=false;
  const source={sourceFrames,maxReadFrames:32_768,
    overviewPeaks:Array.from({length:96},()=>[-.1,.1]),
    async read(startFrame,frameCount){
      activeReads++;
      try{
        reads.push({startFrame,frameCount});
        if(coarseRequested)await new Promise(resolve=>setTimeout(resolve,25));
        return {startFrame,channels:[new Float32Array(frameCount).fill(
          coarseRequested?-.5:.25)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor,zoomIn,zoomOut,waveSegments;
  try{
    ({editor,zoomIn,zoomOut,waveSegments}=makeEditor(source,30));
    await waitForReadQuiet(source,reads);
    zoomIn.click();await waitForReadQuiet(source,reads);
    zoomIn.click();await waitForReadQuiet(source,reads);
    assert.equal(editor.spanFrames,144_000,"the finer detail view is three seconds wide");
    zoomOut.click();await waitForReadQuiet(source,reads);
    zoomOut.click();await waitForReadQuiet(source,reads);
    assert.equal(editor.spanFrames,576_000,"the previously cached coarse view is twelve seconds wide");
    coarseRequested=true;
    const started=performance.now();
    const readCountBeforeZoomOut=reads.length;
    zoomOut.click();
    const readCountAfterZoomOut=reads.length;
    const zoomOutReads=reads.slice(readCountBeforeZoomOut);
    assert.ok(readCountAfterZoomOut>readCountBeforeZoomOut,
      "zooming out must start a fresh bounded read immediately");
    const leftPreview=waveSegments.filter(segment=>segment.x===0).at(-1);
    const finePreview=waveSegments.filter(segment=>segment.x===160).at(-1);
    assert.ok(leftPreview&&Math.abs((leftPreview.y1+leftPreview.y2)/2-60)<2,
      "an unread edge uses its measured overview envelope during the pending read");
    assert.ok(finePreview&&(finePreview.y1+finePreview.y2)/2<52,
      "the cached fine waveform must remain as an immediate anti-flicker preview");
    const updateStarted=performance.now();
    let refreshedCenter;
    while(performance.now()-updateStarted<500){
      await new Promise(resolve=>setTimeout(resolve,5));
      refreshedCenter=waveSegments.filter(segment=>segment.x===160).at(-1);
      if(refreshedCenter&&(refreshedCenter.y1+refreshedCenter.y2)/2>75)break;
    }
    const updateMs=performance.now()-updateStarted;
    assert.ok(refreshedCenter&&(refreshedCenter.y1+refreshedCenter.y2)/2>75,
      "new coarse PCM must replace the stretched preview with the new waveform: "+
        JSON.stringify(refreshedCenter));
    assert.ok(updateMs<250,
      "fresh visible detail must arrive promptly instead of waiting for a whole-track overview: "+
        updateMs+"ms");
    await waitForReadQuiet(source,reads);
    const completedZoomOutReads=reads.slice(readCountBeforeZoomOut);
    assert.ok(completedZoomOutReads.every(read=>read.frameCount<=32_768),
      "coarse refresh must use bounded PCM windows");
    const totalZoomOutFrames=completedZoomOutReads.reduce((total,read)=>total+read.frameCount,0);
    assert.ok(totalZoomOutFrames<=24*48_000+32_768,
      "coarse refresh must stay near the twenty-four-second viewport, not rescan the full source: "+
        totalZoomOutFrames);
    assert.ok(performance.now()-started<5_000,
      "the six-second view's bounded detail pass must complete within five seconds");
  }finally{
    editor?.setSource(null,48_000);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
});

test("a preempted detail-waveform read retries once for the same viewport",async()=>{
  const reads=[];let activeReads=0;
  const source={sourceFrames:24_000,maxReadFrames:262_144,overviewPeaks:[],
    async read(startFrame,frameCount){
      activeReads++;
      try{
        reads.push({startFrame,frameCount});
        const error=new Error("PCM window decode aborted");
        error.name="AbortError";
        throw error;
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor;
  try{
    ({editor}=makeEditor(source));
    await waitForReadQuiet(source,reads);
    assert.equal(reads.length,2,"a repeatedly preempted view must stop after one retry");
  }finally{
    editor?.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
});

test("wide waveform views use the fixed-size overview instead of reading the full source",async()=>{
  const reads=[],sourceFrames=48_000*60*60*10;let activeReads=0;
  const source={sourceFrames,maxReadFrames:262_144,
    overviewPeaks:Array.from({length:96},()=>[-.1,.1]),
    async read(startFrame,frameCount){
      activeReads++;
      try{
        reads.push({startFrame,frameCount});
        return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor,zoomOut,waveSegments;
  try{
    ({editor,zoomOut,waveSegments}=makeEditor(source,sourceFrames/(2*48_000)));
    await waitForReadQuiet(source,reads);
    const narrowViewReads=reads.length;
    assert.ok(narrowViewReads>0,"the initial detailed viewport should read PCM");
    assert.ok(narrowViewReads<40,"the initial viewport should stay within a small read budget");
    zoomOut.click();
    await waitForReadQuiet(source,reads);
    const widerViewReads=reads.length;
    zoomOut.click();
    await waitForReadQuiet(source,reads);
    assert.equal(reads.length,widerViewReads,
      "zooming out beyond the detailed range must render from the bounded overview");
    const overviewRightEdge=waveSegments.filter(segment=>segment.x===319).at(-1);
    assert.ok(overviewRightEdge&&
      Math.abs(overviewRightEdge.y2-overviewRightEdge.y1)>8,
      "wide zoom must keep drawing the overview peaks after detail reads are disabled: "+
        JSON.stringify(overviewRightEdge));
  }finally{
    editor?.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
});

test("rapid zoom changes never overlap stale detail PCM reads",async()=>{
  const reads=[];let activeReads=0,maxActiveReads=0;
  const sourceFrames=48_000*60*60*10;
  const source={sourceFrames,maxReadFrames:262_144,
    overviewPeaks:Array.from({length:96},()=>[-.1,.1]),
    async read(startFrame,frameCount){
      reads.push({startFrame,frameCount});
      activeReads++;maxActiveReads=Math.max(maxActiveReads,activeReads);
      try{
        await new Promise(resolve=>setTimeout(resolve,10));
        return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor,zoomIn,zoomOut;
  try{
    ({editor,zoomIn,zoomOut}=makeEditor(source,sourceFrames/(2*48_000)));
    await new Promise(resolve=>setTimeout(resolve,0));
    const readsBeforeZoom=reads.length;
    zoomOut.click();zoomOut.click();zoomIn.click();zoomIn.click();
    await waitForReadQuiet(source,reads);
    assert.equal(maxActiveReads,1,
      "a canceled detail pass must settle before the current viewport starts another read");
    assert.ok(reads.length>readsBeforeZoom,
      "the latest detail viewport must resume after the canceled PCM chunk settles");
  }finally{
    editor?.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
});

test("a moving detail viewport redirects the next waveform read to the current playhead",async()=>{
  const reads=[];let activeReads=0,releaseFirst;
  const firstRead=new Promise(resolve=>{releaseFirst=resolve;});
  const source={sourceFrames:48_000*120,maxReadFrames:262_144,
    overviewPeaks:Array.from({length:96},()=>[-.1,.1]),
    async read(startFrame,frameCount){
      reads.push({startFrame,frameCount});activeReads++;
      try{
        if(reads.length===1)await firstRead;
        return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor;
  try{
    const created=makeEditor(source,30);
    editor=created.editor;
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(reads.length,1,"the first detail tile should be pending");
    created.setPosition(32);
    editor.refresh(true);
    const pendingRightEdge=created.waveSegments.filter(segment=>segment.x===319).at(-1);
    assert.ok(pendingRightEdge&&Math.abs((pendingRightEdge.y1+pendingRightEdge.y2)/2-60)<2,
      "unread detail must keep a temporary source-coordinate overview envelope");
    assert.equal(created.wrap.dataset.waveformAvailability,"loading");
    releaseFirst();
    await waitForReadQuiet(source,reads);
    const newCenter=32*48_000;
    assert.ok(Math.abs(reads[1].startFrame-newCenter)<=2*48_000,
      "after the in-flight bounded read, detail decoding must follow the newest viewport instead of finishing the stale one: "+
        JSON.stringify(reads.slice(0,3)));
    const newRightEdge=36*48_000;
    assert.ok(reads.some(read=>read.startFrame+read.frameCount>=newRightEdge),
      "the newest viewport's right edge must receive detailed PCM peaks: "+
        JSON.stringify(reads.slice(-3)));
    const rightEdge=created.waveSegments.filter(segment=>segment.x===319).at(-1);
    assert.ok(rightEdge,"the rightmost detailed waveform pixel must be painted");
    assert.ok((rightEdge.y1+rightEdge.y2)/2<52,
      "the right edge must use its detailed positive PCM instead of the centered coarse overview: "+
        JSON.stringify(rightEdge));
    assert.equal(created.wrap.dataset.waveformAvailability,"ready");
  }finally{
    releaseFirst();editor?.setSource(null,48_000);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
});

test("zooming beyond a source bound does not repaint the unchanged waveform",async()=>{
  const reads=[];let activeReads=0;
  const source={sourceFrames:24_000,maxReadFrames:32_768,overviewPeaks:[],
    async read(startFrame,frameCount){
      activeReads++;
      reads.push({startFrame,frameCount});
      try{return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};}
      finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor,created;
  try{
    created=makeEditor(source,.5);editor=created.editor;
    await waitForReadQuiet(source,reads);
    const clearsBefore=created.fullClears;
    created.zoomOut.click();
    assert.equal(editor.spanFrames,24_000,"the initial span is already source-bounded");
    assert.equal(created.fullClears,clearsBefore,
      "a held/clicked zoom step at the clamped bound must not trigger a full repaint");
  }finally{
    editor?.setSource(null,48_000);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
});

test("a held zoom button stops scheduling frames at the source bound",async()=>{
  const reads=[];let activeReads=0;
  const source={sourceFrames:24_000,maxReadFrames:32_768,overviewPeaks:[],
    async read(startFrame,frameCount){
      activeReads++;
      reads.push({startFrame,frameCount});
      try{return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};}
      finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const originalRatio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  const originalRequest=Object.getOwnPropertyDescriptor(globalThis,"requestAnimationFrame");
  const originalCancel=Object.getOwnPropertyDescriptor(globalThis,"cancelAnimationFrame");
  const pending=new Map();let nextId=1;
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  Object.defineProperty(globalThis,"requestAnimationFrame",{configurable:true,
    value:callback=>{const id=nextId++;pending.set(id,callback);return id;}});
  Object.defineProperty(globalThis,"cancelAnimationFrame",{configurable:true,
    value:id=>pending.delete(id)});
  let editor,zoomOut,created;
  try{
    created=makeEditor(source);({editor,zoomOut}=created);
    await waitForReadQuiet(source,reads);
    while(pending.size){
      const [id,frame]=pending.entries().next().value;
      pending.delete(id);frame(performance.now());
    }
    const clearsBefore=created.fullClears;
    zoomOut.dispatch("pointerdown",{pointerId:3,pointerType:"touch",button:0,
      preventDefault(){}});
    await new Promise(resolve=>setTimeout(resolve,240));
    assert.equal(pending.size,1,"the long-press starts with one scheduled frame");
    const [id,frame]=pending.entries().next().value;
    pending.delete(id);frame(performance.now()+40);
    assert.equal(editor.spanFrames,24_000,"the zoom-out is already at its source bound");
    assert.equal(pending.size,0,
      "reaching a clamped zoom bound must stop the long-press animation loop");
    assert.equal(created.fullClears,clearsBefore,
      "the stopped hold must not repaint the waveform");
    zoomOut.dispatch("pointerup",{pointerId:3});
  }finally{
    zoomOut?.dispatch("pointercancel",{pointerId:3});
    editor?.setSource(null,48_000);
    await waitForReadQuiet(source,reads);
    if(originalRatio)Object.defineProperty(globalThis,"devicePixelRatio",originalRatio);
    else delete globalThis.devicePixelRatio;
    if(originalRequest)Object.defineProperty(globalThis,"requestAnimationFrame",originalRequest);
    else delete globalThis.requestAnimationFrame;
    if(originalCancel)Object.defineProperty(globalThis,"cancelAnimationFrame",originalCancel);
    else delete globalThis.cancelAnimationFrame;
  }
});

test("an aborted obsolete detail read restarts the latest paused viewport",async()=>{
  const reads=[];let activeReads=0,rejectFirst;
  const firstRead=new Promise((_,reject)=>{rejectFirst=reject;});
  const source={sourceFrames:48_000*120,maxReadFrames:262_144,
    overviewPeaks:Array.from({length:96},()=>[-.1,.1]),
    async read(startFrame,frameCount){
      reads.push({startFrame,frameCount});activeReads++;
      try{
        if(reads.length===1)await firstRead;
        return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor;
  try{
    const created=makeEditor(source,30);
    editor=created.editor;
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(reads.length,1,"the original viewport read should be pending");
    created.setPosition(70);
    editor.refresh(true);
    const error=new Error("playback decode preempted the stale waveform read");
    error.name="AbortError";
    rejectFirst(error);
    await waitForReadQuiet(source,reads);
    assert.ok(reads.length>=2,
      "the newest paused viewport must be read after the obsolete request aborts");
    assert.ok(Math.abs(reads[1].startFrame-70*48_000)<=2*48_000,
      "the restarted read should follow the latest seek instead of repeating the old range: "+
        JSON.stringify(reads.slice(0,3)));
  }finally{
    if(rejectFirst){
      const error=new Error("test cleanup");error.name="AbortError";
      rejectFirst(error);rejectFirst=null;
    }
    editor?.setSource(null,48_000);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
});

test("source-edge viewports keep one peak resolution and leave out-of-source time blank",async()=>{
  const sampleRate=48_000,sourceFrames=sampleRate*20,reads=[];
  let activeReads=0;
  const source={sourceFrames,maxReadFrames:32_768,overviewPeaks:[],
    async read(startFrame,frameCount){
      activeReads++;
      try{
        reads.push({startFrame,frameCount});
        return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
      }finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const original=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let editor,created;
  try{
    created=makeEditor(source,.5);
    editor=created.editor;
    await waitForReadQuiet(source,reads);
    const firstReads=reads.slice();
    created.setPosition(6.5);
    editor.refresh(true);
    await waitForReadQuiet(source,reads);
    const repeatedSourceFrames=reads.slice(firstReads.length).reduce((total,next)=>
      total+firstReads.reduce((overlap,prior)=>overlap+
        Math.max(0,Math.min(next.startFrame+next.frameCount,
          prior.startFrame+prior.frameCount)-Math.max(next.startFrame,prior.startFrame)),0),0);
    assert.equal(repeatedSourceFrames,0,
      "moving the viewport through the source-start edge must reuse absolute peak buckets; "+
        "re-read PCM frames: "+repeatedSourceFrames);

    created.setPosition(.5);
    editor.refresh(true);
    await waitForReadQuiet(source,reads);
    const outsideStartX=(created.editor.spanFrames/2-.5*sampleRate)/
      created.editor.spanFrames*320;
    const renderedOutside=created.waveSegments.filter(segment=>
      segment.x<Math.floor(outsideStartX));
    assert.equal(renderedOutside.length,0,
      "pixels before source frame zero must stay blank: "+
        JSON.stringify(renderedOutside.slice(0,3)));
  }finally{
    editor?.setSource(null,sampleRate);
    await waitForReadQuiet(source,reads);
    if(original)Object.defineProperty(globalThis,"devicePixelRatio",original);
    else delete globalThis.devicePixelRatio;
  }
});

test("high zoom prepares both edges and small forward/reverse scrubs reuse fine PCM",async()=>{
  const reads=[],sourceFrames=48_000*120;
  let activeReads=0;
  const source={sourceFrames,maxReadFrames:32_768,
    overviewPeaks:Array.from({length:96},()=>[-.95,.95]),
    async read(startFrame,frameCount){
      reads.push({startFrame,frameCount});activeReads++;
      try{return {startFrame,channels:[new Float32Array(frameCount).fill(.2)]};}
      finally{activeReads--;}
    }};
  Object.defineProperty(source,"activeReads",{get:()=>activeReads});
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,30);
    await waitForReadQuiet(source,reads);
    for(let i=0;i<10;i++)rig.zoomIn.click();
    await waitForReadQuiet(source,reads);
    const span=rig.editor.spanFrames;
    const before=reads.length;
    for(const direction of [1,-1]){
      rig.setPosition(30+direction*span/4/48_000);
      rig.editor.refresh(true);
      const left=rig.waveSegments.find(segment=>segment.x===0);
      const right=rig.waveSegments.find(segment=>segment.x===319);
      assert.ok(left&&right,"guarded detail must cover both edges");
      assert.ok([left,right].every(segment=>segment.y2-segment.y1<4),
        "do not paint coarse overview peaks at scrub edges");
    }
    await waitForReadQuiet(source,reads);
    assert.ok(reads.slice(before).every(read=>read.frameCount<=32768));
  }finally{
    rig?.editor.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;
  }
});

test("time ruler anchors fixed source frames, moving them with the viewport",()=>{
  const rate=48000,span=rate*4,source=rate*120;
  const a=sourceRulerTicks(rate*10,span,source,rate);
  const b=sourceRulerTicks(rate*10.25,span,source,rate);
  const shared=a.filter(t=>b.some(q=>q.frame===t.frame));
  assert.ok(shared.length>=2);
  for(const t of shared){
    const q=b.find(x=>x.frame===t.frame);
    assert.equal(t.label,q.label);
    assert.ok(Math.abs(q.fraction-t.fraction+.25/4)<1e-12);
  }
  assert.ok(sourceRulerTicks(0,span,source,rate).every(t=>t.frame>=0&&t.fraction>=.5));
  assert.ok(sourceRulerTicks(source,span,source,rate).every(t=>t.frame<=source&&t.fraction<=.5));
  const fine=sourceRulerTicks(48000,2,source,rate);
  assert.equal(fine.length,3);
  assert.equal(new Set(fine.map(t=>t.label)).size,3);
  assert.ok(fine.every(t=>t.fraction>=0&&t.fraction<=1));
  for(const ticks of [a,b,fine,sourceRulerTicks(rate*60,rate*25,source,rate,3)])
    assert.ok(ticks.length<=5&&ticks.every(t=>t.fraction>=0&&t.fraction<=1));
});

test("sample zoom clears failed preview and restores only pending measured envelopes after a viewport change",async()=>{
  let rejectFirst,release;const first=new Promise((_,reject)=>{rejectFirst=reject;});
  const second=new Promise(resolve=>{release=resolve;});
  let activeReads=0,recover=false;const reads=[];
  const source={sourceFrames:64,channelCount:2,maxReadFrames:32768,
    overviewPeaks:Array.from({length:4},()=>[[-.6,.6],[-.6,.6]]),
    get activeReads(){return activeReads;},
    async read(startFrame,count){
      activeReads++;reads.push({startFrame,count});
      try{if(!recover)return await first;await second;
        return {startFrame,channels:[new Float32Array(count).fill(.2),
          new Float32Array(count).fill(-.1)]};
      }finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,32/48000);
    assert.equal(rig.wrap.dataset.waveformMode,"samples");
    assert.equal(rig.wrap.dataset.waveformAvailability,"loading");
    assert.ok(rig.previewRects.length>0,"draw measured envelopes, not false sample connections");
    assert.equal(rig.waveSegments.length,0);
    rejectFirst(Error("test PCM unavailable"));await waitForReadQuiet(source,reads);
    assert.equal(rig.wrap.dataset.waveformAvailability,"unavailable");
    assert.equal(rig.previewRects.length,0,"terminal sample failure must clear the coarse preview");
    assert.equal(rig.waveSegments.length,0);
    recover=true;rig.setPosition(48/48000);rig.editor.refresh();
    assert.equal(rig.wrap.dataset.waveformAvailability,"loading");
    assert.ok(rig.previewRects.length>0,"a new viewport can preview during its new request");
    assert.equal(rig.waveSegments.length,0);
    release();await waitForReadQuiet(source,reads);
    assert.equal(rig.wrap.dataset.waveformAvailability,"ready");
    assert.equal(rig.previewRects.length,0,"no temporary envelope remains after exact PCM");
    assert.ok(rig.waveSegments.length>0,"actual sample paths replace the preview");
  }finally{rejectFirst(Error("cleanup"));release();rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;}
});

test("terminal detail read failure clears its temporary overview instead of passing as precise",async()=>{
  let fail;const gate=new Promise((_,reject)=>{fail=reject;});
  const reads=[];let activeReads=0;
  const source={sourceFrames:48000*60,maxReadFrames:32768,
    overviewPeaks:Array.from({length:96},()=>[-.6,.6]),
    get activeReads(){return activeReads;},
    async read(startFrame,count){activeReads++;reads.push({startFrame,count});
      try{return await gate;}finally{activeReads--;}}
  };
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,30);
    assert.equal(rig.wrap.dataset.waveformAvailability,"loading");
    assert.ok(rig.waveSegments.length>0);
    fail(Error("test PCM unavailable"));await waitForReadQuiet(source,reads);
    assert.equal(rig.wrap.dataset.waveformAvailability,"unavailable");
    assert.equal(rig.waveSegments.length,0,"terminal failure must not retain the coarse preview");
  }finally{fail(Error("cleanup"));rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;}
});

test("temporary overview smooths measured bin steps and disappears when detail is ready",async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const reads=[];let activeReads=0;
  const source={sourceFrames:48000*60,maxReadFrames:32768,
    overviewPeaks:Array.from({length:96},(_,i)=>i%2?[-.8,.8]:[-.2,.2]),
    get activeReads(){return activeReads;},
    async read(startFrame,count){
      activeReads++;reads.push({startFrame,count});
      try{await gate;return {startFrame,channels:[new Float32Array(count).fill(.1)]};}
      finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,30);
    assert.equal(rig.wrap.dataset.waveformAvailability,"loading");
    const heights=rig.waveSegments.map(s=>s.y2-s.y1);
    assert.ok(heights.length>=310);
    assert.ok(Math.max(...heights)-Math.min(...heights)>40,"preserve measured envelope variation");
    const steps=heights.slice(1).map((h,i)=>Math.abs(h-heights[i]));
    assert.ok(Math.max(...steps)<10,"no hard stretched-bin boundary: "+Math.max(...steps));
    assert.ok(new Set(heights.map(h=>Math.round(h))).size>20,"interpolated envelope");
    release();await waitForReadQuiet(source,reads);
    assert.equal(rig.wrap.dataset.waveformAvailability,"ready");
    assert.ok(rig.waveSegments.every(s=>Math.abs(s.y2-s.y1-1)<.01),"only exact constant PCM remains");
  }finally{release();rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;}
});

test("late adjacent overview arrival repaints its interpolated neighbor",async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const reads=[];let activeReads=0;
  const peaks=Array.from({length:96},()=>[-.2,.2]);peaks[48]=null;
  const source={sourceFrames:48000*60,maxReadFrames:32768,overviewPeaks:peaks,
    get activeReads(){return activeReads;},
    async read(startFrame,count){activeReads++;reads.push({startFrame,count});
      try{await gate;return {startFrame,channels:[new Float32Array(count).fill(.1)]};}
      finally{activeReads--;}}
  };
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,30);
    // Source frame 1,440,000 is bin 48 at x=160. The left half of the
    // interpolation lies in bin 47 and must be repainted when 48 arrives.
    const height=x=>rig.waveSegments.filter(s=>s.x===x).at(-1);
    const before=height(157);assert.ok(before);
    assert.equal(height(165),undefined,"no invented peak inside an unread bin");
    peaks[48]=[-.8,.8];rig.editor.refreshOverview(1440000,1470000,48);
    const after=height(157);
    assert.ok(after.y2-after.y1>before.y2-before.y1+8,"neighbor preview must refresh");
    assert.ok(height(165));
  }finally{release();rig?.editor.setSource(null,48000);
    await waitForReadQuiet(source,reads);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;}
});

test("temporary detail boundary feathers only the pending side",async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const reads=[];let activeReads=0,firstRange;
  const source={sourceFrames:48000*60,maxReadFrames:32768,
    overviewPeaks:Array.from({length:96},()=>[-.6,.6]),
    get activeReads(){return activeReads;},
    async read(startFrame,count){
      activeReads++;reads.push({startFrame,count});
      try{
        if(!firstRange)firstRange={startFrame,count};else await gate;
        return {startFrame,channels:[new Float32Array(count).fill(.1)]};
      }finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,30);
    for(let i=0;i<100&&reads.length<2;i++)await new Promise(r=>setTimeout(r,1));
    assert.ok(reads.length>=2);
    rig.editor.refresh();
    const segments=rig.waveSegments;
    const height=x=>{const s=segments.filter(s=>s.x===x).at(-1);assert.ok(s);return s.y2-s.y1;};
    const start=30*48000-rig.editor.spanFrames/2;
    const spp=rig.editor.spanFrames/320;
    const edge=Math.floor((firstRange.startFrame-start)/spp);
    assert.ok(edge>6&&edge<310);
    assert.ok(height(edge-6)>50,"far preview retains the measured amplitude");
    assert.ok(height(edge-1)<height(edge-4),"only pending side tapers toward detail");
    assert.ok(Math.abs(height(edge+2)-1)<.01,"exact side remains unfiltered");
    release();await waitForReadQuiet(source,reads);
    assert.equal(rig.wrap.dataset.waveformAvailability,"ready");
    assert.ok(rig.waveSegments.every(s=>Math.abs(s.y2-s.y1-1)<.01));
  }finally{release();rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;}
});

test("an obsolete retry cannot mask the new viewport's terminal failure",async()=>{
  const reads=[];let activeReads=0;
  const source={sourceFrames:48000*120,maxReadFrames:32768,
    overviewPeaks:Array.from({length:96},()=>[-.6,.6]),
    get activeReads(){return activeReads;},
    async read(startFrame,count){
      activeReads++;reads.push({startFrame,count});
      try{
        const error=Error("test PCM failure");
        if(reads.length===1)error.name="AbortError";
        throw error;
      }finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,30);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads.length,1);
    assert.equal(rig.wrap.dataset.waveformAvailability,"loading");
    assert.ok(rig.waveSegments.length>0);
    rig.setPosition(70);rig.editor.refresh();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads.length,2);
    assert.equal(rig.wrap.dataset.waveformAvailability,"unavailable");
    assert.equal(rig.waveSegments.length,0);
    await waitForReadQuiet(source,reads);
    assert.equal(reads.length,2,"obsolete retry must not restart either viewport");
    assert.equal(rig.wrap.dataset.waveformAvailability,"unavailable");
  }finally{rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;}
});

test("time guides share source ticks and dBFS guides share the linear signal axis",async()=>{
  const rate=48000,sourceFrames=rate*2,amplitude=10**(-6/20);
  const reads=[];let activeReads=0;
  const source={sourceFrames,maxReadFrames:32768,overviewPeaks:[],
    get activeReads(){return activeReads;},
    async read(startFrame,count){
      activeReads++;reads.push({startFrame,count});
      try{return {startFrame,channels:[Float32Array.from({length:count},(_,i)=>i%2?amplitude:-amplitude)]};}
      finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<.0001,actual+" != "+expected);
  try{
    rig=makeEditor(source,1);await waitForReadQuiet(source,reads);
    assert.equal(rig.wrap.dataset.waveformAvailability,"ready");
    const checkTime=(center,span)=>{
      const vertical=rig.guides.filter(g=>!g.minor&&g.x1===g.x2&&g.y1!==g.y2);
      const expected=sourceRulerTicks(center,span,sourceFrames,rate,5);
      assert.equal(vertical.length,expected.length);
      vertical.forEach((g,i)=>{near(g.x1,expected[i].fraction*320);assert.equal(g.y2,120);assert.deepEqual(g.dash,[]);});
      const minor=rig.guides.filter(g=>g.minor&&g.x1===g.x2&&g.y1!==g.y2);
      assert.ok(minor.length>0);
      const all=[...vertical,...minor].map(g=>g.x1).sort((a,b)=>a-b);
      for(let i=1;i<all.length;i++)assert.ok(all[i]-all[i-1]>=18-.0001);
      for(const g of minor){
        assert.deepEqual(g.dash,[1,3]);
        const frame=center-span/2+g.x1*span/320;
        assert.ok(frame>=-.0001&&frame<=sourceFrames+.0001);
        near(frame,Math.round(frame));
      }
    };
    checkTime(rate,sourceFrames);
    const lower=60+amplitude*48,upper=60-amplitude*48;
    const horizontal=rig.guides.filter(g=>g.y1===g.y2);
    assert.ok(horizontal.every(g=>g.minor),"all amplitude guides use dashed subordinate lines");
    const minorHorizontal=rig.guides.filter(g=>g.y1===g.y2&&g.minor);
    assert.ok(minorHorizontal.length>0);
    for(const g of minorHorizontal){
      assert.deepEqual(g.dash,[1,3]);
      assert.ok(horizontal.filter(main=>main!==g).every(main=>Math.abs(main.y1-g.y1)>=9-.0001));
      assert.ok(Math.abs(g.y1-60)>=9);
      assert.ok(minorHorizontal.some(other=>Math.abs(other.y1+g.y1-120)<.0001));
    }
    assert.ok(rig.guideLabels.length>0&&rig.guideLabels.every(g=>g.color==="#ffffff7d"&&!g.outlined));
    assert.ok(horizontal.some(g=>Math.abs(g.y1-lower)<.0001));
    assert.ok(horizontal.some(g=>Math.abs(g.y1-upper)<.0001));
    near(rig.guideLabels.find(g=>g.label==="−6").y,lower);
    assert.ok(rig.guideLabels.some(g=>g.label==="0 dBFS"));
    assert.ok(rig.waveSegments.some(g=>Math.abs(g.y1-upper)<.0001));
    // The signal's minimum one-pixel stroke extension remains unchanged.
    assert.ok(rig.waveSegments.some(g=>Math.abs(g.y2-lower-1)<.0001));
    for(let i=1;i<rig.guideLabels.length;i++)
      assert.ok(rig.guideLabels[i-1].y-rig.guideLabels[i].y>=11.5);
    rig.zoomIn.click();await waitForReadQuiet(source,reads);
    const span=sourceFrames/2;checkTime(rate,span);
    rig.setPosition(.25);rig.editor.refresh();await waitForReadQuiet(source,reads);
    checkTime(rate*.25,span);
    assert.equal(rig.guideLabels.find(g=>g.label==="−6").y,lower);
  }finally{
    rig?.editor.setSource(null,rate);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;
  }
});


test("pending preview borrows only measured nearby variation and exact detail replaces it",async()=>{
  let release,firstRange,activeReads=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const reads=[],sourceFrames=48000*60;
  const source={sourceFrames,channelCount:1,maxReadFrames:32768,
    overviewPeaks:Array.from({length:96},()=>[[-.8,.8]]),
    get activeReads(){return activeReads;},
    async read(startFrame,count){
      activeReads++;reads.push({startFrame,count});
      try{
        if(!firstRange){
          firstRange={startFrame,count};
          return {startFrame,channels:[Float32Array.from({length:count},(_,i)=>{
            const frame=startFrame+i;
            const amplitude=[.2,.8,.4,.65][Math.floor(frame/2048)%4];
            return frame%2?amplitude:-amplitude;
          })]};
        }
        await gate;
        return {startFrame,channels:[new Float32Array(count).fill(.1)]};
      }finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,30);
    const start=30*48000-rig.editor.spanFrames/2,spp=rig.editor.spanFrames/320;
    // Before any fine data arrives the existing smooth, measured envelope
    // is unchanged. After one measured chunk the adjacent pending bin has
    // real variation evidence. The first exact chunk is not reinterpreted.
    const initial=rig.waveSegments.map(s=>s.y2-s.y1);
    assert.ok(Math.max(...initial)-Math.min(...initial)<.01);
    for(let i=0;i<100&&reads.length<2;i++)await new Promise(r=>setTimeout(r,1));
    assert.ok(reads.length>=2);
    rig.editor.refresh(true);
    assert.equal(rig.wrap.dataset.waveformAvailability,"loading");
    const pending=rig.waveSegments.filter(s=>{
      const frame=start+(s.x+.5)*spp;
      const end=firstRange.startFrame+firstRange.count;
      return frame>end+5*spp&&frame<end+30000;
    }).map(s=>s.y2-s.y1);
    assert.ok(pending.length>=5);
    assert.ok(Math.max(...pending)-Math.min(...pending)>15,
      "pending neighbor has measured-envelope texture: "+JSON.stringify(pending));
    const before=rig.waveSegments.map(s=>({...s}));
    rig.editor.refresh(true);
    assert.deepEqual(rig.waveSegments,before,"same source position is deterministic");
    release();await waitForReadQuiet(source,reads);
    assert.equal(rig.wrap.dataset.waveformAvailability,"ready");
    const exact=rig.waveSegments.filter(s=>{
      const frame=start+(s.x+.5)*spp;
      return frame>firstRange.startFrame+firstRange.count+5*spp;
    });
    assert.ok(exact.length>20);
    assert.ok(exact.every(s=>Math.abs(s.y2-s.y1-1)<.01),
      "real returned detail replaces the visual texture");
  }finally{release();rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;}
});


test("hidden detail stops after the current bounded read and resumes the same cache",async()=>{
  let visible=true,release,activeReads=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const reads=[];
  const source={sourceFrames:48000*60,channelCount:1,maxReadFrames:32768,
    overviewPeaks:Array.from({length:96},()=>[[-.6,.6]]),
    get activeReads(){return activeReads;},
    async read(startFrame,count){
      activeReads++;reads.push([startFrame,count]);
      try{await gate;return {startFrame,channels:[new Float32Array(count).fill(.2)]};}
      finally{activeReads--;}
    }};
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  let rig;
  try{
    rig=makeEditor(source,30,{isDisplayActive:()=>visible});
    assert.equal(reads.length,1);
    const paints=rig.fullClears,first=reads[0].slice();
    visible=false;release();
    await new Promise(resolve=>setTimeout(resolve,30));
    rig.editor.refresh(true);
    assert.equal(reads.length,1,"do not request another invisible detail chunk");
    assert.equal(rig.fullClears,paints,"hidden data arrival must not paint");
    visible=true;rig.editor.refresh(true);
    await waitForReadQuiet(source,reads);
    assert.equal(rig.wrap.dataset.waveformAvailability,"ready");
    assert.ok(reads.length>1,"foreground resumes incomplete detail");
    assert.equal(reads.filter(([start,count])=>start===first[0]&&count===first[1]).length,1,
      "retain the completed first chunk across visibility changes");
  }finally{release();rig?.editor.setSource(null,48000);
    if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);
    else delete globalThis.devicePixelRatio;}
});


test("waveform appearance validates color values and preserves default palette",async()=>{
  const {normalizeWaveformAppearance,DEFAULT_WAVEFORM_APPEARANCE,getWaveformAppearance,setWaveformAppearance,waveformChannelColor}=await import("./waveform-appearance.mjs");
  const next=normalizeWaveformAppearance({left:"#FF000080",right:"invalid",unknown:"#123456"});
  assert.equal(next.left,"#ff000080");assert.equal(next.right,DEFAULT_WAVEFORM_APPEARANCE.right);
  assert.equal(Object.hasOwn(next,"unknown"),false);
  assert.equal(next.minorGrid,"#ffffff1a");
  try{
    setWaveformAppearance(next,{persist:false});
    assert.equal(waveformChannelColor(0),"#ff000080");
    assert.equal(getWaveformAppearance().right,DEFAULT_WAVEFORM_APPEARANCE.right);
  }finally{setWaveformAppearance(DEFAULT_WAVEFORM_APPEARANCE,{persist:false});}
});


test("three contacts and capture loss retain hold until the final release",()=>{
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  const states=[],motions=[],positions=[];
  const rig=makeEditor([new Float32Array(96000)],1,{onScrubState:v=>states.push(v),
    onScrubMotion:(speed,phase,frame)=>motions.push({speed,phase,frame}),onPosition:v=>positions.push(v)});
  try{
    rig.pointer("pointerdown",1,50,40);rig.pointer("pointerdown",2,250,80);
    rig.pointer("pointerdown",3,150,60);
    assert.equal(rig.wrap.dataset.interaction,"pinch");
    rig.pointer("lostpointercapture",2,250,80);
    assert.equal(rig.wrap.dataset.interaction,"pinch");
    assert.deepEqual(states,[true]);
    rig.pointer("pointercancel",2,250,80);
    assert.equal(rig.wrap.dataset.interaction,"pinch");
    rig.pointer("pointerup",3,150,60);
    assert.equal(rig.wrap.dataset.interaction,"pan");
    assert.deepEqual(states,[true]);
    assert.ok(motions.every(m=>m.phase!=="release"&&m.phase!=="cancel"));
    rig.pointer("pointermove",1,100,40);
    assert.ok(positions.length>0);assert.equal(motions.at(-1).phase,"move");
    rig.pointer("pointerup",1,100,40);
    assert.deepEqual(states,[true,false]);assert.equal(motions.at(-1).phase,"release");
  }finally{rig.editor.setSource(null,48000);if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);else delete globalThis.devicePixelRatio;}
});
test("vertical pinch and reversal at the zoom limit remain responsive",()=>{
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  const rig=makeEditor([new Float32Array(96000)],1);
  try{
    rig.pointer("pointerdown",1,160,30);rig.pointer("pointerdown",2,160,90);
    rig.pointer("pointermove",2,160,30);
    assert.equal(rig.editor.spanFrames,96000);
    rig.pointer("pointermove",2,160,32);
    assert.ok(rig.editor.spanFrames<96000);
    rig.pointer("pointerup",2,160,32);rig.pointer("pointermove",1,130,30);
    rig.pointer("pointerup",1,130,30);
  }finally{rig.editor.setSource(null,48000);if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);else delete globalThis.devicePixelRatio;}
});


test("pan at source limit does not start playback and reverses without an overscroll dead zone",()=>{
  const ratio=Object.getOwnPropertyDescriptor(globalThis,"devicePixelRatio");
  Object.defineProperty(globalThis,"devicePixelRatio",{configurable:true,value:1});
  const starts=[],motions=[],positions=[];
  const rig=makeEditor([new Float32Array(96000)],0,{onStart:v=>starts.push(v),
    onPosition:v=>positions.push(v),onScrubMotion:(speed,phase,frame)=>motions.push({speed,phase,frame})});
  try{
    rig.pointer("pointerdown",1,90,40);
    rig.pointer("pointermove",1,200,40);rig.pointer("pointermove",1,250,40);
    assert.deepEqual(starts,[]);assert.deepEqual(positions,[]);
    assert.ok(motions.every(m=>m.phase==="hold"));
    rig.pointer("pointermove",1,240,40);
    assert.ok(positions.at(-1)>0,"reverse responds from the current clamped position");
    assert.equal(starts.length,1);
    rig.pointer("pointerup",1,240,40);
    assert.equal(motions.at(-1).phase,"release");
  }finally{rig.editor.setSource(null,48000);if(ratio)Object.defineProperty(globalThis,"devicePixelRatio",ratio);else delete globalThis.devicePixelRatio;}
});
