const yieldToBrowser=()=>new Promise(resolve=>setTimeout(resolve,0));
const MAX_OVERVIEW_BINS=2048;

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
  return source.overviewPeaks.some(peak=>!Array.isArray(peak)||peak.length!==2);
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
  const peaks=Array.from({length:after-first},()=>[1,-1]);
  let bin=first,chunkIndex=0;
  for(let chunkStart=start;chunkStart<end;){
    if(!shouldContinue())return null;
    const count=Math.min(maxRead,end-chunkStart);
    onRead(chunkStart,count);
    const range=await source.read(chunkStart,count,{priority:"waveform"});
    if(!shouldContinue())return null;
    if(range?.startFrame!==chunkStart||!Array.isArray(range.channels)||
       !range.channels.length||!range.channels.every(channel=>
         channel instanceof Float32Array&&channel.length===count))
      throw Error("progressive waveform source returned an invalid PCM range");
    const chunkEnd=chunkStart+count;
    let position=chunkStart;
    while(position<chunkEnd){
      const binEnd=Math.floor((bin+1)*frames/bins);
      if(binEnd<=position){bin++;continue;}
      const stop=Math.min(chunkEnd,binEnd),peak=peaks[bin-first];
      let low=peak[0],high=peak[1];
      for(const channel of range.channels)
        for(let i=position-chunkStart;i<stop-chunkStart;i++){
          const sample=channel[i];
          if(sample<low)low=sample;
          if(sample>high)high=sample;
        }
      peak[0]=low;peak[1]=high;
      position=stop;
      if(position===binEnd)bin++;
    }
    chunkStart=chunkEnd;
    if(++chunkIndex%4===0&&chunkStart<end)await yieldControl();
  }
  return peaks.map(peak=>peak[0]===1&&peak[1]===-1?[0,0]:peak);
}

export async function readOverviewPeak(source,bin,bins,options){
  const peaks=await readOverviewPeaks(source,bin,bin+1,bins,options);
  return peaks?.[0]??null;
}

// Shared presentation of unavailable data. A bottom band is not a
// zero-amplitude waveform; caller supplies its existing source geometry.
export function drawWaveformUnavailableBand(ctx,left,right,height,ratio,color="#b6a783"){
  if(!(right>left))return;
  ctx.fillStyle=color;
  const band=Math.min(height,Math.max(1,3*ratio));
  ctx.fillRect(left,height-band,right-left,band);
}

// Canvas geometry is presentation-only; peak bins stay in source coordinates.
export function drawOverviewPeaks(canvas,summary,{source=null,ratio=Math.min(globalThis.devicePixelRatio||1,2),
  cssHeight=120,minWidth=240,signalColor="#4ed2b2",emptyColor="#33595f",
  distinguishUnavailable=false}={}){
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
  ctx.strokeStyle=signalColor;ctx.lineWidth=ratio;ctx.beginPath();
  for(let x=0;x<canvas.width;x++){
    const from=Math.floor(x*summary.length/canvas.width);
    const to=Math.max(from+1,Math.floor((x+1)*summary.length/canvas.width));
    let lo=1,hi=-1,missing=false;
    for(let i=from;i<to;i++)if(summary[i]){
      lo=Math.min(lo,summary[i][0]);hi=Math.max(hi,summary[i][1]);
    }else missing=true;
    if(distinguishUnavailable&&missing)
      drawWaveformUnavailableBand(ctx,x,x+1,height,ratio);
    if(lo===1&&hi===-1)continue;
    const top=(1-hi)*canvas.height/2,bottom=(1-lo)*canvas.height/2;
    ctx.moveTo(x,top);
    ctx.lineTo(x,distinguishUnavailable?Math.max(top+ratio,bottom):bottom);
  }
  ctx.stroke();
}

// Single generation owner on the reader. Consumers own identity and repaint.
export async function buildWaveformOverview(source,{isSourceCurrent=()=>true,
  onStart=()=>{},onBins=()=>{},onComplete=()=>{}}={}){
  if(!isSourceCurrent()||!overviewNeedsResample(source))return;
  const frames=source.sourceFrames,bins=overviewBinCount(frames);
  // Preserve completed bins on retries; geometry is owned by the source,
  // never by the current canvas. A resize cannot invalidate this grid.
  if(source.overviewBinCount!==bins||source.overviewPeaks?.length!==bins){
    source.overviewBinCount=bins;
    source.overviewPeaks=Array.from({length:bins},()=>null);
    source.overviewReadCount=0;
  }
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
