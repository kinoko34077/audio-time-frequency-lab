import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRustTimePitch} from "./source-rust.mjs";
import {createSpectralTimePitch} from "./source-spectral.mjs";
import {createSourcePCMRenderer,chooseSourceWindowStart} from "./source-pcm-renderer.mjs";
import {fullBandPartialOptions} from "./lab-contract.mjs";

async function loadWasm(){
  const root=process.env.WARP_WEB_ROOT||"web-demo";
  const bytes=await readFile(root+"/dsp_core.wasm");
  return bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
}

function rustSettings(sampleRate){
  return {
    low:1,high:Math.min(20000,sampleRate*.49),curvature:1,invert:0,
    mode:"blend",outside:"pass",qualityIndex:1,hopDiv:8,
    engine:3,shiftHz:0,carrierHz:350,zeroMode:0,
    axisShift:0,axisReference:350,ringEnabled:false,rationalEnabled:true,
    axisPivot:350,axisSlope:1,zeroReflectGain:1,zeroReflectDecay:0,
    crusherBits:0,crusherHold:1,...fullBandPartialOptions(sampleRate)
  };
}

function peakFrequency(samples,rate,low,high){
  let peak=0,peakHz=0;
  for(let hz=low;hz<=high;hz++){
    let re=0,im=0;
    for(let i=0;i<samples.length;i++){
      const phase=2*Math.PI*hz*i/rate;
      re+=samples[i]*Math.cos(phase);im-=samples[i]*Math.sin(phase);
    }
    const magnitude=Math.hypot(re,im);
    if(magnitude>peak){peak=magnitude;peakHz=hz;}
  }
  return {frequency:peakHz,magnitude:peak};
}

test("Rust engine 3 uses the shared PCM cursor and sounds distinct from PV",async()=>{
  const wasmBytes=await loadWasm();
  const sourceRate=44100,outputRate=48000,sourceFrames=sourceRate;
  const source=Float32Array.from({length:sourceFrames},(_,i)=>
    .4*Math.sin(2*Math.PI*440*i/sourceRate));
  const renderer=createSourcePCMRenderer({
    sourceFrames,sourceSampleRate:sourceRate,outputSampleRate:outputRate,
    channelCount:1,speed:0,startFrame:sourceRate/2
  });
  renderer.installWindow(0,[source]);
  const rust=createRustTimePitch({
    wasmBytes,rustSettings:rustSettings(outputRate),
    sourceSampleRate:sourceRate,outputSampleRate:outputRate,
    channelCount:1,pitchSemitones:12
  });
  const block=new Float32Array(128),rustPcm=[];
  const cursor=renderer.timeline.state.sourceFrame;
  try{
    for(let i=0;i<48;i++){
      const missing=renderer.renderRust([block],rust);
      assert.equal(missing,0);
      rustPcm.push(...block);
    }
    assert.equal(renderer.timeline.state.sourceFrame,cursor,
      "the DSP must not advance the shared source cursor");
    assert.equal(rust.state.outputFrames,48*128);
    assert.equal(rust.state.pitchRatio,2);
    const steady=rustPcm.slice(2048);
    const measured=peakFrequency(steady,outputRate,840,920);
    assert.ok(Math.abs(measured.frequency-880)<=3,
      "Rust source-time pitch expected 880Hz, measured "+measured.frequency+"Hz");
    assert.ok(measured.magnitude>100);

    const pvRenderer=createSourcePCMRenderer({
      sourceFrames,sourceSampleRate:sourceRate,outputSampleRate:outputRate,
      channelCount:1,speed:0,startFrame:sourceRate/2
    });
    pvRenderer.installWindow(0,[source]);
    const pv=createSpectralTimePitch({
      sourceSampleRate:sourceRate,outputSampleRate:outputRate,
      channelCount:1,fftFrames:2048,hopFrames:256,pitchSemitones:0,
      phaseLock:true
    });
    const pvBlock=new Float32Array(128),pvPcm=[];
    for(let i=0;i<48;i++){
      assert.equal(pvRenderer.renderSpectral([pvBlock],pv),0);
      pvPcm.push(...pvBlock);
    }
    const pvFrequency=peakFrequency(pvPcm.slice(2048),outputRate,400,480);
    assert.ok(Math.abs(pvFrequency.frequency-440)<=3,pvFrequency);
    let difference=0;
    for(let i=2048;i<rustPcm.length;i++)
      difference+=Math.abs(rustPcm[i]-pvPcm[i]);
    difference/=(rustPcm.length-2048);
    assert.ok(difference>.1,
      "Rust engine 3 output must retain a distinct DSP identity from PV");

    rust.setPitch(0);
    assert.equal(rust.state.pitchSemitones,0);
    assert.equal(rust.state.pitchRevision,1);
    renderer.timeline.setSpeed(8);
    rust.beginTransition();
    for(let i=0;i<4;i++)renderer.renderRust([block],rust);
    assert.ok(renderer.timeline.state.sourceFrame>cursor,
      "forward transport follows the same shared source cursor");
    renderer.timeline.seek(sourceRate/2+3000);
    renderer.timeline.setSpeed(-8);
    rust.shiftSource(-3000);
    for(let i=0;i<4;i++)renderer.renderRust([block],rust);
    assert.ok(renderer.timeline.state.sourceFrame<sourceRate/2+3000,
      "reverse transport follows the same shared source cursor");

    const a=12000,b=12400;
    const endpoint=(frame)=>{
      const start=frame-2048;
      return {start,channels:[source.slice(start,start+4096)]};
    };
    renderer.beginOutputTransition();
    renderer.applyLoopConfiguration(a,b,true,[endpoint(a),endpoint(b-1)]);
    rust.reset();
    for(let i=0;i<4;i++)assert.equal(renderer.renderRust([block],rust),0);
    const loopFrame=renderer.timeline.state.sourceFrame;
    assert.ok(loopFrame>=a&&loopFrame<b,
      "Rust A/B transport escaped ["+a+", "+b+"): "+loopFrame);
  }finally{
    rust.dispose();
  }
});

