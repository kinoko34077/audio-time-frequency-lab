import test from "node:test";
import assert from "node:assert/strict";
import {buildWaveformOverview,drawOverviewPeaks,overviewBinCount,overviewNeedsResample,readOverviewPeak,readOverviewPeaks} from "./waveform-range-peaks.mjs";

test("overview grid belongs to source length, not display size",()=>{
  assert.equal(overviewBinCount(740),740);
  assert.equal(overviewBinCount(240),240);
  assert.equal(overviewBinCount(4096),2048);
  assert.equal(overviewBinCount(48_000*3600),2048);
});

test("resize does not restart an incomplete overview scan",()=>{
  const source={sourceFrames:4096,overviewBinCount:2048,
    overviewPeaks:Array(2048).fill(null),overviewBuildComplete:false};
  assert.equal(overviewNeedsResample(source,390),false);
  assert.equal(overviewNeedsResample(source,844),false);
});

test("completed partial overview retries only if bins remain missing",()=>{
  const source={sourceFrames:4096,channelCount:1,overviewPeakFormat:"per-channel-v1",
    overviewBinCount:2048,overviewBuildComplete:true,
    overviewPeaks:Array(2048).fill(null)};
  source.overviewPeaks[12]=[[-.5,.5]];
  assert.equal(overviewNeedsResample(source,390),true);
  assert.equal(overviewNeedsResample(source,844),true);
  source.overviewPeaks=Array.from({length:2048},()=>[[-.1,.1]]);
  assert.equal(overviewNeedsResample(source,390),false);
  assert.equal(overviewNeedsResample(source,844),false);
  assert.equal(overviewNeedsResample({...source,overviewPeakFormat:undefined},390),true,
    "completed aggregate-era data is rebuilt before it is treated as per-channel");
  assert.equal(overviewNeedsResample({sourceFrames:4096},390),true);
});

test("advancing the overview generation cancels a pending bounded read immediately",async()=>{
  const {advanceOverviewBuildToken}=await import("./waveform-range-peaks.mjs");
  assert.equal(typeof advanceOverviewBuildToken,"function");
  let releaseRead,markReadStarted,readCount=0;
  const pendingRead=new Promise(resolve=>{releaseRead=resolve;});
  const readStarted=new Promise(resolve=>{markReadStarted=resolve;});
  const source={sourceFrames:12,maxReadFrames:4,overviewBuildToken:0,
    async read(startFrame,frameCount){
      readCount++;markReadStarted();await pendingRead;
      return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
    }};
  const token=advanceOverviewBuildToken(source);
  const peak=readOverviewPeak(source,0,1,{
    shouldContinue:()=>source.overviewBuildToken===token
  });
  await readStarted;
  advanceOverviewBuildToken(source);
  releaseRead();
  assert.equal(await peak,null,"a replaced source generation must abandon the previous read");
  assert.equal(readCount,1,"cancellation must stop before requesting the next PCM chunk");
});

test("overview peak contains only the source frames assigned to its display bin",async()=>{
  const reads=[];
  const source={sourceFrames:9_600,maxReadFrames:40,
    async read(startFrame,frameCount,options){
      reads.push({startFrame,frameCount,priority:options?.priority});
      const channel=new Float32Array(frameCount);
      for(let i=0;i<frameCount;i++){
        const frame=startFrame+i;
        channel[i]=frame===99?1:frame===100?.25:frame===199?-.75:
          frame===200?.9:0;
      }
      return {startFrame,channels:[channel]};
    }};

  const peak=await readOverviewPeak(source,1,96,{yieldToBrowser:async()=>{}});

  assert.deepEqual(peak,[[-.75,.25]],
    "samples just outside the bin must not stretch neighboring peaks into it");
  assert.deepEqual(reads,[
    {startFrame:100,frameCount:40,priority:"waveform"},
    {startFrame:140,frameCount:40,priority:"waveform"},
    {startFrame:180,frameCount:20,priority:"waveform"}
  ],"the complete half-open source bin must be read in bounded contiguous ranges");
});

test("overview read rejects PCM whose channel count contradicts source metadata",async()=>{
  const source={sourceFrames:8,channelCount:2,maxReadFrames:8,
    async read(startFrame,frameCount){
      return {startFrame,channels:[new Float32Array(frameCount).fill(.25)]};
    }};
  await assert.rejects(readOverviewPeak(source,0,1),
    /invalid PCM range/,"missing channel data must not be marked as a healthy overview");
});

