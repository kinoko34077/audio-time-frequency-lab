import test from "node:test";
import assert from "node:assert/strict";
import {createSourcePCMRenderer,chooseSourceWindowStart,SOURCE_WINDOW_FRAMES,SOURCE_WINDOW_SLOTS} from "./source-pcm-renderer.mjs";
import {createSpectralTimePitch} from "./source-spectral.mjs";
import {createAmTimePitch} from "./source-am.mjs";
import {createDualTimePitch} from "./source-dual.mjs";
import {createGranularTimePitch,createWsolaTimePitch} from "./source-granular.mjs";

const mk=(source,opts={})=>{
  const channels=source.map(a=>Float32Array.from(a));
  const length=channels[0].length;
  const player=createSourcePCMRenderer({
    sourceFrames:length,sourceSampleRate:48000,outputSampleRate:48000,
    channelCount:channels.length,...opts
  });
  player.installWindow(0,channels);
  return player;
};
const block=(p,count=128,channels=1)=>{
  const output=Array.from({length:channels},()=>new Float32Array(count));
  const missing=p.render(output);
  return {missing,output};
};

test("no-loop PCM renderer reads source frame order exactly",()=>{
  const p=mk([[10,20,30,40,50]],{speed:1});
  const a=block(p,8);
  assert.equal(a.missing,0);
  assert.deepEqual(Array.from(a.output[0]),[10,20,30,40,50,0,0,0]);
  assert.equal(p.timeline.state.ended,true);
  assert.equal(block(p,8).missing,0);
  assert.equal(p.statistics.missingFrames,0);
});

test("reverse playback reads source frames backwards with no automatic looping",()=>{
  const p=mk([[1,2,3,4,5]],{speed:-1,startFrame:5});
  const r=block(p,8);
  assert.equal(r.missing,0);
  assert.deepEqual(Array.from(r.output[0]),[5,4,3,2,1,0,0,0]);
  assert.equal(p.timeline.state.ended,true);
});

test("one-source-sample A/B loop produces consecutive nonzero PCM without buffer refill",()=>{
  const p=mk([[1,2,3,4,5,6]],{
    speed:8,startFrame:2,loopStartFrame:2,loopEndFrame:3,loopEnabled:true
  });
  for(let iteration=0;iteration<40;iteration++){
    const out=block(p,128);
    assert.equal(out.missing,0);
    assert.ok(out.output[0].every(x=>x===3));
  }
  assert.equal(p.statistics.missingFrames,0);
  assert.equal(p.statistics.renderedFrames,5120);
  p.timeline.setSpeed(-8);
  assert.ok(block(p,128).output[0].every(x=>x===3));
});

test("2, 127, 128, 129 and 256-frame loops wrap without inserting output gaps",()=>{
  for(const loopLength of [2,127,128,129,256]){
    const samples=Float32Array.from({length:300},(_,i)=>i+1);
    for(const speed of [1,-1,8,-8]){
      const p=mk([samples],{speed,startFrame:speed<0?loopLength-1:0,
        loopStartFrame:0,loopEndFrame:loopLength,loopEnabled:true});
      for(let k=0;k<12;k++){
        const out=block(p,128);
        assert.equal(out.missing,0,`length ${loopLength} speed ${speed}`);
        assert.ok(out.output[0].every(x=>x>=1&&x<=loopLength),
          `unexpected silence outside loop length ${loopLength}`);
      }
      assert.equal(p.statistics.missingFrames,0);
    }
  }
});

test("stereo + output clock conversion and fractional interpolation",()=>{
  const p=mk([[0,2,4,6],[-1,-2,-3,-4]],{
    outputSampleRate:96000,speed:1
  });
  const a=block(p,6,2);
  assert.equal(a.missing,0);
  assert.deepEqual(Array.from(a.output[0]),[0,1,2,3,4,5]);
  assert.deepEqual(Array.from(a.output[1]),[-1,-1.5,-2,-2.5,-3,-3.5]);
});

test("Worker-rendered PCM follows the shared source clock and output-rate conversion",()=>{
  const p=createSourcePCMRenderer({
    sourceFrames:100,sourceSampleRate:48000,outputSampleRate:96000,
    channelCount:1,speed:1,startFrame:10
  });
  p.installRenderedChunk({generation:0,startFrame:10,endFrame:14,
    speed:1,coreFrames:4,channels:[Float32Array.from([0,2,4,6,8,10])]});
  const output=[new Float32Array(8)];
  assert.equal(p.renderBuffered(output),0);
  assert.deepEqual(Array.from(output[0]),[0,1,2,3,4,5,6,7]);
  assert.equal(p.timeline.state.sourceFrame,14,
    "the existing timeline advances once at the AudioWorklet output rate");
  assert.equal(p.statistics.renderedFrames,8);
  assert.equal(p.statistics.missingFrames,0);
});

test("Worker PCM interpolates across the full-track loop boundary without freezing before wrap",()=>{
  const p=createSourcePCMRenderer({sourceFrames:4,sourceSampleRate:4,
    outputSampleRate:3,channelCount:1,speed:1,startFrame:2,
    loopStartFrame:0,loopEndFrame:4,loopEnabled:true});
  p.installRenderedChunk({generation:0,startFrame:2,endFrame:4,
    speed:1,coreFrames:2,channels:[Float32Array.from([10,20])]});
  p.installRenderedChunk({generation:0,startFrame:0,endFrame:2,
    speed:1,coreFrames:2,channels:[Float32Array.from([1,2])]});
  const boundary=[new Float32Array(2)];
  assert.equal(p.renderBuffered(boundary),0);
  assert.ok(Math.abs(boundary[0][0]-10)<1e-6);
  assert.ok(Math.abs(boundary[0][1]-(20+(1-20)/3))<1e-6);
  assert.ok(p.timeline.state.sourceFrame<1,
    "the shared source clock wraps to the start of the full-track loop");
  const resumed=[new Float32Array(1)];
  assert.equal(p.renderBuffered(resumed),0);
  assert.ok(Math.abs(resumed[0][0]-(1+2/3))<1e-6);
});

test("late Worker PCM holds the shared source clock and resumes at the missing frame",()=>{
  const p=createSourcePCMRenderer({
    sourceFrames:1000,sourceSampleRate:48000,outputSampleRate:48000,
    channelCount:1,speed:1,startFrame:10
  });
  let output=[new Float32Array(4)];
  assert.equal(p.renderBuffered(output),4);
  assert.deepEqual(Array.from(output[0]),[0,0,0,0]);
  assert.equal(p.timeline.state.sourceFrame,10,
    "an empty Worker queue must not advance source time");
  p.installRenderedChunk({generation:0,startFrame:10,endFrame:500,
    speed:1,coreFrames:490,channels:[Float32Array.from({length:494},(_,i)=>i+1)]});
  output=[new Float32Array(128)];
  assert.equal(p.renderBuffered(output),0);
  assert.ok(output[0][0]<1,"new audio fades in after the counted underrun");
  assert.equal(output[0][1],2/128,
    "the resumed segment starts from the held source frame");
  assert.equal(output[0][127],128*127/128,
    "the held source interval is rendered once after PCM arrives");
  assert.equal(p.timeline.state.sourceFrame,138);
  assert.equal(p.statistics.missingFrames,4);
});

test("Worker PCM queue is generation-scoped and bounded",()=>{
  const p=createSourcePCMRenderer({sourceFrames:1000,sourceSampleRate:48000,
    outputSampleRate:48000,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,start)=>({generation,startFrame:start,
    endFrame:start+10,speed:1,coreFrames:10,
    channels:[new Float32Array(12)]});
  p.installRenderedChunk(chunk(0,0));
  p.resetRenderedChunks(1);
  assert.equal(p.installRenderedChunk(chunk(0,10)),false,
    "a stale Worker generation is ignored");
  assert.equal(p.installRenderedChunk(chunk(1,0)),1);
  assert.equal(p.installRenderedChunk(chunk(1,10)),2);
  assert.equal(p.installRenderedChunk(chunk(1,20)),3);
  assert.equal(p.installRenderedChunk(chunk(1,30)),4);
  assert.throws(()=>p.installRenderedChunk(chunk(1,40)),/queue full/);
  assert.equal(p.statistics.renderedChunkCount,4);
});

test("staged Worker settings keep queued PCM and switch the shared clock at the boundary",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:4,
    outputSampleRate:4,channelCount:1,speed:1,startFrame:0});
  p.installRenderedChunk({generation:0,startFrame:0,endFrame:4,
    speed:1,coreFrames:4,channels:[Float32Array.from([1,1,1,1,1,1])]});
  assert.equal(typeof p.stageRenderedState,"function",
    "Worker settings must be staged separately from an immediate seek reset");
  assert.deepEqual(p.stageRenderedState({generation:1,speed:2,
    pitchSemitones:5}),{sourceFrame:4,sequence:1,bufferedSegments:1},
    "the current old chunk remains audible while the new generation prepares");
  assert.equal(p.installRenderedChunk({generation:1,startFrame:4,endFrame:8,
    speed:2,coreFrames:2,channels:[Float32Array.from([2,2,2,2])]}),2);
  const output=[new Float32Array(6)];
  assert.equal(p.renderBuffered(output),0,
    "contiguous staged PCM must not create missing output frames");
  assert.equal(p.workerState.generation,1);
  assert.equal(p.workerState.pitchSemitones,5);
  assert.equal(p.timeline.state.speed,2,
    "the shared source clock applies the new speed at the staged boundary");
  assert.equal(p.timeline.state.sourceFrame,8);
});

