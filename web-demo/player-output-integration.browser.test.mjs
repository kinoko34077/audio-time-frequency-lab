import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {readFile,writeFile,mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import {cleanupTestProcesses} from "./test-process-cleanup.mjs";
import {installTestAudioSilenceGuard} from "./test-audio-silence-guard.mjs";

const WAV=path.resolve("web-demo/test-fixtures/meta-piano-a0-cc0-3s-48khz.wav");
const pythonCommand=process.env.PYTHON||"python3";
const webRoot=path.resolve(process.env.WARP_WEB_ROOT||"_site");
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// End-to-end R2/R3 observation: use the published player, not a laboratory
// function call. A unity AnalyserNode is inserted immediately BEFORE the
// AudioContext destination, so these are actual rendered output samples
// rather than a command-accepted or render-applied UI receipt.
// This does not measure a phone DAC or certify perceptual fidelity.
test("recorded piano main player: gesture/parameter receipts AND actual output PCM",async()=>{
  const port=18791;
  const server=spawn(pythonCommand,["-m","http.server",String(port),"--bind","127.0.0.1"],{
    cwd:webRoot,stdio:"ignore"
  });
  let browser;
  try{
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required", "--mute-audio"]
    });
    const page=await browser.newPage(),errors=[];
    page.on("pageerror",error=>errors.push(error.message));
    await page.evaluateOnNewDocument(guardSource=>{
      const audit={mutedOutputRoutes:0,audioOutputMuteGain:null,
        audioOutputMuteGains:[]};
      window.__audioSilenceAudit=audit;
      (0,eval)(`(${guardSource})`)(window,audit);
      const nativeConnect=AudioNode.prototype.connect;
      window.__audioOutputPaths=[];
      AudioNode.prototype.connect=function(destination,...rest){
        const direct=destination===this.context.destination;
        const media=(typeof MediaStreamAudioDestinationNode!=="undefined"&&
          destination instanceof MediaStreamAudioDestinationNode);
        if(direct||media){
          // Audio Lab routes EITHER to AudioContext.destination OR via an
          // HTMLMediaElement backed by MediaStreamAudioDestinationNode.
          // Observing only the first route incorrectly reports silence after
          // the production media route becomes active.
          const analyser=this.context.createAnalyser();
          analyser.fftSize=2048;
          nativeConnect.call(this,analyser,...rest);
          nativeConnect.call(analyser,destination);
          window.__audioOutputPaths.push({kind:media?"media":"direct",analyser});
          return destination;
        }
        return nativeConnect.call(this,destination,...rest);
      };
    },installTestAudioSilenceGuard.toString());
    await page.goto("http://127.0.0.1:"+port+"/?legacyUi=1",{
      waitUntil:"domcontentloaded",timeout:20000
    });
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",{timeout:20000});
    await (await page.$("#audio-file")).uploadFile(WAV);
    await page.waitForFunction(()=>document.querySelector("#file-meta")?.textContent
      .includes("meta-piano-a0-cc0-3s-48khz.wav"),{timeout:20000});
    await page.waitForSelector("#play-main:not([disabled])",{timeout:15000});
    assert.equal(await page.$eval("#lab-model",el=>el.value),"pv",
      "public Audio Time must select the actual Phase Vocoder renderer by default");
    await page.click("#granular-speed-label",{button:"right"});
    const speedRails=await page.evaluate(()=>({
      railValue:document.querySelector('#fw-unit-snap-menu [aria-checked="true"]').textContent,
      railOptions:[...document.querySelectorAll('#fw-unit-snap-menu [role="menuitemradio"]')].map(option=>option.textContent),
      min:document.querySelector("#granular-speed").min,
      max:document.querySelector("#granular-speed").max,
      preciseMin:document.querySelector("#granular-speed-value").min,
      preciseMax:document.querySelector("#granular-speed-value").max
    }));
    assert.deepEqual(speedRails,{
      railValue:"±2倍",railOptions:["±1倍","±2倍","±4倍","±8倍"],min:"-2",max:"2",
      preciseMin:"-8",preciseMax:"8"
    },"the rail starts at ±2×, retains a selectable ±8×, and precise input keeps ±8×");
    await page.keyboard.press("Escape");
    // The existing parameter menus own both reset entries. Verify each
    // independently without introducing another canonical parameter state.
    const setTune=(id,value)=>page.$eval(id,(el,v)=>{
      el.value=String(v);el.dispatchEvent(new Event("change",{bubbles:true}));
    },value);
    await setTune("#granular-speed-value",-1.25);
    await setTune("#granular-pitch-value",3.5);
    await page.click("#granular-speed-label",{button:"right"});
    await page.click('#fw-unit-snap-menu [role="menuitem"]');
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"1");
    assert.equal(await page.$eval("#granular-pitch-value",el=>el.dataset.canonicalValue),"3.5");
    await setTune("#granular-speed-value",-1.25);
    await page.focus("#granular-pitch-label");
    await page.keyboard.down("Shift");await page.keyboard.press("F10");await page.keyboard.up("Shift");
    await page.click('#fw-unit-snap-menu [role="menuitem"]');
    assert.equal(await page.$eval("#granular-pitch-value",el=>el.dataset.canonicalValue),"0");
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"-1.25");
    // The real-time test installs a silent sink on every destination.
    // A separate page runs ONLY an OfflineAudioContext, which never
    // reaches an audio device and is not subject to the real-time guard.
    const offlinePage=await browser.newPage();
    let exactLevel;
    try{
      await offlinePage.goto("http://127.0.0.1:"+port+"/audio-output-level.mjs");
      exactLevel=await offlinePage.evaluate(async()=>{
      const {createAudioOutputLevel}=await import("./audio-output-level.mjs");
      const render=async(volume,muted)=>{
        const ctx=new OfflineAudioContext(1,128,48000),source=ctx.createConstantSource();
        source.offset.value=.5;
        const level=createAudioOutputLevel(ctx,{volume,muted});
        source.connect(level.node);level.node.connect(ctx.destination);source.start();
        return (await ctx.startRendering()).getChannelData(0)[64];
      };
      return [await render(100,false),await render(40,false),await render(40,true)];
      });
    }finally{await offlinePage.close();}
    assert.ok(Math.abs(exactLevel[0]-.5)<1e-6&&Math.abs(exactLevel[1]-.2)<1e-6&&exactLevel[2]===0,
      "real WebAudio gain ratio and mute: "+JSON.stringify(exactLevel));
    const decodedRate=Number((await page.$eval("#file-meta",el=>el.textContent))
      .match(/(\d+)Hz/)?.[1]);
    assert.ok(decodedRate>=8000&&decodedRate<=192000);
    // The recorded piano begins around 1.5 s; the first 0.18 s is almost
    // silent. Use an objectively non-silent recorded section instead of
    // treating legitimate source silence as an audio-rendering defect.
    const loopA=Math.round(decodedRate*1.65);
    const loopB=Math.round(decodedRate*2.15);
    await page.evaluate(({loopA,loopB})=>{
      const set=(id,value)=>{
        const e=document.getElementById(id);
        e.value=String(value);
        e.dispatchEvent(new Event("change",{bubbles:true}));
      };
      set("player-loop-b",loopB);
      set("player-loop-a",loopA);
      set("granular-speed-value",1);
      set("granular-pitch-value",0);
    },{loopA,loopB});
    await page.click("#play-main");
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderRunning==="true",{timeout:20000});
    await page.waitForFunction(()=>window.__audioOutputPaths?.length>=2,{timeout:20000});
    const outputSilence=await page.evaluate(()=>({
      kinds:[...new Set(window.__audioOutputPaths.map(({kind})=>kind))],
      routeCount:window.__audioSilenceAudit.mutedOutputRoutes,
      gains:window.__audioSilenceAudit.audioOutputMuteGains
    }));
    assert.ok(outputSilence.kinds.includes("direct")&&
      outputSilence.kinds.includes("media"),outputSilence);
    assert.equal(outputSilence.gains.length,outputSilence.routeCount,outputSilence);
    assert.ok(outputSilence.gains.length>=2&&
      outputSilence.gains.every(value=>value===0),outputSilence);
    const route=await page.$eval("#rt-telemetry",el=>el.dataset.pcmTransport);
    assert.equal(route,"pv-phase-locked",
      "recorded music must use the real selected Phase Vocoder Worklet by default");
    const nodeStarts=await page.$eval("#rt-telemetry",
      el=>Number(el.dataset.pcmNodeStarts));
    assert.equal(nodeStarts,1);

    const readings=[];
    let previousAppliedRevision=-1;
    async function observe(tag,expectedSpeed,expectedPitch){
      await page.waitForFunction(({speed,pitch,previousAppliedRevision})=>{
        const node=document.querySelector("#granular-optin-status");
        return node?.dataset.renderRunning==="true"&&
          Number(document.querySelector("#granular-speed-value")?.dataset.canonicalValue)===speed&&
          Number(node?.dataset.renderPitch)===pitch&&
          Number(node?.dataset.renderRevision)>previousAppliedRevision;
      },{timeout:20000},{speed:expectedSpeed,pitch:expectedPitch,
        previousAppliedRevision});
      previousAppliedRevision=Number(await page.$eval("#granular-optin-status",
        el=>el.dataset.renderRevision));
      const samples=[];
      for(let n=0;n<10;n++){
        await sleep(45);
        const value=await page.evaluate(()=>{
          const paths=window.__audioOutputPaths||[];
          if(!paths.length)return null;
          const readings=paths.map(({kind,analyser})=>{
            const data=new Float32Array(analyser.fftSize);
            analyser.getFloatTimeDomainData(data);
            let power=0,peak=0,zeros=0;
            for(const v of data){power+=v*v;peak=Math.max(peak,Math.abs(v));if(v===0)zeros++;}
            return {kind,rms:Math.sqrt(power/data.length),peak,zeros};
          });
          return {rms:Math.max(...readings.map(x=>x.rms)),
            peak:Math.max(...readings.map(x=>x.peak)),
            paths:readings,
            htmlMediaRunning:!document.querySelector("#background-output")?.paused};
        });
        assert.ok(value,"the real Web Audio output node must be observable");
        samples.push(value);
      }
      const active=samples.filter(x=>x.rms>1e-4);
      const result={tag,expectedSpeed,expectedPitch,active:active.length,
        maxRms:Math.max(...samples.map(x=>x.rms)),
        maxPeak:Math.max(...samples.map(x=>x.peak)),
        outputPaths:samples.at(-1).paths.map(x=>x.kind),
        mediaStarted:samples.some(x=>x.htmlMediaRunning),
        lastFrame:Number(await page.$eval("#granular-optin-status",
          el=>el.dataset.renderFrame)),
        nodeStarts:await page.$eval("#rt-telemetry",
          el=>Number(el.dataset.pcmNodeStarts))};
      console.log("R2_R3_ACTUAL_OUTPUT "+JSON.stringify(result));
      assert.ok(result.active>=5,
        "known audible CC0 piano segment must produce sound for this velocity/pitch");
      assert.equal(result.nodeStarts,nodeStarts,
        "ordinary changes may not reinstantiate the audio Worklet");
      readings.push(result);
      return result;
    }
    await observe("forward",1,0);
    await page.evaluate(()=>{
      const e=document.querySelector("#granular-speed-value");
      e.value="0";e.dispatchEvent(new Event("change",{bubbles:true}));
      const p=document.querySelector("#granular-pitch-value");
      p.value="7.1234";p.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await observe("zero-sustain",0,7.1234);
    const measureLevel=async()=>{
      const readings=[];
      for(let i=0;i<6;i++){
        await sleep(40);
        readings.push(await page.evaluate(()=>Math.max(0,...window.__audioOutputPaths.map(({analyser})=>{
          const data=new Float32Array(analyser.fftSize);analyser.getFloatTimeDomainData(data);
          return Math.sqrt(data.reduce((sum,x)=>sum+x*x,0)/data.length);
        }))));
      }
      return Math.max(...readings);
    };
    const setLevel=value=>page.$eval("#player-volume",(el,value)=>{
      el.value=String(value);el.dispatchEvent(new Event("input",{bubbles:true}));
    },value);
    await setLevel(40);await sleep(150);
    const quiet=await measureLevel();
    assert.ok(quiet>1e-4,"40% must still produce actual PCM");
    await page.hover("#player-volume-toggle");await page.click("#player-mute");await sleep(230);
    const silent=await measureLevel();
    assert.ok(silent<1e-6,"both direct/media actual output paths muted: "+silent);
    assert.equal(await page.$eval("#player-volume",el=>el.value),"40");
    assert.equal(await page.$eval("#player-mute",el=>el.getAttribute("aria-pressed")),"true");
    const persisted=await page.evaluate(()=>JSON.parse(localStorage.getItem("audio-lab-output-level")));
    assert.deepEqual(persisted,{volume:40,muted:true});
    // The open floating panel physically covers part of the tabs. Dismiss
    // it through its actual keyboard interaction before clicking a tab;
    // otherwise a click on the model tab can hit the panel/range instead.
    await page.keyboard.press("Escape");
    await page.waitForFunction(()=>document.querySelector("#player-volume-panel").hidden);
    await page.click("#main-tab-model");
    assert.equal(await page.$eval("body",el=>el.dataset.mainTab),"model");
    assert.equal(await page.$eval("#player-mute",el=>el.getAttribute("aria-pressed")),"true");
    assert.equal(await page.$eval("#player-volume",el=>el.value),"40");
    await page.click("#main-tab-player");
    assert.equal(await page.$eval("body",el=>el.dataset.mainTab),"player");
    await page.hover("#player-volume-toggle");
    await page.waitForSelector("#player-volume-panel:not([hidden])");
    await page.click("#player-mute");await sleep(150);
    const restored=await measureLevel();
    assert.ok(restored>1e-4,"restore must resume actual sound, not just change a label");
    assert.equal(await page.$eval("#player-volume",el=>el.value),"40");
    assert.equal(await page.$eval("#rt-telemetry",el=>Number(el.dataset.pcmNodeStarts)),nodeStarts);
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"0");
    assert.equal(await page.$eval("#granular-pitch-value",el=>el.dataset.canonicalValue),"7.1234");
    await setLevel(100);
    console.log("W12_OUTPUT_LEVEL "+JSON.stringify({exactLevel,quiet,silent,restored,nodeStarts,persisted}));
    await page.evaluate(()=>{
      const e=document.querySelector("#granular-speed-value");
      e.value="-1";e.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await observe("reverse", -1,7.1234);
    const beforeFrame=await page.$eval("#wave-detail",
      el=>Number(el.getAttribute("aria-valuenow")));
    await page.$eval("#wave-detail",el=>el.scrollIntoView({block:"center"}));
    const box=await page.$eval("#wave-detail",el=>{
      const r=el.getBoundingClientRect();
      return {x:r.x,y:r.y,width:r.width,height:r.height};
    });
    // #63 regression: proof must reach the actual output and the atomic
    // Worklet port, not just a signed-speed command or an aria label.
    await page.evaluate(()=>{
      window.__scratchProtocol=[];
      const native=MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage=function(m,...args){
        if(m?.type==="scrub"||m?.type==="seek-window"||
           (m?.type==="command"&&m.op==="speed"))
          window.__scratchProtocol.push({type:m.type==="command"?"speed":m.type,
            frame:m.frame,speed:m.speed,
            bytes:m.channels?.reduce((n,c)=>n+c.byteLength,0)||0});
        return native.call(this,m,...args);
      };
    });
    // A/B handles have their own pointer capture within 24px. Select a
    // real pan position far from both handles, not one that drags an endpoint.
    const panStart=await page.evaluate(()=>{
      const canvas=document.querySelector("#wave-detail");
      const r=canvas.getBoundingClientRect();
      const bounds=["#wave-a-marker","#wave-b-marker"].map(selector=>{
        const el=document.querySelector(selector);
        return el?.hidden?null:el.getBoundingClientRect().left-r.left;
      }).filter(x=>x!==null);
      return [.20,.35,.50,.65,.80].map(fraction=>({
        fraction,distance:Math.min(...bounds.map(x=>Math.abs(fraction*r.width-x)),r.width)
      })).sort((a,b)=>b.distance-a.distance)[0].fraction;
    });
    await page.mouse.move(box.x+box.width*panStart,box.y+box.height*.73);
    await page.mouse.down();
    await page.mouse.move(box.x+box.width*(panStart-.12),
      box.y+box.height*.73,{steps:10});
    await page.mouse.up();
    await page.waitForFunction(()=>window.__scratchProtocol
      ?.some(x=>x.type==="scrub"&&x.speed>0),{timeout:10000});
    const actualScratch=await page.evaluate(()=>{
      const log=window.__scratchProtocol;
      const analyserPaths=window.__audioOutputPaths||[];
      const rms=analyserPaths.map(({analyser})=>{
        const pcm=new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(pcm);
        return Math.sqrt(pcm.reduce((n,v)=>n+v*v,0)/pcm.length);
      });
      return {log,rms,renderFrame:document.querySelector(
        "#granular-optin-status")?.dataset.renderFrame};
    });
    assert.ok(actualScratch.log.some(x=>x.type==="scrub"&&x.speed>0));
    // Non-pressed hover can prime the same PCM cache BEFORE pointerdown.
    // A pressed drag should reuse that cache, not demand a redundant copy.
    assert.ok(actualScratch.log.some(x=>x.type==="scrub"),
      "drag must still reach the real atomic scratch handler");
    assert.ok(actualScratch.log.some(x=>x.type==="scrub"&&x.bytes===0),
      "consecutive pointer positions must reuse PCM cache");
    assert.equal(actualScratch.log.filter(x=>x.type==="seek-window").length,0,
      "waveform drag must not separately reset granular synthesis per move");
    assert.ok(Math.max(...actualScratch.rms)>.0001,
      "rendered output must remain audible during/after the scratch");
    console.log("ATOMIC_REAL_OUTPUT_SCRATCH "+JSON.stringify(actualScratch));
    const afterFrame=await page.$eval("#wave-detail",
      el=>Number(el.getAttribute("aria-valuenow")));
    assert.notEqual(afterFrame,beforeFrame,
      "actual waveform scrub must move the canonical source-time viewport");
    assert.equal(await page.$eval("#rt-telemetry",
      el=>Number(el.dataset.pcmNodeStarts)),nodeStarts);
    // The full-song overview must also issue atomic sample+speed scrub:
    // old #wave pointermove still used seek-window and reset the grain state.
    await page.$eval("#wave",e=>e.scrollIntoView({block:"center"}));
    const overviewBox=await page.$eval("#wave",e=>{
      const r=e.getBoundingClientRect();
      return {x:r.x,y:r.y,width:r.width,height:r.height};
    });
    const startOfOverview=await page.evaluate(()=>window.__scratchProtocol.length);
    await page.mouse.move(overviewBox.x+overviewBox.width*.52,
      overviewBox.y+overviewBox.height*.45);
    await page.mouse.down();
    await page.mouse.move(overviewBox.x+overviewBox.width*.58,
      overviewBox.y+overviewBox.height*.45,{steps:8});
    await page.mouse.up();
    await page.waitForFunction(i=>window.__scratchProtocol?.slice(i)
      .some(m=>m.type==="scrub"),{timeout:10000},startOfOverview);
    const overviewCommands=await page.evaluate(i=>
      window.__scratchProtocol.slice(i),startOfOverview);
    // The overview can legitimately reuse the detail editor's prior PCM
    // cache. Requiring a redundant copy here would regress the optimization.
    assert.ok(overviewCommands.some(x=>x.type==="scrub"),
      "overview touch must reach the atomic audio scratch handler");
    assert.equal(overviewCommands.filter(x=>x.type==="seek-window").length,0,
      "overview must not reset sound grain epoch on each pointer movement");
    console.log("ATOMIC_OVERVIEW_SCRATCH "+JSON.stringify({
      commands:overviewCommands.length,
      transfers:overviewCommands.filter(x=>x.bytes>0).length,
      positive:overviewCommands.some(x=>x.speed>0),
      negative:overviewCommands.some(x=>x.speed<0)
    }));
    // The later PC user requirement supersedes U9's unpressed audition.
    // After intentional drag and explicit return to 1×, moving over either
    // waveform is passive and must not send transport/scratch commands.
    await page.mouse.move(2,2);
    await page.evaluate(()=>{
      const s=document.querySelector("#granular-speed-value");
      s.value="1";s.dispatchEvent(new Event("change",{bubbles:true}));
      const loop=document.querySelector("#player-loop-enabled");
      if(!loop.checked)loop.click();
    });
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderSpeed==="1",{timeout:10000});
    await sleep(200);
    await page.evaluate(()=>{window.__scratchProtocol=[];});
    for(const selector of ["#wave","#wave-detail"]){
      const b=await page.$eval(selector,e=>{e.scrollIntoView({block:"center"});
        const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};});
      await page.mouse.move(b.x+b.w*.25,b.y+b.h*.55);
      await page.mouse.move(b.x+b.w*.70,b.y+b.h*.55,{steps:8});
      await sleep(150);
    }
    await page.mouse.move(2,2);await sleep(200);
    const hoverFinal=await page.evaluate(()=>({
      starts:Number(document.querySelector("#rt-telemetry").dataset.pcmNodeStarts),
      speed:document.querySelector("#granular-speed-value").dataset.canonicalValue,
      renderSpeed:Number(document.querySelector("#granular-optin-status").dataset.renderSpeed),
      running:document.querySelector("#granular-optin-status").dataset.renderRunning,
      commands:window.__scratchProtocol.filter(x=>["scrub","seek-window","speed"].includes(x.type))
    }));
    assert.equal(hoverFinal.starts,nodeStarts);
    assert.equal(hoverFinal.speed,"1");
    assert.equal(hoverFinal.renderSpeed,1);
    assert.equal(hoverFinal.running,"true");
    assert.deepEqual(hoverFinal.commands,[],"unpressed hover must be passive during 1× playback");
    console.log("REAL_MOUSE_HOVER_PASSIVE "+JSON.stringify(hoverFinal));
    // Explicitly distinguish the browser's audio samples, render receipt,
    // and the lack of actual mobile-device acoustic/latency measurement.
    assert.deepEqual(errors,[]);
    console.log("R2_R3_MAIN_PLAYER_RECEIPT_AND_OUTPUT "+JSON.stringify({
      source:"CC0 Meta Piano A0",decodedRate,readings,
      draggedFrames:[beforeFrame,afterFrame],workletStarts:nodeStarts,
      scope:"CHROMIUM_WEB_AUDIO_OUTPUT_PCMC_SAMPLES_NOT_PHYSICAL_DAC"
    }));
    await page.click("#stop");
    await setLevel(37);await page.hover("#player-volume-toggle");await page.click("#player-mute");
    await page.reload({waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",{timeout:20000});
    const reloaded=await page.evaluate(()=>({
      volume:document.querySelector("#player-volume").value,
      muted:document.querySelector("#player-mute").getAttribute("aria-pressed"),
      source:document.querySelector("#audio-file").files.length,
      playDisabled:document.querySelector("#play-main").disabled
    }));
    assert.deepEqual(reloaded,{volume:"37",muted:"true",source:0,playDisabled:true},
      "only listening preference restored, never audio source/autoplay");
    console.log("W12_RELOAD_PREFERENCE "+JSON.stringify(reloaded));
  }finally{await cleanupTestProcesses(browser,[server],"audio output HTTP server");}
});

