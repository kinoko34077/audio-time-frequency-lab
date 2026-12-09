const yieldToBrowser=()=>new Promise(resolve=>setTimeout(resolve,0));
const MAX_OVERVIEW_BINS=2048;
const OVERVIEW_PEAK_FORMAT="per-channel-v1";
import {DEFAULT_WAVEFORM_APPEARANCE,getWaveformAppearance,waveformChannelColor} from "./waveform-appearance.mjs";
export const WAVEFORM_CHANNEL_COLORS=Object.freeze([DEFAULT_WAVEFORM_APPEARANCE.left,DEFAULT_WAVEFORM_APPEARANCE.right]);

// Source-coordinate grid, independent of viewport size or device pixel ratio.
export function overviewBinCount(sourceFrames){
  if(!Number.isSafeInteger(sourceFrames)||sourceFrames<1)
    throw new RangeError("invalid overview source length");
  return Math.min(MAX_OVERVIEW_BINS,sourceFrames);
}

export function overviewNeedsResample(source){
  if(!source)return false;
  const bins=overviewBinCount(source.sourceFrames);
  if(source.overviewBinCount!==bins||
     !Array.isArray(source.overviewPeaks)||source.overviewPeaks.length!==bins)return true;
  if(source.overviewBuildComplete!==true)return false;
  if(source.overviewPeakFormat!==OVERVIEW_PEAK_FORMAT)return true;
  const expected=Number.isSafeInteger(source.channelCount)&&source.channelCount>0?
    source.channelCount:null;
  return source.overviewPeaks.some(peak=>!Array.isArray(peak)||!peak.length||
    (expected!==null&&peak.length!==expected)||
    peak.some(channel=>!Array.isArray(channel)||channel.length!==2));
}

export function advanceOverviewBuildToken(source){
  const current=Number.isSafeInteger(source?.overviewBuildToken)?
    source.overviewBuildToken:0;
  source.overviewBuildToken=current+1;
  return source.overviewBuildToken;
}

/** Measure adjacent half-open source bins using bounded contiguous PCM reads.
 * No sample from a neighboring bin may affect its peak.
 */
export async function readOverviewPeaks(source,first,after,bins,{shouldContinue=()=>true,
  yieldToBrowser:yieldControl=yieldToBrowser,onRead=()=>{}}={}){
  const frames=source?.sourceFrames;
  if(!Number.isSafeInteger(frames)||frames<1||
     !Number.isSafeInteger(first)||!Number.isSafeInteger(after)||
     !Number.isSafeInteger(bins)||bins<1||first<0||first>=after||after>bins||
     typeof source.read!=="function")
    throw new RangeError("invalid waveform overview range");
  const start=Math.floor(first*frames/bins),end=Math.floor(after*frames/bins);
  const maxRead=Math.min(65_536,
    Number.isSafeInteger(source.maxReadFrames)&&source.maxReadFrames>0?
      source.maxReadFrames:65_536,
    Number.isSafeInteger(source.windowFrames)&&source.windowFrames>0?
      source.windowFrames:65_536);
  const peaks=Array.from({length:after-first},()=>null);
  let bin=first,chunkIndex=0,observedChannelCount=null;
  for(let chunkStart=start;chunkStart<end;){
    if(!shouldContinue())return null;
    const count=Math.min(maxRead,end-chunkStart);
    onRead(chunkStart,count);
    const range=await source.read(chunkStart,count,{priority:"waveform"});
    if(!shouldContinue())return null;
    if(range?.startFrame!==chunkStart||!Array.isArray(range.channels)||
       !range.channels.length||!range.channels.every(channel=>
         channel instanceof Float32Array&&channel.length===count)||
       (Number.isSafeInteger(source.channelCount)&&
         range.channels.length!==source.channelCount)||
       (observedChannelCount!==null&&
         range.channels.length!==observedChannelCount))
      throw Error("progressive waveform source returned an invalid PCM range");
    observedChannelCount??=range.channels.length;
    const chunkEnd=chunkStart+count;
    let position=chunkStart;
    while(position<chunkEnd){
      const binEnd=Math.floor((bin+1)*frames/bins);
      if(binEnd<=position){bin++;continue;}
      const stop=Math.min(chunkEnd,binEnd);
      const peak=peaks[bin-first]??(peaks[bin-first]=
        range.channels.map(()=>[1,-1]));
      for(let channelIndex=0;channelIndex<range.channels.length;channelIndex++){
        const channel=range.channels[channelIndex];
        let low=peak[channelIndex][0],high=peak[channelIndex][1];
        for(let i=position-chunkStart;i<stop-chunkStart;i++){
          const sample=channel[i];
          if(sample<low)low=sample;
          if(sample>high)high=sample;
        }
        peak[channelIndex][0]=low;peak[channelIndex][1]=high;
      }
      position=stop;
      if(position===binEnd)bin++;
    }
    chunkStart=chunkEnd;
    if(++chunkIndex%4===0&&chunkStart<end)await yieldControl();
  }
  return peaks.map(peak=>peak?.map(([low,high])=>
    low===1&&high===-1?[0,0]:[low,high])??null);
}