test("staged Worker A/B settings activate at the next chunk and repeat the selected source interval",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:0,
    loopStartFrame:0,loopEndFrame:32,loopEnabled:false});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame+2).fill(value)]});
  p.installRenderedChunk(chunk(0,0,0,8,1));
  p.installRenderedChunk(chunk(0,1,8,16,1));
  const staged=p.stageRenderedState({generation:1,speed:1,
    pitchSemitones:0,loopStartFrame:4,loopEndFrame:8,loopEnabled:true});
  assert.deepEqual(staged,{sourceFrame:4,sequence:1,bufferedSegments:2});
  assert.equal(p.installRenderedChunk(chunk(1,1,4,8,2)),2);
  const output=[new Float32Array(20)];
  assert.equal(p.renderBuffered(output),0,
    "the Worker handoff and loop wrap must not insert missing PCM");
  assert.equal(p.workerState.generation,1);
  assert.deepEqual(p.timeline.state,{sourceFrame:4,speed:1,
    loopStartFrame:4,loopEndFrame:8,loopEnabled:true,revision:1,ended:false});
  assert.deepEqual(Array.from(output[0].slice(0,8)),Array(8).fill(1));
  assert.deepEqual(Array.from(output[0].slice(8)),Array(12).fill(2),
    "the A/B chunk itself remains the repeated loop body");
  assert.equal(p.statistics.missingFrames,0);
});

test("shortening Worker B keeps the audible retained chunk until replacement PCM arrives",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:0,
    loopStartFrame:0,loopEndFrame:32,loopEnabled:true});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.installRenderedChunk(chunk(0,0,0,12,1));
  p.installRenderedChunk(chunk(0,1,12,24,2));
  assert.equal(p.renderBuffered([new Float32Array(2)]),0);
  assert.equal(p.timeline.state.sourceFrame,2);

  const staged=p.stageRenderedState({generation:1,speed:1,pitchSemitones:0,
    loopStartFrame:0,loopEndFrame:8,loopEnabled:true});
  assert.equal(staged.sourceFrame,0);
  assert.equal(staged.sequence,1);
  const retained=[new Float32Array(10)];
  assert.equal(p.renderBuffered(retained),0,
    "old contiguous PCM must remain audible while the new B chunk renders");
  assert.deepEqual(Array.from(retained[0]),Array(10).fill(1));
  assert.equal(p.statistics.missingFrames,0);

  p.installRenderedChunk(chunk(1,staged.sequence,0,8,3));
  assert.equal(p.renderBuffered([new Float32Array(1)]),0);
  assert.equal(p.workerState.generation,1);
  assert.equal(p.timeline.state.loopEndFrame,8);
  assert.equal(p.takeWorkerActivation().sourceFrame,0);
  assert.equal(p.statistics.missingFrames,0);
});

test("extending a short active Worker loop retires its old loop body at the boundary",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:6,
    loopStartFrame:4,loopEndFrame:8,loopEnabled:true});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.resetRenderedChunks(1,{speed:1,pitchSemitones:0});
  p.installRenderedChunk(chunk(1,0,4,8,1));

  const staged=p.stageRenderedState({generation:2,speed:1,pitchSemitones:0,
    loopStartFrame:4,loopEndFrame:12,loopEnabled:true});
  assert.equal(staged.sourceFrame,8,
    "the replacement continues from old B when that frame is inside the new loop");
  assert.equal(p.installRenderedChunk(chunk(2,1,8,12,2)),2);
  const output=[new Float32Array(5)];
  assert.equal(p.renderBuffered(output),0);
  assert.equal(p.workerState.generation,2,
    "the old one-chunk loop cannot keep cycling ahead of the replacement");
  assert.equal(p.timeline.state.loopEndFrame,12);
  assert.equal(p.timeline.state.sourceFrame,11);
  assert.equal(p.statistics.missingFrames,0);
});

test("retiring one-frame and exact-step Worker loops detects a wrap to the same frame",()=>{
  for(const {endFrame,speed} of [{endFrame:5,speed:1},
    {endFrame:6,speed:2}]){
    const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
      outputSampleRate:8,channelCount:1,speed,startFrame:4,
      loopStartFrame:4,loopEndFrame:endFrame,loopEnabled:true});
    const oldCore=Math.ceil((endFrame-4)/speed);
    p.installRenderedChunk({generation:0,sequence:0,startFrame:4,
      endFrame,speed,coreFrames:oldCore,
      channels:[new Float32Array(oldCore).fill(1)]});
    const staged=p.stageRenderedState({generation:1,speed,
      pitchSemitones:0,loopStartFrame:4,loopEndFrame:12,loopEnabled:true});
    assert.equal(staged.sourceFrame,endFrame);
    const nextEnd=12,nextCore=Math.ceil((nextEnd-endFrame)/speed);
    p.installRenderedChunk({generation:1,sequence:1,startFrame:endFrame,
      endFrame:nextEnd,speed,coreFrames:nextCore,
      channels:[new Float32Array(nextCore).fill(2)]});
    assert.equal(p.renderBuffered([new Float32Array(4)]),0);
    assert.equal(p.workerState.generation,1,
      `the retired [4,${endFrame}) loop must hand off at ${speed}x`);
    assert.equal(p.timeline.state.loopEndFrame,12);
    assert.equal(p.statistics.missingFrames,0);
  }
});

test("changing A stages the replacement inside the new loop instead of old A",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:7,
    loopStartFrame:4,loopEndFrame:8,loopEnabled:true});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.resetRenderedChunks(1,{speed:1,pitchSemitones:0});
  p.installRenderedChunk(chunk(1,0,4,8,1));

  const staged=p.stageRenderedState({generation:2,speed:1,pitchSemitones:0,
    loopStartFrame:6,loopEndFrame:12,loopEnabled:true});
  assert.equal(staged.sourceFrame,8,
    "the next old-loop boundary is a valid source frame in the new interval");
  assert.doesNotThrow(()=>p.installRenderedChunk(chunk(2,1,8,12,2)));
  const output=[new Float32Array(4)];
  assert.equal(p.renderBuffered(output),0);
  assert.equal(p.workerState.generation,2);
  assert.equal(p.timeline.state.loopStartFrame,6);
  assert.equal(p.timeline.state.loopEndFrame,12);
  assert.equal(p.statistics.missingFrames,0);
});

test("moving loop A past the retained chunk retires the old loop at its boundary",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:6,
    loopStartFrame:4,loopEndFrame:8,loopEnabled:true});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:4,endFrame:8,
    speed:1,coreFrames:4,channels:[new Float32Array(4).fill(1)]});
  assert.equal(p.installRenderedChunk({generation:0,sequence:1,startFrame:4,endFrame:8,
    speed:1,coreFrames:4,channels:[new Float32Array(4).fill(1)]}),2,
    "the old loop may already have its next repeated chunk queued");
  const staged=p.stageRenderedState({generation:1,speed:1,pitchSemitones:0,
    loopStartFrame:10,loopEndFrame:16,loopEnabled:true});
  assert.equal(staged.sourceFrame,10);
  assert.equal(p.installRenderedChunk({generation:1,sequence:staged.sequence,
    startFrame:10,endFrame:16,speed:1,coreFrames:6,
    channels:[new Float32Array(6).fill(2)]}),2);

  assert.equal(p.renderBuffered([new Float32Array(8)]),0);
  assert.equal(p.workerState.generation,1,
    "the old loop cannot wrap forever ahead of the new A boundary");
  assert.equal(p.timeline.state.loopStartFrame,10);
  assert.equal(p.statistics.missingFrames,0);
});

test("re-enabling an overlapping loop retires the exhausted EOF chunk",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:31,
    loopStartFrame:4,loopEndFrame:12,loopEnabled:false});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:24,endFrame:32,
    speed:1,coreFrames:8,channels:[new Float32Array(8).fill(1)]});
  const staged=p.stageRenderedState({generation:1,speed:1,pitchSemitones:0,
    loopStartFrame:26,loopEndFrame:30,loopEnabled:true});
  assert.equal(staged.sourceFrame,26);
  p.installRenderedChunk({generation:1,sequence:staged.sequence,
    startFrame:26,endFrame:30,speed:1,coreFrames:4,
    channels:[new Float32Array(4).fill(2)]});

  const output=[new Float32Array(5)];
  assert.equal(p.renderBuffered(output),0);
  assert.equal(p.workerState.generation,1,
    "the old EOF PCM must not remain ahead of a loop inside its range");
  assert.equal(p.takeWorkerActivation().sourceFrame,26);
  assert.equal(p.timeline.state.loopStartFrame,26);
  assert.ok(output[0].some(value=>value===2));
  assert.equal(p.statistics.missingFrames,0);
});

test("disabling a Worker A/B loop exits at B without restarting the Worklet clock",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:4,
    loopStartFrame:4,loopEndFrame:8,loopEnabled:true});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame+2).fill(value)]});
  p.installRenderedChunk(chunk(0,0,4,8,1));
  assert.deepEqual(p.stageRenderedState({generation:1,speed:1,
    pitchSemitones:0,loopStartFrame:4,loopEndFrame:8,loopEnabled:false}),
    {sourceFrame:8,sequence:1,bufferedSegments:1});
  assert.equal(p.installRenderedChunk(chunk(1,1,8,16,2)),2);
  const output=[new Float32Array(8)];
  assert.equal(p.renderBuffered(output),0);
  assert.deepEqual(Array.from(output[0].slice(0,4)),[1,1,1,1]);
  assert.equal(output[0][4],1,"the existing boundary transition starts at prior PCM");
  assert.deepEqual(Array.from(output[0].slice(5)),[2,2,2]);
  assert.equal(p.workerState.generation,1);
  assert.equal(p.timeline.state.loopEnabled,false);
  assert.equal(p.timeline.state.sourceFrame,12,
    "the common source clock continues forward from B after the staged exit");
  assert.equal(p.statistics.missingFrames,0);
});

