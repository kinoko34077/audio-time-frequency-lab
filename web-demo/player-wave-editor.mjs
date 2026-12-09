// Audio Lab #36 R4: whole-track overview is the legacy #wave, while this
// detailed viewport follows the fixed CENTER playhead. No transport state is
// duplicated: sample coordinates and callback actions belong to app.mjs.
// Interaction patterns reference AudioStretch / Apple Voice Memos; no assets
// or proprietary UI imagery are copied.
import {scrubSpeed,releaseScrubSpeed} from "./scrub-kinetics.mjs";
import {bindPressRepeat} from "./press-repeat.mjs";
import {formatSourceTime} from "./player-display-clock.mjs";
import {drawWaveformUnavailableBand} from "./waveform-range-peaks.mjs";
import {getWaveformAppearance,waveformChannelColor} from "./waveform-appearance.mjs";
import {keyboardSourceFrame} from "./source-timeline.mjs";
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const DETAIL_READ_FRAMES=32_768;
const DETAIL_MAX_READS=64;
const DETAIL_MAX_CACHE_LEVELS=8;
// Drawing only: a short transition at the precise/preview boundary.
const PREVIEW_SEAM_CSS_PIXELS=4;
// The amplitude axis belongs to the same linear PCM transform as all signal paths.
const amplitudeY=(value,height)=>height/2-value*height*.40;
const smoothstep=t=>t*t*(3-2*t);
const mixPeak=(a,b,t)=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
const channelizePeak=peak=>Array.isArray(peak?.[0])?peak:
  Array.isArray(peak)&&peak.length===2&&peak.every(Number.isFinite)?[peak]:null;
