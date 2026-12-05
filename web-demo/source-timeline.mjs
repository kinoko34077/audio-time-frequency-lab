/** #36 R1 pure source-time transport. Does not render sound or claim gaplessness.
 * A/B coordinates are original-source sample frames, independent of zoom/UI.
 */
import {formatFixedDecimal} from "./parameter-units.mjs";
export const SPEED_LIMIT=8;
export const SPEED_RAIL_PRESETS=Object.freeze([1,2,4,8]);
const finite=v=>typeof v==="number"&&Number.isFinite(v);
const frame=v=>Number.isSafeInteger(v)&&v>=0;
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const wrap=(p,a,b)=>a+((p-a)%(b-a)+(b-a))%(b-a);
// Single transport-owned A/B coordinate semantics for every realtime DSP.
// A synth may choose the context it analyzes, but never independently define
// source-loop wrap direction, endpoint inclusivity or interpolation neighbor.
export function loopSourcePosition(position,state){
  return state.loopEnabled?
    wrap(position,state.loopStartFrame,state.loopEndFrame):position;
}
export function nextSourceSampleIndex(index,state,sourceFrames){
  return state.loopEnabled&&index+1>=state.loopEndFrame?
    state.loopStartFrame:Math.min(sourceFrames-1,index+1);
}

// User-entered source position, not a rounded/predicted display clock.
// A sample input is exact; time is quantized once to the nearest frame.
export function parseSourceFrameInput(raw,{unit,sourceRate,min=0,max}){
  if(!frame(min)||!frame(max)||min>max||!finite(sourceRate)||sourceRate<=0)
    throw RangeError("invalid source position bounds");
  const text=String(raw).trim();
  let value;
  if(unit==="samples"){
    if(!/^\d+$/.test(text))throw RangeError("integer sample required");
    value=Number(text);
  }else if(unit==="time"){
    const parts=text.match(/^(\d+):([0-5]?\d(?:\.\d+)?)$/);
    let seconds;
    if(parts)seconds=Number(parts[1])*60+Number(parts[2]);
    else if(/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text))seconds=Number(text);
    else throw RangeError("invalid source time");
    value=Math.round(seconds*sourceRate);
  }else throw RangeError("invalid source position unit");
  if(!frame(value)||value<min||value>max)throw RangeError("source position out of range");
  return value;
}

// Both waveform surfaces navigate the same integer source coordinates.
export function keyboardSourceFrame(key,position,sourceFrames,step){
  if(!frame(sourceFrames)||sourceFrames<1||!finite(position)||!finite(step)||step<=0)return null;
  if(key==="Home")return 0;
  if(key==="End")return sourceFrames-1;
  const direction=key==="ArrowLeft"||key==="ArrowDown"?-1:
    key==="ArrowRight"||key==="ArrowUp"?1:0;
  return direction?clamp(Math.round(position)+direction*Math.max(1,Math.round(step)),0,sourceFrames-1):null;
}
export function validatePlaybackSpeed(s){
  if(!finite(s)||s<-SPEED_LIMIT||s>SPEED_LIMIT)
    throw RangeError("speed must be finite and within -8..8");
  return Object.is(s,-0)?0:s;
}
/** Natural pitch follows absolute source-rate magnitude; zero has no pitch. */
export function naturalPitchSemitones(speed){
  const magnitude=Math.abs(validatePlaybackSpeed(speed));
  return magnitude===0?null:12*Math.log2(magnitude);
}
/** Temporary directional shuttle is four times the configured magnitude,
 * bounded by the existing renderer limit; the saved speed is unchanged. */