test("Rust source-time startup and resets do not amplify the first overlap-add hop",async()=>{
  const wasmBytes=await loadWasm();
  const sampleRate=48000,sourceFrames=sampleRate;
  const source=Float32Array.from({length:sourceFrames},(_,i)=>
    .2*Math.sin(2*Math.PI*440*i/sampleRate));
  const renderer=createSourcePCMRenderer({
    sourceFrames,sourceSampleRate:sampleRate,outputSampleRate:sampleRate,
    channelCount:1,speed:1,startFrame:sampleRate/2
  });
  renderer.installWindow(0,[source]);
  const rust=createRustTimePitch({
    wasmBytes,rustSettings:rustSettings(sampleRate),
    sourceSampleRate:sampleRate,outputSampleRate:sampleRate,
    channelCount:1,pitchSemitones:12
  });
  const block=new Float32Array(256),peaks=[];
  const renderHop=()=>{
    assert.equal(renderer.renderRust([block],rust),0);
    return Math.max(...block.map(sample=>Math.abs(sample)));
  };
  try{
    for(let hop=0;hop<32;hop++)peaks.push(renderHop());
    const steadyPeak=Math.max(...peaks.slice(16));
    assert.ok(peaks[0]<=steadyPeak*2,
      "the first Rust hop must stay within 2x steady-state peak; measured "+
      JSON.stringify({firstHopPeak:peaks[0],steadyPeak}));

    renderer.timeline.seek(sampleRate*.7);
    rust.reset();
    const seekPeak=renderHop();
    assert.ok(seekPeak<=steadyPeak*2,
      "a seek reset must reprime Rust overlap history: "+
      JSON.stringify({seekPeak,steadyPeak}));

    renderer.timeline.setLoopBounds(sampleRate*.25,sampleRate*.35);
    renderer.timeline.setLoopEnabled(true);
    renderer.timeline.seek(sampleRate*.3);
    rust.reset();
    const loopPeak=renderHop();
    assert.ok(loopPeak<=steadyPeak*2,
      "an A/B reset must reprime Rust overlap history: "+
      JSON.stringify({loopPeak,steadyPeak}));

    renderer.timeline.setLoopEnabled(false);
    renderer.timeline.seek(0);
    rust.reset();
    const clipStartPeak=renderHop();
    assert.ok(clipStartPeak<=steadyPeak*2,
      "source-boundary zero padding must not amplify Rust startup: "+
      JSON.stringify({clipStartPeak,steadyPeak}));
    assert.ok(clipStartPeak>steadyPeak*.8,
      "priming at the clip start must retain its first audible samples: "+
      JSON.stringify({clipStartPeak,steadyPeak}));
    console.log("RUST_STARTUP_OVERLAP_MEASUREMENT "+JSON.stringify({
      firstHopPeak:peaks[0],steadyPeak,seekResetFirstHopPeak:seekPeak,
      loopResetFirstHopPeak:loopPeak,clipStartFirstHopPeak:clipStartPeak
    }));
  }finally{rust.dispose();}
});