for(const profile of [
  {model:"pv",route:"pv-phase-locked",port:18793},
  {model:"wsola",route:"wsola-source-time",port:18794},
  {model:"dual",route:"dual-transient-source-time",port:18795},
  {model:"live",route:"rust-engine3-source-time",port:18796}
]){
test(`native Chrome actual ${profile.model} output follows 0×, reverse and signed scratch on ONE Worklet`,async()=>{
  const port=profile.port;
  const server=spawn(pythonCommand,["-m","http.server",String(port),"--bind","127.0.0.1"],{
    cwd:webRoot,stdio:"ignore"
  });
  let browser;
  try{
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required", "--mute-audio"]
    });
    const page=await browser.newPage(),errors=[],failedRequests=[];
    page.on("pageerror",e=>errors.push(e.message));
    page.on("requestfailed",request=>failedRequests.push({
      url:request.url(),error:request.failure()?.errorText
    }));
    await page.evaluateOnNewDocument(guardSource=>{
      const audit={mutedOutputRoutes:0,audioOutputMuteGain:null,
        audioOutputMuteGains:[]};
      window.__pvSilenceAudit=audit;
      (0,eval)(`(${guardSource})`)(window,audit);
      window.__pvAnalysers=[];window.__pvScratch=[];
      window.__pvOutputRoutes={direct:0,media:0};
      const connect=AudioNode.prototype.connect;
      AudioNode.prototype.connect=function(target,...args){
        const media=typeof MediaStreamAudioDestinationNode!=="undefined"&&
          target instanceof MediaStreamAudioDestinationNode;
        if(target===this.context.destination||media){
          const analyser=this.context.createAnalyser();analyser.fftSize=2048;
          connect.call(this,analyser,...args);connect.call(analyser,target);
          window.__pvAnalysers.push(analyser);
          window.__pvOutputRoutes[media?"media":"direct"]++;
          return target;
        }
        return connect.call(this,target,...args);
      };
      const post=MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage=function(message,...args){
        if(message?.type==="scrub"||
           message?.type==="command"&&message?.op==="speed")
          window.__pvScratch.push({kind:message.type,frame:message.frame,
            speed:message.speed});
        return post.call(this,message,...args);
      };
    },installTestAudioSilenceGuard.toString());
      await page.goto(`http://127.0.0.1:${port}/?legacyUi=1`,{
      waitUntil:"domcontentloaded",timeout:20000
    });
    try{
      await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",
        {timeout:20000});
    }catch(error){
      const boot=await page.evaluate(()=>({
        state:document.documentElement.dataset.fwBoot,
        body:document.body?.innerText?.slice(0,1000),
        status:document.querySelector("#status")?.textContent,
        scripts:[...document.scripts].map(script=>script.src||"inline")
      }));
      throw Error("Audio Lab did not finish booting: "+JSON.stringify({
        boot,errors,failedRequests
      })+" / "+error.message);
    }
    await (await page.$("#audio-file")).uploadFile(WAV);
    await page.waitForSelector("#play-main:not([disabled])",{timeout:15000});
    const set=(id,value)=>page.$eval("#"+id,(el,v)=>{
      el.value=String(v);el.dispatchEvent(new Event("change",{bubbles:true}));
    },value);
    await set("player-loop-b",103200);
    await set("player-loop-a",79200);
    await page.click("#main-tab-model");
    await set("lab-model",profile.model);
    await page.click("#play-main");
    await page.waitForFunction(route=>document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport===route&&
      document.querySelector("#granular-optin-status")?.dataset.renderRunning==="true",
      {timeout:20000},profile.route);
    await page.waitForFunction(()=>window.__pvOutputRoutes?.direct>0&&
      window.__pvOutputRoutes?.media>0,{timeout:10000});
    const outputSilence=await page.evaluate(()=>({
      routes:window.__pvOutputRoutes,
      routeCount:window.__pvSilenceAudit.mutedOutputRoutes,
      gains:window.__pvSilenceAudit.audioOutputMuteGains
    }));
    assert.equal(outputSilence.gains.length,outputSilence.routeCount,outputSilence);
    assert.ok(outputSilence.gains.length>=2&&
      outputSilence.gains.every(value=>value===0),outputSilence);
    const start=Number(await page.$eval("#rt-telemetry",e=>e.dataset.pcmNodeStarts));
    const sound=()=>page.evaluate(()=>{
      const v=(window.__pvAnalysers||[]).map(analyser=>{
        const audio=new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(audio);
        return Math.sqrt(audio.reduce((sum,x)=>sum+x*x,0)/audio.length);
      });
      return Math.max(0,...v);
    });
    const measure=async()=>{
      const rms=[];
      for(let i=0;i<7;i++){await sleep(45);rms.push(await sound());}
      return Math.max(...rms);
    };
    const positive=await measure();
    assert.ok(positive>1e-4,{positive});
    await set("granular-speed-value",0);
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderRunning==="true",{timeout:10000});
    const frozen=await measure();
    assert.ok(frozen>1e-4,{frozen});
    await set("granular-speed-value",-1);
    const reverse=await measure();
    assert.ok(reverse>1e-4,{reverse});
    // The user's saved speed is +1; a negative record throw must continue
    // playing BACKWARD after release before returning toward +1.
    await set("granular-speed-value",1);
    await page.click("#main-tab-player");
    await page.evaluate(strength=>{
      const input=document.querySelector("#scrub-inertia");
      input.value=String(strength);input.dispatchEvent(new Event("input",{bubbles:true}));
      window.__pvScratch=[];
    },profile.model==="pv"?300:100);
    const bounds=await page.$eval("#wave-detail",e=>{
      e.scrollIntoView({block:"center"});
      const r=e.getBoundingClientRect();
      return {x:r.x,y:r.y,w:r.width,h:r.height};
    });
    const panStart=await page.evaluate(()=>{
      const canvas=document.querySelector("#wave-detail"),r=canvas.getBoundingClientRect();
      const markers=["#wave-a-marker","#wave-b-marker"].map(selector=>{
        const el=document.querySelector(selector);
        return el?.hidden?null:el.getBoundingClientRect().left-r.left;
      }).filter(x=>x!==null);
      return [.15,.27,.39,.61,.73,.85].map(fraction=>({
        fraction,distance:Math.min(...markers.map(x=>Math.abs(fraction*r.width-x)),r.width)
      })).sort((a,b)=>b.distance-a.distance)[0].fraction;
    });
    await page.mouse.move(bounds.x+bounds.w*panStart,bounds.y+bounds.h*.74);
    await page.mouse.down();
    // Fixed-head detail wave follows the opposite direction of the hand:
    // dragging RIGHT moves the source cursor backward (negative speed).
    // Keep the initial hit >24px from A/B handles, or they capture the drag.
    await page.mouse.move(bounds.x+bounds.w*(panStart+.09),bounds.y+bounds.h*.74,{steps:10});
    await page.mouse.up();
    try{
      await page.waitForFunction(()=>window.__pvScratch.some(x=>x.kind==="scrub"&&
        x.speed<0),{timeout:4000});
    }catch(error){
      const actual=await page.evaluate(()=>({
        commands:window.__pvScratch,route:document.querySelector("#rt-telemetry")?.dataset.pcmTransport,
        text:document.querySelector("#rt-indicator")?.textContent,
        render:document.querySelector("#granular-optin-status")?.dataset.renderRunning,
        interaction:document.querySelector("#wave-detail-wrap")?.dataset.interaction
      }));
      throw Error(profile.model+" signed drag not observed: "+JSON.stringify({panStart,...actual})+" / "+error.message);
    }
    // At 100% the new return lasts 2s; at 300% it lasts 4s.
    // Observe actual outgoing Worklet commands beyond the old 1s limit.
    await sleep(1120);
    const beyondOld=await page.evaluate(()=>window.__pvScratch
      .filter(x=>x.kind==="command"&&Number.isFinite(x.speed)).at(-1)?.speed);
    assert.ok(Number.isFinite(beyondOld)&&Math.abs(beyondOld-1)>.025,
      "a moving throw must still differ from saved speed after the old 1s return: "+beyondOld);
    await page.waitForFunction(()=>window.__pvScratch
      .filter(x=>x.kind==="command"&&Number.isFinite(x.speed)).at(-1)?.speed===1,
      {timeout:6500});
    const scratch=await page.evaluate(()=>window.__pvScratch.slice());
    console.log("U13_SCRUB_RETURN "+JSON.stringify({model:profile.model,
      strength:profile.model==="pv"?300:100,beyondOld,final:scratch.filter(
        x=>x.kind==="command"&&Number.isFinite(x.speed)).at(-1)?.speed}));
    const thrown=scratch.filter(x=>x.kind==="scrub"&&x.speed<0);
    const inertia=scratch.filter(x=>x.kind==="command"&&
      Number.isFinite(x.speed));
    assert.ok(thrown.length>=1,{scratch});
    assert.ok(inertia.length>=2&&inertia.some(x=>x.speed<0)&&
      inertia.some(x=>x.speed>0)&&inertia.some(x=>Math.abs(x.speed-1)<.01),
      "release must keep moving backward and smoothly regain saved +1× in actual Worklet");
    assert.equal(Number(await page.$eval("#rt-telemetry",e=>e.dataset.pcmNodeStarts)),start,
      "scrubbing cannot recreate a new PCM node for every pointer movement");
    if(profile.model==="pv"){
      await page.evaluate(()=>{window.__pvScratch=[];});
      await page.mouse.move(bounds.x+bounds.w*panStart,bounds.y+bounds.h*.74);
      await page.mouse.down();
      await page.mouse.move(bounds.x+bounds.w*(panStart+.06),
        bounds.y+bounds.h*.74,{steps:8});
      await page.mouse.up();
      await page.waitForFunction(()=>window.__pvScratch.some(x=>
        x.kind==="scrub"&&x.speed<0),{timeout:4000});
      await sleep(100);
      const forward=await page.$eval("#seek-forward",el=>{
        const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};
      });
      await page.mouse.move(forward.x,forward.y);
      const beforeHold=await page.evaluate(()=>window.__pvScratch.length);
      await page.mouse.down();
      await sleep(300);
      const holdEvidence=await page.evaluate(start=>({
        speeds:window.__pvScratch.slice(start)
          .filter(x=>Number.isFinite(x.speed)).map(x=>x.speed),
        buttonDisabled:document.querySelector("#seek-forward").disabled,
        processing:document.querySelector("#granular-optin-status")?.dataset.renderRunning,
        route:document.querySelector("#rt-telemetry")?.dataset.pcmTransport
      }),beforeHold);
      const heldSpeeds=holdEvidence.speeds;
      assert.ok(heldSpeeds.length>=1&&heldSpeeds.every(speed=>speed===4),
        "a held 4× shuttle must not be overwritten by pending scrub inertia: "+
        JSON.stringify(holdEvidence));
      await page.mouse.up();
      await page.waitForFunction(()=>window.__pvScratch.some(x=>
        x.kind==="command"&&Math.abs(x.speed-1)<.01),{timeout:4000});
    }
    assert.ok(await measure()>1e-5,
      "selected DSP must still produce samples after releasing the drag");
    assert.deepEqual(errors,[]);
    console.log(profile.model.toUpperCase()+"_REALTIME_CHROME_OUTPUT "+JSON.stringify({
      positive,frozen,reverse,dragCommands:thrown.length,
      inertiaSpeeds:inertia.map(x=>x.speed),nodeStarts:start
    }));
  }finally{await cleanupTestProcesses(browser,[server],"audio gesture HTTP server");}
});
}