test("disabling a full-track Worker loop at its terminal chunk drains to EOF",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:28,
    loopStartFrame:0,loopEndFrame:32,loopEnabled:true});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:28,endFrame:32,
    speed:1,coreFrames:4,channels:[new Float32Array(6).fill(1)]});

  const staged=p.stageRenderedState({generation:1,speed:1,
    pitchSemitones:0,loopStartFrame:0,loopEndFrame:32,loopEnabled:false});
  assert.equal(staged.terminal,true);
  assert.equal(staged.sourceFrame,32,
    "a terminal loop exit must not render a replacement from A");
  assert.equal(staged.activated,false,
    "the terminal generation waits for the retained final PCM to drain");
  assert.equal(p.timeline.state.loopEnabled,false,
    "the source clock stops wrapping as soon as loop-off is requested");

  const output=[new Float32Array(8)];
  assert.equal(p.renderBuffered(output),0);
  assert.deepEqual(Array.from(output[0].slice(0,4)),[1,1,1,1]);
  assert.deepEqual(Array.from(output[0].slice(4)),[0,0,0,0],
    "the source clock exhausts instead of playing another loop lap");
  assert.equal(p.workerState.generation,1);
  assert.equal(p.timeline.state.sourceFrame,32);
  assert.equal(p.timeline.state.ended,true);
  assert.equal(p.takeWorkerActivation().sourceFrame,32);
  assert.equal(p.statistics.missingFrames,0);
});

test("terminal loop exit applies changed Worker settings after the final PCM",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:28,
    loopStartFrame:0,loopEndFrame:32,loopEnabled:true});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:28,endFrame:32,
    speed:1,coreFrames:4,channels:[new Float32Array(6).fill(1)]});
  const staged=p.stageRenderedState({generation:1,speed:1.5,
    pitchSemitones:3,loopStartFrame:0,loopEndFrame:32,loopEnabled:false});
  assert.equal(staged.terminal,true);
  assert.equal(p.workerState.generation,0,
    "the old generation remains active while its final PCM is audible");
  const output=[new Float32Array(8)];
  assert.equal(p.renderBuffered(output),0);
  assert.deepEqual(Array.from(output[0].slice(0,4)),[1,1,1,1]);
  assert.deepEqual(Array.from(output[0].slice(4)),[0,0,0,0]);
  assert.deepEqual(p.workerState,{generation:1,speed:1.5,pitchSemitones:3});
  assert.equal(p.timeline.state.speed,1.5);
  assert.equal(p.timeline.state.ended,true);
  assert.equal(p.takeWorkerActivation().terminal,true);
  assert.equal(p.statistics.missingFrames,0);
});

test("unlooped Worker settings at EOF activate after the retained final PCM drains",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:28,
    loopStartFrame:4,loopEndFrame:12,loopEnabled:false});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:28,endFrame:32,
    speed:1,coreFrames:4,channels:[new Float32Array(4).fill(1)]});
  p.renderBuffered([new Float32Array(3)]);
  assert.equal(p.timeline.state.sourceFrame,31);

  const staged=p.stageRenderedState({generation:1,speed:1.25,
    pitchSemitones:2,loopStartFrame:4,loopEndFrame:16,loopEnabled:false});
  assert.equal(staged.terminal,true);
  assert.equal(staged.sourceFrame,32);
  p.renderBuffered([new Float32Array(2)]);
  assert.deepEqual(p.workerState,{generation:1,speed:1.25,pitchSemitones:2});
  assert.equal(p.takeWorkerActivation().terminal,true);
  assert.equal(p.timeline.state.ended,true);
  assert.equal(p.statistics.missingFrames,0);

  const reenabled=p.stageRenderedState({generation:2,speed:1.25,
    pitchSemitones:2,loopStartFrame:4,loopEndFrame:16,loopEnabled:true});
  assert.equal(reenabled.sourceFrame,4);
  p.installRenderedChunk({generation:2,sequence:reenabled.sequence,
    startFrame:4,endFrame:16,speed:1.25,coreFrames:12,
    channels:[new Float32Array(12).fill(2)]});
  p.renderBuffered([new Float32Array(1)]);
  assert.equal(p.workerState.generation,2);
  assert.equal(p.timeline.state.loopEnabled,true);
  assert.equal(p.statistics.missingFrames,0);
});

test("a Worker loop can be re-enabled after terminal loop-off drains",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:28,
    loopStartFrame:0,loopEndFrame:32,loopEnabled:true});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:28,endFrame:32,
    speed:1,coreFrames:4,channels:[new Float32Array(4).fill(1)]});
  p.stageRenderedState({generation:1,speed:1,pitchSemitones:0,
    loopStartFrame:0,loopEndFrame:32,loopEnabled:false});
  p.renderBuffered([new Float32Array(8)]);
  assert.equal(p.timeline.state.ended,true);

  const staged=p.stageRenderedState({generation:2,speed:1,pitchSemitones:0,
    loopStartFrame:8,loopEndFrame:24,loopEnabled:true});
  assert.equal(staged.sourceFrame,8);
  p.installRenderedChunk({generation:2,sequence:staged.sequence,
    startFrame:8,endFrame:16,speed:1,coreFrames:8,
    channels:[new Float32Array(8).fill(2)]});
  p.renderBuffered([new Float32Array(2)]);

  assert.equal(p.workerState.generation,2);
  assert.equal(p.takeWorkerActivation().sourceFrame,8);
  assert.equal(p.timeline.state.loopEnabled,true);
  assert.equal(p.timeline.state.ended,false);
  assert.equal(p.statistics.missingFrames,0);
});

test("a prepared Worker loop re-enables when the old unlooped chunk reaches EOF",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:28,
    loopStartFrame:0,loopEndFrame:32,loopEnabled:false});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:28,endFrame:32,
    speed:1,coreFrames:4,channels:[new Float32Array(4).fill(1)]});
  p.renderBuffered([new Float32Array(3)]);
  assert.equal(p.timeline.state.sourceFrame,31);

  const staged=p.stageRenderedState({generation:1,speed:1,pitchSemitones:0,
    loopStartFrame:4,loopEndFrame:12,loopEnabled:true});
  assert.equal(staged.sourceFrame,4);
  p.installRenderedChunk({generation:1,sequence:staged.sequence,
    startFrame:4,endFrame:12,speed:1,coreFrames:8,
    channels:[new Float32Array(8).fill(2)]});
  p.renderBuffered([new Float32Array(3)]);

  assert.equal(p.workerState.generation,1);
  assert.equal(p.takeWorkerActivation().sourceFrame,4);
  assert.equal(p.timeline.state.loopEnabled,true);
  assert.equal(p.timeline.state.ended,false);
  assert.equal(p.statistics.missingFrames,0);
});

test("fractional Worker output reaches EOF without a terminal interpolation sample",()=>{
  const speed=1.1,p=createSourcePCMRenderer({sourceFrames:32,
    sourceSampleRate:48000,outputSampleRate:48000,channelCount:1,speed,
    startFrame:28,loopStartFrame:0,loopEndFrame:32,loopEnabled:false});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:28,endFrame:32,
    speed,coreFrames:4,channels:[new Float32Array(4).fill(1)]});
  const output=[new Float32Array(8)];
  assert.equal(p.renderBuffered(output),0,
    "a missing sample beyond EOF is the terminal boundary, not missing PCM");
  assert.equal(p.timeline.state.sourceFrame,32);
  assert.equal(p.timeline.state.ended,true);
  assert.deepEqual(Array.from(output[0].slice(4)),[0,0,0,0]);
  assert.equal(p.statistics.missingFrames,0);
});

test("a prepared Worker seek reactivates the source clock after terminal EOF",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:28,
    loopStartFrame:0,loopEndFrame:32,loopEnabled:false});
  p.installRenderedChunk({generation:0,sequence:0,startFrame:28,endFrame:32,
    speed:1,coreFrames:4,channels:[new Float32Array(4).fill(1)]});
  p.renderBuffered([new Float32Array(8)]);
  assert.equal(p.timeline.state.ended,true);

  p.stageRenderedSeekState({generation:1,frame:31,speed:1,
    pitchSemitones:0,requiredChunks:1});
  p.installRenderedChunk({generation:1,sequence:0,startFrame:31,endFrame:32,
    speed:1,coreFrames:1,channels:[new Float32Array(1).fill(2)]});
  p.renderBuffered([new Float32Array(2)]);

  assert.equal(p.workerState.generation,1);
  assert.equal(p.takeWorkerActivation().sourceFrame,31);
  assert.equal(p.timeline.state.ended,true,
    "the restarted terminal seek drains cleanly after its final frame");
  assert.equal(p.statistics.missingFrames,0);
});