export async function readOverviewPeak(source,bin,bins,options){
  const peaks=await readOverviewPeaks(source,bin,bin+1,bins,options);
  return peaks?.[0]??null;
}

// Shared presentation of unavailable data. A bottom band is not a
// zero-amplitude waveform; caller supplies its existing source geometry.
export function drawWaveformUnavailableBand(ctx,left,right,height,ratio,color=getWaveformAppearance().unavailable){
  if(!(right>left))return;
  ctx.fillStyle=color;
  const band=Math.min(height,Math.max(1,3*ratio));
  ctx.fillRect(left,height-band,right-left,band);
}

// Canvas geometry is presentation-only; peak bins stay in source coordinates.
export function drawOverviewPeaks(canvas,summary,{source=null,ratio=Math.min(globalThis.devicePixelRatio||1,2),
  cssHeight=120,minWidth=240,signalColor=getWaveformAppearance().overviewSignal,emptyColor=getWaveformAppearance().zeroGrid,
  distinguishUnavailable=false,channelView="aggregate"}={}){
  const width=Math.max(minWidth,Math.round(canvas.getBoundingClientRect().width*ratio));
  const height=Math.max(1,Math.round(cssHeight*ratio));
  if(canvas.width!==width)canvas.width=width;
  if(canvas.height!==height)canvas.height=height;
  canvas.dataset.overviewGeneration=String(source?.overviewBuildToken??0);
  canvas.dataset.overviewBins=String(source?.overviewBinCount??0);
  canvas.dataset.overviewReads=String(source?.overviewReadCount??0);
  canvas.dataset.overviewReadyBins=String(source?.overviewPeaks?.filter(Boolean).length??0);
  const ctx=canvas.getContext("2d");
  ctx.clearRect(0,0,canvas.width,canvas.height);
  if(!summary?.length){
    if(distinguishUnavailable&&source){
      drawWaveformUnavailableBand(ctx,0,width,height,ratio);return;
    }
    ctx.strokeStyle=emptyColor;ctx.lineWidth=ratio;ctx.beginPath();
    ctx.moveTo(0,canvas.height/2);ctx.lineTo(canvas.width,canvas.height/2);
    ctx.stroke();return;
  }
  const firstPeak=summary.find(peak=>Array.isArray(peak));
  const nested=Array.isArray(firstPeak?.[0]);
  const channelCount=nested?firstPeak.length:
    (channelView==="aggregate"?1:(source?.channelCount??0));
  const selected=channelView==="aggregate"?[-1]:
    channelView==="L"?(channelCount>0?[0]:[]):
    channelView==="R"?(channelCount>1?[1]:[]):
    channelView==="LR"?(channelCount>1?[0,1]:[]):
    Array.from({length:channelCount},(_,index)=>index);
  // One contiguous numeric workspace replaces per-column peak arrays.
  // Float64 preserves the previous Number precision and drawing coordinates.
  const stride=selected.length;
  const lows=new Float64Array(canvas.width*stride).fill(1);
  const highs=new Float64Array(canvas.width*stride).fill(-1);
  const missingColumns=distinguishUnavailable?new Uint8Array(canvas.width):null;
  for(let x=0;x<canvas.width;x++){
    const from=Math.floor(x*summary.length/canvas.width);
    const to=Math.max(from+1,Math.floor((x+1)*summary.length/canvas.width));
    const offset=x*stride;
    let missing=false;
    for(let i=from;i<to;i++)if(summary[i]){
      const item=summary[i];
      const pairs=Array.isArray(item[0])?item:
        channelView==="aggregate"&&typeof item[0]==="number"?[item]:null;
      if(!pairs){missing=true;continue;}
      for(let channel=0;channel<selected.length;channel++){
        let low,high;
        if(selected[channel]===-1){
          let present=false;
          low=1;high=-1;
          for(const pair of pairs){
            if(!pair)continue;
            present=true;
            low=Math.min(low,pair[0]);high=Math.max(high,pair[1]);
          }
          if(!present){missing=true;continue;}
        }else{
          const pair=pairs[selected[channel]];
          if(!pair){missing=true;continue;}
          low=pair[0];high=pair[1];
        }
        const index=offset+channel;
        lows[index]=Math.min(lows[index],low);
        highs[index]=Math.max(highs[index],high);
      }
    }else missing=true;
    if(missingColumns&&missing)missingColumns[x]=1;
  }
  for(let channel=0;channel<selected.length;channel++){
    ctx.globalCompositeOperation=channelView==="LR"&&channel===1?"multiply":"source-over";
    ctx.strokeStyle=channelView==="aggregate"?signalColor:
      waveformChannelColor(selected[channel]);
    ctx.lineWidth=ratio;ctx.beginPath();
    for(let x=0;x<canvas.width;x++){
      const index=x*stride+channel,low=lows[index],high=highs[index];
      if(low===1&&high===-1)continue;
      const top=(1-high)*canvas.height/2,bottom=(1-low)*canvas.height/2;
      ctx.moveTo(x,top);
      ctx.lineTo(x,distinguishUnavailable?Math.max(top+ratio,bottom):bottom);
    }
    ctx.stroke();
  }
  ctx.globalCompositeOperation="destination-over";
  if(missingColumns)for(let x=0;x<missingColumns.length;x++)if(missingColumns[x])
    drawWaveformUnavailableBand(ctx,x,x+1,height,ratio);
  ctx.globalCompositeOperation="source-over";
}