// #182 P2/P3: sample-complete observation during actual live model changes.
// Reuse the existing PCM observer in a test-only parallel branch. An always
// connected zero source ensures gaps between retired and replacement routes
// count as silence rather than disappearing from the observation.
test("ordinary desktop playback: model changes keep continuous non-silent PCM and the source clock",{
  timeout:60000
},async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),"audio-lab-switch-outcome-"));
  const file=path.join(dir,"continuous-440-stereo.wav"),rate=48000,frames=rate*30;
  const wav=Buffer.alloc(44+frames*4);
  wav.write("RIFF",0);wav.writeUInt32LE(wav.length-8,4);wav.write("WAVEfmt ",8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(2,22);
  wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*4,28);wav.writeUInt16LE(4,32);
  wav.writeUInt16LE(16,34);wav.write("data",36);wav.writeUInt32LE(frames*4,40);
  for(let i=0;i<frames;i++){
    const x=Math.round(8000*Math.sin(2*Math.PI*440*i/rate));
    wav.writeInt16LE(x,44+i*4);wav.writeInt16LE(x,46+i*4);
  }
  await writeFile(file,wav);
  const probeSource=await readFile(path.resolve("web-demo/source-pcm-probe.worklet.js"),"utf8");
  const port=18832;
  let server,browser;
  try{
    server=spawn(pythonCommand,["-m","http.server",String(port),"--bind","127.0.0.1"],{cwd:webRoot,stdio:"ignore"});
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required","--mute-audio"]});
    const page=await browser.newPage(),errors=[];
    await page.setViewport({width:1280,height:800,deviceScaleFactor:1});
    page.on("pageerror",e=>errors.push(e.message));
    await page.evaluateOnNewDocument(guard=>{
      const audit={mutedOutputRoutes:0,audioOutputMuteGains:[]};
      (0,eval)(`(${guard})`)(window,audit);
      const connect=AudioNode.prototype.connect;
      const a=window.__switchOutcome={audit,taps:new Set(),probe:null,nodes:[],events:[]};
      AudioNode.prototype.connect=function(dest,...rest){
        const isOutput=dest===this.context.destination||
          (typeof MediaStreamAudioDestinationNode!=="undefined"&&dest instanceof MediaStreamAudioDestinationNode);
        if(isOutput&&!a.taps.has(this)){
          a.taps.add(this);
          if(a.probe&&a.probe.context===this.context)connect.call(this,a.probe);
        }
        return connect.call(this,dest,...rest);
      };
      a.prepare=async source=>{
        const first=[...a.taps][0];
        if(!first)throw Error("no production output route");
        const ctx=first.context,url=URL.createObjectURL(new Blob([source],{type:"text/javascript"}));
        try{await ctx.audioWorklet.addModule(url);}finally{URL.revokeObjectURL(url);}
        a.probe=new AudioWorkletNode(ctx,"audio-lab-pcm-probe",{
          numberOfInputs:1,numberOfOutputs:1,channelCount:2,
          channelCountMode:"explicit",outputChannelCount:[2]});
        for(const tap of a.taps)if(tap.context===ctx)connect.call(tap,a.probe);
        a.constant=ctx.createConstantSource();a.constant.offset.value=0;
        connect.call(a.constant,a.probe);a.constant.start();
        // Native (guarded) connect prevents this test tap from producing audio
        // or being captured by its own route observer.
        connect.call(a.probe,ctx.destination);
        let id=0;
        a.request=op=>new Promise((resolve,reject)=>{
          const request=++id;
          const timer=setTimeout(()=>{a.probe.port.removeEventListener("message",listener);
            reject(Error("continuous PCM probe timeout"));},5000);
          function listener(e){
            if(e.data.id!==request)return;
            clearTimeout(timer);a.probe.port.removeEventListener("message",listener);
            resolve(e.data.stats);
          }
          a.probe.port.addEventListener("message",listener);a.probe.port.start();
          a.probe.port.postMessage({op,id:request});
        });
      };
      const Native=window.AudioWorkletNode;
      window.AudioWorkletNode=class extends Native{
        constructor(ctx,name,options){
          super(ctx,name,options);
          if(name!=="audio-lab-source-pcm")return;
          const node=a.nodes.length+1,mode=options.processorOptions.processingMode;
          a.nodes.push({node,mode,initialFrame:options.processorOptions.startFrame});
          this.port.addEventListener("message",e=>{
            const {type,sourceFrame,speed,pitchSemitones,running,missingFrames,outputTime}=e.data;
            if(type==="progress"||type==="render-applied")
              a.events.push({node,mode:e.data.processingMode??mode,type,sourceFrame,speed,pitchSemitones,running,missingFrames,outputTime});
          });this.port.start();
        }
      };
    },installTestAudioSilenceGuard.toString());
    await page.goto("http://127.0.0.1:"+port+"/",{waitUntil:"domcontentloaded",timeout:20000});
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",{timeout:15000});
    await (await page.$("#audio-file")).uploadFile(file);
    await page.waitForSelector("#play-main:not([disabled])",{timeout:15000});
    const edit=async(id,value)=>{
      await page.click(id);await page.click(id);await page.keyboard.down("Control");
      try{await page.keyboard.press("a");}finally{await page.keyboard.up("Control");}
      await page.keyboard.type(String(value));await page.keyboard.press("Enter");
      assert.equal(Number(await page.$eval(id,e=>e.value)),value);
    };
    await edit("#granular-speed-value",.5);await edit("#granular-pitch-value",3);
    await page.click("#play-main");
    const routes={pv:"pv-phase-locked",spectral:"spectral-realtime",live:"rust-engine3-source-time",granular:"granular-experimental"};
    const ready=mode=>page.waitForFunction(route=>
      document.querySelector("#rt-telemetry").dataset.pcmTransport===route&&
      document.querySelector("#granular-optin-status").dataset.renderRunning==="true"&&
      document.querySelector("#granular-optin-status").dataset.renderSpeed==="0.5"&&
      document.querySelector("#granular-optin-status").dataset.renderPitch==="3",
      {timeout:15000},routes[mode]);
    await ready("pv");
    await page.waitForFunction(()=>window.__switchOutcome.taps.size>=2,{timeout:10000});
    await page.evaluate(source=>window.__switchOutcome.prepare(source),probeSource);
    const waitAudio=seconds=>page.evaluate(async seconds=>{
      const ctx=window.__switchOutcome.probe.context,start=ctx.currentTime,wall=performance.now();
      while(ctx.currentTime-start<seconds){
        if(ctx.state!=="running"||performance.now()-wall>10000)
          throw Error("switch probe audio clock did not advance");
        await new Promise(resolve=>setTimeout(resolve,20));
      }
    },seconds);
    await waitAudio(.4);
    const results=[];
    for(const mode of ["spectral","live","granular","pv"]){
      await page.click("#settings-open");
      await page.evaluate(()=>window.__switchOutcome.request("arm"));
      const before=await page.evaluate(()=>{
        const a=window.__switchOutcome;
        return {index:a.events.length,node:a.nodes.at(-1),count:a.nodes.length,time:a.probe.context.currentTime,
          previous:a.events.filter(e=>e.running).at(-1),
          missing:Math.max(0,...a.events.map(e=>e.missingFrames??0))};
      });
      await page.select("#lab-model",mode);
      await page.click("#settings-close");
      await ready(mode);await waitAudio(.5);
      const result=await page.evaluate(async({mode,before})=>{
        const a=window.__switchOutcome;
        const stats=await a.request("disarm"),sampleRate=a.probe.context.sampleRate;
        const previous=before.previous;
        const after=a.events.slice(before.index).filter(e=>e.mode===mode&&e.running);
        const first=after[0],last=after.at(-1);
        return {mode,elapsed:a.probe.context.currentTime-before.time,
          channels:stats.channels.map(c=>({frames:c.frames,zeroMs:1000*c.maxZeroRun/sampleRate,
            rms:c.rms,maxStep:c.maxStep,maxAbs:c.maxAbs})),
          previousFrame:previous?.sourceFrame,firstFrame:first?.sourceFrame,lastFrame:last?.sourceFrame,
          newNode:a.nodes.at(-1),sameNode:a.nodes.length===before.count,
          missing:Math.max(0,...after.map(e=>e.missingFrames||0)),
          muted:a.audit.audioOutputMuteGains.every(x=>x===0)};
      },{mode,before});
      results.push(result);
    }
    console.log("LIVE_MODEL_SWITCH_CONTINUITY "+JSON.stringify({results,errors,
      observation:"sample-complete sum of pre-device direct/media route gains; not physical DAC latency"}));
    assert.deepEqual(errors,[]);
    for(const r of results){
      assert.ok(r.muted&&r.channels.length===2&&r.channels.every(c=>c.frames>rate*.4&&c.rms>.001),
        "probe must observe the actual stereo output continuously: "+JSON.stringify(r));
      assert.ok(Number.isFinite(r.previousFrame)&&Number.isFinite(r.firstFrame)&&Number.isFinite(r.lastFrame),
        "source clock must be observed on both sides of selection: "+JSON.stringify(r));
    }
    // 10 ms is a provisional engineering gate for this sustained tone,
    // not a claim that shorter discontinuities are inaudible.
    const findings=results.filter(r=>!r.sameNode||r.missing!==0||
      r.channels.some(c=>!Number.isFinite(c.rms)||c.zeroMs>10)||
      r.firstFrame<r.previousFrame-128);
    assert.deepEqual(findings,[],"ordinary model selection must not interrupt ongoing audio or roll back the source position");
  }finally{
    try{await cleanupTestProcesses(browser,server?[server]:[],"model switch continuity HTTP server");}
    finally{await rm(dir,{recursive:true,force:true});}
  }
});
