import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import path from "node:path";
import puppeteer from "puppeteer-core";
import {cleanupTestProcesses} from "./test-process-cleanup.mjs";
import {installTestAudioSilenceGuard} from "./test-audio-silence-guard.mjs";

test("shared output router switches real PCM paths, pauses and resumes without retaining media",async()=>{
  const port=18797,server=spawn(process.env.PYTHON||"python3",["-m","http.server",String(port),"--bind","127.0.0.1"],{cwd:path.resolve("web-demo"),stdio:"ignore"});
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",headless:true,args:["--no-sandbox","--disable-dev-shm-usage","--autoplay-policy=no-user-gesture-required","--mute-audio"]});
    const page=await browser.newPage(),errors=[];page.on("pageerror",e=>errors.push(e.message));
    await page.evaluateOnNewDocument(source=>{
      const audit={mutedOutputRoutes:0,audioOutputMuteGains:[]};
      (0,eval)(`(${source})`)(window,audit);window.outputAudit=audit;
      const connect=AudioNode.prototype.connect;window.paths=[];
      AudioNode.prototype.connect=function(target,...rest){
        const direct=target===this.context.destination,media=target instanceof MediaStreamAudioDestinationNode;
        if(direct||media){
          const analyser=this.context.createAnalyser();analyser.fftSize=2048;
          connect.call(this,analyser,...rest);connect.call(analyser,target);
          window.paths.push({kind:direct?"direct":"media",analyser});return target;
        }
        return connect.call(this,target,...rest);
      };
    },installTestAudioSilenceGuard.toString());
    let ready=false;
    for(let i=0;i<30&&!ready;i++){try{ready=(await page.goto("http://127.0.0.1:"+port+"/audio-route.mjs"))?.ok();}catch{}if(!ready)await new Promise(r=>setTimeout(r,200));}
    assert.ok(ready);
    const result=await page.evaluate(async()=>{
      const {createAudioOutputRouter}=await import("/audio-route.mjs");
      const ctx=new AudioContext({sampleRate:48000}),input=ctx.createGain(),osc=ctx.createOscillator(),elements=[];
      input.gain.value=.2;osc.frequency.value=440;osc.connect(input);osc.start();await ctx.resume();
      let external=false,pauses=0;
      const router=createAudioOutputRouter({context:ctx,input,createMediaElement:()=>{
        const element=document.createElement("audio");element.playsInline=true;element.hidden=true;document.body.append(element);elements.push(element);return element;
      },isExternalPause:()=>external,onExternalPause:()=>pauses++});
      const delay=()=>new Promise(r=>setTimeout(r,140));
      const read=()=>window.paths.map(({kind,analyser})=>{const pcm=new Float32Array(analyser.fftSize);analyser.getFloatTimeDomainData(pcm);return {kind,rms:Math.sqrt(pcm.reduce((s,v)=>s+v*v,0)/pcm.length)};});
      try{
        await router.start();await delay();
        const first=elements[0],track=first.srcObject.getAudioTracks()[0],media={route:router.state.route,pcm:read()};
        first.dispatchEvent(new Event("waiting"));await delay();const fallback={route:router.state.route,pcm:read()};
        first.dispatchEvent(new Event("playing"));await delay();const resumed={route:router.state.route,pcm:read()};
        external=true;first.pause();await delay();const paused={route:router.state.route,pcm:read(),pauses,ended:track.readyState==="ended",removed:!first.isConnected,cleared:first.srcObject===null};
        external=false;await router.start();await delay();
        const second=elements[1],newTrack=second.srcObject.getAudioTracks()[0];
        first.dispatchEvent(new Event("error"));const restarted={route:router.state.route,pcm:read(),newElement:second!==first,stillOwned:!!second.srcObject};
        router.dispose();await delay();const disposed={route:router.state.route,ended:newTrack.readyState==="ended",cleared:second.srcObject===null,removed:!second.isConnected,pcm:read()};
        return {media,fallback,resumed,paused,restarted,disposed,audit:window.outputAudit};
      }finally{router.dispose();osc.stop();osc.disconnect();await ctx.close();}
    });
    const rms=(v,kind)=>Math.max(0,...v.pcm.filter(p=>p.kind===kind).map(p=>p.rms));
    assert.equal(result.media.route,"media");assert.ok(rms(result.media,"media")>.08&&rms(result.media,"direct")<.002,JSON.stringify(result.media));
    assert.equal(result.fallback.route,"direct");assert.ok(rms(result.fallback,"direct")>.08&&rms(result.fallback,"media")<.002,JSON.stringify(result.fallback));
    assert.equal(result.resumed.route,"media");assert.ok(rms(result.resumed,"media")>.08&&rms(result.resumed,"direct")<.002,JSON.stringify(result.resumed));
    assert.equal(result.paused.route,"stopped");assert.equal(result.paused.pauses,1);assert.ok(result.paused.ended&&result.paused.removed&&result.paused.cleared);
    assert.ok(result.paused.pcm.every(x=>x.rms<.002),JSON.stringify(result.paused));
    assert.equal(result.restarted.route,"media");assert.ok(result.restarted.newElement&&result.restarted.stillOwned);assert.ok(rms(result.restarted,"media")>.08&&rms(result.restarted,"direct")<.002);
    assert.equal(result.disposed.route,"stopped");assert.ok(result.disposed.ended&&result.disposed.cleared&&result.disposed.removed);
    assert.ok(result.disposed.pcm.every(x=>x.rms<.002),JSON.stringify(result.disposed));
    assert.ok(result.audit.mutedOutputRoutes>=3&&result.audit.audioOutputMuteGains.every(v=>v===0));
    assert.deepEqual(errors,[]);console.log("SHARED_OUTPUT_PCM "+JSON.stringify(result));
  }finally{await cleanupTestProcesses(browser,[server]);}
});