test("staged Worker settings target the next chunk and keep its PCM fallback",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:4,
    outputSampleRate:4,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,start,value,speed=1,coreFrames=4)=>({
    generation,startFrame:start,endFrame:start+4,speed,coreFrames,
    channels:[new Float32Array(coreFrames+2).fill(value)]
  });
  p.installRenderedChunk(chunk(0,0,1));
  p.installRenderedChunk(chunk(0,4,9));
  p.installRenderedChunk(chunk(0,8,9));
  const first=[new Float32Array(2)];
  assert.equal(p.renderBuffered(first),0);
  assert.deepEqual(Array.from(first[0]),[1,1]);

  const staged=p.stageRenderedState({generation:1,speed:2,pitchSemitones:5});
  assert.deepEqual(staged,{sourceFrame:4,sequence:1,bufferedSegments:2},
    "start rendering for the first upcoming boundary while retaining its old PCM fallback");
  assert.equal(p.installRenderedChunk(chunk(1,4,2,2,2)),2,
    "ready staged PCM replaces the matching fallback without growing the queue");
  const output=[new Float32Array(4)];
  assert.equal(p.renderBuffered(output),0);
  assert.deepEqual(Array.from(output[0].slice(0,2)),[1,1],
    "the currently audible PCM remains active up to the next chunk boundary");
  assert.equal(output[0][2],1,
    "the staged transition starts from the immediately preceding output sample");
  assert.ok(output[0][3]<1.02&&output[0][3]>1,
    "the in-quantum transition fades toward the new model without a jump");
  assert.equal(p.workerState.generation,1);
  assert.equal(p.timeline.state.speed,2);
  assert.equal(p.timeline.state.sourceFrame,8);
  assert.equal(p.statistics.missingFrames,0);
  assert.equal(p.installRenderedChunk({...chunk(1,8,3,2,2),sequence:2}),2,
    "later chunks in the staged generation remain contiguous after its first chunk");
});

test("staged Worker PCM replaces the matching old fallback without rewinding source time",()=>{
  const p=createSourcePCMRenderer({sourceFrames:16,sourceSampleRate:4,
    outputSampleRate:4,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,start,end,value)=>({generation,startFrame:start,
    endFrame:end,speed:1,coreFrames:end-start,
    channels:[new Float32Array(end-start).fill(value)]});
  p.installRenderedChunk(chunk(0,0,4,1));
  const beforeStage=[new Float32Array(4)];
  assert.equal(p.renderBuffered(beforeStage),0);
  assert.equal(p.timeline.state.sourceFrame,4);
  assert.deepEqual(p.stageRenderedState({generation:1,speed:1,
    pitchSemitones:0}),{sourceFrame:4,sequence:1,bufferedSegments:1});
  p.installRenderedChunk(chunk(0,4,8,9));
  const fallback=[new Float32Array(2)];
  assert.equal(p.renderBuffered(fallback),0);
  assert.deepEqual(Array.from(fallback[0]),[9,9]);
  assert.equal(p.timeline.state.sourceFrame,6);
  assert.equal(p.installRenderedChunk(chunk(1,4,8,2)),1,
    "the staged chunk replaces, rather than queues behind, its old fallback");
  const switched=[new Float32Array(2)];
  assert.equal(p.renderBuffered(switched),0);
  assert.equal(switched[0][0],9,
    "the existing short transition fade starts from the last old-model PCM");
  assert.ok(switched[0][1]<9&&switched[0][1]>8.9,
    "the staged PCM blends in without a discontinuous sample jump");
  assert.equal(p.workerState.generation,1);
  assert.equal(p.timeline.state.sourceFrame,8,
    "late staged PCM activates at the current source frame without replay");
  assert.equal(p.takeWorkerActivation().sourceFrame,6);
  assert.equal(p.statistics.missingFrames,0);
});

test("staged Worker replacement follows queue order when a full-track source range repeats",()=>{
  const p=createSourcePCMRenderer({sourceFrames:8,sourceSampleRate:1,
    outputSampleRate:1,channelCount:1,speed:1,startFrame:0,
    loopStartFrame:0,loopEndFrame:8,loopEnabled:true});
  const chunk=(generation,sequence,start,end,value)=>({generation,sequence,
    startFrame:start,endFrame:end,speed:1,coreFrames:end-start,
    channels:[new Float32Array(end-start).fill(value)]});
  p.installRenderedChunk(chunk(0,0,0,4,1));
  p.installRenderedChunk(chunk(0,1,4,8,9));
  p.installRenderedChunk(chunk(0,2,0,4,7));
  const staged=p.stageRenderedState({generation:1,speed:1,pitchSemitones:0});
  assert.deepEqual(staged,{sourceFrame:4,sequence:1,bufferedSegments:2});
  assert.equal(p.installRenderedChunk(chunk(0,2,0,4,7)),3,
    "the in-flight old Worker result may still queue behind its fallback");
  assert.equal(p.installRenderedChunk(chunk(1,1,4,8,2)),2,
    "replace the first fallback and discard old-model tail PCM after the transition");
  assert.equal(p.installRenderedChunk(chunk(0,3,4,8,7)),false,
    "a late old-model result cannot append behind accepted staged PCM");
  const output=[new Float32Array(8)];
  assert.equal(p.renderBuffered(output),0);
  assert.deepEqual(Array.from(output[0].slice(0,4)),[1,1,1,1],
    "the old loop remains audible through the current chunk");
  assert.equal(p.workerState.generation,1);
  assert.equal(p.timeline.state.sourceFrame,0);
  assert.equal(p.takeWorkerActivation().sourceFrame,4);
});

test("late old Worker PCM beyond the retained staged boundary is ignored",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:4,
    outputSampleRate:4,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.installRenderedChunk(chunk(0,0,0,4,1));
  p.installRenderedChunk(chunk(0,1,4,8,1));
  assert.deepEqual(p.stageRenderedState({generation:1,speed:1,
    pitchSemitones:0}),{sourceFrame:4,sequence:1,bufferedSegments:2});

  assert.equal(p.installRenderedChunk(chunk(0,3,12,16,1)),false,
    "a late in-flight chunk cannot jump over the fallback slots removed at staging");
  assert.equal(p.statistics.renderedChunkCount,2);
  assert.equal(p.installRenderedChunk(chunk(1,1,4,8,2)),2,
    "the selected generation can still replace the retained fallback");
});

test("late staged Worker PCM is rejected and can be re-staged at the live cursor",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:4,
    outputSampleRate:4,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.installRenderedChunk(chunk(0,0,0,4,1));
  p.installRenderedChunk(chunk(0,1,4,8,1));
  p.installRenderedChunk(chunk(0,2,8,12,1));
  p.stageRenderedState({generation:1,speed:1,pitchSemitones:0});
  const playing=[new Float32Array(8)];
  assert.equal(p.renderBuffered(playing),0);
  assert.equal(p.timeline.state.sourceFrame,8);
  assert.equal(p.installRenderedChunk(chunk(1,1,4,8,2)),false,
    "a staged chunk whose retained fallback has already played is stale, not fatal");

  assert.deepEqual(p.stageRenderedState({generation:1,speed:1,
    pitchSemitones:0}),{sourceFrame:8,sequence:2,bufferedSegments:1});
  assert.equal(p.installRenderedChunk(chunk(1,2,8,12,2)),2);
  const resumed=[new Float32Array(2)];
  assert.equal(p.renderBuffered(resumed),0);
  assert.equal(p.workerState.generation,1);
  assert.equal(p.timeline.state.sourceFrame,10,
    "the re-staged model activates without rewinding the shared clock");
  assert.equal(p.statistics.missingFrames,0);
});

test("prepared Worker seek keeps old PCM playing until target PCM is ready",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:4,
    outputSampleRate:4,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.installRenderedChunk(chunk(0,0,0,4,1));
  p.installRenderedChunk(chunk(0,1,4,8,1));
  const before=[new Float32Array(2)];
  assert.equal(p.renderBuffered(before),0);
  assert.deepEqual(Array.from(before[0]),[1,1]);
  assert.deepEqual(p.stageRenderedSeekState({generation:1,frame:20,speed:1,
    pitchSemitones:3,requiredChunks:2}),{sourceFrame:20,sequence:0,
    nextFrame:20,nextSequence:0,bufferedSegments:2,reusedChunks:0});
  const waiting=[new Float32Array(2)];
  assert.equal(p.renderBuffered(waiting),0,
    "preparing a seek must not clear the currently audible PCM queue");
  assert.deepEqual(Array.from(waiting[0]),[1,1]);
  assert.equal(p.timeline.state.sourceFrame,4,
    "the shared clock keeps advancing on old PCM while the target renders");

  assert.equal(p.installRenderedChunk(chunk(1,0,20,24,9)),3,
    "target PCM is retained beside the old queue until atomic activation");
  const oldStillPlaying=[new Float32Array(2)];
  assert.equal(p.renderBuffered(oldStillPlaying),0,
    "a short loop-edge seek waits for its wrapped PCM before activation");
  assert.deepEqual(Array.from(oldStillPlaying[0]),[1,1]);
  assert.equal(p.timeline.state.sourceFrame,6);
  assert.equal(p.installRenderedChunk(chunk(0,2,8,12,1)),2,
    "an in-flight old generation can refill retained PCM during the seek");
  assert.equal(p.installRenderedChunk(chunk(1,1,24,28,11)),4,
    "the contiguous loop-start chunk is staged with the seek chunk");
  const after=[new Float32Array(8)];
  assert.equal(p.renderBuffered(after),0,
    "atomic seek activation must not insert missing output frames");
  assert.equal(p.workerState.generation,1);
  assert.equal(p.workerState.pitchSemitones,3);
  assert.equal(p.timeline.state.sourceFrame,28,
    "the shared clock advances across both prepared chunks");
  assert.equal(p.takeWorkerActivation().sourceFrame,20);
  assert.equal(after[0][0],1,
    "the target model transitions from the last audible old-model sample");
  assert.ok(after[0][3]>after[0][0]&&after[0][3]<9);
  assert.equal(p.statistics.missingFrames,0);
});