test("batched overview reads exact uneven bins in one bounded contiguous scan",async()=>{
  const samples=Float32Array.from([.1,.2,.3,-.4,.5,.6,-.7,.8,.9,-1,.25]);
  const reads=[];
  const source={sourceFrames:samples.length,maxReadFrames:4,
    async read(startFrame,frameCount){
      reads.push([startFrame,frameCount]);
      return {startFrame,channels:[samples.slice(startFrame,startFrame+frameCount)]};
    }};
  const expected=[];
  for(let bin=0;bin<4;bin++){
    expected.push(await readOverviewPeak(source,bin,4));
  }
  reads.length=0;
  assert.deepEqual(await readOverviewPeaks(source,0,4,4),expected);
  assert.deepEqual(reads,[[0,4],[4,4],[8,3]]);
});


test("shared overview builder publishes actual bins once and cancels superseded sources",async()=>{
  let readCount=0,startCount=0,completeCount=0,current=true;
  const updates=[];
  const samples=Float32Array.from([.25,-.5,.75,-1]);
  const source={sourceFrames:samples.length,maxReadFrames:2,windowFrames:4,
    async read(startFrame,count,options){
      assert.equal(options.priority,"waveform");readCount++;
      return {startFrame,channels:[samples.slice(startFrame,startFrame+count)]};
    }};
  await buildWaveformOverview(source,{
    isSourceCurrent:()=>current,
    onStart:peaks=>{startCount++;assert.equal(peaks,source.overviewPeaks);},
    onBins:(start,end,bin)=>updates.push([start,end,bin]),
    onComplete:()=>completeCount++
  });
  assert.deepEqual(source.overviewPeaks,[[[.25,.25]],[[-.5,-.5]],[[.75,.75]],[[-1,-1]]]);
  assert.deepEqual(updates,[[0,4,0]]);
  assert.equal(readCount,2);
  assert.equal(source.overviewBuildComplete,true);
  await buildWaveformOverview(source,{onStart:()=>startCount++});
  assert.equal(startCount,1);assert.equal(completeCount,1);assert.equal(readCount,2);
  current=false;
  await buildWaveformOverview({...source,overviewPeaks:null},{isSourceCurrent:()=>current,onStart:()=>startCount++});
  assert.equal(startCount,1);
});

test("shared overview drawing preserves bin coordinates and leaves unavailable bins empty",()=>{
  const segments=[],moves=[];
  const ctx={clearRect(){},beginPath(){},stroke(){},moveTo(x,y){moves.push([x,y]);},lineTo(x,y){segments.push([x,y]);}};
  const canvas={width:0,height:0,dataset:{},getBoundingClientRect:()=>({width:4}),getContext:()=>ctx};
  const peaks=[[-.5,.5],null,[0,0],[.25,.75]];
  drawOverviewPeaks(canvas,peaks,{ratio:1,cssHeight:8,minWidth:1,source:{overviewPeaks:peaks,overviewBinCount:4}});
  assert.deepEqual(moves,[[0,2],[2,4],[3,1]]);
  assert.deepEqual(segments,[[0,6],[2,4],[3,3]]);
  assert.equal(canvas.dataset.overviewReadyBins,"3");
});

test("overview keeps stereo channel peaks separate and refuses aggregate data as L/R",()=>{
  const strokes=[];let color="";
  const ctx={clearRect(){},beginPath(){},stroke(){},
    set strokeStyle(value){color=value;},get strokeStyle(){return color;},
    moveTo(x,y){this.point={x,y};},lineTo(x,y){
      strokes.push({color,x:this.point.x,y1:this.point.y,x2:x,y2:y});
    }};
  const peaks=[[[-.25,.25],[-.75,.75]]];
  const source={channelCount:2,overviewPeaks:peaks,overviewBinCount:1};
  const canvas={width:0,height:0,dataset:{},getBoundingClientRect:()=>({width:1}),getContext:()=>ctx};
  drawOverviewPeaks(canvas,peaks,{ratio:1,cssHeight:8,minWidth:1,source,channelView:"LR"});
  assert.deepEqual(strokes,[
    {color:"#75d9c5",x:0,y1:3,x2:0,y2:5},
    {color:"#ffb8fa",x:0,y1:1,x2:0,y2:7}
  ]);
  strokes.length=0;
  drawOverviewPeaks(canvas,peaks,{ratio:1,cssHeight:8,minWidth:1,source,channelView:"R"});
  assert.deepEqual(strokes,[{color:"#ffb8fa",x:0,y1:1,x2:0,y2:7}]);
  strokes.length=0;
  drawOverviewPeaks(canvas,[[-.75,.75]],{ratio:1,cssHeight:8,minWidth:1,
    source:{...source,overviewPeaks:[[-.75,.75]]},channelView:"LR"});
  assert.deepEqual(strokes,[]);
});


