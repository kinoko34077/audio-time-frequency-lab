/** #63 U2: display-only interpolation of render-thread source position.
 * The AudioWorklet is authoritative: never feed this value back to transport,
 * DSP, A/B state, seek or gesture commands.
 */
export const MAX_DISPLAY_LEAD_SECONDS=0.035;
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const wrap=(p,a,b)=>a+((p-a)%(b-a)+(b-a))%(b-a);

/**
 * progress.sourceFrame is the first source frame AFTER an audio quantum.
 * progress.outputTime is the AudioContext time at that quantum's end.
 * The main thread may paint between 8-quantum progress reports. Extrapolate
 * only to the next nearby paint, and never across a transport revision.
 */
export function displaySourceFrameFromProgress(progress,{audioTime,sourceRate,sourceFrames}){
  if(!Number.isFinite(sourceRate)||sourceRate<=0||
     !Number.isSafeInteger(sourceFrames)||sourceFrames<1)
    throw RangeError("invalid display source length or rate");
  if(!progress||!Number.isFinite(progress.sourceFrame))return null;
  const base=clamp(progress.sourceFrame,0,sourceFrames);
  if(!progress.running||progress.ended||!Number.isFinite(progress.speed)||
     !Number.isFinite(progress.outputTime)||!Number.isFinite(audioTime))
    return base;
  const elapsed=clamp(audioTime-progress.outputTime,0,MAX_DISPLAY_LEAD_SECONDS);
  const predicted=base+elapsed*progress.speed*sourceRate;
  if(progress.loopEnabled&&
     Number.isSafeInteger(progress.loopStartFrame)&&
     Number.isSafeInteger(progress.loopEndFrame)&&
     progress.loopStartFrame>=0&&
     progress.loopStartFrame<progress.loopEndFrame&&
     progress.loopEndFrame<=sourceFrames){
    // Floating-point extrapolation must not make a 1-sample A/B interval
    // appear to move to B or wrap to the adjacent source frame.
    if(progress.loopEndFrame-progress.loopStartFrame===1)
      return progress.loopStartFrame;
    return wrap(predicted,progress.loopStartFrame,progress.loopEndFrame);
  }
  return clamp(predicted,0,sourceFrames);
}


// Quantize once, before separating minutes/seconds. Display-only; never
// feed the rounded text back into a source-frame or transport command.
export function formatSourceTime(seconds,precision=1){
  if(!Number.isInteger(precision)||precision<0||precision>8)
    throw RangeError("invalid time display precision");
  if(!Number.isFinite(seconds))return "—";
  const value=Math.max(0,seconds),unit=10**precision;
  const ticks=Math.round(value*unit);
  // For exceptionally long coordinates, retain the integer seconds rather
  // than multiplying them beyond the safe-integer range.
  let whole,fraction;
  if(Number.isSafeInteger(ticks)){
    whole=Math.floor(ticks/unit);fraction=ticks%unit;
  }else{
    whole=Math.floor(value);
    fraction=Math.round((value-whole)*unit);
    if(fraction===unit){whole++;fraction=0;}
  }
  const minutes=Math.floor(whole/60);
  const remainder=String(whole%60).padStart(2,"0");
  return minutes+":"+remainder+(precision?"."+String(fraction).padStart(precision,"0"):"");
}
