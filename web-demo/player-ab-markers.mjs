const validFrame=value=>Number.isSafeInteger(value)&&value>=0;

export function toggleSourceMarker(markers,frame,tolerance=0){
  if(!validFrame(frame)||!Number.isFinite(tolerance)||tolerance<0)
    return [...new Set(markers.filter(validFrame))].sort((a,b)=>a-b);
  const values=[...new Set(markers.filter(validFrame))].sort((a,b)=>a-b);
  const existing=values.findIndex(value=>Math.abs(value-frame)<=tolerance);
  if(existing>=0)values.splice(existing,1);
  else values.push(frame);
  return values.sort((a,b)=>a-b);
}

// Edit one selected marker, never silently merge two distinct source frames.
// Markers are source samples, unlike the exclusive B endpoint.
export function moveSourceMarker(markers,from,to,sourceFrames){
  if(!validFrame(from)||!validFrame(to)||!validFrame(sourceFrames)||to>=sourceFrames||
     !markers.includes(from)||(to!==from&&markers.includes(to)))return null;
  return markers.map(frame=>frame===from?to:frame).sort((a,b)=>a-b);
}

export function adjacentSourceMarker(markers,position,direction){
  if(direction===1)return markers.find(frame=>frame>position)??null;
  if(direction===-1){
    for(let i=markers.length-1;i>=0;i--)if(markers[i]<position)return markers[i];
  }
  return null;
}

export function nearestMarkerLoop(markers,position,sourceFrames){
  if(!Number.isSafeInteger(sourceFrames)||sourceFrames<2||!Number.isFinite(position))
    return null;
  const values=[...new Set(markers.filter(value=>validFrame(value)&&value<=sourceFrames))]
    .sort((a,b)=>a-b);
  if(values.length<2)return null;
  let upper=values.findIndex(value=>value>=position);
  if(upper<0)upper=values.length-1;
  if(upper===0)upper=1;
  const lower=Math.max(0,upper-1);
  const a=values[lower],b=values[upper];
  return b>a?{a,b}:null;
}

function validLoopEdit(loop,edge,frame,sourceFrames){
  return Number.isSafeInteger(sourceFrames)&&sourceFrames>=1&&
    validFrame(loop?.a)&&validFrame(loop?.b)&&loop.a<loop.b&&loop.b<=sourceFrames&&
    (edge==="a"||edge==="b")&&Number.isFinite(frame);
}

// Chosen endpoint wins. Crossing the other moves it using the old length,
// limited only by the source edge. This owns both direct and precise edits.
export function reconcileLoopEndpoint(loop,edge,frame,sourceFrames){
  if(!validLoopEdit(loop,edge,frame,sourceFrames)||!Number.isSafeInteger(frame))return null;
  const span=loop.b-loop.a;
  let {a,b}=loop;
  if(edge==="a"){
    a=Math.max(0,Math.min(sourceFrames-1,frame));
    if(a>=b)b=Math.min(sourceFrames,a+span);
  }else{
    b=Math.max(1,Math.min(sourceFrames,frame));
    if(b<=a)a=Math.max(0,b-span);
  }
  return {a,b};
}

export function shiftLoopToFrame(loop,edge,frame,sourceFrames){
  if(!validLoopEdit(loop,edge,frame,sourceFrames))return null;
  const span=loop.b-loop.a;
  if(span>=sourceFrames)return {a:0,b:sourceFrames};
  if(edge==="a"){
    const a=Math.min(sourceFrames-span,Math.max(0,Math.round(frame)));
    return {a,b:a+span};
  }
  const b=Math.min(sourceFrames,Math.max(span,Math.round(frame)));
  return {a:b-span,b};
}