test("canceled overview can resume the same reader without rereading completed bins",async()=>{
  let current=true;
  const reads=[],updates=[];
  const source={sourceFrames:4,windowFrames:2,maxReadFrames:2,
    async read(startFrame,count){
      reads.push([startFrame,count]);
      return {startFrame,channels:[Float32Array.from({length:count},(_,i)=>(startFrame+i)/4)]};
    }};
  await buildWaveformOverview(source,{isSourceCurrent:()=>current,onBins:(start,end)=>{
    updates.push([start,end]);current=false;
  },onComplete:()=>assert.fail("canceled consumer must not receive completion")});
  assert.deepEqual(source.overviewPeaks,[[[0,0]],[[.25,.25]],null,null]);
  assert.equal(overviewNeedsResample(source),true);
  current=true;
  await buildWaveformOverview(source,{isSourceCurrent:()=>current});
  assert.deepEqual(source.overviewPeaks,[[[0,0]],[[.25,.25]],[[.5,.5]],[[.75,.75]]]);
  assert.deepEqual(reads,[[0,2],[2,2]]);
  assert.deepEqual(updates,[[0,2]]);
  assert.equal(overviewNeedsResample(source),false);
});

test("opt-in shared availability drawing marks absent bins without fabricating zero signal",()=>{
  const moves=[],segments=[],bands=[];
  const ctx={clearRect(){},beginPath(){},stroke(){},moveTo(x,y){moves.push([x,y]);},
    lineTo(x,y){segments.push([x,y]);},fillRect(...args){bands.push(args);}};
  const canvas={width:0,height:0,dataset:{},getBoundingClientRect:()=>({width:4}),getContext:()=>ctx};
  const peaks=[[-.5,.5],null,[0,0],[.25,.75]],source={overviewPeaks:peaks,overviewBinCount:4};
  drawOverviewPeaks(canvas,peaks,{ratio:1,cssHeight:8,minWidth:1,source,distinguishUnavailable:true});
  assert.deepEqual(bands,[[1,5,1,3]],"missing bin occupies only its actual source coordinate");
  assert.deepEqual(moves,[[0,2],[2,4],[3,1]]);
  assert.deepEqual(segments,[[0,6],[2,5],[3,3]],"known zero has a visible stroke, not missing data");
  bands.length=0;moves.length=0;segments.length=0;
  drawOverviewPeaks(canvas,[],{ratio:1,cssHeight:8,minWidth:1,source,distinguishUnavailable:true});
  assert.deepEqual(bands,[[0,5,4,3]]);
  assert.deepEqual(moves,[]);assert.deepEqual(segments,[]);
});


test("overview multi-bin columns preserve partial stereo peaks, gaps and zero across resize",()=>{
  const peaks=[[[-.25,.5],[-.75,.25]],null,[[0,0],null],[[.25,.75],[-1,.5]]];
  const bands=[],strokes=[];
  const ctx={clearRect(){},beginPath(){},stroke(){},
    fillRect(...args){bands.push(args);},moveTo(x,y){this.point=[x,y];},
    lineTo(x,y){strokes.push([this.strokeStyle,...this.point,x,y]);}};
  let cssWidth=2;
  const source={channelCount:2,overviewPeaks:peaks,overviewBinCount:4};
  const canvas={width:0,height:0,dataset:{},getBoundingClientRect:()=>({width:cssWidth}),getContext:()=>ctx};
  const paint=channelView=>drawOverviewPeaks(canvas,peaks,{source,ratio:1,cssHeight:8,minWidth:1,
    distinguishUnavailable:true,channelView});
  paint("LR");
  assert.deepEqual(bands,[[0,5,1,3],[1,5,1,3]]);
  assert.deepEqual(strokes,[
    ["#75d9c5",0,2,0,5],["#75d9c5",1,1,1,4],
    ["#ffb8fa",0,3,0,7],["#ffb8fa",1,2,1,8]
  ]);
  bands.length=0;strokes.length=0;
  paint("aggregate");
  assert.deepEqual(bands,[[0,5,1,3]]);
  assert.deepEqual(strokes,[["#4ed2b2",0,2,0,7],["#4ed2b2",1,1,1,8]]);
  bands.length=0;strokes.length=0;cssWidth=4;
  paint("LR");
  assert.deepEqual(bands,[[1,5,1,3],[2,5,1,3]]);
  assert.deepEqual(strokes,[
    ["#75d9c5",0,2,0,5],["#75d9c5",2,4,2,5],["#75d9c5",3,1,3,3],
    ["#ffb8fa",0,3,0,7],["#ffb8fa",3,2,3,8]
  ]);
  assert.equal(canvas.dataset.overviewReadyBins,"3");
});