test("same-settings seek reuses a fully buffered PCM range",()=>{
  const p=createSourcePCMRenderer({sourceFrames:16,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.installRenderedChunk(chunk(0,0,0,8,1));
  p.installRenderedChunk(chunk(0,1,8,16,2));

  const staged=p.stageRenderedSeekState({generation:1,frame:4,speed:1,
    pitchSemitones:0,requiredChunks:1,reuseCompatible:true,
    reuseGeneration:0});
  assert.equal(staged.reusedChunks,1);
  assert.equal(staged.bufferedSegments,3,
    "buffer count includes both retained fallback and prepared seek PCM");

  const output=[new Float32Array(2)];
  assert.equal(p.renderBuffered(output),0);
  const activation=p.takeWorkerActivation();
  assert.equal(activation.generation,1);
  assert.equal(activation.sourceFrame,4);
  assert.equal(activation.reusedChunks,1);
  assert.equal(p.timeline.state.sourceFrame,6);
  assert.equal(p.statistics.missingFrames,0);
});

test("seek does not reuse PCM when its expected active generation is stale",()=>{
  const p=createSourcePCMRenderer({sourceFrames:16,sourceSampleRate:8,
    outputSampleRate:8,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.resetRenderedChunks(1,{speed:1,pitchSemitones:2});
  p.installRenderedChunk(chunk(1,0,0,8,2));

  const staged=p.stageRenderedSeekState({generation:2,frame:4,speed:1,
    pitchSemitones:0,requiredChunks:1,reuseCompatible:true,
    reuseGeneration:0});

  assert.equal(staged.reusedChunks,0,
    "a stale main-thread generation must not relabel another model's PCM");
  assert.equal(staged.nextFrame,4);
  assert.equal(staged.nextSequence,0);
});

test("seek accepts contiguous refill PCM after its activation threshold is met",()=>{
  const p=createSourcePCMRenderer({sourceFrames:32,sourceSampleRate:4,
    outputSampleRate:4,channelCount:1,speed:1,startFrame:0});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>({generation,
    sequence,startFrame,endFrame,speed:1,coreFrames:endFrame-startFrame,
    channels:[new Float32Array(endFrame-startFrame).fill(value)]});
  p.installRenderedChunk(chunk(0,0,0,4,1));
  p.installRenderedChunk(chunk(0,1,4,8,1));
  p.stageRenderedSeekState({generation:1,frame:20,speed:1,
    pitchSemitones:0,requiredChunks:1});
  assert.equal(p.installRenderedChunk(chunk(1,0,20,24,9)),3);

  const refill=p.installRenderedChunk(chunk(1,1,24,28,11));
  assert.equal(refill,4,
    "a ready seek must accept bounded contiguous refill before the next render quantum");

  const output=[new Float32Array(8)];
  assert.equal(p.renderBuffered(output),0);
  assert.equal(p.takeWorkerActivation().generation,1);
  assert.equal(p.timeline.state.sourceFrame,28);
  assert.equal(p.statistics.missingFrames,0);
  assert.ok(output[0].every(Number.isFinite));
});

test("negative fractional speed wraps 1 frame loop instead of inventing dropped samples",()=>{
  const p=mk([[1,2,3]],{
    speed:-.001,startFrame:1,loopStartFrame:1,loopEndFrame:2,loopEnabled:true
  });
  const r=block(p,128);
  assert.equal(r.missing,0);
  assert.ok(r.output[0].every(x=>Math.abs(x-2)<1e-5));
});

test("0 speed freezes sample position but does NOT claim audible pitch-preserving freeze",()=>{
  const p=mk([[1,2,3]],{speed:0,startFrame:1});
  assert.equal(block(p,128).missing,0);
  assert.equal(p.timeline.state.sourceFrame,1);
  assert.equal(p.statistics.missingFrames,0);
});

test("cache misses are counted while output time advances without replay",()=>{
  const p=createSourcePCMRenderer({
    sourceFrames:1000,sourceSampleRate:48000,outputSampleRate:48000,
    channelCount:1,speed:1,startFrame:100
  });
  let r=block(p,128);
  assert.equal(r.missing,128);
  assert.equal(p.timeline.state.sourceFrame,228);
  assert.equal(p.statistics.missingFrames,128);
  assert.equal(p.needsSourceWindow(0),228);
  p.installWindow(0,[Float32Array.from({length:500},()=>.25)]);
  r=block(p,128);
  assert.equal(r.missing,0);
  assert.equal(p.timeline.state.sourceFrame,356);
  assert.ok(r.output[0].every(x=>x===.25));
});

test("window count and size stay bounded; invalid PCM windows fail closed",()=>{
  const p=createSourcePCMRenderer({
    sourceFrames:400000,sourceSampleRate:48000,outputSampleRate:48000,
    maxWindowFrames:1024,maxWindows:2,channelCount:1
  });
  p.timeline.seek(3072); // only source-window 3072 is currently needed
  for(let i=0;i<4;i++)p.installWindow(i*1024,[new Float32Array(1024)]);
  assert.equal(p.statistics.windowCount,2);
  assert.equal(p.hasFrame(0),false);
  assert.equal(p.hasFrame(3072),true);
  assert.throws(()=>p.installWindow(0,[new Float32Array(1025)]),RangeError);
  assert.throws(()=>p.installWindow(0,[new Float32Array(0)]),RangeError);
  assert.throws(()=>p.installWindow(-1,[new Float32Array(1)]),RangeError);
  assert.throws(()=>p.installWindow(399999,[new Float32Array(2)]),RangeError);
  assert.throws(()=>createSourcePCMRenderer({
    sourceFrames:1,sourceSampleRate:48000,outputSampleRate:48000,
    maxWindowFrames:SOURCE_WINDOW_FRAMES+1
  }),RangeError);
});

test("integral PCM sample at cache edge never interpolates missing neighbor into NaN",()=>{
  const p=createSourcePCMRenderer({sourceFrames:10,sourceSampleRate:48000,outputSampleRate:48000});
  p.installWindow(0,[Float32Array.from([.25,.75])]);
  p.timeline.seek(1);
  const out=block(p,1);
  assert.equal(out.missing,0);
  assert.equal(out.output[0][0],.75);
  assert.ok(Number.isFinite(out.output[0][0]));
});

test("crossing a cached chunk reports the real missing frame, not the cached head",()=>{
  const total=70000;
  const player=createSourcePCMRenderer({
    sourceFrames:total,sourceSampleRate:48000,outputSampleRate:48000,
    speed:7,startFrame:65408
  });
  player.installWindow(0,[Float32Array.from({length:65536},()=>.5)]);
  assert.equal(player.needsSourceWindow(0),null);
  const first=block(player,128);
  assert.ok(first.missing>0);
  assert.ok(player.firstMissingFrame>=65536);
  assert.equal(player.timeline.state.sourceFrame,65408+128*7);
  const from=chooseSourceWindowStart(player.firstMissingFrame,total,65536,7);
  player.installWindow(from,[Float32Array.from({length:total-from},()=>.5)]);
  const retry=block(player,128);
  assert.equal(retry.missing,0);
  assert.ok(retry.output[0].every(x=>x===.5));
  assert.ok(player.timeline.state.sourceFrame>65408+128*7);
  assert.equal(player.firstMissingFrame,null);
});

test("partial cache miss never replays emitted PCM after refill",()=>{
  const p=createSourcePCMRenderer({
    sourceFrames:256,sourceSampleRate:48000,outputSampleRate:48000,
    startFrame:60,speed:1
  });
  p.installWindow(0,[new Float32Array(64).fill(.25)]);
  const first=block(p,8);
  assert.equal(first.missing,4);
  assert.deepEqual(Array.from(first.output[0]),[.25,.25,.25,.25,0,0,0,0]);
  assert.equal(p.firstMissingFrame,64);
  assert.equal(p.timeline.state.sourceFrame,68);
  p.installWindow(64,[new Float32Array(64).fill(.5)]);
  const second=block(p,8);
  assert.equal(second.missing,0);
  assert.deepEqual(Array.from(second.output[0]),Array(8).fill(.5));
  assert.equal(p.timeline.state.sourceFrame,76);
  assert.equal(p.statistics.missingFrames,4);
});

test("reverse and loop cache misses never rewind committed source time",()=>{
  const p=createSourcePCMRenderer({
    sourceFrames:300,sourceSampleRate:48000,outputSampleRate:48000,
    startFrame:132,speed:-1,loopStartFrame:0,loopEndFrame:300,
    loopEnabled:true
  });
  p.installWindow(125,[new Float32Array(8).fill(.75)]);
  const first=block(p,12);
  assert.equal(first.missing,4);
  assert.equal(p.timeline.state.sourceFrame,120);
  p.installWindow(112,[new Float32Array(13).fill(.6)]);
  const second=block(p,8);
  assert.equal(second.missing,0);
  assert.ok(second.output[0].every(x=>Math.abs(x-.6)<1e-5));
  assert.equal(p.timeline.state.sourceFrame,112);
});

test("A/B endpoint windows remain pinned while the moving source cache advances",()=>{
  const p=createSourcePCMRenderer({sourceFrames:200000,
    sourceSampleRate:48000,outputSampleRate:48000,
    maxWindowFrames:20,maxWindows:3});
  p.installWindow(100,[new Float32Array(20)],"A");
  p.installWindow(199900,[new Float32Array(20)],"B");
  p.installWindow(100,[new Float32Array(20)]); // same range, no pin arg
  p.timeline.seek(50020); // moving cursor now needs the future window
  p.installWindow(50000,[new Float32Array(20)]);
  p.installWindow(50020,[new Float32Array(20)]);
  assert.equal(p.statistics.windowCount,3);
  assert.equal(p.hasFrame(100),true);
  assert.equal(p.hasFrame(199900),true);
  assert.equal(p.hasFrame(50000),false);
  assert.equal(p.hasFrame(50020),true);
  p.installWindow(120,[new Float32Array(20)],"A");
  assert.equal(p.hasFrame(100),false);
  assert.equal(p.hasFrame(120),true);
  assert.equal(p.hasFrame(199900),true);
  assert.throws(()=>p.installWindow(200,[new Float32Array(20)],"invalid"),RangeError);
});

test("two moving windows survive speculative prefetch while A/B endpoints are pinned",()=>{
  assert.equal(SOURCE_WINDOW_SLOTS,4);
  const p=createSourcePCMRenderer({sourceFrames:200,sourceSampleRate:48000,
    outputSampleRate:48000,channelCount:1,speed:1,startFrame:42,
    loopStartFrame:0,loopEndFrame:190,loopEnabled:true,
    maxWindowFrames:20,maxWindows:SOURCE_WINDOW_SLOTS});
  const fill=start=>new Float32Array(20).fill(.5);
  p.installWindow(0,[fill(0)],"A");
  p.installWindow(170,[fill(170)],"B");
  p.installWindow(40,[fill(40)]);
  assert.equal(block(p,5).missing,0); // position 47, actively in [40,60)
  p.installWindow(60,[fill(60)]); // prefetch the adjacent window
  assert.equal(p.statistics.windowCount,4);
  assert.equal(p.hasFrame(47),true);
  assert.equal(block(p,5).missing,0); // the old design inserted 5 silence frames
  p.installWindow(80,[fill(80)]); // too speculative: reject ahead, keep near
  assert.equal(p.hasFrame(52),true);
  assert.equal(p.hasFrame(60),true);
  assert.equal(p.hasFrame(80),false);
  assert.equal(block(p,9).missing,0); // crosses [40,60) -> [60,80)
  assert.equal(p.timeline.state.sourceFrame,61);
  p.installWindow(80,[fill(80)]); // old [40,60) now behind, safe to evict
  assert.equal(p.hasFrame(47),false);
  assert.equal(p.hasFrame(61),true);
  assert.equal(p.hasFrame(80),true);
  assert.equal(p.statistics.missingFrames,0);
});

test("reverse prefetch never evicts the current window before crossing backward",()=>{
  const p=createSourcePCMRenderer({sourceFrames:200,sourceSampleRate:48000,
    outputSampleRate:48000,channelCount:1,speed:-1,startFrame:135,
    loopStartFrame:0,loopEndFrame:190,loopEnabled:true,
    maxWindowFrames:20,maxWindows:SOURCE_WINDOW_SLOTS});
  p.installWindow(0,[new Float32Array(20).fill(.5)],"A");
  p.installWindow(170,[new Float32Array(20).fill(.5)],"B");
  p.installWindow(120,[new Float32Array(20).fill(.5)]);
  assert.equal(block(p,5).missing,0);
  p.installWindow(100,[new Float32Array(20).fill(.5)]);
  assert.equal(block(p,5).missing,0);
  p.installWindow(80,[new Float32Array(20).fill(.5)]);
  assert.equal(p.hasFrame(125),true);
  assert.equal(p.hasFrame(115),true);
  assert.equal(p.hasFrame(85),false);
  assert.equal(block(p,12).missing,0); // crosses from 120 down to 119
  assert.equal(p.timeline.state.sourceFrame,113);
  p.installWindow(80,[new Float32Array(20).fill(.5)]);
  assert.equal(p.hasFrame(130),false);
  assert.equal(p.hasFrame(110),true);
  assert.equal(p.hasFrame(85),true);
});

test("explicit seek window survives full cache and overrides old-cursor eviction",()=>{
  const p=createSourcePCMRenderer({sourceFrames:1000,sourceSampleRate:48000,
    outputSampleRate:48000,channelCount:1,speed:1,startFrame:340,
    loopStartFrame:0,loopEndFrame:990,loopEnabled:true,
    maxWindowFrames:20,maxWindows:SOURCE_WINDOW_SLOTS});
  const data=new Float32Array(20).fill(.5);
  p.installWindow(0,[data.slice()],"A");
  p.installWindow(970,[data.slice()],"B");
  p.installWindow(340,[data.slice()]);
  p.installWindow(390,[data.slice()]);
  assert.equal(p.statistics.windowCount,4);
  p.installWindow(700,[data.slice()]); // speculative: correctly rejected
  assert.equal(p.hasFrame(700),false);
  p.installWindow(700,[data.slice()],null,"seek");
  p.timeline.seek(700); // atomic with install in actual Worklet handler
  assert.equal(p.hasFrame(700),true);
  const out=block(p,16);
  assert.equal(out.missing,0);
  assert.ok(out.output[0].every(x=>x===.5));
  assert.equal(p.timeline.state.sourceFrame,716);
  assert.throws(()=>p.installWindow(100,[data.slice()],null,"invalid"),RangeError);
});

test("atomic A/B change preloads endpoints before the next output block",()=>{
  const p=createSourcePCMRenderer({
    sourceFrames:1000,sourceSampleRate:48000,outputSampleRate:48000,
    speed:1,startFrame:3,loopEnabled:true,loopStartFrame:0,
    loopEndFrame:990,maxWindowFrames:20,maxWindows:4
  });
  const old=new Float32Array(20).fill(.25);
  p.installWindow(0,[old],"A");
  p.installWindow(970,[old],"B");
  p.installWindow(40,[old]);p.installWindow(60,[old]);
  assert.equal(block(p,4).missing,0);
  assert.equal(p.timeline.state.sourceFrame,7);
  const newWindow={start:400,channels:[new Float32Array(20).fill(.5)]};
  const nextEnd={start:400,channels:[new Float32Array(20).fill(.5)]};
  const receipt=p.applyLoopConfiguration(400,420,true,[newWindow,nextEnd]);
  assert.equal(receipt.sourceFrame,400);
  assert.equal(receipt.loopStartFrame,400);
  assert.equal(receipt.loopEndFrame,420);
  const first=block(p,4);
  assert.equal(first.missing,0);
  assert.ok(first.output[0].every(x=>x===.5));
  assert.equal(p.timeline.state.sourceFrame,404);
});

test("disabling a loop while changing bounds preserves the current source position",()=>{
  const p=createSourcePCMRenderer({sourceFrames:1000,sourceSampleRate:48000,
    outputSampleRate:48000,startFrame:100,loopEnabled:true,
    loopStartFrame:0,loopEndFrame:200});
  const result=p.applyLoopConfiguration(400,500,false,[]);
  assert.equal(result.sourceFrame,100);
  assert.equal(result.loopEnabled,false);
});

test("rejected atomic bounds update leaves source time, loop and cache unchanged",()=>{
  const p=createSourcePCMRenderer({
    sourceFrames:1000,sourceSampleRate:48000,outputSampleRate:48000,
    speed:1,startFrame:3,loopEnabled:true,
    loopStartFrame:0,loopEndFrame:990,maxWindowFrames:20
  });
  const old=new Float32Array(20).fill(.5);
  p.installWindow(0,[old],"A");
  p.installWindow(970,[old],"B");
  const prev=p.timeline.state;
  assert.throws(()=>p.applyLoopConfiguration(400,420,true,[
    {start:400,channels:[new Float32Array(20)]},
    {start:400,channels:[new Float32Array(18)]}
  ]),RangeError);
  assert.deepEqual(p.timeline.state,prev);
  assert.equal(block(p,4).missing,0);
  assert.equal(p.hasFrame(3),true);
  assert.equal(p.hasFrame(400),false);
  p.applyLoopConfiguration(0,990,false,[]);
  assert.equal(p.timeline.state.loopEnabled,false);
  assert.equal(p.statistics.windowCount,2);
  p.timeline.seek(300); // old A is now behind playback, not protected
  p.installWindow(300,[new Float32Array(20)]);
  p.installWindow(400,[new Float32Array(20)]);
  p.installWindow(500,[new Float32Array(20)]);
  assert.equal(p.hasFrame(0),false,"old A pin must not survive loop disable");
});

test("directional window placement is bounded even at original source endpoints",()=>{
  const total=48000*600;
  for(const speed of [-8,-1,0,1,8]){
    for(const at of [0,1,total-1,total]){
      const begin=chooseSourceWindowStart(at,total,SOURCE_WINDOW_FRAMES,speed);
      assert.ok(begin>=0&&begin+SOURCE_WINDOW_FRAMES<=total);
    }
  }
  assert.equal(chooseSourceWindowStart(2,3,65536,1),0);
});

test("staged Worker generation activates after a loop-spanning queue and late fallback",()=>{
  const speed=1.33,p=createSourcePCMRenderer({sourceFrames:288000,
    sourceSampleRate:48000,outputSampleRate:48000,channelCount:1,speed,
    startFrame:263605,loopStartFrame:0,loopEndFrame:288000,loopEnabled:true});
  p.resetRenderedChunks(1,{speed,pitchSemitones:0});
  const chunk=(generation,sequence,startFrame,endFrame,value)=>{
    const coreFrames=Math.ceil((endFrame-startFrame)/speed);
    return {generation,sequence,startFrame,endFrame,speed,coreFrames,
      channels:[new Float32Array(coreFrames+2).fill(value)]};
  };
  assert.equal(p.installRenderedChunk(chunk(1,0,216000,288000,1)),1);
  assert.equal(p.installRenderedChunk(chunk(1,1,0,72000,1)),2);
  assert.deepEqual(p.stageRenderedState({generation:2,speed,
    pitchSemitones:2}),{sourceFrame:0,sequence:1,bufferedSegments:2});

  const render=frames=>p.renderBuffered([new Float32Array(frames)]);
  let guard=0;
  while(p.timeline.state.sourceFrame>72000&&guard++<1000)render(128);
  while(p.timeline.state.sourceFrame<70000&&guard++<2000)render(128);
  while(p.timeline.state.sourceFrame<71950&&guard++<3000)render(64);
  assert.ok(guard<3000,"playback reaches the staged loop boundary");
  assert.equal(p.installRenderedChunk(chunk(1,2,72000,144000,1)),2,
    "late active-generation PCM fills the fallback behind the current segment");
  const positionBeforeActivation=p.timeline.state.sourceFrame;
  assert.equal(p.installRenderedChunk(chunk(2,1,0,72000,2)),1,
    "staged PCM replaces the matching queued fallback occurrence");
  render(20);
  const activation=p.takeWorkerActivation();
  assert.equal(p.workerState.generation,2);
  assert.equal(p.workerState.pitchSemitones,2);
  assert.equal(activation.generation,2);
  assert.equal(activation.sourceFrame,positionBeforeActivation,
    "late activation preserves the fractional source position exactly");
  assert.ok(Math.abs(p.timeline.state.sourceFrame-
    (positionBeforeActivation+20*speed))<1e-7,
    "the shared clock keeps its fractional phase across the setting edit");
  assert.equal(p.statistics.missingFrames,0);
});

test("native Granular, Spectral and Rust share accounting, EOF and source-clock ownership",()=>{
  for(const [name,rust] of [["renderGranular",false],["renderSpectral",false],["renderRust",true]]){
    const p=mk([new Float32Array(64).fill(.1)],{speed:1});
    let calls=0;
    const synth={state:{pitchSemitones:2},render(...args){
      calls++;
      assert.equal(args.length,rust?5:4,name);
      assert.equal(args[3],64,name);
      assert.equal(args[1].sourceFrame,0,name);
      assert.equal(typeof args[2],"function",name);
      if(rust)assert.equal(typeof args[4],"function",name);
      args[0][0].fill(.25);
      return {missingFrames:3,firstMissingFrame:12};
    }};
    const out=[new Float32Array(8)];
    assert.equal(p[name](out,synth),3,name);
    assert.equal(calls,1,name);
    assert.ok(out[0].every(v=>v===.25),name);
    assert.equal(p.firstMissingFrame,12,name);
    assert.equal(p.statistics.missingFrames,3,name);
    assert.equal(p.statistics.renderedFrames,8,name);
    assert.equal(p.timeline.state.sourceFrame,8,name);
    p.render([new Float32Array(64)]);
    assert.equal(p.timeline.state.ended,true,name);
    const eof=[new Float32Array(8).fill(9)];
    const before=p.statistics.renderedFrames;
    assert.equal(p[name](eof,synth),0,name);
    assert.equal(calls,1,"ended model must not resynthesize "+name);
    assert.ok(eof[0].every(v=>v===0),name);
    assert.equal(p.statistics.renderedFrames,before+8,name);
    assert.equal(p.statistics.missingFrames,3,name);
  }
});

test("small loop endpoints never truncate a resident moving window at the same start",()=>{
  for(const speed of [1,-1]){
    const p=createSourcePCMRenderer({sourceFrames:262144,
      sourceSampleRate:48000,outputSampleRate:48000,startFrame:10000,speed});
    const w=(start,n)=>({start,channels:[new Float32Array(n).fill(.25)]});
    p.installWindow(0,w(0,65536).channels);
    assert.equal(block(p).missing,0);
    const before=p.timeline.state.sourceFrame;
    p.applyLoopConfiguration(0,240000,true,[w(0,8192),w(237568,8192)]);
    assert.equal(p.timeline.state.sourceFrame,before);
    assert.equal(p.hasFrame(before),true);
    const after=block(p);
    assert.equal(after.missing,0);
    assert.ok(after.output[0].every(x=>x===.25));
    // Moving A away from its formerly shared playback window retires
    // the old pin without discarding the PCM under the current cursor.
    const beforeEdit=p.timeline.state.sourceFrame;
    p.applyLoopConfiguration(9000,240000,true,[w(8192,8192),w(237568,8192)]);
    assert.equal(p.timeline.state.sourceFrame,beforeEdit);
    assert.equal(p.hasFrame(50000),true);
    assert.equal(block(p).missing,0);
    p.applyLoopConfiguration(0,240000,false,[]);
    assert.equal(block(p).missing,0);
    assert.ok(p.statistics.windowCount<=SOURCE_WINDOW_SLOTS);
  }
});

test("atomic loop pinning preserves the current moving window in a full cache",()=>{
  const p=createSourcePCMRenderer({sourceFrames:262144,
    sourceSampleRate:48000,outputSampleRate:48000,startFrame:100000,
    loopStartFrame:0,loopEndFrame:240000,loopEnabled:true});
  const w=(start,n)=>({start,channels:[new Float32Array(n).fill(.25)]});
  p.installWindow(0,w(0,8192).channels,"A");
  p.installWindow(237568,w(237568,8192).channels,"B");
  p.installWindow(65536,w(65536,65536).channels);
  p.installWindow(131072,w(131072,65536).channels);
  assert.equal(p.statistics.windowCount,4);
  p.applyLoopConfiguration(32768,230000,true,[w(32768,8192),w(229376,8192)]);
  assert.equal(p.timeline.state.sourceFrame,100000);
  assert.equal(block(p).missing,0);
  assert.ok(p.statistics.windowCount<=4);
});

test("spectral prefetch protects analysis context under measured refill latency",()=>{
  const rate=44100,frames=4763567,boundary=3323895;
  function simulate(aware){
    const p=createSourcePCMRenderer({sourceFrames:frames,sourceSampleRate:rate,
      outputSampleRate:rate,channelCount:2,startFrame:3321899-1249,speed:.61,
      loopStartFrame:3297617,loopEndFrame:3790575,loopEnabled:true});
    const install=start=>p.installWindow(start,[new Float32Array(65536).fill(.2),
      new Float32Array(65536).fill(.2)]);
    install(boundary-65536);
    const model=createSpectralTimePitch({sourceSampleRate:rate,outputSampleRate:rate,
      channelCount:2,pitchSemitones:3.6,phaseLock:true});
    let pending=null,requestAt=null;
    for(let i=0;i<40;i++){
      if(pending&&i===pending.due){
        install(chooseSourceWindowStart(pending.frame,frames,65536,.61));
        pending=null;
      }
      if(i%8===0&&!pending){
        const frame=p.needsSourceWindow(4096,aware?model.sourceContext:null);
        if(frame!==null){requestAt??=i;pending={frame,due:i+7};}
      }
      p.renderSpectral([new Float32Array(128),new Float32Array(128)],model);
    }
    return {missing:p.statistics.missingFrames,requestAt};
  }
  const old=simulate(false),fixed=simulate(true);
  assert.ok(old.missing>0,JSON.stringify(old));
  assert.equal(fixed.missing,0,JSON.stringify(fixed));
  assert.ok(fixed.requestAt<old.requestAt);
  console.log("PV_PREFETCH_LATENCY",JSON.stringify({old,fixed}));
});
test("spectral prefetch detects holes, reverse, freeze and wrapped context",()=>{
  const context=createSpectralTimePitch({sourceSampleRate:48000,outputSampleRate:48000}).sourceContext;
  const p=createSourcePCMRenderer({sourceFrames:100000,sourceSampleRate:48000,outputSampleRate:48000,
    speed:1,startFrame:10000});
  p.installWindow(0,[new Float32Array(11000)]);
  p.installWindow(12000,[new Float32Array(18000)]);
  assert.equal(p.needsSourceWindow(4096),null);
  assert.equal(p.needsSourceWindow(4096,context),11000);
  p.timeline.setSpeed(-1);p.timeline.seek(14000);
  assert.equal(p.needsSourceWindow(4096,context),11999);
  p.timeline.setSpeed(0);p.timeline.seek(10900);
  assert.equal(p.needsSourceWindow(4096,context),11000);
  p.timeline.setLoopConfiguration(10000,14000,true);p.timeline.setSpeed(1);
  p.timeline.seek(13800);
  assert.equal(p.needsSourceWindow(4096,context),11000);
});



function delayedCarrierRefill(createModel,{sourceSampleRate=48000,outputSampleRate=44100,
  channelCount=2,startOffset=4000,delay=4,blocks=56,speed=.5,toneHz=0,
  initialFrame=null,sourceFrames=1000000}={}){
  const boundary=317996;
  const config={sourceFrames,sourceSampleRate,outputSampleRate,channelCount};
  const p=createSourcePCMRenderer({...config,
    startFrame:initialFrame??boundary+(speed<0?startOffset:-startOffset),speed});
  const install=start=>p.installWindow(start,Array.from({length:channelCount},
    ()=>Float32Array.from({length:65536},(_,i)=>toneHz?
      .1*Math.sin(2*Math.PI*toneHz*(i+start)/sourceSampleRate):.1)));
  install(initialFrame===null?(speed<0?boundary:boundary-65536):
    chooseSourceWindowStart(initialFrame,sourceFrames,65536,speed));
  const model=createModel(config);
  const output=Array.from({length:channelCount},()=>new Float32Array(128));
  let pending=null,firstRequest=null,requests=0;
  const request=(frame,i)=>{
    if(frame===null||pending)return;
    requests++;
    firstRequest??={frame,block:i};
    // The host returns the range after delay-1 additional render quanta.
    pending={frame,due:i+delay};
  };
  for(let i=0;i<blocks;i++){
    if(pending&&i===pending.due){
      install(chooseSourceWindowStart(pending.frame,sourceFrames,65536,speed));
      pending=null;
    }
    const missing=p.renderGranular(output,model);
    if(missing)request(p.firstMissingFrame,i);
    if((i+1)%8===0)request(p.needsSourceWindow(4096,model.sourceContext),i);
  }
  return {missing:p.statistics.missingFrames,firstRequest,requests};
}
test("AM prefetch preserves the carrier analysis context across delayed PCM refill",()=>{
  const result=delayedCarrierRefill(createAmTimePitch);
  assert.equal(result.missing,0);
  assert.deepEqual(result.firstRequest,{frame:317996,block:7});
});
test("Dual prefetch preserves the long PV analysis context across delayed PCM refill",()=>{
  for(const [shortFrames,longFrames,startOffset,blocks,outputSampleRate,delay,requestBlock] of [
    [512,2048,4000,64,44100,4,7],
    [512,2048,4000,64,48000,8,7],
    [1024,8192,10000,160,44100,8,15],
    [1024,8192,10000,160,48000,4,23]
  ]){
    const result=delayedCarrierRefill(config=>createDualTimePitch({...config,
      shortFrames,longFrames}),{outputSampleRate,channelCount:1,startOffset,delay,blocks});
    assert.equal(result.missing,0,{shortFrames,longFrames,outputSampleRate,delay});
    assert.deepEqual(result.firstRequest,{frame:317996,block:requestBlock});
  }
});
test("Granular and WSOLA prefetch grain and alignment context at slow signed rates",()=>{
  for(const [name,create,pitch,startOffset,outputSampleRate,grainFrames] of [
    ["granular",createGranularTimePitch,12,3000,44100,0],
    ["granular",createGranularTimePitch,0,1900,44100,0],
    ["wsola",createWsolaTimePitch,0,1900,44100,0],
    ["wsola wide",createWsolaTimePitch,12,3000,48000,2048]
  ])for(const speed of [.1,-.1]){
    const result=delayedCarrierRefill(config=>create({...config,pitchSemitones:pitch,
      ...(grainFrames?{grainFrames,hopFrames:grainFrames/4}:{})}),{
      outputSampleRate,channelCount:1,startOffset,delay:8,blocks:128,speed,toneHz:440});
    assert.equal(result.missing,0,{name,pitch,speed,result});
    assert.equal(result.firstRequest?.frame,speed<0?317995:317996,
      "request first uncovered PCM, not a later source cursor");
    assert.equal(result.firstRequest?.block,7);
  }
});
test("large swept contexts limit speculative prefetch to the existing cache span",()=>{
  const p=createSourcePCMRenderer({sourceFrames:1000000,sourceSampleRate:192000,
    outputSampleRate:48000,speed:8,startFrame:400000});
  const context={centerAhead:0,before:56000,after:56000};
  // Four overlapping windows cover the bounded swept halo, but not
  // the old 131072-frame speculative advance plus both halos.
  for(let i=0;i<4;i++)p.installWindow(344000+i*50000,
    [new Float32Array(65536)]);
  // Request range beyond four windows only if the model itself requires it.
  assert.equal(p.needsSourceWindow(4096,context),null);
  const narrow=createSourcePCMRenderer({sourceFrames:1000000,sourceSampleRate:192000,
    outputSampleRate:48000,speed:8,startFrame:400000,maxWindows:2});
  narrow.installWindow(344000,[new Float32Array(65536)]);
  narrow.installWindow(409536,[new Float32Array(65536)]);
  assert.equal(narrow.needsSourceWindow(4096,context),null);
  assert.equal(narrow.needsSourceWindow(4096,{...context,centerAhead:2048}),475072,
    "the required forward analysis center must not be truncated");
  // A zero speculative distance must not discard the transport direction.
  const reverse=createSourcePCMRenderer({sourceFrames:1000000,sourceSampleRate:192000,
    outputSampleRate:48000,speed:-8,startFrame:400000,maxWindows:2});
  reverse.installWindow(344000,[new Float32Array(65536)]);
  assert.equal(reverse.needsSourceWindow(4096,context),456000);
  // Wrapped loops keep their endpoint coverage policy even if the swept
  // interval would exceed the moving-cache speculative budget.
  const loop=createSourcePCMRenderer({sourceFrames:1000000,sourceSampleRate:192000,
    outputSampleRate:48000,speed:8,startFrame:400000,maxWindows:2,
    loopEnabled:true,loopStartFrame:300000,loopEndFrame:500000});
  loop.installWindow(344000,[new Float32Array(65536)]);
  assert.equal(loop.needsSourceWindow(4096,{...context,wrapSource:true}),300000);
  // With one slot, reserving another would suppress all useful lookahead.
  const single=createSourcePCMRenderer({sourceFrames:1000000,sourceSampleRate:192000,
    outputSampleRate:48000,speed:8,startFrame:400000,maxWindows:1});
  single.installWindow(400000,[new Float32Array(65536)]);
  assert.equal(single.needsSourceWindow(4096,{centerAhead:0,before:0,after:1}),465536);
});
test("high-rate granular prefetch avoids cache churn without increasing measured misses",()=>{
  for(const speed of [8,-8])for(const [name,create,requestLimit,missingLimit] of [
    ["granular",createGranularTimePitch,speed>0?18:16,speed>0?690:691],
    ["wsola",createWsolaTimePitch,speed>0?19:17,speed>0?1202:1203]
  ]){
    const result=delayedCarrierRefill(config=>create({...config,
      grainFrames:2048,hopFrames:512}),{sourceSampleRate:192000,
      outputSampleRate:48000,channelCount:1,initialFrame:800000,sourceFrames:2000000,
      delay:4,blocks:192,speed,toneHz:440});
    // Regression bounds are specific to this controlled refill simulation,
    // not a claim that extreme-rate playback is gapless.
    assert.ok(result.requests<=requestLimit,{name,speed,result});
    assert.ok(result.missing<=missingLimit,{name,speed,result});
  }
});
test("AM prefetch includes the envelope context when it exceeds the carrier halo",()=>{
  const sourceSampleRate=192000,outputSampleRate=48000;
  const model=createAmTimePitch({sourceSampleRate,outputSampleRate});
  const carrier=createSpectralTimePitch({sourceSampleRate,outputSampleRate}).sourceContext;
  const radius=Math.round(sourceSampleRate*.012);
  assert.equal(model.sourceContext.centerAhead,carrier.centerAhead);
  assert.ok(model.sourceContext.before>=Math.max(radius,carrier.before));
  assert.ok(model.sourceContext.after>=Math.max(radius,carrier.after));
});

test("natural-rate direct PCM preserves stereo samples and gain without synthesis",()=>{
  const channels=Array.from({length:2},(_,ch)=>Float32Array.from({length:8192},(_,i)=>
    (ch===0?1:-1)*(.82+.12*Math.sin(i*.71+ch))));
  for(const speed of [1,-1,.5,-.5,2,-2,.75,-.75]){
    const opts={speed,startFrame:4096,loopEnabled:true};
    const p=mk(channels,opts),reference=mk(channels,opts);
    const pitch=12*Math.log2(Math.abs(speed));
    const synth={state:{pitchSemitones:pitch},render(){throw Error("unnecessary synthesis");}};
    const expected=block(reference,128,2).output;
    const actual=[new Float32Array(128),new Float32Array(128)];
    assert.equal(p.renderSpectral(actual,synth),0);
    assert.deepEqual(actual,expected);
    assert.equal(p.timeline.state.sourceFrame,reference.timeline.state.sourceFrame);
    assert.equal(p.directPCM,true);
  }
});
test("explicit rate link bypasses mismatched pitch and short loops, zero avoids DC",()=>{
  const channels=[[.3,.9,-.8,-.5],[.2,-.8,.7,-.4]];
  const opts={speed:-8,startFrame:2,loopStartFrame:1,loopEndFrame:3,loopEnabled:true};
  const p=mk(channels,{...opts,rateLinked:true}),reference=mk(channels,opts);
  let calls=0,resets=0;
  const synth={state:{pitchSemitones:7},reset(options){assert.deepEqual(options,{transition:false});resets++;},render(out){calls++;out.forEach(c=>c.fill(.25));return {missingFrames:0,firstMissingFrame:null};}};
  const actual=[new Float32Array(128),new Float32Array(128)];
  assert.equal(p.renderGranular(actual,synth),0);
  assert.deepEqual(actual,block(reference,128,2).output);
  assert.equal(calls,0);
  p.timeline.setSpeed(0);
  assert.equal(p.renderGranular(actual,synth),0);
  assert.ok(actual.every(c=>c.every(v=>v===0)));
  assert.equal(calls,0);
  p.setRateLinked(false);
  assert.equal(p.renderGranular(actual,synth),0);
  assert.equal(resets,1);assert.equal(calls,1);
  assert.equal(p.renderGranular(actual,synth),0);
  assert.ok(actual.every(c=>c.every(v=>v===.25)));
});