test("Rust source-time overlap startup stays bounded when frozen or reversed",async()=>{
  const wasmBytes=await loadWasm();
  const sampleRate=48000,sourceFrames=sampleRate;
  const source=Float32Array.from({length:sourceFrames},(_,i)=>
    .2*Math.sin(2*Math.PI*440*i/sampleRate));
  const measurements=[];
  for(const speed of [0,-1]){
    const renderer=createSourcePCMRenderer({
      sourceFrames,sourceSampleRate:sampleRate,outputSampleRate:sampleRate,
      channelCount:1,speed,startFrame:sampleRate/2
    });
    renderer.installWindow(0,[source]);
    const rust=createRustTimePitch({
      wasmBytes,rustSettings:rustSettings(sampleRate),
      sourceSampleRate:sampleRate,outputSampleRate:sampleRate,
      channelCount:1,pitchSemitones:12
    });
    const block=new Float32Array(256),peaks=[];
    try{
      for(let hop=0;hop<24;hop++){
        assert.equal(renderer.renderRust([block],rust),0);
        peaks.push(Math.max(...block.map(sample=>Math.abs(sample))));
      }
      const steadyPeak=Math.max(...peaks.slice(12));
      assert.ok(steadyPeak>1e-3,
        `${speed}x Rust source-time startup must emit real PCM`);
      assert.ok(peaks[0]<=steadyPeak*2,
        `${speed}x Rust startup first-hop spike: `+
        JSON.stringify({firstHopPeak:peaks[0],steadyPeak}));
      measurements.push({speed,firstHopPeak:peaks[0],steadyPeak});
    }finally{rust.dispose();}
  }
  console.log("RUST_STARTUP_SIGNED_PCM "+JSON.stringify(measurements));
});

test("Rust source windows retain in-range PCM at both unlooped endpoints",async()=>{
  const wasmBytes=await loadWasm();
  const sourceRate=48000,sourceFrames=12000;
  const source=Float32Array.from({length:sourceFrames},(_,i)=>
    .4*Math.sin(2*Math.PI*440*i/sourceRate));
  const silentEndpoints=[];
  for(const {label,speed,startFrame} of [
    {label:"forward near EOF",speed:1,startFrame:sourceFrames-1000},
    {label:"reverse near start",speed:-1,startFrame:1000}
  ]){
    const renderer=createSourcePCMRenderer({
      sourceFrames,sourceSampleRate:sourceRate,outputSampleRate:sourceRate,
      channelCount:1,speed,startFrame
    });
    renderer.installWindow(0,[source]);
    const rust=createRustTimePitch({
      wasmBytes,rustSettings:rustSettings(sourceRate),
      sourceSampleRate:sourceRate,outputSampleRate:sourceRate,channelCount:1,
      pitchSemitones:5
    });
    const block=new Float32Array(128);
    let energy=0,frames=0;
    try{
      for(let i=0;i<4;i++){
        assert.equal(renderer.renderRust([block],rust),0);
        for(const sample of block){energy+=sample*sample;frames++;}
      }
      const rms=Math.sqrt(energy/frames);
      if(!(rms>.01))silentEndpoints.push(label+" RMS="+rms);
      assert.equal(renderer.timeline.state.ended,false,
        label+" reached the transport endpoint before the rendered PCM did");
    }finally{rust.dispose();}
  }
  assert.deepEqual(silentEndpoints,[],
    "Rust must keep rendering the valid part of unlooped endpoint analysis windows");
});