export function shuttlePlaybackSpeed(configuredSpeed,direction){
  const speed=validatePlaybackSpeed(configuredSpeed);
  if(direction!==-1&&direction!==1)throw RangeError("invalid shuttle direction");
  return validatePlaybackSpeed(direction*Math.min(SPEED_LIMIT,4*Math.abs(speed)));
}
export function validateSpeedRailRange(range){
  // Presets are suggestions, not limits on a user-specified visible range.
  if(!finite(range)||range<=0||range>SPEED_LIMIT)
    throw RangeError("speed rail range must be greater than 0 and no more than 8");
  return range;
}
export function speedOnRail(speed,range){
  validatePlaybackSpeed(speed);validateSpeedRailRange(range);
  return clamp(speed,-range,range);
}
export function formatPlaybackSpeed(speed,{editing=false}={}){
  const s=validatePlaybackSpeed(speed);
  return editing?String(s):formatFixedDecimal(s);
}
/** Source time in frames; speed=0 freezes time but DOES NOT synthesize audio. */
export function createSourceTimeline({
  sourceFrames,sourceSampleRate,outputSampleRate=sourceSampleRate,
  speed=1,startFrame=0,loopStartFrame=0,loopEndFrame=sourceFrames,
  loopEnabled=false
}={}){
  if(!frame(sourceFrames)||sourceFrames<1)throw RangeError("sourceFrames must be a positive safe integer");
  if(!finite(sourceSampleRate)||sourceSampleRate<=0||
     !finite(outputSampleRate)||outputSampleRate<=0)throw RangeError("invalid sample rate");
  if(!frame(startFrame)||startFrame>sourceFrames)throw RangeError("invalid startFrame");
  const valid=(a,b)=>frame(a)&&frame(b)&&a<b&&b<=sourceFrames;
  if(!valid(loopStartFrame,loopEndFrame))throw RangeError("invalid A/B source-frame interval");
  if(typeof loopEnabled!=="boolean")throw TypeError("loopEnabled must be boolean");
  let position=startFrame,rate=validatePlaybackSpeed(speed),
      A=loopStartFrame,B=loopEndFrame,loop=loopEnabled,revision=0,ended=false,endedDirection=0;
  const reconcile=()=>{
    if(loop){
      ended=false;endedDirection=0;
      if(position<A||position>=B)position=rate<0?B-1:A;
    }else if(rate<0&&position===sourceFrames){
      position=sourceFrames-1;
    }else if(rate>0&&position===sourceFrames){
      ended=true;endedDirection=1;
    }
  };
  const state=()=>Object.freeze({
    sourceFrame:position,speed:rate,loopStartFrame:A,loopEndFrame:B,
    loopEnabled:loop,revision,ended
  });
  const delta=frames=>frames*rate*sourceSampleRate/outputSampleRate;
  reconcile();
  const api={
    get state(){return state();},
    sourceFrameAt(outputOffset=0,{allowOutside=false}={}){
      // Signed offsets are read-only look-ahead/look-behind queries against
      // this same clock. advance() still accepts only rendered frame counts.
      if(!Number.isSafeInteger(outputOffset)||typeof allowOutside!=="boolean")
        throw RangeError("invalid output-frame offset");
      if(ended&&!loop&&!allowOutside)return null;
      const p=position+delta(outputOffset);
      if(loop)return wrap(p,A,B);
      return allowOutside||p>=0&&p<sourceFrames?p:null;
    },
    sampleIndexAt(outputOffset=0){
      const p=api.sourceFrameAt(outputOffset);
      return p===null?null:Math.floor(p);
    },
    advance(outputFrames){
      if(!frame(outputFrames))throw RangeError("invalid output frame count");
      // An exhausted unlooped direction stays exhausted across render quanta.
      if(outputFrames===0||(!loop&&ended))return position;
      const p=position+delta(outputFrames);
      if(loop)position=wrap(p,A,B);
      else{
        position=clamp(p,0,sourceFrames);
        if(rate<0&&p<0){ended=true;endedDirection=-1;}
        else if(rate>0&&p>=sourceFrames){ended=true;endedDirection=1;}
      }
      // The audio render callback needs a scalar: no frozen snapshot allocation.
      return position;
    },
    seek(p){
      if(!frame(p)||p>sourceFrames)throw RangeError("invalid seek frame");
      const old=position,wasEnded=ended;
      position=p;ended=false;endedDirection=0;reconcile();
      if(!Object.is(old,position)||wasEnded!==ended)revision++;
      return state();
    },
    // One scratch action updates frame + velocity as a single transport
    // revision. Do not expose an intermediate old-speed/new-position state.
    scrub(p,s){
      if(!frame(p)||p>=sourceFrames)throw RangeError("invalid scratch frame");
      const next=validatePlaybackSpeed(s),oldPosition=position,oldRate=rate,
        wasEnded=ended;
      position=p;rate=next;ended=false;endedDirection=0;
      reconcile();
      if(!Object.is(oldPosition,position)||!Object.is(oldRate,rate)||
         wasEnded!==ended)revision++;
      return state();
    },
    setSpeed(s){
      const next=validatePlaybackSpeed(s);
      if(Object.is(rate,next))return state();
      rate=next;
      // Magnitude edits or freezing time must not re-arm an exhausted stream.
      // A genuine reversal back into the source is allowed to re-arm it.
      if(!(ended&&!loop&&(next===0||Math.sign(next)===endedDirection))){
        ended=false;endedDirection=0;reconcile();
      }
      revision++;
      return state();
    },
    setLoopBounds(a,b){
      if(!valid(a,b))throw RangeError("invalid A/B source-frame interval");
      if(A===a&&B===b)return state();
      A=a;B=b;if(loop){ended=false;endedDirection=0;reconcile();}revision++;
      return state();
    },
    setLoopConfiguration(a,b,enabled){
      if(!valid(a,b)||typeof enabled!=="boolean")
        throw RangeError("invalid A/B source-frame configuration");
      if(A===a&&B===b&&loop===enabled)return state();
      const preserveExhaustion=ended&&!loop&&!enabled;
      A=a;B=b;loop=enabled;
      if(!preserveExhaustion){ended=false;endedDirection=0;reconcile();}
      revision++;
      return state();
    },
    setLoopEnabled(enabled){
      if(typeof enabled!=="boolean")throw TypeError("loopEnabled must be boolean");
      if(loop===enabled)return state();
      loop=enabled;ended=false;endedDirection=0;reconcile();revision++;
      return state();
    }
  };
  return api;
}
