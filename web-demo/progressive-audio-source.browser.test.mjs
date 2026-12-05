import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import {installTestAudioSilenceGuardForPage} from './test-audio-silence-guard.mjs';
import {cleanupTestProcesses} from './test-process-cleanup.mjs';

test('native browser decodes exact requested WAV PCM, loads the app without eager AudioContext and preserves the last good file',async()=>{
  const port=18761;
  const python=process.env.PYTHON_BIN||
    (process.platform==='win32'?'python':'python3');
  const siteRoot=path.resolve(process.env.AUDIO_LAB_TEST_SITE||'_site');
  const server=spawn(python,['-m','http.server',String(port),'--bind','127.0.0.1'],{
    cwd:siteRoot,stdio:'ignore'
  });
  let browser;
  try{
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',
      headless:true,args:['--no-sandbox','--disable-dev-shm-usage',
        '--autoplay-policy=no-user-gesture-required','--mute-audio']
    });
    const page=await browser.newPage();
    await installTestAudioSilenceGuardForPage(page);
    await page.evaluateOnNewDocument(()=>{
      const Native=window.AudioContext;
      window.__audioContextCreations=0;
      if(Native)window.AudioContext=new Proxy(Native,{
        construct(target,args,newTarget){
          window.__audioContextCreations++;
          return Reflect.construct(target,args,newTarget);
        }
      });
    });
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/?pcmTransport=1&legacyUi=1`,{
      waitUntil:'domcontentloaded',timeout:20000
    });
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==='ready',
      {timeout:20000});
    const decoded=await page.evaluate(async()=>{
      const rate=48000,frames=rate*8,bytes=new ArrayBuffer(44+frames*4),view=new DataView(bytes);
      const put=(offset,value)=>{for(let i=0;i<value.length;i++)view.setUint8(offset+i,value.charCodeAt(i));};
      put(0,'RIFF');view.setUint32(4,bytes.byteLength-8,true);put(8,'WAVE');
      put(12,'fmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);
      view.setUint16(22,2,true);view.setUint32(24,rate,true);
      view.setUint32(28,rate*4,true);view.setUint16(32,4,true);
      view.setUint16(34,16,true);put(36,'data');view.setUint32(40,frames*4,true);
      for(let i=0;i<frames;i++){
        view.setInt16(44+i*4,Math.round(.4*Math.sin(2*Math.PI*440*i/rate)*32767),true);
        view.setInt16(46+i*4,Math.round(.2*Math.sin(2*Math.PI*660*i/rate)*32767),true);
      }
      const file=new File([bytes],'progressive-tone.wav',{type:'audio/wav'});
      window.__progressiveTestFile=file;
      const {createProgressiveAudioSource}=await import('./progressive-audio-source.mjs');
      const source=await createProgressiveAudioSource(file);
      const start=frames-2999,count=2048;
      const result=await source.read(start,count,{priority:'playback'});
      const stats=source.stats();
      const observed=result.channels[0][0];
      const observedRight=result.channels[1][0];
      const expected=Math.round(.4*Math.sin(2*Math.PI*440*start/rate)*32767)/32768;
      const expectedRight=Math.round(.2*Math.sin(2*Math.PI*660*start/rate)*32767)/32768;
      source.dispose();
      return {rate:source.sampleRate,channels:source.channelCount,frames:source.sourceFrames,
        observed,expected,observedRight,expectedRight,residentFrames:stats.residentFrames,
        residentWindows:stats.residentWindows};
    });
    assert.equal(decoded.rate,48000);
    assert.equal(decoded.channels,2);
    assert.equal(decoded.frames,48000*8);
    assert.ok(Math.abs(decoded.observed-decoded.expected)<2/32768,
      `real decoder PCM mismatch ${decoded.observed} vs ${decoded.expected}`);
    assert.ok(Math.abs(decoded.observedRight-decoded.expectedRight)<2/32768,
      `real decoder right-channel mismatch ${decoded.observedRight} vs ${decoded.expectedRight}`);
    assert.ok(decoded.residentFrames<=65_536);
    assert.ok(decoded.residentWindows<=1);

    // These self-generated short clips exercise WebCodecs-backed demux and
    // range reads for the compressed formats the old browser decoder accepted.
    for(const fixture of [
      {name:'progressive-probe.mp3',path:'./test-fixtures/progressive-probe.mp3',mime:'audio/mpeg'},
      {name:'progressive-probe.m4a',path:'./test-fixtures/progressive-probe.m4a',mime:'audio/mp4'},
      {name:'progressive-probe.ogg',path:'./test-fixtures/progressive-probe.ogg',mime:'audio/ogg'},
      {name:'progressive-probe.flac',path:'./test-fixtures/progressive-probe.flac',mime:'audio/flac'}
    ]){
      const encoded=(await readFile(new URL(fixture.path,import.meta.url))).toString('base64');
      let probe;
      try{probe=await page.evaluate(async input=>{
        const binary=atob(input.encoded),bytes=new Uint8Array(binary.length);
        for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
        const file=new File([bytes],input.name,{type:input.mime});
        const {createProgressiveAudioSource}=await import('./progressive-audio-source.mjs');
        const source=await createProgressiveAudioSource(file);
        try{
          const count=4096,start=Math.floor(source.sourceFrames/2-count/2);
          const block=await source.read(start,count,{priority:'playback'});
          const samples=block.channels[0];
          const rms=Math.sqrt(samples.reduce((sum,sample)=>sum+sample*sample,0)/samples.length);
          const reference=await source.read(start+8192,128,{priority:'playback'});
          const beforeLoopRead=source.stats().residentFrames;
          const loopBlock=await source.read(start+8192,128,{
            priority:'playback',windowFrames:8192
          });
          const afterLoopRead=source.stats().residentFrames;
          const loopRms=Math.sqrt(loopBlock.channels[0].reduce(
            (sum,sample)=>sum+sample*sample,0)/loopBlock.channels[0].length);
          return {sampleRate:source.sampleRate,channels:source.channelCount,
            sourceFrames:source.sourceFrames,frames:samples.length,rms,
            residentFrames:source.stats().residentFrames,
            loopWindowResidentDelta:afterLoopRead-beforeLoopRead,loopRms,
            loopMatches:loopBlock.channels.every((channel,c)=>
              channel.every((sample,i)=>sample===reference.channels[c][i]))};
        }finally{source.dispose();}
      },{...fixture,encoded});}
      catch(error){throw Error(`${fixture.name}: ${error.message}`,{cause:error});}
      assert.equal(probe.sampleRate,48000,`${fixture.name}: ${JSON.stringify(probe)}`);
      assert.equal(probe.channels,2,`${fixture.name}: ${JSON.stringify(probe)}`);
      assert.ok(probe.sourceFrames>=48000,`${fixture.name}: ${JSON.stringify(probe)}`);
      assert.equal(probe.frames,4096,`${fixture.name}: ${JSON.stringify(probe)}`);
      assert.ok(probe.rms>.02,`${fixture.name}: ${JSON.stringify(probe)}`);
      assert.ok(probe.residentFrames<=65_536+8_192,
        `${fixture.name}: ${JSON.stringify(probe)}`);
      assert.equal(probe.loopWindowResidentDelta,0,
        `${fixture.name} should reuse the cached playback window: ${JSON.stringify(probe)}`);
      assert.equal(probe.loopMatches,true,`${fixture.name}: ${JSON.stringify(probe)}`);
      assert.ok(probe.loopRms>.02,`${fixture.name}: ${JSON.stringify(probe)}`);
    }

    await page.evaluate(()=>{
      const input=document.querySelector('#audio-file'),transfer=new DataTransfer();
      transfer.items.add(window.__progressiveTestFile);input.files=transfer.files;
      input.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await page.waitForFunction(()=>{
      const meta=document.querySelector('#file-meta')?.textContent||'';
      return meta.includes('progressive-tone.wav')&&meta.includes('48000Hz')&&meta.includes('2ch');
    },{timeout:20000});
    await page.waitForSelector('#play-dry:not([disabled])',{timeout:10000});
    const loading=await page.evaluate(()=>({
      contexts:window.__audioContextCreations,
      audioOutputRoutes:window.__audioSilenceAudit?.mutedOutputRoutes||0,
      meta:document.querySelector('#file-meta').textContent,
      duration:document.querySelector('#duration').textContent
    }));
    assert.equal(loading.contexts,0,'source selection must not create an audio output context');
    assert.equal(loading.audioOutputRoutes,0,'loading must not connect an audio route');
    assert.match(loading.meta,/progressive-tone\.wav/);
    assert.doesNotMatch(loading.meta,/8\.0秒/,
      'source duration is shown once in the waveform instead of repeated in file metadata');
    assert.equal(loading.duration,'0:08.0');

    // The whole-track overview has source-coordinate bins independent of
    // canvas pixels. Rotate while the first scan is still in progress.
    await page.waitForFunction(()=>{
      const d=document.querySelector('#wave')?.dataset;
      return Number(d?.overviewReadyBins)>0&&Number(d?.overviewReadyBins)<Number(d?.overviewBins);
    },{timeout:10000});
    const overviewSnapshot=()=>page.$eval('#wave',canvas=>{
      const {overviewGeneration,overviewBins,overviewReads,overviewReadyBins}=canvas.dataset;
      const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
      let signal=0;
      for(let i=0;i<pixels.length;i+=4)
        if(pixels[i+1]>130&&pixels[i+1]>pixels[i]+35&&pixels[i+3]>0)signal++;
      return {generation:Number(overviewGeneration),bins:Number(overviewBins),
        reads:Number(overviewReads),ready:Number(overviewReadyBins),width:canvas.width,signal};
    });
    const building=await overviewSnapshot();
    await page.setViewport({width:390,height:844,deviceScaleFactor:1});
    await page.setViewport({width:844,height:390,deviceScaleFactor:1});
    await page.waitForFunction(()=>{
      const d=document.querySelector('#wave')?.dataset;
      return Number(d?.overviewBins)>0&&d.overviewReadyBins===d.overviewBins;
    },{timeout:10000});
    const completed=await overviewSnapshot();
    assert.equal(completed.generation,building.generation,
      'rotation must not restart the source-coordinate scan');
    assert.equal(completed.bins,2048);
    assert.equal(completed.reads,64,'8-second source scanned once in 32-bin batches');
    assert.ok(completed.signal>0);
    await page.setViewport({width:390,height:844,deviceScaleFactor:1});
    await new Promise(resolve=>setTimeout(resolve,250));
    const rotated=await overviewSnapshot();
    assert.notEqual(rotated.width,completed.width);
    assert.equal(rotated.generation,completed.generation);
    assert.equal(rotated.reads,completed.reads);
    assert.equal(rotated.ready,completed.ready);
    assert.ok(rotated.signal>0,'redrawn overview must retain waveform pixels');
    await page.setViewport({width:800,height:600,deviceScaleFactor:1});
    console.log('U02_OVERVIEW_RESIZE '+JSON.stringify({building,completed,rotated}));

    await page.evaluate(()=>{
      const input=document.querySelector('#audio-file'),transfer=new DataTransfer();
      transfer.items.add(new File(['not audio'],'broken.wav',{type:'audio/wav'}));
      input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await page.waitForFunction(()=>document.querySelector('#status')?.textContent
      .includes('音声を開けませんでした'),{timeout:20000});
    assert.match(await page.$eval('#file-meta',el=>el.textContent),/progressive-tone\.wav/,
      'failed replacement must preserve the last playable source');

    await page.click('#play-dry');
    await page.waitForFunction(()=>document.querySelector('#rt-telemetry')
      ?.dataset.pcmTransport==='raw-experimental',{timeout:20000});
    await page.setViewport({width:390,height:844,deviceScaleFactor:1});
    await new Promise(resolve=>setTimeout(resolve,250));
    const playingResize=await overviewSnapshot();
    assert.equal(playingResize.generation,completed.generation);
    assert.equal(playingResize.reads,completed.reads);
    assert.equal(playingResize.ready,completed.ready);
    assert.equal(await page.$eval('#rt-telemetry',el=>el.dataset.pcmTransport),'raw-experimental');
    await page.setViewport({width:800,height:600,deviceScaleFactor:1});
    await page.click('#stop');
    await page.evaluate(()=>window.dispatchEvent(
      new PageTransitionEvent('pagehide',{persisted:true})));
    await page.click('#play-dry');
    await page.waitForFunction(()=>document.querySelector('#rt-telemetry')
      ?.dataset.pcmTransport==='raw-experimental',{timeout:3000});
    await page.click('#stop');
    const output=await page.evaluate(()=>({
      muted:window.__audioSilenceAudit?.audioOutputMuteGain,
      mutedRoutes:window.__audioSilenceAudit?.mutedOutputRoutes,
      contexts:window.__audioContextCreations
    }));
    assert.equal(output.muted,0,'browser playback test output must be muted');
    assert.ok(output.mutedRoutes>0);
    assert.equal(output.contexts,1,'AudioContext is created only after an explicit Play action');

    // Actual compressed local PCM and a real Worklet. Hold an endpoint
    // read deliberately so ordering is deterministic, not a timing guess
    // about the speed of the test runner's decoder.
    const mp3=(await readFile(new URL('./test-fixtures/progressive-probe.mp3',
      import.meta.url))).toString('base64');
    const superseded=await page.evaluate(async encoded=>{
      const bytes=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0));
      const {createProgressiveAudioSource}=await import('./progressive-audio-source.mjs');
      const {createSourcePCMBridge}=await import('./source-pcm-bridge.mjs');
      const source=await createProgressiveAudioSource(new File([bytes],
        'progressive-probe.mp3',{type:'audio/mpeg'}));
      const ctx=new AudioContext({sampleRate:source.sampleRate});
      const events=[];
      let release,entered,bridge,old;
      const held=new Promise(resolve=>{release=resolve;});
      const started=new Promise(resolve=>{entered=resolve;});
      let holdEndpoints=false;
      const reader={sourceFrames:source.sourceFrames,channelCount:source.channelCount,
        async read(start,count,options){
          if(holdEndpoints&&options?.windowFrames===8192&&start>0){
            entered();
            await held;
          }
          return source.read(start,count,options);
        }};
      const waitFor=async predicate=>{
        const until=performance.now()+3000;
        while(!predicate()){
          if(performance.now()>until)throw Error('loop render receipt timed out');
          await new Promise(resolve=>setTimeout(resolve,10));
        }
      };
      try{
        bridge=await createSourcePCMBridge({ctx,source:reader,
          sourceSampleRate:source.sampleRate,startFrame:8192,speed:0,
          processingMode:'pv',onEvent:event=>events.push(event)});
        const analyser=ctx.createAnalyser();
        analyser.fftSize=1024;
        bridge.connect(analyser);analyser.connect(ctx.destination);
        await bridge.play();
        await waitFor(()=>bridge.latest?.renderedFrames>=4096&&
          events.some(e=>e.type==='render-applied'&&e.running));
        const a=0,b=source.sourceFrames;
        holdEndpoints=true;
        const began=performance.now();
        old=bridge.setLoopConfiguration(a,b,true);
        await Promise.race([started,new Promise((_,reject)=>setTimeout(
          ()=>reject(Error('endpoint read did not start')),3000))]);
        const offAt=performance.now();
        const off=await bridge.setLoopConfiguration(a,b,false);
        await waitFor(()=>events.some(e=>e.type==='render-applied'&&
          e.requestId===off.requestId));
        const offRender=events.find(e=>e.type==='render-applied'&&
          e.requestId===off.requestId);
        const offRenderMs=performance.now()-offAt;
        const pcm=new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(pcm);
        const rms=Math.sqrt(pcm.reduce((sum,x)=>sum+x*x,0)/pcm.length);
        release();
        const oldResult=await old;
        return {a,b,oldResult,offRender,offRenderMs,heldMs:performance.now()-began,
          rms,enabledReceipts:events.filter(e=>e.type==='command-accepted'&&
            e.loopEnabled===true).length};
      }finally{
        release();
        if(old)await old.catch(()=>{});
        bridge?.dispose();source.dispose();await ctx.close();
      }
    },mp3);
    console.log('COMPRESSED_LOOP_SUPERSESSION '+JSON.stringify(superseded));
    assert.deepEqual(superseded.oldResult,{stale:true});
    assert.equal(superseded.offRender.loopStartFrame,superseded.a);
    assert.equal(superseded.offRender.loopEndFrame,superseded.b);
    assert.equal(superseded.offRender.loopEnabled,false);
    assert.equal(superseded.offRender.running,true);
    assert.equal(superseded.offRender.missingFramesInBlock,0);
    assert.equal(superseded.enabledReceipts,0);
    assert.ok(superseded.rms>.001,'held obsolete endpoint must not silence current PCM');

    // Real compressed PCM, real Worklet prefetch, controlled abort and held
    // endpoints. A warm decoded tail removes decoder duration from the
    // protocol assertion; this is not a natural cold-decoder latency test.
    const runRefillDuringPreparation=abortCount=>page.evaluate(async({encoded,abortCount})=>{
      const bytes=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0));
      const {createProgressiveAudioSource}=await import('./progressive-audio-source.mjs');
      const {createSourcePCMBridge}=await import('./source-pcm-bridge.mjs');
      const source=await createProgressiveAudioSource(new File([bytes],
        'progressive-probe.mp3',{type:'audio/mpeg'}));
      const ctx=new AudioContext({sampleRate:source.sampleRate});
      const events=[];
      let bridge,operation,prime=true,firstRefill=null,abortRefill,tail,
        releaseEndpoints,heldEndpoints=0,refillReads=0;
      const gate=new Promise(resolve=>{releaseEndpoints=resolve;});
      const reader={sourceFrames:source.sourceFrames,channelCount:source.channelCount,
        async read(start,count,options){
          if(options?.windowFrames===8192){
            heldEndpoints++;
            await gate;
            return source.read(start,count,options);
          }
          if(prime){prime=false;return source.read(start,count,options);}
          refillReads++;
          if(!firstRefill)firstRefill={start,count};
          if(refillReads<=abortCount){
            return new Promise((_,reject)=>{
              abortRefill=()=>reject(new DOMException('PCM window decode aborted','AbortError'));
            });
          }
          if(tail&&start>=tail.startFrame&&start+count<=tail.startFrame+tail.channels[0].length)
            return {startFrame:start,channels:tail.channels.map(ch=>
              ch.slice(start-tail.startFrame,start-tail.startFrame+count))};
          return source.read(start,count,options);
        }};
      const waitFor=async(predicate,label)=>{
        const until=performance.now()+4000;
        while(!predicate()){
          if(performance.now()>until)throw Error('refill protocol timeout: '+label);
          await new Promise(resolve=>setTimeout(resolve,1));
        }
      };
      try{
        bridge=await createSourcePCMBridge({ctx,source:reader,
          sourceSampleRate:source.sampleRate,startFrame:10000,speed:1,
          processingMode:'raw',onEvent:event=>events.push(event)});
        const tailStart=Math.max(0,source.sourceFrames-65536);
        tail=await source.read(tailStart,source.sourceFrames-tailStart,
          {priority:'playback',windowFrames:65536});
        const analyser=ctx.createAnalyser();analyser.fftSize=1024;
        bridge.connect(analyser);analyser.connect(ctx.destination);
        await bridge.play();
        await waitFor(()=>abortRefill,'actual Worklet prefetch');
        const before=bridge.latest;
        const eventStart=events.length;
        operation=bridge.setLoopConfiguration(0,source.sourceFrames,true);
        await waitFor(()=>heldEndpoints===2,'both endpoint reads held');
        for(let i=1;i<=abortCount;i++){
          await waitFor(()=>refillReads>=i&&abortRefill,'controlled refill attempt '+i);
          abortRefill();abortRefill=null;
        }
        await waitFor(()=>events.slice(eventStart).some(e=>
          e.type==='window-accepted'&&e.start===firstRefill.start),'old refill accepted before loop');
        const preCommit={refillReads,heldEndpoints,
          needIds:events.filter(e=>e.type==='need-window').map(e=>e.refillId),
          loopAccepted:events.slice(eventStart).some(e=>e.type==='command-accepted'&&e.loopEnabled===true),
          fatal:events.filter(e=>e.type==='fatal-error').length,
          missingBefore:before?.missingFrames??null,
          missingAfter:bridge.latest?.missingFrames??null};
        releaseEndpoints();
        const ack=await operation;
        await waitFor(()=>events.some(e=>e.type==='render-applied'&&e.requestId===ack.requestId),
          'actual loop render');
        const applied=events.find(e=>e.type==='render-applied'&&e.requestId===ack.requestId);
        return {preCommit,applied,firstRefill};
      }finally{
        releaseEndpoints();
        abortRefill?.();
        bridge?.dispose();
        await operation?.catch(()=>{});
        source.dispose();await ctx.close();
      }
    },{encoded:mp3,abortCount});
    const refillDuringPreparation=await runRefillDuringPreparation(1);
    console.log('COMPRESSED_REFILL_DURING_PREPARATION '+JSON.stringify(refillDuringPreparation));
    assert.ok(refillDuringPreparation.preCommit.refillReads>=2);
    assert.equal(refillDuringPreparation.preCommit.heldEndpoints,2);
    assert.equal(refillDuringPreparation.preCommit.loopAccepted,false);
    assert.equal(refillDuringPreparation.preCommit.fatal,0);
    assert.equal(refillDuringPreparation.applied.loopEnabled,true);
    assert.equal(refillDuringPreparation.applied.running,true);

    const repeatPreemption=await runRefillDuringPreparation(2);
    console.log('COMPRESSED_REPEAT_REFILL_PREEMPTION '+JSON.stringify(repeatPreemption));
    assert.ok(repeatPreemption.preCommit.refillReads>=3);
    assert.equal(repeatPreemption.preCommit.heldEndpoints,2);
    assert.equal(repeatPreemption.preCommit.loopAccepted,false);
    assert.equal(repeatPreemption.preCommit.fatal,0);
    assert.ok(new Set(repeatPreemption.preCommit.needIds).size>=2,
      'real Worklet must release the cancelled ID and issue a new request');
    assert.equal(repeatPreemption.applied.loopEnabled,true);
    assert.equal(repeatPreemption.applied.running,true);

    // Measure the actual decoder+bridge path without artificial delays.
    const reuse=await page.evaluate(async encoded=>{
      const bytes=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0));
      const {createProgressiveAudioSource}=await import('./progressive-audio-source.mjs');
      const {createSourcePCMBridge}=await import('./source-pcm-bridge.mjs');
      const source=await createProgressiveAudioSource(new File([bytes],
        'progressive-probe.mp3',{type:'audio/mpeg'}));
      const ctx=new AudioContext({sampleRate:source.sampleRate});
      let bridge;
      const reads=[],receipts=new Map();
      const reader={sourceFrames:source.sourceFrames,channelCount:source.channelCount,
        async read(start,count,options){
          if(options?.windowFrames===8192)reads.push({start,count});
          return source.read(start,count,options);
        }};
      try{
        bridge=await createSourcePCMBridge({ctx,source:reader,
          sourceSampleRate:source.sampleRate,startFrame:30000,speed:0,
          processingMode:'pv',onEvent:e=>{
            if(e.type==='render-applied')receipts.set(e.requestId,e);
          }});
        const analyser=ctx.createAnalyser();
        analyser.fftSize=1024;
        bridge.connect(analyser);analyser.connect(ctx.destination);
        await bridge.play();
        const measure=async(a,b,enabled=true)=>{
          const count=reads.length,t=performance.now();
          const ack=await bridge.setLoopConfiguration(a,b,enabled);
          const acceptedMs=performance.now()-t;
          const deadline=performance.now()+3000;
          while(!receipts.has(ack.requestId)){
            if(performance.now()>deadline)throw Error('loop render receipt timed out');
            await new Promise(resolve=>setTimeout(resolve,1));
          }
          const render=receipts.get(ack.requestId);
          return {reads:reads.slice(count),acceptedMs,renderMs:performance.now()-t,
            missing:render.missingFramesInBlock,a:render.loopStartFrame,
            b:render.loopEndFrame,enabled:render.loopEnabled,running:render.running};
        };
        const b=source.sourceFrames;
        const initial=await measure(0,b);
        const changed=await measure(18000,b);
        const nearby=await measure(18001,b);
        await measure(18001,b,false);
        const reenabled=await measure(18001,b);
        return {initial,changed,nearby,reenabled,b};
      }finally{bridge?.dispose();source.dispose();await ctx.close();}
    },mp3);
    console.log('COMPRESSED_ENDPOINT_REUSE '+JSON.stringify(reuse));
    assert.equal(reuse.initial.reads.length,2);
    assert.equal(reuse.changed.reads.length,1);
    assert.equal(reuse.nearby.reads.length,0);
    assert.equal(reuse.reenabled.reads.length,0);
    for(const result of [reuse.initial,reuse.changed,reuse.nearby,reuse.reenabled]){
      assert.equal(result.b,reuse.b);
      assert.equal(result.enabled,true);
      assert.equal(result.running,true);
      assert.equal(result.missing,0);
    }
    assert.equal(reuse.reenabled.a,18001);

    // Real browser canvas: force the decoder to wait while zooming, then
    // inspect actual edge pixels during forward and reverse high-zoom pans.
    const edgeAudit=await page.evaluate(async()=>{
      const {createPlayerWaveEditor}=await import('./player-wave-editor.mjs');
      const root=document.createElement('div');
      root.style.cssText='position:fixed;left:-10000px;top:0;width:320px';
      document.body.append(root);
      const node=tag=>{const el=document.createElement(tag);root.append(el);return el;};
      const canvas=node('canvas');
      canvas.style.cssText='display:block;width:320px;height:120px';
      const zoomIn=node('button'),zoomOut=node('button');
      let position=30,release,readCount=0;
      const held=new Promise(resolve=>{release=resolve;});
      const source={sourceFrames:48000*120,maxReadFrames:32768,
        overviewPeaks:Array.from({length:96},()=>[-.95,.95]),
        async read(startFrame,frameCount){
          readCount++;
          await held;
          return {startFrame,channels:[new Float32Array(frameCount).fill(.2)]};
        }};
      const editor=createPlayerWaveEditor({canvas,wrap:root,
        overviewSelection:node('div'),markerA:node('button'),markerB:node('button'),
        zoomIn,zoomOut,zoomLabel:node('span'),
        getPosition:()=>position,onPosition:value=>{position=value;},
        onStart:()=>{},onAB:()=>({a:0,b:source.sourceFrames,enabled:false}),
        onScrubState:()=>{}});
      const edgePixels=()=>{
        const ctx=canvas.getContext('2d'),width=canvas.width,height=canvas.height;
        return [2,width-3].map(x=>{
          const data=ctx.getImageData(x,0,1,height).data;
          let count=0;
          for(let i=0;i<data.length;i+=4)
            if(data[i+1]>130&&data[i+2]>120&&data[i+1]>data[i]+35)count++;
          return count;
        });
      };
      try{
        editor.setSource(source,48000);
        for(let i=0;i<10;i++)zoomIn.click();
        const pending={busy:canvas.getAttribute('aria-busy'),pixels:edgePixels()};
        release();
        const until=performance.now()+5000;
        while(canvas.getAttribute('aria-busy')!=='false'){
          if(performance.now()>until)throw Error('fine edge read timeout');
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        // Allow the bounded guard read to settle before moving.
        await new Promise(resolve=>setTimeout(resolve,100));
        const span=editor.spanFrames,ready=edgePixels();
        const scrub=[];
        for(const direction of [1,-1]){
          position=30+direction*span/4/48000;
          editor.refresh(true);
          scrub.push({direction,pixels:edgePixels(),busy:canvas.getAttribute('aria-busy')});
        }
        return {pending,ready,scrub,span,readCount};
      }finally{
        release();editor.setSource(null,48000);root.remove();
      }
    });
    console.log('U01_REAL_CANVAS_EDGE '+JSON.stringify(edgeAudit));
    assert.equal(edgeAudit.pending.busy,'true');
    assert.ok(edgeAudit.pending.pixels.every(count=>count>=50),
      'unread high-zoom edges must temporarily show the measured coarse waveform: '+
      JSON.stringify(edgeAudit.pending));
    for(const pixels of [edgeAudit.ready,...edgeAudit.scrub.map(s=>s.pixels)])
      assert.ok(pixels.every(count=>count>0&&count<10),
        'fine edge pixels must remain narrow and visible: '+JSON.stringify(pixels));
    assert.ok(edgeAudit.scrub.every(s=>s.busy==='false'),
      'short forward/reverse moves must be covered by fine guard data');


    // At this position the initial 65,536-frame playback window starts at 0.
    // An A=0 endpoint uses a much smaller window with that same start. Keep
    // subsequent moving refills held so a quick refill cannot mask truncation.
    const preserved=await page.evaluate(async encoded=>{
      const bytes=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0));
      const {createProgressiveAudioSource}=await import('./progressive-audio-source.mjs');
      const {createSourcePCMBridge}=await import('./source-pcm-bridge.mjs');
      const results=[];
      for(const processingMode of ['raw','pv']){
        const source=await createProgressiveAudioSource(new File([bytes],
          'progressive-probe.mp3',{type:'audio/mpeg'}));
        const ctx=new AudioContext({sampleRate:source.sampleRate});
        let bridge,hold=false,release;
        const gate=new Promise(resolve=>{release=resolve;});
        const events=[];
        const reader={sourceFrames:source.sourceFrames,channelCount:source.channelCount,
          async read(start,count,options){
            if(hold&&options?.windowFrames===65536)await gate;
            return source.read(start,count,options);
          }};
        const waitFor=async predicate=>{
          const deadline=performance.now()+3000;
          while(!predicate()){
            if(performance.now()>deadline)throw Error('preserved window render timeout');
            await new Promise(resolve=>setTimeout(resolve,1));
          }
        };
        try{
          bridge=await createSourcePCMBridge({ctx,source:reader,
            sourceSampleRate:source.sampleRate,startFrame:10000,
            speed:processingMode==='pv'?0:1,processingMode,
            onEvent:e=>events.push(e)});
          const analyser=ctx.createAnalyser();analyser.fftSize=1024;
          bridge.connect(analyser);analyser.connect(ctx.destination);
          hold=true;
          await bridge.play();
          await waitFor(()=>bridge.latest?.renderedFrames>=4096);
          const initial=bridge.latest;
          const ack=await bridge.setLoopConfiguration(0,source.sourceFrames,true);
          await waitFor(()=>events.some(e=>e.type==='render-applied'&&e.requestId===ack.requestId));
          const applied=events.find(e=>e.type==='render-applied'&&e.requestId===ack.requestId);
          await waitFor(()=>bridge.latest?.renderedFrames>initial.renderedFrames+2048);
          const later=bridge.latest;
          const pcm=new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(pcm);
          results.push({processingMode,initial,applied,later,
            rms:Math.sqrt(pcm.reduce((sum,x)=>sum+x*x,0)/pcm.length)});
        }finally{
          release();
          bridge?.dispose();source.dispose();await ctx.close();
        }
      }
      return results;
    },mp3);
    console.log('COMPRESSED_PLAYBACK_WINDOW_PRESERVED '+JSON.stringify(preserved));
    for(const result of preserved){
      assert.ok(result.applied.sourceFrame>=8192&&result.applied.sourceFrame<60000);
      assert.equal(result.applied.loopEnabled,true);
      assert.equal(result.applied.running,true);
      assert.equal(result.applied.missingFramesInBlock,0);
      assert.equal(result.later.missingFrames,result.initial.missingFrames);
      assert.ok(result.rms>.001,result.processingMode+' output must remain audible PCM');
    }


    // Real tiny WAV files through the actual progressive reader AND default
    // player, rather than selecting a tiny interval from a long source.
    const shortPage=await browser.newPage(),shortErrors=[];
    await installTestAudioSilenceGuardForPage(shortPage);
    shortPage.on('pageerror',e=>shortErrors.push(e.message));
    await shortPage.evaluateOnNewDocument(()=>{
      window.__shortSourceEvents=[];
      const Native=window.AudioWorkletNode;
      window.AudioWorkletNode=class extends Native{
        constructor(ctx,name,options){
          super(ctx,name,options);
          if(name!=='audio-lab-source-pcm')return;
          const frames=options.processorOptions.sourceFrames;
          this.port.addEventListener('message',({data})=>{
            window.__shortSourceEvents.push({frames,...data});
          });
          this.port.start();
          this.addEventListener('processorerror',()=>{
            window.__shortSourceEvents.push({frames,type:'processorerror'});
          });
        }
      };
    });
    await shortPage.goto(`http://127.0.0.1:${port}/`,{
      waitUntil:'domcontentloaded',timeout:20000
    });
    await shortPage.waitForFunction(()=>document.documentElement.dataset.fwBoot==='ready',
      {timeout:20000});
    const shortResults=[];
    for(const frames of [1,64,4095,4096]){
      const name='short-'+frames+'.wav';
      const decoded=await shortPage.evaluate(async({frames,name})=>{
        const rate=48000,bytes=new ArrayBuffer(44+frames*4),v=new DataView(bytes);
        const str=(offset,s)=>{for(let i=0;i<s.length;i++)v.setUint8(offset+i,s.charCodeAt(i));};
        str(0,'RIFF');v.setUint32(4,bytes.byteLength-8,true);str(8,'WAVE');
        str(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);
        v.setUint16(22,2,true);v.setUint32(24,rate,true);v.setUint32(28,rate*4,true);
        v.setUint16(32,4,true);v.setUint16(34,16,true);
        str(36,'data');v.setUint32(40,frames*4,true);
        for(let i=0;i<frames;i++){
          v.setInt16(44+i*4,8192+i%1024,true);
          v.setInt16(46+i*4,-4096-i%512,true);
        }
        const file=new File([bytes],name,{type:'audio/wav'});
        const {createProgressiveAudioSource}=await import('./progressive-audio-source.mjs');
        const source=await createProgressiveAudioSource(file);
        try{
          const range=await source.read(0,frames,{priority:'playback'});
          const exact=range.channels.every((channel,c)=>channel.length===frames&&
            channel.every((sample,i)=>sample===(c?(-4096-i%512)/32768:
              (8192+i%1024)/32768)));
          const transfer=new DataTransfer();transfer.items.add(file);
          const input=document.querySelector('#audio-file');
          input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
          return {frames:source.sourceFrames,channels:source.channelCount,
            rate:source.sampleRate,exact};
        }finally{source.dispose();}
      },{frames,name});
      assert.deepEqual(decoded,{frames,channels:2,rate:48000,exact:true});
      await shortPage.waitForFunction(name=>document.querySelector('#file-meta')?.textContent
        .includes(name)&&!document.querySelector('#play-main')?.disabled,
        {timeout:10000},name);
      await shortPage.waitForFunction(frames=>
        Number(document.querySelector('#player-loop-a').value)===0&&
        Number(document.querySelector('#player-loop-b').value)===frames&&
        Number(document.querySelector('#wave').dataset.overviewBins)===Math.min(2048,frames),
        {timeout:10000},frames);
      await shortPage.click('#play-main');
      await shortPage.waitForFunction(frames=>window.__shortSourceEvents.some(e=>
        e.frames===frames&&e.type==='progress'&&e.processingMode==='pv'&&
        e.running&&e.renderedFrames>=4096),{timeout:15000},frames);
      const result=await shortPage.evaluate(frames=>{
        const events=window.__shortSourceEvents.filter(e=>e.frames===frames);
        const progress=events.filter(e=>e.type==='progress').at(-1);
        return {frames,progress,errors:events.filter(e=>
          ['error','fatal-error','processorerror','underrun'].includes(e.type)),
          muted:window.__audioSilenceAudit.audioOutputMuteGains,
          overviewBins:Number(document.querySelector('#wave').dataset.overviewBins)};
      },frames);
      assert.equal(result.progress.loopStartFrame,0);
      assert.equal(result.progress.loopEndFrame,frames);
      assert.equal(result.progress.loopEnabled,true);
      assert.ok(result.progress.sourceFrame>=0&&result.progress.sourceFrame<frames);
      assert.equal(result.progress.missingFrames,0);
      assert.deepEqual(result.errors,[]);
      assert.ok(result.muted.length>0&&result.muted.every(v=>v===0));
      shortResults.push(result);
      await shortPage.click('#play-main');
      await shortPage.waitForFunction(()=>document.querySelector('#granular-optin-status')
        ?.dataset.renderRunning==='false',{timeout:10000});
    }
    console.log('SHORT_SOURCE_REAL_FILE_PV '+JSON.stringify(shortResults.map(r=>({
      frames:r.frames,range:[r.progress.loopStartFrame,r.progress.loopEndFrame],
      position:r.progress.sourceFrame,rendered:r.progress.renderedFrames,
      missing:r.progress.missingFrames,overviewBins:r.overviewBins,muted:r.muted,
      errors:r.errors
    }))));
    assert.deepEqual(shortErrors,[]);
    await shortPage.close();

    assert.deepEqual(errors,[]);
  }finally{
    await cleanupTestProcesses(browser,[server],'progressive source test server');
  }
});