test("Rust analysis and probe windows follow the shared cursor at signed speeds",async()=>{
  const wasmBytes=await loadWasm();
  const sampleRate=48000,sourceFrames=60000,startFrame=30000;
  const source=Float32Array.from({length:sourceFrames},(_,i)=>{
    const hz=i<20000?233:i<40000?587:997;
    return .25*Math.sin(2*Math.PI*hz*i/sampleRate)+(i%997===0?.2:0);
  });
  const windowFrames=2048,hopFrames=256;
  for(const speed of [1,8,-1,-8,0]){
    const renderer=createSourcePCMRenderer({
      sourceFrames,sourceSampleRate:sampleRate,outputSampleRate:sampleRate,
      channelCount:1,speed,startFrame
    });
    const rust=createRustTimePitch({
      wasmBytes,rustSettings:rustSettings(sampleRate),
      sourceSampleRate:sampleRate,outputSampleRate:sampleRate,channelCount:1,
      pitchSemitones:5
    });
    const direction=speed<0?-1:1;
    const block=new Float32Array(256),reads=[];
    const read=(channel,index)=>{
      assert.equal(channel,0);
      reads.push(index);
      return source[index];
    };
    const sourceWindow=(start,step,count)=>
      Array.from({length:count},(_,i)=>start+step*i);
    try{
      for(let hop=0;hop<2;hop++){
        const cursor=renderer.timeline.state.sourceFrame;
        const firstSample=speed===0?cursor-windowFrames/2:cursor;
        const expected=sourceWindow(firstSample,direction,windowFrames);
        reads.length=0;
        const state=renderer.timeline.state;
        rust.render([block],state,read,sourceFrames,renderer.timeline.sourceFrameAt);
        // Rust now consumes source-clock history to prime OLA before exposing
        // audio. The final pair of windows belongs to this emitted hop.
        const inputReads=reads.filter((_,index)=>index%2===0).slice(-windowFrames);
        const probeReads=reads.filter((_,index)=>index%2===1).slice(-windowFrames);
        assert.deepEqual(inputReads,expected,
          `${speed}x hop ${hop} analysis window must begin at the shared cursor`);
        const probeStart=firstSample+direction*windowFrames/4;
        assert.deepEqual(probeReads,sourceWindow(probeStart,direction,windowFrames),
          `${speed}x hop ${hop} probe must follow the same signed source direction`);
        renderer.timeline.advance(hopFrames);
      }
    }finally{rust.dispose();}
  }
});

test("Rust analysis windows read across short A/B loops as one periodic source",async()=>{
  const wasmBytes=await loadWasm();
  const sourceRate=44100,outputRate=48000,sourceFrames=sourceRate;
  const a=12000,b=13536,length=b-a;
  const loop=Float32Array.from({length},(_,i)=>
    .3*Math.sin(2*Math.PI*317*i/sourceRate)+
    .12*Math.sin(2*Math.PI*911*i/sourceRate));
  const bounded=new Float32Array(sourceFrames);
  bounded.set(loop,a);
  const periodic=Float32Array.from({length:sourceFrames},(_,i)=>{
    const offset=((i-a)%length+length)%length;
    return loop[offset];
  });
  const render=source=>{
    const renderer=createSourcePCMRenderer({
      sourceFrames,sourceSampleRate:sourceRate,outputSampleRate:outputRate,
      channelCount:1,speed:0,startFrame:a+length/2,
      loopStartFrame:a,loopEndFrame:b,loopEnabled:true
    });
    renderer.installWindow(0,[source]);
    const rust=createRustTimePitch({
      wasmBytes,rustSettings:rustSettings(outputRate),
      sourceSampleRate:sourceRate,outputSampleRate:outputRate,channelCount:1
    });
    const block=new Float32Array(128),pcm=[];
    try{
      for(let i=0;i<32;i++){
        assert.equal(renderer.renderRust([block],rust),0);
        pcm.push(...block);
      }
      assert.equal(renderer.timeline.state.sourceFrame,a+length/2);
      return pcm;
    }finally{rust.dispose();}
  };
  const looped=render(bounded),tiled=render(periodic);
  let maximumDifference=0;
  for(let i=0;i<looped.length;i++)
    maximumDifference=Math.max(maximumDifference,Math.abs(looped[i]-tiled[i]));
  assert.equal(maximumDifference,0,
    "analysis and probe windows must wrap at A/B instead of reading outside the loop");
});