// Single generation owner on the reader. Consumers own identity and repaint.
export async function buildWaveformOverview(source,{isSourceCurrent=()=>true,
  onStart=()=>{},onBins=()=>{},onComplete=()=>{}}={}){
  if(!isSourceCurrent()||!overviewNeedsResample(source))return;
  const frames=source.sourceFrames,bins=overviewBinCount(frames);
  // Preserve completed bins on retries; geometry is owned by the source,
  // never by the current canvas. A resize cannot invalidate this grid.
  if(source.overviewPeakFormat!==OVERVIEW_PEAK_FORMAT||
     source.overviewBinCount!==bins||source.overviewPeaks?.length!==bins){
    source.overviewBinCount=bins;
    source.overviewPeaks=Array.from({length:bins},()=>null);
    source.overviewReadCount=0;
  }
  source.overviewPeakFormat=OVERVIEW_PEAK_FORMAT;
  const peaks=source.overviewPeaks;
  source.overviewReadCount=Number.isSafeInteger(source.overviewReadCount)?source.overviewReadCount:0;
  const buildToken=advanceOverviewBuildToken(source);
  source.overviewBuildComplete=false;
  const isCurrent=()=>isSourceCurrent()&&source.overviewBuildToken===buildToken;
  try{
    onStart(peaks);
    const batchBins=Math.max(1,Math.min(32,Math.floor(
      (source.windowFrames??65_536)*bins/frames)));
    for(let bin=0;bin<bins;){
      if(!isCurrent())return;
      if(peaks[bin]){bin++;continue;}
      let after=bin+1;
      while(after<bins&&after-bin<batchBins&&!peaks[after])after++;
      let result=null;
      for(let attempt=0;attempt<4&&!result;attempt++){
        if(!isCurrent())return;
        try{result=await readOverviewPeaks(source,bin,after,bins,{
          shouldContinue:isCurrent,
          onRead:()=>{source.overviewReadCount++;}
        });}
        catch{
          if(attempt<3)await new Promise(resolve=>setTimeout(resolve,120));
        }
      }
      if(!isCurrent())return;
      if(result){
        for(let i=bin;i<after;i++)peaks[i]=result[i-bin];
        onBins(Math.floor(bin*frames/bins),Math.floor(after*frames/bins),bin,peaks);
      }
      bin=after;
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    if(isCurrent()){source.overviewBuildComplete=true;onComplete(peaks);}
  }finally{
    // A canceled generation must not remain marked active forever. Preserve
    // completed bins and permit a later consumer to resume the same reader.
    // Do not change a newer generation's active/completed state.
    if(source.overviewBuildToken===buildToken)source.overviewBuildComplete=true;
  }
}