const mixChannelPeaks=(a,b,t)=>{
  const left=channelizePeak(a),right=channelizePeak(b);
  return left&&right&&left.length===right.length?
    left.map((peak,index)=>mixPeak(peak,right[index],t)):left;
};
function unionChannelPeaks(peaks){
  if(!peaks?.length)return null;
  let low=1,high=-1;
  for(const peak of peaks){
    if(!peak)continue;
    low=Math.min(low,peak[0]);high=Math.max(high,peak[1]);
  }
  return high===-1&&low===1?null:[low,high];
}
function combineChannelPeaks(entries,expectedCount){
  let count=expectedCount;
  if(!count)count=entries.find(entry=>Array.isArray(entry)&&
    Array.isArray(entry[0]))?.length??0;
  if(!count)return null;
  const result=Array.from({length:count},()=>[1,-1]);
  let complete=false,missing=false;
  for(const entry of entries){
    const channels=count===1&&Array.isArray(entry)&&entry.length===2&&
      entry.every(Number.isFinite)?[entry]:entry;
    if(!Array.isArray(channels)||channels.length!==count||
       !channels.every(peak=>Array.isArray(peak)&&peak.length===2)){
      missing=true;continue;
    }
    complete=true;
    for(let channel=0;channel<count;channel++){
      result[channel][0]=Math.min(result[channel][0],channels[channel][0]);
      result[channel][1]=Math.max(result[channel][1],channels[channel][1]);
    }
  }
  if(!complete)return null;
  return {peaks:result.map(([low,high])=>
    high===-1&&low===1?[0,0]:[low,high]),missing};
}
// Interpolate measured neighboring bin centers, never bridge an unread bin.
// The interpolated envelope is not inserted into either peak cache.
function interpolatePreviewPeak(at,coordinate,fallback,coarseBlock=0,fineBlock=0,fineBuckets=null){
  const bin=Math.floor(coordinate);
  const current=channelizePeak(at(bin));
  if(!current)return fallback;
  const left=Math.floor(coordinate-.5),fraction=coordinate-.5-left;
  const a=channelizePeak(at(left)),b=channelizePeak(at(left+1));
  const base=a&&b&&a.length===b.length?
    mixChannelPeaks(a,b,smoothstep(fraction)):current;
  // At sample zoom only the existing measured-envelope preview is allowed.
  // At other zooms, borrow a LOCAL measured fine-envelope pattern, never
  // PCM samples or a new read. Source coordinates fix its phase on repaint.
  if(!fineBuckets||fineBlock<=1||coarseBlock<2*fineBlock)return base;
  const offset=coordinate-bin;
  const weight=smoothstep(Math.min(1,offset*8,(1-offset)*8));
  if(!(weight>0))return base;
  for(const direction of [-1,1]){
    const neighbor=bin+direction,reference=channelizePeak(at(neighbor));
    if(!reference||reference.length!==current.length)continue;
    const start=neighbor*coarseBlock,end=start+coarseBlock;
    const index=Math.floor((neighbor+offset)*coarseBlock/fineBlock);
    const contains=i=>i*fineBlock>=start&&(i+1)*fineBlock<=end;
    if(!contains(index))continue;
    const fine=channelizePeak(fineBuckets.get(index));
    const adjacent=channelizePeak(fineBuckets.get(contains(index+1)?index+1:
      contains(index-1)?index-1:-1));
    if(!fine||!adjacent||fine.length!==current.length||adjacent.length!==current.length)continue;
    let textured=false;
    const result=base.map((peak,ch)=>{
      const r=reference[ch],c=current[ch],f=fine[ch],g=adjacent[ch];
      if(![r,c,f,g,peak].every(p=>Array.isArray(p)&&p.length===2&&
        p.every(Number.isFinite)&&p[0]<=p[1]))return peak;
      const range=r[1]-r[0],target=c[1]-c[0];
      // Reject silence, substantially different local envelopes, and a
      // constant or inconsistent fine observation. No invented jitter.
      if(!(range>0&&target>=range/2&&target<=range*2)||
         Math.abs(c[0]+c[1]-r[0]-r[1])>Math.max(range,target)||
         f[0]<r[0]||f[1]>r[1]||g[0]<r[0]||g[1]>r[1]||
         (f[0]===g[0]&&f[1]===g[1]))return peak;
      const span=peak[1]-peak[0];
      if(!(span>0))return peak;
      const mapped=[peak[0]+span*(f[0]-r[0])/range,
        peak[0]+span*(f[1]-r[0])/range];
      textured=true;
      return mixPeak(peak,mapped,weight);
    });
    if(textured)return result;
  }
  return base;
}
// Source-anchored time grid: choose a stable interval for the current zoom,
// then move the actual frame positions through the viewport. Never rewrite
// floating labels at fixed quarter-screen coordinates.
function sourceRulerStep(spanFrames,rate,capacity){
  const desired=spanFrames/(capacity-1);
  let step=1;
  if(desired>1){
    const seconds=desired/rate;
    const decade=10**Math.floor(Math.log10(seconds));
    const nice=[1,2,5,10].find(n=>n*decade>=seconds)||10;
    step=Math.max(1,Math.ceil(nice*decade*rate));
  }
  return step;
}
export function sourceRulerTicks(centerFrame,spanFrames,sourceFrames,rate,capacity=5){
  if(!(spanFrames>0&&sourceFrames>0&&rate>0&&capacity>=2))return [];
  const step=sourceRulerStep(spanFrames,rate,capacity);
  const start=centerFrame-spanFrames/2,end=start+spanFrames;
  const first=Math.ceil(Math.max(0,start)/step)*step;
  const last=Math.min(sourceFrames,end);
  const precision=Math.max(2,Math.min(8,Math.ceil(-Math.log10(step/rate))));
  const ticks=[];
  for(let frame=first;frame<=last&&ticks.length<capacity;frame+=step){
    ticks.push({frame,fraction:(frame-start)/spanFrames,label:formatSourceTime(frame/rate,precision)});
  }
  return ticks;
}
function peakHierarchy(channels){
  const n=channels[0].length,block=256,count=Math.ceil(n/block);
  const channelLevels=channels.map(()=>({low:new Float32Array(count),high:new Float32Array(count)}));
  for(let k=0;k<count;k++){
    for(let channel=0;channel<channels.length;channel++){
      let lo=1,hi=-1;
      for(let i=k*block;i<Math.min(n,(k+1)*block);i++){
        const value=channels[channel][i];
        if(value<lo)lo=value;
        if(value>hi)hi=value;
      }
      channelLevels[channel].low[k]=lo;
      channelLevels[channel].high[k]=hi;
    }
  }
  const levels=[{block,channels:channelLevels}];
  while(levels.at(-1).channels[0].low.length>1){
    const last=levels.at(-1),size=Math.ceil(last.channels[0].low.length/2);
    const nextChannels=last.channels.map(previous=>{
      const low=new Float32Array(size),high=new Float32Array(size);
      for(let i=0;i<size;i++){
        const a=i*2,b=Math.min(previous.low.length-1,a+1);
        low[i]=Math.min(previous.low[a],previous.low[b]);
        high[i]=Math.max(previous.high[a],previous.high[b]);
      }
      return {low,high};
    });
    levels.push({block:last.block*2,channels:nextChannels});
  }
  return levels;
}
export function createPlayerWaveEditor({
  canvas,wrap,overviewSelection,overviewViewport=null,markerA,markerB,zoomIn,zoomOut,zoomLabel,
  channelToggle=null,onChannelViewChange=()=>{},
  rulerTicks=[],getMarkers=()=>[],getPosition,onPosition,onStart,onAB,onScrubState,
  onScrubMotion=()=>{},
  continuousRefresh=false,isDisplayActive=()=>true
}){
  let channelView="aggregate",channelFadeTimer=null;
  let channels=null,source=null,detailBuckets=new Map(),detailLevels=new Map(),
    detailBlockFrames=0;
  let detailPending=null,desiredDetailRange=null;
  let detailUsesOverview=false;
  let detailFailedKey=null,detailRetriedKey=null;
  let detailRetryTimer=null,detailRevision=0;
  let contentRevision=0,renderedContentRevision=-1,scheduledRefresh=0;
  let signalCanvas=null,signalShiftCanvas=null,signalFrame=NaN;
  let signalWidth=0,signalHeight=0,signalSpan=NaN;
  let signalNeedsFullPaint=true,renderedPreviewAllowed=true;
  const signalDirtyRanges=new Map();
  const rulerLabelWidths=[];
  let markerHalfWidth=null;
  const availabilityStatus=wrap.querySelector?.(".wave-data-status");
  function setAvailability(value){
    if(wrap.dataset.waveformAvailability===value)return;
    wrap.dataset.waveformAvailability=value;
    canvas.setAttribute("aria-busy",String(value==="loading"));
    // Routine range loads are expected during every scroll/zoom. Retain
    // aria-busy and raster availability without repeating a status notice.
    if(availabilityStatus)availabilityStatus.textContent=value==="unavailable"?"波形未取得":"";
  }
  let rate=48000,levels=null,frames=0,spanFrames=rate*8;
  let lastFrame=NaN,lastSpan=NaN,lastWidth=0,lastHeight=0;
  const pointers=new Map();
  let gesture=null,dragged=false,active=false;
  function updateChannelToggle(){
    if(!channelToggle)return;
    channelToggle.textContent=channelView;
    channelToggle.setAttribute?.("aria-label","波形表示: "+
      (channelView==="LR"?"左右":channelView==="L"?"左":"右"));
    channelToggle.title=channelView==="LR"?"左右チャンネルを表示（押して切替）":
      channelView==="L"?"左チャンネルを表示（押して切替）":
        "右チャンネルを表示（押して切替）";
    if(channelToggle.dataset)channelToggle.dataset.channelView=channelView;
  }
  function revealChannelToggle(){
    if(!channelToggle||channelToggle.hidden)return;
    if(channelToggle.dataset)channelToggle.dataset.idle="false";
    if(channelFadeTimer!==null)clearTimeout(channelFadeTimer);
    channelFadeTimer=setTimeout(()=>{
      channelFadeTimer=null;
      if(channelToggle.dataset)channelToggle.dataset.idle="true";
    },3000);
    channelFadeTimer?.unref?.();
  }
  function setChannelView(next){
    if(!["LR","L","R"].includes(next)||next===channelView)return;
    channelView=next;updateChannelToggle();
    signalNeedsFullPaint=true;signalDirtyRanges.clear();contentRevision++;
    scheduleRefresh();onChannelViewChange();revealChannelToggle();
  }
  function configureChannelView(){
    const count=source?.channelCount??channels?.length??0;
    const available=frames>0&&count===2;
    channelView=available?"LR":"aggregate";
    if(channelToggle)channelToggle.hidden=!available;
    updateChannelToggle();
    if(available)revealChannelToggle();
    else if(channelFadeTimer!==null){clearTimeout(channelFadeTimer);channelFadeTimer=null;}
  }
  for(const name of ["pointerenter","pointerdown","focusin"])
    channelToggle?.addEventListener(name,revealChannelToggle);
  channelToggle?.addEventListener("click",()=>{
    setChannelView(channelView==="LR"?"L":channelView==="L"?"R":"LR");
    revealChannelToggle();
  });
  wrap.addEventListener?.("pointerenter",revealChannelToggle);
  wrap.addEventListener?.("pointerdown",revealChannelToggle);
  function displayedChannelIndexes(count){
    if(channelView==="L")return count>0?[0]:[];
    if(channelView==="R")return count>1?[1]:[];
    if(channelView==="LR")return count>1?[0,1]:[];
    return Array.from({length:Math.min(2,count)},(_,index)=>index);
  }
  function displayedPeak(peaks,index){
    return index===-1?unionChannelPeaks(peaks):peaks?.[index]??null;
  }
  function signalChannelIndexes(count){
    if(channelView==="L")return [0];
    if(channelView==="R")return [1];
    if(channelView==="LR")return [0,1];
    return [-1];
  }
  function applyPinchMidpoint(g,mid){
    const midpointDelta=mid-g.lastMid;
    g.framePosition=clamp(g.framePosition-
      midpointDelta*spanFrames/Math.max(1,canvas.clientWidth),0,frames-1);
    const nextFrame=Math.round(g.framePosition);
    if(nextFrame!==g.lastFrame){
      const now=performance.now();
      g.velocity=scrubSpeed(g.lastFrame,nextFrame,now-g.lastMoveTime,rate);
      g.lastFrame=nextFrame;g.lastMoveTime=now;
      g.lastMovedAt=now;g.moved=true;
      clearTimeout(g.idleTimer);
      g.idleTimer=setTimeout(()=>{
        if(active&&gesture===g){
          g.velocity=0;onScrubMotion(0,"hold",g.lastFrame);
        }
      },90);
      onScrubMotion(g.velocity,"move",nextFrame);
      onPosition(nextFrame/rate,{start:false,scrub:true});
    }
    g.lastMid=mid;
  }
  function flushPinchMidpoint(g){
    if(g?.midpointFrame){
      if(typeof cancelAnimationFrame==="function")cancelAnimationFrame(g.midpointFrame);
      else clearTimeout(g.midpointFrame);
      g.midpointFrame=0;
    }
    if(g&&Number.isFinite(g.pendingMid)){
      const mid=g.pendingMid;g.pendingMid=NaN;
      applyPinchMidpoint(g,mid);
    }
  }
  function finishScrub(gesture,reason){
    clearTimeout(gesture?.idleTimer);
    if(!active)return;
    if(reason==="release"&&(gesture?.moved||gesture?.fromPinch)){
      const elapsed=performance.now()-(gesture.lastMovedAt??-Infinity);
      onScrubMotion(releaseScrubSpeed(gesture.velocity??0,elapsed),"release");
    }else onScrubMotion(0,"cancel");
  }
  const center=(seconds=getPosition())=>clamp(Math.round(seconds*rate),0,Math.max(0,frames-1));
  function markSignalDirty(key,start,end){
    if(Number.isFinite(start)&&Number.isFinite(end)&&end>start)
      signalDirtyRanges.set(key,[start,end]);
  }
  function scheduleRefresh(){
    if(!isDisplayActive()||
       (typeof continuousRefresh==="function"?continuousRefresh():continuousRefresh))return;
    if(typeof requestAnimationFrame!=="function"){refresh();return;}
    if(scheduledRefresh)return;
    scheduledRefresh=requestAnimationFrame(()=>{
      scheduledRefresh=0;refresh();
    });
  }
  function resetDetailFailure(){
    if(detailRetryTimer!==null)clearTimeout(detailRetryTimer);
    detailRetryTimer=null;detailFailedKey=null;detailRetriedKey=null;
  }
  function setSource(nextChannels,nextRate){
    cancelGesture();
    source=nextChannels&&typeof nextChannels.read==='function'?
      nextChannels:null;
    channels=source?null:nextChannels;
    resetDetailFailure();
    detailBuckets.clear();detailLevels.clear();detailBuckets=new Map();
    detailBlockFrames=0;desiredDetailRange=null;detailUsesOverview=false;
    detailPending=null;
    detailRevision++;
    contentRevision++;
    signalNeedsFullPaint=true;signalDirtyRanges.clear();signalFrame=NaN;
    if(scheduledRefresh&&typeof cancelAnimationFrame==="function"){
      cancelAnimationFrame(scheduledRefresh);scheduledRefresh=0;
    }
    rate=nextRate||48000;
    frames=source?.sourceFrames||channels?.[0]?.length||0;
    if(rulerTicks[0]?.parentElement)rulerTicks[0].parentElement.hidden=!frames;
    markerA.hidden=!frames;markerB.hidden=!frames;
    wrap.dataset.waveformMode="peaks";
    setAvailability(frames?"loading":"empty");
    if(overviewViewport)overviewViewport.hidden=!frames;
    markerHalfWidth=null;
    levels=channels&&frames?peakHierarchy(channels):null;
    configureChannelView();
    spanFrames=Math.max(2,Math.min(frames,rate*12));
    lastFrame=NaN;lastSpan=NaN;refresh(true);
  }
  function boundsToX(frame,c,w){
    return w*(.5+(frame-c)/spanFrames);
  }
  // Only pending detail may borrow a lower-resolution envelope. All
  // grids are source-coordinate caches; no stretched bitmap is retained.
  const previewAllowed=()=>!detailFailedKey||detailRetryTimer!==null;
  function detailPeakCandidates(){
    return [...detailLevels.keys()]
      .filter(block=>detailUsesOverview||block<=detailBlockFrames||previewAllowed())
      .sort((a,b)=>
        (detailUsesOverview?0:Number(a>detailBlockFrames)-Number(b>detailBlockFrames))||
        Math.abs(Math.log2(a/detailBlockFrames))-Math.abs(Math.log2(b/detailBlockFrames)));
  }
  function softenPreviewBoundary(peak,position,seamFrames){
    if(!(seamFrames>0&&detailBlockFrames>0))return peak;
    // Only the preview is blended towards a nearby measured detail bin.
    // Keep this local in screen space, independent of the source length.
    const block=detailBlockFrames,index=Math.floor(position/block);
    let nearest=null,distance=seamFrames;
    const reach=Math.min(8,Math.ceil(seamFrames/block)+1);
    for(let step=-reach;step<=reach;step++){
      const bucket=index+step,exact=detailBuckets.get(bucket);
      if(!exact)continue;
      const gap=Math.max(0,bucket*block-position,position-(bucket+1)*block);
      if(gap<distance){nearest=exact;distance=gap;}
    }
    return nearest?mixChannelPeaks(peak,nearest,smoothstep(1-distance/seamFrames)):peak;
  }
  function sampledPeak(from,to,level,detailCandidates,position=(from+to)/2,seamFrames=0){
    if(to<=from)return null;
    const channelCount=source?.channelCount??channels?.length??
      level?.channels?.length??1;
    if(source){
      if(detailBlockFrames>0){
        // A finer resolution retained from the previous zoom level can cover
        // many bins per output pixel after zooming out. Try nearby cached
        // resolutions, but bound aggregation and fall back to the overview
        // instead of scanning an unbounded cache range on every paint.
        for(const blockFrames of detailCandidates){
          const buckets=detailLevels.get(blockFrames);
          const begin=Math.floor(from/blockFrames);
          const end=Math.floor((to-1)/blockFrames);
          if(end-begin>256)continue;
          let complete=true;const ranges=[];
          for(let bucket=begin;bucket<=end;bucket++){
            const peak=buckets.get(bucket);
            if(!peak){complete=false;break;}
            ranges.push(peak);
          }
          if(complete){
            const result=combineChannelPeaks(ranges,channelCount);
            if(!result||result.missing)continue;
            const peak=result.peaks;
            if(!detailUsesOverview&&blockFrames>detailBlockFrames&&to-from<=blockFrames)
              return {peaks:softenPreviewBoundary(interpolatePreviewPeak(
                index=>buckets.get(index),position/blockFrames,peak,
                blockFrames,detailBlockFrames,detailBuckets),position,seamFrames),missing:false};
            return {peaks:peak,missing:false};
          }
        }
      }
      if(source.overviewPeaks?.length){
        const peaks=source.overviewPeaks;
        // Use already measured overview data at the same source time as
        // a temporary envelope, never as a completed detailed PCM bin.
        if(!detailUsesOverview&&!previewAllowed()&&
           Math.ceil(frames/peaks.length)>detailBlockFrames)return null;
        const begin=clamp(Math.floor(from*peaks.length/frames),0,peaks.length-1);
        const end=clamp(Math.floor((to-1)*peaks.length/frames),begin,peaks.length-1);
        let missing=false;const ranges=[];
        for(let i=begin;i<=end;i++){
          const peak=peaks[i];if(!peak){missing=true;continue;}
          ranges.push(peak);
        }
        const result=combineChannelPeaks(ranges,channelCount);
        if(!result)return null;
        missing||=result.missing;
        const blockFrames=frames/peaks.length;
        if(!missing&&!detailUsesOverview&&blockFrames>detailBlockFrames&&to-from<=blockFrames)
          return {peaks:softenPreviewBoundary(interpolatePreviewPeak(
            index=>peaks[index],position/blockFrames,result.peaks,
            blockFrames,detailBlockFrames,detailBuckets),position,seamFrames),missing:false};
        return {peaks:result.peaks,missing};
      }else return null;
    }else if(!channels)return null;
    else if(level){
      // Coarse hierarchy bins deliberately include partial border samples:
      // their visual envelope is conservative, and no raw whole-song scan is
      // repeated on each playback animation frame.
      const begin=clamp(Math.floor(from/level.block),0,level.channels[0].low.length-1);
      const end=clamp(Math.floor((to-1)/level.block),begin,level.channels[0].low.length-1);
      const peaks=level.channels.map(channel=>{
        let low=1,high=-1;
        for(let i=begin;i<=end;i++){
          low=Math.min(low,channel.low[i]);high=Math.max(high,channel.high[i]);
        }
        return [low===1&&high===-1?0:low,high===-1&&low===1?0:high];
      });
      return {peaks,missing:false};
    }else{
      const peaks=channels.map(channel=>{
        let low=1,high=-1;
        for(let i=from;i<to;i++){
          const value=channel[i];
          if(value<low)low=value;
          if(value>high)high=value;
        }
        return [low===1&&high===-1?0:low,high===-1&&low===1?0:high];
      });
      return {peaks,missing:false};
    }
    /* istanbul ignore next */
    return null;
  }
  // A measured fine chunk may supply a temporary texture one coarse bin
  // away. Invalidate only those translated source intervals, not the whole
  // raster; exact bins still take priority over every preview.
  function markPreviewTextureDirty(start,end){
    if(detailUsesOverview||detailBlockFrames<=1||!previewAllowed())return false;
    const coarseBlocks=[...detailLevels.keys()];
    if(source?.overviewPeaks?.length)coarseBlocks.push(frames/source.overviewPeaks.length);
    const viewStart=center()-spanFrames/2,viewEnd=viewStart+spanFrames;
    const halo=2*detailBlockFrames;
    let changed=false;
    for(const block of coarseBlocks){
      if(block<2*detailBlockFrames)continue;
      for(const direction of [-1,1]){
        const offset=block*direction;
        const from=Math.max(0,start+offset-halo,viewStart);
        const to=Math.min(frames,end+offset+halo,viewEnd);
        if(to<=from)continue;
        // No redraw obligation where the requested detail already exists.
        let pending=false;
        for(let i=Math.floor(from/detailBlockFrames);
          i<Math.ceil(to/detailBlockFrames);i++){
          if(!detailBuckets.has(i)){pending=true;break;}
        }
        if(pending){
          markSignalDirty("texture:"+block+":"+direction+":"+start,from,to);
          changed=true;
        }
      }
    }
    return changed;
  }
  function requestDetail(start,end){
    if(!source||!isDisplayActive())return;
    const from=clamp(Math.floor(start),0,Math.max(0,frames-1));
    const to=clamp(Math.ceil(end),from+1,frames);
    const key=from+':'+to;
    const pixelRatio=Math.min(devicePixelRatio||1,2);
    const maxSummaryBins=Math.max(1,
      Math.ceil(canvas.clientWidth*pixelRatio));
    const reader=source;
    const maxRead=Number.isSafeInteger(reader.maxReadFrames)?
      reader.maxReadFrames:DETAIL_READ_FRAMES;
    const readFrames=Math.max(1,Math.min(DETAIL_READ_FRAMES,maxRead));
    // Peak resolution follows the complete viewport, not the portion that
    // currently intersects the source. Quantized bins avoid invalidating all
    // decoded peaks on every small pinch/held-button zoom step.
    const wantedBlock=Math.max(1,Math.ceil(spanFrames/maxSummaryBins));
    const requestedBlockFrames=Math.max(1,Math.min(readFrames,
      2**Math.ceil(Math.log2(wantedBlock))));
    // Keep each quantized grid separately. A zoom-out can reuse matching
    // coarse bins, or request bounded coarse PCM while a finer grid serves
    // as the immediate source-coordinate peak preview.
    if(requestedBlockFrames!==detailBlockFrames){
      let buckets=detailLevels.get(requestedBlockFrames);
      if(!buckets)buckets=new Map();
      detailLevels.delete(requestedBlockFrames);
      detailLevels.set(requestedBlockFrames,buckets);
      while(detailLevels.size>DETAIL_MAX_CACHE_LEVELS){
        const oldest=detailLevels.keys().next().value;
        detailLevels.delete(oldest);
      }
      detailBlockFrames=requestedBlockFrames;detailBuckets=buckets;
      signalDirtyRanges.clear();
      // The prior raster may contain a coarser level. Repaint at the
      // current scale rather than stretch those pixels into visible blocks.
      signalNeedsFullPaint=true;
      resetDetailFailure();
    }else if(!detailLevels.has(detailBlockFrames)){
      detailBuckets=new Map();detailLevels.set(detailBlockFrames,detailBuckets);
    }
    const blockFrames=detailBlockFrames;
    const visibleStart=Math.floor(from/blockFrames)*blockFrames;
    const visibleEnd=Math.min(frames,Math.ceil(to/blockFrames)*blockFrames);
    const overviewOnly=visibleEnd-visibleStart>readFrames*DETAIL_MAX_READS;
    if(overviewOnly!==detailUsesOverview)signalNeedsFullPaint=true;
    detailUsesOverview=overviewOnly;
    if(overviewOnly){
      // Wide zoom uses the whole-track overview. Stop the old bounded read
      // after its current chunk and keep cached detail available for a later
      // zoom-in. sampledPeak falls back to overview for wide pixels.
      desiredDetailRange=null;
      if(detailPending)detailRevision++;
      resetDetailFailure();
      return;
    }
    // At high zoom, decode a bounded guard on both sides before it enters
    // the viewport. Center-first tile selection still favors visible pixels.
    const guard=spanFrames<=2*readFrames?Math.min(readFrames,
      Math.max(64,Math.min(maxSummaryBins,
        Math.ceil((visibleEnd-visibleStart)/blockFrames/2)))*blockFrames):0;
    const summaryStart=Math.max(0,visibleStart-guard);
    const summaryEnd=Math.min(frames,visibleEnd+guard);
    if(detailFailedKey&&detailFailedKey!==key){
      // A different viewport can load again, so repaint any previously
      // unavailable strip with its now eligible temporary envelope.
      resetDetailFailure();
    }
    desiredDetailRange={start:summaryStart,end:summaryEnd,blockFrames,
      readFrames,maxSummaryBins,key};
    if(detailPending||detailFailedKey===key)return;
    const firstBucket=Math.floor(summaryStart/blockFrames);
    const afterLastBucket=Math.ceil(summaryEnd/blockFrames);
    let complete=true;
    for(let bucket=firstBucket;bucket<afterLastBucket;bucket++){
      if(!detailBuckets.has(bucket)){complete=false;break;}
    }
    if(complete){
      resetDetailFailure();
      return;
    }
    const revision=detailRevision;
    const requestToken={};
    detailPending=requestToken;
    let activeKey=key;
    let obsoleteRequestFailed=false;
    (async()=>{
      let chunkIndex=0;
      while(true){
        if(source!==reader||revision!==detailRevision||!isDisplayActive())return;
        const target=desiredDetailRange;
        if(!target||target.blockFrames!==detailBlockFrames)return;
        const firstBucket=Math.floor(target.start/blockFrames);
        const afterLastBucket=Math.ceil(target.end/blockFrames);
        const centerBucket=Math.floor(center()/blockFrames);
        let bucket=-1,distance=Infinity;
        for(let candidate=firstBucket;candidate<afterLastBucket;candidate++){
          if(detailBuckets.has(candidate))continue;
          const nextDistance=Math.abs(candidate-centerBucket);
          if(nextDistance<distance){bucket=candidate;distance=nextDistance;}
        }
        if(bucket<0){
          resetDetailFailure();
          return;
        }
        const maxReadBuckets=Math.max(1,
          Math.floor(target.readFrames/blockFrames));
        let afterBucket=bucket+1;
        while(afterBucket<afterLastBucket&&
              afterBucket-bucket<maxReadBuckets&&
              !detailBuckets.has(afterBucket))afterBucket++;
        let firstReadBucket=bucket;
        while(firstReadBucket>firstBucket&&
              afterBucket-firstReadBucket<maxReadBuckets&&
              !detailBuckets.has(firstReadBucket-1))firstReadBucket--;
        const chunkStart=firstReadBucket*blockFrames;
        const count=Math.min(target.readFrames,frames-chunkStart,
          (afterBucket-firstReadBucket)*blockFrames);
        activeKey=target.key;
        const range=await reader.read(chunkStart,count,{priority:'waveform'});
        if(source!==reader||revision!==detailRevision||
           detailBlockFrames!==blockFrames)return;
        if(range?.startFrame!==chunkStart||!Array.isArray(range.channels)||
           !range.channels.length||
           (Number.isSafeInteger(reader.channelCount)&&
             range.channels.length!==reader.channelCount)||
           !range.channels.every(channel=>channel instanceof Float32Array&&
             channel.length===count))
          throw Error('progressive waveform source returned an invalid PCM range');
        const chunkEnd=chunkStart+count;
        const afterChunkBucket=Math.ceil(chunkEnd/blockFrames);
        // New detail just outside the viewport can change a preview seam.
        const halo=PREVIEW_SEAM_CSS_PIXELS*spanFrames/Math.max(1,canvas.clientWidth);
        const visibleFirstBucket=Math.floor(Math.max(0,center()-spanFrames/2-halo)/blockFrames);
        const visibleAfterLastBucket=Math.ceil(Math.min(frames,
          center()+spanFrames/2+halo)/blockFrames);
        let visiblePeaksChanged=false;
        for(let index=firstReadBucket;index<afterChunkBucket;index++){
          if(detailBuckets.has(index))continue;
          const bucketStart=index*blockFrames;
          const offset=bucketStart-chunkStart;
          const length=Math.min(blockFrames,frames-bucketStart);
          // Keep one measured envelope per channel in the existing bounded
          // detail cache. A one-frame bin is already its exact sample value.
          const peak=range.channels.map(channel=>{
            let low=1,high=-1;
            for(let sample=offset;sample<offset+length;sample++){
              const value=channel[sample];
              if(value<low)low=value;
              if(value>high)high=value;
            }
            return low===1&&high===-1?[0,0]:[low,high];
          });
          detailBuckets.set(index,peak);
          if(index>=visibleFirstBucket&&index<visibleAfterLastBucket){
            visiblePeaksChanged=true;
            markSignalDirty("detail:"+index,bucketStart,bucketStart+length);
          }
        }
        if(markPreviewTextureDirty(chunkStart,chunkEnd))visiblePeaksChanged=true;
        chunkIndex++;
        const maxCachedBuckets=Math.min(8192,
          Math.max(1024,target.maxSummaryBins*4));
        if(detailBuckets.size>maxCachedBuckets){
          const currentCenter=Math.floor(center()/blockFrames);
          const keep=new Set([...detailBuckets.keys()].sort((a,b)=>
            Math.abs(a-currentCenter)-Math.abs(b-currentCenter))
            .slice(0,maxCachedBuckets));
          let evictedStart=Infinity,evictedEnd=-Infinity;
          for(const cached of detailBuckets.keys()){
            if(keep.has(cached))continue;
            detailBuckets.delete(cached);
            evictedStart=Math.min(evictedStart,cached*blockFrames);
            evictedEnd=Math.max(evictedEnd,(cached+1)*blockFrames);
            if(cached>=visibleFirstBucket&&cached<visibleAfterLastBucket){
              visiblePeaksChanged=true;
              const bucketStart=cached*blockFrames;
              markSignalDirty("detail:"+cached,bucketStart,
                Math.min(frames,bucketStart+blockFrames));
            }
          }
          if(evictedEnd>evictedStart&&markPreviewTextureDirty(evictedStart,evictedEnd))
            visiblePeaksChanged=true;
        }
        // Retain completed absolute source buckets so a moving viewport only
        // needs the newly exposed edge, not a full rescan on every pan.
        if(chunkIndex%4===0)await new Promise(resolve=>setTimeout(resolve,0));
        if(visiblePeaksChanged){contentRevision++;scheduleRefresh();}
      }
    })().catch(error=>{
      if(source!==reader||revision!==detailRevision)return;
      const failedKey=activeKey;
      if(desiredDetailRange?.key!==failedKey){
        obsoleteRequestFailed=true;
        resetDetailFailure();
        return;
      }
      detailFailedKey=failedKey;
      if(error?.name==='AbortError'&&detailRetriedKey!==failedKey){
        if(detailRetryTimer!==null)clearTimeout(detailRetryTimer);
        detailRetryTimer=setTimeout(()=>{
          detailRetryTimer=null;
          if(source!==reader||revision!==detailRevision||
             desiredDetailRange?.key!==failedKey)return;
          detailRetriedKey=failedKey;detailFailedKey=null;refresh(true);
        },160);
      }
      contentRevision++;scheduleRefresh();
    }).finally(()=>{
      if(detailPending===requestToken){
        detailPending=null;
        const target=desiredDetailRange;
        // A zoom can invalidate the pending block resolution or cancel it
        // while switching to the overview. Restart only when that obsolete
        // read settles; ordinary completion and failed-key retry handling
        // must not recurse into another request here.
        if(source===reader&&target&&
           (revision!==detailRevision||detailBlockFrames!==blockFrames||
            obsoleteRequestFailed))
          requestDetail(target.start,target.end);
      }
    });
  }
  function zoom(factor){
    if(!frames)return false;
    const next=clamp(spanFrames*factor,2,Math.max(2,frames));
    if(next===spanFrames)return false;
    // All zoom-only actions change magnification around the fixed head,
    // never the source position. Moving a pinch midpoint remains a scrub.
    spanFrames=next;
    lastFrame=NaN;refresh(true);
    return true;
  }
  function ensureSignalCanvases(width,height){
    if(typeof document==="undefined")return null;
    if(!signalCanvas){
      signalCanvas=document.createElement("canvas");
      signalCanvas.id="wave-detail-buffer";
      signalShiftCanvas=document.createElement("canvas");
      signalShiftCanvas.id="wave-detail-shift-buffer";
    }
    for(const buffer of [signalCanvas,signalShiftCanvas]){
      if(buffer.width!==width)buffer.width=width;
      if(buffer.height!==height)buffer.height=height;
    }
    return {signal:signalCanvas.getContext("2d"),
      shift:signalShiftCanvas.getContext("2d")};
  }
  // At one or more CSS pixels per sample, use the actual source samples.
  // Lines connect only actual samples. A temporary aggregate envelope
  // can fill missing cells, but never supplies a fabricated sample point.
  const sampleMode=(width,ratio)=>spanFrames<=width/ratio;
  function drawExactSamples(context,width,height,c,ratio){
    const first=Math.max(0,Math.floor(c-spanFrames/2)-1);
    const last=Math.min(frames-1,Math.ceil(c+spanFrames/2)+1);
    const buckets=source?detailLevels.get(1):null;
    const rows=[];
    for(let frame=first;frame<=last;frame++){
      const peak=buckets?.get(frame);
      const values=source?(Array.isArray(peak)&&peak.every(channel=>
        Array.isArray(channel)&&channel.length===2)?peak.map(channel=>channel[0]):null):
        channels?.map(channel=>channel[frame]);
      rows.push({frame,x:boundsToX(frame,c,width),values});
    }
    const count=source?.channelCount??channels?.length??
      Math.max(1,...rows.map(row=>row.values?.length??0));
    const selected=displayedChannelIndexes(count);
    // In sample mode the shift buffer is otherwise unused (full redraw).
    // Assemble R's complete path, dots and preview on that transparent layer
    // before multiplying it once with L, never R with its own raster.
    const rightLayer=channelView==="LR"&&context.canvas===signalCanvas?
      signalShiftCanvas.getContext("2d"):null;
    if(rightLayer){
      rightLayer.globalCompositeOperation="source-over";
      rightLayer.clearRect(0,0,width,height);
    }
    const layerFor=channel=>channel===1&&rightLayer?rightLayer:context;
    context.globalCompositeOperation="source-over";
    // Draw only the missing cells from the already measured envelope.
    // Exact L/R sample paths still break at every missing point.
    const half=width/spanFrames/2;
    const candidates=source?detailPeakCandidates():[];
    const unavailable=[];
    for(const row of rows){
      if(selected.length&&selected.every(channel=>
        Number.isFinite(row.values?.[channel])))continue;
      const left=Math.max(0,row.x-half,boundsToX(0,c,width));
      const right=Math.min(width,row.x+half,boundsToX(frames,c,width));
      if(right<=left)continue;
      const peak=source&&previewAllowed()?
        sampledPeak(row.frame,row.frame+1,null,candidates):null;
      if(!peak||peak.missing||selected.some(channel=>!peak.peaks?.[channel]))
        unavailable.push([left,right]);
      if(!peak?.peaks)continue;
      // In a magnified sample cell, interpolate the envelope per backing
      // pixel rather than drawing one enlarged rectangle. Still no fake
      // left/right sample points or lines.
      const seam=PREVIEW_SEAM_CSS_PIXELS*ratio*spanFrames/width;
      // Assign each backing column to its cell by pixel center. Drawing
      // fractional one-pixel rectangles separately blends adjacent coverage
      // twice and produces a faint striped envelope at high magnification.
      for(let x=Math.ceil(left-.5);x<Math.ceil(right-.5);x++){
        const position=row.frame+.5+(x+.5-row.x)*spanFrames/width;
        const display=sampledPeak(row.frame,row.frame+1,null,candidates,position,seam);
        for(const channel of selected){
          const layer=layerFor(channel);
          const pair=display?.peaks?.[channel]??peak.peaks[channel];
          if(!pair)continue;
          layer.fillStyle=waveformChannelColor(channel);
          const top=amplitudeY(pair[1],height);
          const bottom=amplitudeY(pair[0],height);
          layer.fillRect(x,top,1,Math.max(ratio,bottom-top));
        }
      }
    }
    context.globalCompositeOperation="source-over";
    const dots=width/spanFrames>=4*ratio;
    const radius=Math.max(1,1.5*ratio);
    for(const channel of selected){
      const layer=layerFor(channel);
      const color=waveformChannelColor(channel);
      layer.strokeStyle=color;layer.lineWidth=Math.max(1,ratio);
      layer.beginPath();let connected=false;
      for(const row of rows){
        const value=row.values?.[channel];
        if(!Number.isFinite(value)){connected=false;continue;}
        const y=amplitudeY(value,height);
        if(connected)layer.lineTo(row.x,y);else layer.moveTo(row.x,y);
        connected=true;
      }
      layer.stroke();
      if(!dots)continue;
      layer.fillStyle=color;layer.beginPath();
      for(const row of rows){
        const value=row.values?.[channel];
        if(!Number.isFinite(value))continue;
        const y=amplitudeY(value,height);
        layer.moveTo(row.x+radius,y);layer.arc(row.x,y,radius,0,2*Math.PI);
      }
      layer.fill();
    }
    if(rightLayer){
      context.globalCompositeOperation="multiply";
      context.drawImage(signalShiftCanvas,0,0);
    }
    context.globalCompositeOperation=context.canvas===canvas?"source-over":"destination-over";
    for(const [left,right] of unavailable)drawWaveformUnavailableBand(context,left,right,height,ratio);
  }
  function drawSignal(context,width,height,c,ratio,clipStart=0,clipEnd=width){
    const fromX=clamp(Math.floor(clipStart),0,width);
    const toX=clamp(Math.ceil(clipEnd),fromX,width);
    if(toX<=fromX)return;
    context.save();
    context.beginPath();context.rect(fromX,0,toX-fromX,height);context.clip();
    // The visible canvas already contains the composited background/grid.
    // Only an independently cached signal raster needs its dirty strip cleared.
    if(context.canvas!==canvas)context.clearRect(fromX,0,toX-fromX,height);
    if(sampleMode(width,ratio)){
      drawExactSamples(context,width,height,c,ratio);
      context.globalCompositeOperation="source-over";
      context.restore();return;
    }
    const start=c-spanFrames/2,samplesPerPixel=spanFrames/width;
    const level=levels&&samplesPerPixel>=256?
      levels.slice().reverse().find(x=>x.block<=samplesPerPixel*1.6)||levels[0]:null;
    const detailCandidates=source?detailPeakCandidates():[];
    const count=source?.channelCount??channels?.length??level?.channels?.length??2;
    const selected=signalChannelIndexes(count);
    const columns=[];
    let missingStart=null;const unavailable=[];
    const closeMissing=x=>{
      if(missingStart!==null)unavailable.push([missingStart,x]);
      missingStart=null;
    };
    // Stroke coverage extends half a line width across the clip. Compute
    // adjacent columns under the same clip so partial and full paints agree.
    const drawFrom=Math.max(0,fromX-1),drawTo=Math.min(width,toX+1);
    for(let x=drawFrom;x<drawTo;x++){
      const pixelStart=start+x*samplesPerPixel;
      const pixelEnd=start+(x+1)*samplesPerPixel;
      // Time outside the source has no signal. Keeping this region transparent
      // lets the destination paint a stable background at either file edge.
      if(pixelEnd<=0||pixelStart>=frames){closeMissing(x);continue;}
      const from=clamp(Math.floor(pixelStart),0,frames-1);
      const to=clamp(Math.ceil(pixelEnd),from+1,frames);
      const peak=sampledPeak(from,to,level,detailCandidates,
        (pixelStart+pixelEnd)/2,PREVIEW_SEAM_CSS_PIXELS*ratio*samplesPerPixel);
      const display=selected.map(channel=>peak?.peaks?
        displayedPeak(peak.peaks,channel):null);
      if(!peak||peak.missing||display.some(channel=>!channel)){
        if(missingStart===null)missingStart=x;
      }else closeMissing(x);
      columns.push({x,display});
    }
    closeMissing(drawTo);
    for(let channel=0;channel<selected.length;channel++){
      const index=selected[channel];
      context.globalCompositeOperation=channelView==="LR"&&channel===1&&context.canvas!==canvas?"multiply":"source-over";
      context.strokeStyle=waveformChannelColor(index);
      context.lineWidth=Math.max(1,ratio);context.beginPath();
      for(const column of columns){
        const peak=column.display[channel];if(!peak)continue;
        const y1=amplitudeY(peak[1],height),y2=amplitudeY(peak[0],height);
        context.moveTo(column.x,Math.min(y1,y2));
        context.lineTo(column.x,Math.max(y1+ratio,y2+ratio));
      }
      context.stroke();
    }
    context.globalCompositeOperation=context.canvas===canvas?"source-over":"destination-over";
    for(const [left,right] of unavailable)drawWaveformUnavailableBand(context,left,right,height,ratio);
    context.globalCompositeOperation="source-over";
    context.restore();
  }
  function updateSignalBuffer(buffers,c,width,height,ratio,baseChanged,positionChanged){
    if(!buffers)return false;
    const {signal,shift}=buffers;
    const dimensionsChanged=signalWidth!==width||signalHeight!==height;
    const spanChanged=signalSpan!==spanFrames;
    // A changed span must be rasterized from source-coordinate peak bins.
    // Resampling the immediately previous raster on every zoom-out frame
    // compounds interpolation blur, even when the cached PCM grid is valid.
    // Keep whole-pixel shifts below for unchanged-span playback only.
    if(baseChanged||spanChanged||dimensionsChanged||!Number.isFinite(signalFrame)||
       (sampleMode(width,ratio)&&(positionChanged||signalDirtyRanges.size))){
      // Sample connections depend on their neighbors; a bounded exact
      // sample view is cheap to redraw and must never leave stale lines.
      drawSignal(signal,width,height,c,ratio);
      signalFrame=c;signalWidth=width;signalHeight=height;
      signalSpan=spanFrames;signalNeedsFullPaint=false;signalDirtyRanges.clear();
      return true;
    }
    signalWidth=width;signalHeight=height;
    if(positionChanged){
      // Reuse the PCM raster while the playhead advances. Move whole backing
      // pixels to avoid repeated full-width path generation and resampling blur,
      // then compute only the newly exposed strip from the same sampled PCM.
      const shiftX=Math.round((signalFrame-c)*width/spanFrames);
      if(Math.abs(shiftX)>=width/2){
        signal.clearRect(0,0,width,height);
        drawSignal(signal,width,height,c,ratio);
        signalFrame=c;signalDirtyRanges.clear();
      }else if(shiftX){
        shift.clearRect(0,0,width,height);
        shift.drawImage(signalCanvas,shiftX,0);
        signal.clearRect(0,0,width,height);
        signal.drawImage(signalShiftCanvas,0,0);
        signalFrame-=shiftX*spanFrames/width;
        if(shiftX>0)drawSignal(signal,width,height,signalFrame,ratio,0,shiftX+1);
        else drawSignal(signal,width,height,signalFrame,ratio,width+shiftX-1,width);
      }
    }
    const dirty=[];
    for(const [key,[start,end]] of signalDirtyRanges){
      const halo=PREVIEW_SEAM_CSS_PIXELS*ratio;
      const left=boundsToX(start,signalFrame,width)-halo;
      const right=boundsToX(end,signalFrame,width)+halo;
      if(right<=0||left>=width)continue;
      dirty.push([Math.max(0,Math.floor(left)-1),
        Math.min(width,Math.ceil(right)+1)]);
      signalDirtyRanges.delete(key);
    }
    dirty.sort((a,b)=>a[0]-b[0]);
    for(let index=0;index<dirty.length;){
      let [left,right]=dirty[index++];
      while(index<dirty.length&&dirty[index][0]<=right){
        right=Math.max(right,dirty[index++][1]);
      }
      drawSignal(signal,width,height,signalFrame,ratio,left,right);
    }
    return true;
  }
  function refresh(force=false,displaySeconds){
    if(!isDisplayActive()||!frames||!canvas.isConnected||!canvas.clientWidth)return;
    // An app-owned paint passes its already sampled display clock. Local
    // gesture/standalone refreshes still use the existing position getter.
    const c=center(displaySeconds),w=canvas.clientWidth,h=canvas.clientHeight;
    // Already invoked once per browser RAF by app.mjs. The former 32ms
    // throttle added an avoidable 30Hz stair-step to a 60Hz playhead.
    // A subpixel source movement does not alter the visible waveform; still
    // update marker positions, because A/B may have changed.
    const positionChanged=Math.abs(c-lastFrame)>
      spanFrames/Math.max(1,w)*.35;
    const dimensionsChanged=w!==lastWidth||h!==lastHeight;
    const spanChanged=spanFrames!==lastSpan;
    const contentChanged=contentRevision!==renderedContentRevision;
    const changed=force||dimensionsChanged||spanChanged||contentChanged||positionChanged||
      renderedPreviewAllowed!==previewAllowed();
    if(changed){
      lastFrame=c;lastSpan=spanFrames;lastWidth=w;lastHeight=h;
      const ratio=Math.min(devicePixelRatio||1,2);
      const pixelWidth=Math.max(1,Math.round(w*ratio));
      const pixelHeight=Math.max(1,Math.round(h*ratio));
      // Setting canvas.width or height *always clears the backing buffer*
      // and resets canvas state. Reallocate only on actual pixel resize.
      // This prevents a complete canvas reconstruction on every playhead RAF.
      if(canvas.width!==pixelWidth)canvas.width=pixelWidth;
      if(canvas.height!==pixelHeight)canvas.height=pixelHeight;
      const context=canvas.getContext("2d"),width=canvas.width,height=canvas.height;
      const xScale=width/w,scale=height/h;
      const start=c-spanFrames/2;
      const visibleStart=Math.max(0,start),visibleEnd=Math.min(frames,start+spanFrames);
      if(visibleEnd>visibleStart)requestDetail(visibleStart,visibleEnd);
      // A measured coarse envelope is only a preview. Readiness still
      // requires the requested detail grid, independent of what is drawn.
      let detailReady=true;
      if(source&&!detailUsesOverview&&detailBlockFrames>0){
        const first=Math.floor(visibleStart/detailBlockFrames);
        const after=Math.ceil(visibleEnd/detailBlockFrames);
        for(let bucket=first;bucket<after;bucket++){
          if(!detailBuckets.has(bucket)){detailReady=false;break;}
        }
      }
      if(source&&detailUsesOverview){
        const peaks=source.overviewPeaks;
        if(!peaks?.length)detailReady=false;
        else{
          const first=Math.floor(visibleStart*peaks.length/frames);
          const after=Math.ceil(visibleEnd*peaks.length/frames);
          for(let i=first;i<after;i++)if(!peaks[i]){detailReady=false;break;}
        }
      }
      const unavailable=detailUsesOverview?source?.overviewBuildComplete===true:
        !previewAllowed();
      const availability=detailReady?"ready":unavailable?"unavailable":"loading";
      setAvailability(availability);
      const buffers=ensureSignalCanvases(width,height);
      if(contentChanged&&!signalNeedsFullPaint&&!signalDirtyRanges.size)
        signalNeedsFullPaint=true;
      // A change in preview eligibility invalidates the entire cached raster,
      // even if some precise bins arrived and only marked a dirty strip.
      const allowPreview=previewAllowed();
      const signalBaseChanged=dimensionsChanged||signalNeedsFullPaint||
        renderedPreviewAllowed!==allowPreview||(force&&!spanChanged);
      const signalUpdated=updateSignalBuffer(buffers,c,width,height,ratio,
        signalBaseChanged,positionChanged);
      const palette=getWaveformAppearance();
      context.clearRect(0,0,width,height);
      context.fillStyle=palette.background;context.fillRect(0,0,width,height);
      const sourceLeft=clamp(boundsToX(0,c,width),0,width);
      const sourceRight=clamp(boundsToX(frames,c,width),0,width);
      context.fillStyle=palette.outside;
      if(sourceLeft>0)context.fillRect(0,0,sourceLeft,height);
      if(sourceRight<width)context.fillRect(sourceRight,0,width-sourceRight,height);
      const {a,b,enabled}=onAB();
      const xa=clamp(boundsToX(a,c,width),0,width);
      const xb=clamp(boundsToX(b,c,width),0,width);
      context.fillStyle=enabled?palette.selection:palette.selectionInactive;
      context.fillRect(xa,0,Math.max(0,xb-xa),height);
      // Use the same source-anchored time ticks as the DOM ruler, not a second grid.
      const capacity=Math.max(2,Math.min(rulerTicks.length||5,Math.floor(w/76)+1));
      const ticks=sourceRulerTicks(c,spanFrames,frames,rate,capacity);
      const majorStep=sourceRulerStep(spanFrames,rate,capacity);
      // Subdivide the same source grid only when the screen has room.
      const divisions=[5,2].find(n=>majorStep%n===0&&majorStep/n*w/spanFrames>=18)??1;
      const minorStep=majorStep/divisions;
      context.strokeStyle=palette.minorGrid;context.lineWidth=ratio;
      context.setLineDash([ratio,3*ratio]);context.beginPath();
      if(divisions>1){
        const first=Math.ceil(visibleStart/minorStep)*minorStep;
        for(let frame=first;frame<=visibleEnd;frame+=minorStep){
          if(frame%majorStep===0)continue;
          const x=boundsToX(frame,c,width);
          context.moveTo(x,14*scale);context.lineTo(x,height);
        }
      }
      context.stroke();context.setLineDash([]);
      context.strokeStyle=palette.majorGrid;context.lineWidth=ratio;
      context.beginPath();
      for(const tick of ticks){
        const x=boundsToX(tick.frame,c,width);
        context.moveTo(x,14*scale);context.lineTo(x,height);
      }
      context.stroke();
      // dBFS is the magnitude of the source sample, not output gain.
      // Keep the linear PCM axis and mirror its guides about zero amplitude.
      // Omit crowded guides rather than move their true amplitude positions.
      const dbGuides=[];let previousY=Infinity;
      context.strokeStyle=palette.minorGrid;context.setLineDash([ratio,3*ratio]);context.beginPath();
      for(const db of [0,-6,-12,-18,-24]){
        const magnitude=10**(db/20),y=amplitudeY(-magnitude,height);
        if(previousY-y<11.5*ratio||y-height/2<9*ratio)continue;
        dbGuides.push({db,y});previousY=y;
        for(const level of [magnitude,-magnitude]){
          const lineY=amplitudeY(level,height);
          context.moveTo(sourceLeft,lineY);context.lineTo(sourceRight,lineY);
        }
      }
      context.stroke();
      // Between labeled levels, show only well-separated 3 dB references.
      // Skip candidates near any main line, the zero axis, or another minor line.
      const minorYs=[];
      context.strokeStyle=palette.minorGrid;context.setLineDash([ratio,3*ratio]);context.beginPath();
      for(let db=-3;db>=-27;db-=3){
        const magnitude=10**(db/20),y=amplitudeY(-magnitude,height);
        if(y-height/2<9*ratio||dbGuides.some(g=>Math.abs(g.y-y)<9*ratio)||
           minorYs.some(other=>Math.abs(other-y)<9*ratio))continue;
        minorYs.push(y);
        for(const level of [magnitude,-magnitude]){
          const lineY=amplitudeY(level,height);
          context.moveTo(sourceLeft,lineY);context.lineTo(sourceRight,lineY);
        }
      }
      context.stroke();context.setLineDash([]);
      context.strokeStyle=palette.zeroGrid;
      context.beginPath();context.moveTo(sourceLeft,height/2);context.lineTo(sourceRight,height/2);context.stroke();
      if(signalUpdated)context.drawImage(signalCanvas,0,0);
      else drawSignal(context,width,height,c,ratio);
      // One left-hand scale suffices for both polarities. Use the lower half
      // to avoid the time ruler, stereo legend, zoom buttons and A/B badges.
      context.save();context.font=`${10*ratio}px ui-monospace, monospace`;
      context.textBaseline="middle";context.textAlign="left";
      context.fillStyle=palette.label;
      let unitShown=false;
      for(const {db,y} of dbGuides){
        // Preserve the existing bottom-left unavailable notice.
        if(availability==="unavailable"&&y>height-26*scale)continue;
        const label=(db===0?"0":"−"+(-db))+(unitShown?"":" dBFS");
        context.fillText(label,5*ratio,y);
        unitShown=true;
      }
      context.restore();
      for(const [frame,color] of [[a,"#69e2c2"],[b,"#ffd38a"]]){
        const x=boundsToX(frame,c,width);
        if(x<0||x>width)continue;
        context.strokeStyle=color;context.lineWidth=2*ratio;
        context.beginPath();context.moveTo(x,0);context.lineTo(x,height);context.stroke();
      }
      context.strokeStyle=palette.marker;context.lineWidth=ratio;
      context.setLineDash([3*ratio,3*ratio]);
      for(const frame of getMarkers()){
        const x=boundsToX(frame,c,width);
        if(x<0||x>width)continue;
        context.beginPath();context.moveTo(x,28*scale);
        context.lineTo(x,height-25*scale);context.stroke();
      }
      context.setLineDash([]);
      // Position marks stay on the time grid. Only the *label* may be
      // suppressed, based on actual text width; never shift its anchor.
      const measureLabels=[];
      for(const [index,tick] of rulerTicks.entries()){
        const value=ticks[index],label=value?.label||"";
        if(tick.hidden!==!value)tick.hidden=!value;
        if(tick.textContent!==label){
          tick.textContent=label;rulerLabelWidths[index]=undefined;
        }
        if(!value){tick.removeAttribute("data-source-frame");continue;}
        tick.dataset.sourceFrame=String(value.frame);
        tick.style.left=100*value.fraction+"%";
        if(dimensionsChanged||rulerLabelWidths[index]===undefined)
          measureLabels.push(index);
      }
      // Batch DOM measurements before visibility writes. At constant zoom
      // and text, ordinary playback doesn't remeasure every label.
      for(const index of measureLabels)
        rulerLabelWidths[index]=rulerTicks[index].getBoundingClientRect().width;
      let previousRight=-Infinity;
      for(const [index,tick] of rulerTicks.entries()){
        const value=ticks[index];
        if(!value)continue;
        const half=rulerLabelWidths[index]/2;
        const left=value.fraction*w-half,right=value.fraction*w+half;
        const visible=left>=0&&right<=w&&left>=previousRight+4;
        tick.style.visibility=visible?"visible":"hidden";
        if(visible)previousRight=right;
      }
      canvas.setAttribute("data-span-frames",String(spanFrames));
      renderedContentRevision=contentRevision;renderedPreviewAllowed=allowPreview;
    }
    const {a,b}=onAB();
    const xA=boundsToX(a,c,w),xB=boundsToX(b,c,w);
    for(const [node,x] of [[markerA,xA],[markerB,xB]]){
      node.hidden=x<0||x>w;
      node.style.left=clamp(x,0,w)+"px";
    }
    // When badges overlap horizontally, preserve both source anchors but
    // place B in the next vertical lane. Width is measured only on resize
    // or first simultaneous visibility, not on every playback frame.
    if(dimensionsChanged)markerHalfWidth=null;
    if(!markerA.hidden&&!markerB.hidden&&markerHalfWidth===null)
      markerHalfWidth=((markerA.offsetWidth||0)+(markerB.offsetWidth||0))/2;
    const overlap=!markerA.hidden&&!markerB.hidden&&Math.abs(xA-xB)<(markerHalfWidth||0);
    const overlapValue=String(overlap);
    if(wrap.dataset.abOverlap!==overlapValue)wrap.dataset.abOverlap=overlapValue;
    const overview=overviewSelection;
    overview.style.left=100*a/frames+"%";
    overview.style.width=100*(b-a)/frames+"%";
    if(overviewViewport){
      // Use the actual rendered detail center when subpixel raster updates
      // are coalesced. Clip only to the source; no minimum-width distortion.
      const start=clamp(lastFrame-spanFrames/2,0,frames);
      const end=clamp(lastFrame+spanFrames/2,0,frames);
      overviewViewport.style.left=100*start/frames+"%";
      overviewViewport.style.width=100*(end-start)/frames+"%";
      overviewViewport.hidden=false;
    }
    const mode=sampleMode(canvas.width,Math.min(devicePixelRatio||1,2))?"samples":"peaks";
    if(wrap.dataset.waveformMode!==mode)wrap.dataset.waveformMode=mode;
    const channelMode=(source?.channelCount??channels?.length??1)>1?"stereo":"mono";
    if(wrap.dataset.waveformChannels!==channelMode)wrap.dataset.waveformChannels=channelMode;
    const zoomText=spanFrames/rate>=1?(spanFrames/rate).toFixed(1)+"秒":
      spanFrames/rate>=.001?"ms "+Math.round(spanFrames/rate*1000):
      Number(spanFrames.toFixed(2))+" smp";
    if(zoomLabel.textContent!==zoomText)zoomLabel.textContent=zoomText;
    canvas.setAttribute("aria-valuemax",String(Math.max(0,frames-1)));
    canvas.setAttribute("aria-valuenow",String(c));
    canvas.setAttribute("aria-valuetext",formatSourceTime(c/rate,2));
  }
  function refreshOverview(startFrame=null,endFrame=null,bin=null){
    // Overview bins feed only wide views or pending detail cells. Don't
    // invalidate already complete detailed PCM when overview data arrives.
    if(source&&detailBlockFrames>0&&Number.isFinite(startFrame)&&
       Number.isFinite(endFrame)&&endFrame>startFrame){
      // Pending interpolation reads adjacent overview bin centers. Invalidate
      // their affected half-bin tails too, but never redraw complete detail.
      const halo=!detailUsesOverview&&previewAllowed()&&source.overviewPeaks?.length&&
        frames/source.overviewPeaks.length>detailBlockFrames?
        frames/source.overviewPeaks.length*(detailBlockFrames>1?1:.5):0;
      const visibleStart=Math.max(startFrame-halo,center()-spanFrames/2,0);
      const visibleEnd=Math.min(endFrame+halo,center()+spanFrames/2,frames);
      if(visibleEnd<=visibleStart)return;
      const first=Math.floor(visibleStart/detailBlockFrames);
      const afterLast=Math.ceil(visibleEnd/detailBlockFrames);
      let complete=afterLast-first<=256;
      for(let index=first;complete&&index<afterLast;index++){
        if(!detailBuckets.has(index))complete=false;
      }
      if(complete)return;
      startFrame=visibleStart;endFrame=visibleEnd;
    }
    // The app's shared display RAF observes this revision, including while
    // paused. Let it paint instead of starting another canvas render path.
    if(Number.isFinite(startFrame)&&Number.isFinite(endFrame)&&endFrame>startFrame)
      markSignalDirty("overview:"+(bin??startFrame),startFrame,endFrame);
    else signalNeedsFullPaint=true;
    contentRevision++;
    scheduleRefresh();
  }
  function pos(e){
    const r=canvas.getBoundingClientRect();
    return clamp(e.clientX-r.left,0,r.width);
  }
  function markerHit(e){
    // The displayed badges (not the entire vertical strip) own endpoint
    // editing. The canvas still owns pointer capture, including touch.
    for(const [edge,node] of [["a",markerA],["b",markerB]]){
      if(node.hidden||!node.getBoundingClientRect)continue;
      const r=node.getBoundingClientRect();
      if(r.width>0&&r.height>0&&e.clientX>=r.left&&e.clientX<=r.right&&
         e.clientY>=r.top&&e.clientY<r.bottom)
        return {edge,offset:e.clientX-(r.left+r.width/2)};
    }
    return null;
  }
  function pinchPair(){
    const [a,b]=pointers.values();
    return {mid:(a.x+b.x)/2,distance:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y))};
  }
  function discardPinch(g){
    clearTimeout(g?.idleTimer);
    if(g?.midpointFrame){
      if(typeof cancelAnimationFrame==="function")cancelAnimationFrame(g.midpointFrame);
      else clearTimeout(g.midpointFrame);
      g.midpointFrame=0;g.pendingMid=NaN;
    }
  }
  function beginPinch(){
    const {mid,distance}=pinchPair();
    if(!active){active=true;onScrubState(true);}
    const frame=center();
    discardPinch(gesture);
    onScrubMotion(0,"hold",frame);
    gesture={type:"pinch",distance,lastMid:mid,lastFrame:frame,framePosition:frame,
      lastMoveTime:performance.now(),lastMovedAt:-Infinity,velocity:0,
      moved:false,idleTimer:null,midpointFrame:0,pendingMid:NaN};
    wrap.dataset.interaction="pinch";
  }
  function cancelGesture(){
    if(!pointers.size&&!gesture&&!active)return;
    discardPinch(gesture);
    const ids=[...pointers.keys()];
    pointers.clear();gesture=null;wrap.removeAttribute("data-interaction");
    if(active){onScrubMotion(0,"cancel");active=false;onScrubState(false);}
    for(const id of ids)try{if(canvas.hasPointerCapture(id))canvas.releasePointerCapture(id);}catch{}
  }
  function endGesture(id,reason="release"){
    const ending=gesture;
    if(ending?.type==="pinch"&&reason==="release")flushPinchMidpoint(ending);
    discardPinch(ending);
    pointers.delete(id);
    try{if(canvas.hasPointerCapture(id))canvas.releasePointerCapture(id);}catch{}
    if(!pointers.size){
      finishScrub(ending,reason);gesture=null;wrap.removeAttribute("data-interaction");
      if(active){active=false;onScrubState(false);}
    }else if(pointers.size>=2){
      beginPinch();
    }else{
      const [firstId,p]=pointers.entries().next().value;
      const frame=center();
      if(!active){active=true;onScrubState(true);}
      onScrubMotion(0,"hold",frame);
      gesture={type:"pan",id:firstId,x:p.x,lastX:p.x,framePosition:frame,frame,moved:false,lastSeekFrame:frame,
        lastMoveTime:performance.now(),lastMovedAt:-Infinity,velocity:0,idleTimer:null,
        suppressTap:true,fromPinch:true};
      wrap.dataset.interaction="pan";
    }
    refresh(true);
  }
  canvas.addEventListener("pointerdown",e=>{
    if(!frames||(e.pointerType==="mouse"&&e.button!==0))return;
    // A new primary touch means the browser ended the old touch sequence.
    if(e.pointerType==="touch"&&e.isPrimary&&pointers.size)cancelGesture();
    if(pointers.has(e.pointerId))return;
    const x=pos(e);
    pointers.set(e.pointerId,{x,y:e.clientY});
    try{canvas.setPointerCapture(e.pointerId);}catch{}
    if(pointers.size>=2){
      if(pointers.size===2||gesture?.type!=="pinch")beginPinch();
      e.preventDefault();return;
    }
    const c=center(),hit=markerHit(e),target=hit?.edge||"pan";
    if(hit)onScrubMotion(0,"cancel");
    gesture={type:target,id:e.pointerId,x,lastX:x,framePosition:c,frame:c,moved:false,grabOffset:hit?.offset||0,
      lastSeekFrame:c,lastMoveTime:performance.now(),lastMovedAt:-Infinity,
      velocity:0,idleTimer:null};
    wrap.dataset.interaction=target;
    if(target==="pan"){
      // A stationary tap selects a frame, it does NOT mean Play.
      // While an engine is already playing, keep the held scratch at 0x;
      // the audition launch itself is deferred until a real drag (>3px).
      active=true;onScrubState(true);onScrubMotion(0,"hold",c);
    }
    e.preventDefault();
  });
  function movePointer(e){
    if(!pointers.has(e.pointerId)||!frames)return;
    const point=pointers.get(e.pointerId);
    point.x=pos(e);point.y=e.clientY;
    if(!gesture)return;
    if(gesture.type==="pinch"&&pointers.size>=2){
      if(![...pointers.keys()].slice(0,2).includes(e.pointerId))return;
      const {mid,distance}=pinchPair();
      spanFrames=clamp(spanFrames*gesture.distance/distance,2,Math.max(2,frames));
      gesture.distance=distance;
      gesture.pendingMid=mid;
      if(!gesture.midpointFrame){
        const g=gesture;
        const callback=()=>{g.midpointFrame=0;flushPinchMidpoint(g);};
        gesture.midpointFrame=typeof requestAnimationFrame==="function"?
          requestAnimationFrame(callback):setTimeout(callback,0);
      }
      lastFrame=NaN;refresh(true);e.preventDefault();return;
    }
    if(gesture.id!==e.pointerId)return;
    const delta=pos(e)-gesture.x;
    if(Math.abs(delta)>3)gesture.moved=true;
    if(!gesture.moved)return;
    if(gesture.type==="pan"){
      if(!active){
        active=true;onScrubState(true);onScrubMotion(0,"hold",center());
      }
      const x=pos(e);
      gesture.framePosition=clamp(gesture.framePosition-
        (x-gesture.lastX)*spanFrames/Math.max(1,canvas.clientWidth),0,frames-1);
      gesture.lastX=x;
      const next=Math.round(gesture.framePosition);
      if(next===gesture.lastSeekFrame){
        // No source movement at a limit or sub-sample displacement: never
        // start an audition or leave a previous moving speed in effect.
        if(gesture.velocity!==0){
          clearTimeout(gesture.idleTimer);
          gesture.velocity=0;gesture.lastMoveTime=performance.now();
          onScrubMotion(0,"hold",next);
        }
        e.preventDefault();return;
      }
      if(!gesture.auditionStarted){
        gesture.auditionStarted=true;
        onStart(next/rate);
      }
      const now=performance.now();
      const value=scrubSpeed(gesture.lastSeekFrame,next,now-gesture.lastMoveTime,rate);
      gesture.lastSeekFrame=next;gesture.lastMoveTime=now;
      gesture.lastMovedAt=now;gesture.velocity=value;
      clearTimeout(gesture.idleTimer);
      // A held finger must freeze source time instead of allowing the last
      // movement velocity (or saved transport speed) to continue drifting.
      const captured=gesture;
      gesture.idleTimer=setTimeout(()=>{
        if(active&&gesture===captured){
          captured.velocity=0;onScrubMotion(0,"hold",captured.lastSeekFrame);
        }
      },90);
      // One atomic source-frame + signed-velocity transaction owns audio.
      // The following display update MUST NOT send another reset/seek.
      onScrubMotion(value,"move",next);
      onPosition(next/rate,{start:false,scrub:true});
    }else{
      const pointerFrame=clamp(Math.round(center()+((pos(e)-gesture.grabOffset)/canvas.clientWidth-.5)*spanFrames),0,frames);
      // The shared A/B owner reconciles crossed handles atomically.
      // Do not pin A to old B-1 (or B to old A+1): dragging the user's
      // chosen handle beyond its peer must move that peer automatically.
      onAB(gesture.type,pointerFrame);
    }
    refresh(true);e.preventDefault();
  }
  function releasePointer(e){
    if(!pointers.has(e.pointerId))return;
    if(gesture?.id===e.pointerId&&gesture.type==="pan"&&
       !gesture.moved&&!gesture.suppressTap){
      const x=pos(e),where=center()+(x/canvas.clientWidth-.5)*spanFrames;
      onPosition(clamp(where,0,frames-1)/rate,{start:false});
    }
    endGesture(e.pointerId,"release");
  }
  const cancelPointer=e=>{if(pointers.has(e.pointerId))endGesture(e.pointerId,"cancel");};
  canvas.addEventListener("pointermove",movePointer);
  canvas.addEventListener("pointerup",releasePointer);
  canvas.addEventListener("pointercancel",cancelPointer);
  // Losing capture is not necessarily physical finger release. Follow
  // the still-active contact at window scope until its real up/cancel.
  canvas.addEventListener("lostpointercapture",e=>{
    if(!pointers.has(e.pointerId))return;
    if(e.pointerType==="mouse"&&e.buttons===0){cancelPointer(e);return;}
    try{canvas.setPointerCapture(e.pointerId);}catch{}
  });
  for(const [name,handler] of [["pointermove",movePointer],["pointerup",releasePointer],["pointercancel",cancelPointer]])
    globalThis.addEventListener?.(name,e=>{
      if(pointers.has(e.pointerId)&&!e.composedPath().includes(canvas))handler(e);
    });
  globalThis.addEventListener?.("blur",cancelGesture);
  if(typeof document!=="undefined")document.addEventListener?.("visibilitychange",()=>{
    if(document.hidden)cancelGesture();
  });
  canvas.addEventListener("wheel",e=>{
    if(!frames)return;
    e.preventDefault();onScrubMotion(0,"cancel");
    if(e.ctrlKey||e.metaKey){
      zoom(Math.exp(e.deltaY*.004));
    }else{
      onPosition(clamp(center()+e.deltaY*spanFrames/canvas.clientWidth,0,frames-1)/rate,{start:false});
      refresh(true);
    }
  },{passive:false});
  canvas.addEventListener("keydown",e=>{
    if(!frames||e.ctrlKey||e.metaKey||e.altKey)return;
    const factor=e.key==="+"||e.key==="="? .5:e.key==="-"?2:null;
    const next=keyboardSourceFrame(e.key,center(),frames,e.shiftKey?spanFrames/5:rate/10);
    if(factor===null&&next===null)return;
    onScrubMotion(0,"cancel");
    e.preventDefault();
    if(factor!==null){zoom(factor);return;}
    onPosition(next/rate,{start:false});
    refresh(true);
  });
  function bindZoomButton(button,direction){
    bindPressRepeat(button,{
      onPress:()=>onScrubMotion(0,"cancel"),
      onTap:()=>{onScrubMotion(0,"cancel");zoom(direction>0?.5:2);},
      onHoldFrame:elapsed=>zoom(Math.exp(-direction*Math.LN2*elapsed/550))
    });
  }
  bindZoomButton(zoomIn,1);bindZoomButton(zoomOut,-1);
  return {setSource,refresh,refreshOverview,getChannelView:()=>channelView,
    get spanFrames(){return spanFrames;},
    get isScrubbing(){return active;}};
}