test("Rust analysis/probe prefetch covers cache edges before audible output",async()=>{
  const wasmBytes=await loadWasm(),rate=48000,frames=196608,boundary=65536;
  const pcm=Float32Array.from({length:frames},(_,i)=>.2*Math.sin(2*Math.PI*440*i/rate));
  const speed=.125;
  function run(aware){
    const rust=createRustTimePitch({wasmBytes,rustSettings:rustSettings(rate),
      sourceSampleRate:rate,outputSampleRate:rate,channelCount:1,pitchSemitones:0});
    const context=rust.sourceContext;
    // Start far enough before the actual analysis edge for the delayed
    // decode to arrive, but where a cursor-only request cannot see it.
    const p=createSourcePCMRenderer({sourceFrames:frames,sourceSampleRate:rate,
      outputSampleRate:rate,channelCount:1,startFrame:boundary-context.after-256,speed});
    p.installWindow(0,[pcm.slice(0,boundary)]);
    let pending=null,firstRequest=null;
    const out=[new Float32Array(128)];
    try{
      for(let i=0;i<80;i++){
        if(pending&&pending.due===i){
          const start=chooseSourceWindowStart(pending.frame,frames,boundary,speed);
          p.installWindow(start,[pcm.slice(start,start+boundary)]);
          pending=null;
        }
        if(i%8===0&&!pending){
          const frame=p.needsSourceWindow(4096,aware?context:null);
          if(frame!==null){firstRequest??=i;pending={frame,due:i+7};}
        }
        p.renderRust(out,rust);
      }
      return {missing:p.statistics.missingFrames,firstRequest};
    }finally{rust.dispose();}
  }
  const old=run(false),fixed=run(true);
  console.log("RUST_ANALYSIS_PREFETCH "+JSON.stringify({old,fixed}));
  assert.ok(old.missing>0,JSON.stringify(old));
  assert.equal(fixed.missing,0,JSON.stringify(fixed));
  assert.ok(fixed.firstRequest!==null&&(old.firstRequest===null||fixed.firstRequest<old.firstRequest));
});

test("Rust wrapped analysis halo requests missing loop endpoint, not outside PCM",async()=>{
  const rate=48000,wasmBytes=await loadWasm(),frames=196608,A=20000,B=100000;
  const rust=createRustTimePitch({wasmBytes,rustSettings:rustSettings(rate),
    sourceSampleRate:rate,outputSampleRate:rate,channelCount:1});
  try{
    const p=createSourcePCMRenderer({sourceFrames:frames,sourceSampleRate:rate,
      outputSampleRate:rate,channelCount:1,speed:0,startFrame:B-16,
      loopStartFrame:A,loopEndFrame:B,loopEnabled:true});
    p.installWindow(B-8192,[new Float32Array(8192)]);
    assert.equal(p.needsSourceWindow(0),null);
    assert.equal(p.needsSourceWindow(0,rust.sourceContext),A);
    p.installWindow(A,[new Float32Array(8192)]);
    assert.equal(p.needsSourceWindow(0,rust.sourceContext),null);
  }finally{rust.dispose();}
});
