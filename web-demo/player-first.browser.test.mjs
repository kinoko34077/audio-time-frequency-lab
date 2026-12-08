import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {readFile,mkdtemp,open,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import {cleanupTestProcesses} from "./test-process-cleanup.mjs";

const recording=path.resolve("web-demo/test-fixtures/meta-piano-a0-cc0-3s-48khz.wav");
const siteRoot=path.resolve(process.env.AUDIO_LAB_TEST_SITE||"_site");
const python=process.env.PYTHON_BIN||
  (process.platform==="win32"?"python":"python3");

// Check actual paint geometry during an already-running transport test,
// not only its internal source frame or a separate stationary mock.
async function samplePlaybackProjection(page,label,count){
  const rows=await page.evaluate(async count=>{
    const rows=[];
    const readTime=selector=>{
      const [m,s]=document.querySelector(selector).textContent.split(":").map(Number);
      return m*60+s;
    };
    for(let i=0;i<count;i++){
      await new Promise(requestAnimationFrame);
      const detail=document.querySelector("#wave-detail"),overview=document.querySelector("#wave"),
        head=document.querySelector("#playhead");
      const c=detail.getBoundingClientRect(),o=overview.getBoundingClientRect(),h=head.getBoundingClientRect();
      const frame=Number(detail.getAttribute("aria-valuenow")),max=Number(detail.getAttribute("aria-valuemax")),
        span=Number(detail.dataset.spanFrames),fraction=parseFloat(head.style.left)/100;
      const ticks=[...document.querySelectorAll(".wave-detail-ruler [data-source-frame]")];
      const errors=ticks.map(t=>{
        const r=t.getBoundingClientRect();
        return Math.abs(r.left+r.width/2-c.left-c.width*(.5+(Number(t.dataset.sourceFrame)-frame)/span));
      });
      rows.push({frame,speed:Number(document.querySelector("#granular-optin-status").dataset.renderSpeed),
        frameError:Math.abs(frame-Math.min(max,Math.round((max+1)*fraction))),
        headError:Math.abs(h.left+h.width/2-o.left-o.width*fraction),
        clockError:Math.abs(readTime("#elapsed")-readTime("#duration")*fraction),
        rulerError:Math.max(0,...errors),ticks:ticks.length});
    }
    return rows;
  },count);
  assert.ok(rows.every(r=>r.frameError<=1&&r.headError<=1.5&&r.clockError<=.051&&
    r.rulerError<=1.5&&r.ticks>0),label+" projection: "+JSON.stringify(rows));
  console.log("S1_REAL_PLAYBACK_PROJECTION "+JSON.stringify({label,rows}));
  return rows;
}

test("R4 default page: play recorded song, set precise A/B and speed/pitch, open settings without reset",async()=>{
  const port=18771;
  const server=spawn(python,["-m","http.server",String(port),"--bind","127.0.0.1"],{
    cwd:siteRoot,stdio:"ignore"
  });
  let browser;
  try{
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required", "--mute-audio"]
    });
    const page=await browser.newPage(),errors=[];
    page.on("pageerror",err=>errors.push(err.message));
    await page.evaluateOnNewDocument(()=>{
      const Native=window.AudioWorkletNode;
      window.AudioWorkletNode=class extends Native{
        constructor(ctx,name,options){
          super(ctx,name,options);
          if(name==="audio-lab-source-pcm")window.__loopTestPort=this.port;
        }
      };
    });
    await page.goto("http://127.0.0.1:"+port+"/?model=granular",{waitUntil:"domcontentloaded",timeout:20000});
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",{timeout:20000});
    assert.equal(await page.$eval("body",el=>el.dataset.mainTab),"player");
    assert.equal(await page.$eval("#main-tab-player",el=>el.getAttribute("aria-selected")),"true");
    assert.equal(await page.$eval("#granular-optin-controls",el=>el.hidden),false);
    assert.equal(await page.$eval("#audio-lab",el=>getComputedStyle(el).display),"none");
    await (await page.$("#audio-file")).uploadFile(recording);
    await page.waitForFunction(()=>document.querySelector("#file-meta")?.textContent
      .includes("meta-piano-a0-cc0-3s-48khz.wav"),{timeout:20000});
    await page.waitForSelector("#play-main:not([disabled])",{timeout:10000});
    assert.equal(await page.$eval("#player-loop-controls",el=>el.hidden),false);
    await page.setViewport({width:390,height:844,deviceScaleFactor:1});
    const transport=await page.evaluate(()=>({
      playText:document.querySelector("#play-main").textContent.trim(),
      playIcon:Boolean(document.querySelector("#play-main svg[data-transport-icon]")),
      playTitle:document.querySelector("#play-main").title,
      backDisabled:document.querySelector("#seek-backward").disabled,
      forwardDisabled:document.querySelector("#seek-forward").disabled,
      stopHidden:document.querySelector("#stop").hidden,
      dryHidden:document.querySelector("#play-dry").hidden,
      loopCheckboxHidden:document.querySelector("#player-loop-enabled").hidden,
      loopPressed:document.querySelector("#player-loop-toggle").getAttribute("aria-pressed"),
      transportHeight:document.querySelector("#shared-transport>.actions").getBoundingClientRect().height,
      playHeight:document.querySelector("#play-main").getBoundingClientRect().height,
      skipHeight:document.querySelector("#seek-backward").getBoundingClientRect().height
    }));
    assert.deepEqual(transport,{playText:"",playIcon:true,playTitle:"再生",backDisabled:false,
      forwardDisabled:false,stopHidden:true,dryHidden:true,
      loopCheckboxHidden:true,loopPressed:"true",transportHeight:40,
      playHeight:40,skipHeight:40});
    await page.click("#player-loop-toggle");
    assert.equal(await page.$eval("#player-loop-toggle",el=>el.getAttribute("aria-pressed")),"false",
      "Loop responds to the tap without waiting for a possible double tap");
    await page.click("#player-loop-toggle");
    await page.click("#player-marker-toggle");
    assert.equal(await page.$eval("#player-marker-toggle",el=>el.dataset.markCount),"1",
      "Mark responds immediately");
    const markBox=await page.$eval("#player-marker-toggle",el=>{const r=el.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};});
    await page.mouse.move(markBox.x,markBox.y);await page.mouse.down();
    await new Promise(resolve=>setTimeout(resolve,600));await page.mouse.up();
    assert.equal(await page.$eval("#player-marker-toggle",el=>el.dataset.markCount),"0",
      "long press clears markers without also firing the single tap");
    await page.mouse.move(markBox.x,markBox.y);await page.mouse.down();
    await page.mouse.move(markBox.x+100,markBox.y);await page.mouse.up();
    assert.equal(await page.$eval("#player-marker-toggle",el=>el.dataset.markCount),"0",
      "dragging outside cancels the tap");
    await page.click("#player-marker-toggle");
    await page.click("#player-marker-toggle");
    assert.equal(await page.$eval("#player-marker-toggle",el=>el.dataset.markCount),"0");
    await page.evaluate(()=>{
      const set=(id,value)=>{const e=document.getElementById(id);e.value=value;
        e.dispatchEvent(new Event("change",{bubbles:true}));};
      set("player-loop-a",1000);set("player-loop-b",100000);
    });
    await page.click("#player-loop-a-now");
    assert.equal(await page.$eval("#player-loop-a",el=>el.value),"0",
      "A responds immediately at the captured position");
    await page.click("#player-loop-b-now");
    assert.equal(await page.$eval("#player-loop-b",el=>el.value),"1",
      "B responds immediately at the captured position");
    await page.evaluate(()=>{const e=document.getElementById("player-loop-b");
      e.value=e.max;e.dispatchEvent(new Event("change",{bubbles:true}));});
    const movedIcons=await page.evaluate(()=>{
      const actions=document.querySelector("#shared-transport");
      document.querySelector("#model-transport-host").appendChild(actions);
      const sizes={play:getComputedStyle(document.querySelector(
        "#model-transport-host #play-main svg")).width,
        skip:getComputedStyle(document.querySelector(
          "#model-transport-host #seek-backward svg")).width};
      document.querySelector("#player-actions-slot").appendChild(actions);
      return sizes;
    });
    assert.deepEqual(movedIcons,{play:"30px",skip:"24px"},
      "shared transport icons stay compact when reparented into the model tab");
    await page.setViewport({width:800,height:600,deviceScaleFactor:1});
    const holdTransport=async(selector,speed)=>{
      const before=Number(await page.$eval("#wave-detail",node=>
        node.getAttribute("aria-valuenow")));
      const box=await page.$eval(selector,node=>{
        const r=node.getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2};
      });
      await page.mouse.move(box.x,box.y);
      await page.mouse.down();
      try{
        await page.waitForFunction(({speed,before})=>{
          const rendered=Number(document.querySelector("#wave-detail")
            ?.getAttribute("aria-valuenow"));
          return document.querySelector("#granular-optin-status")
              ?.dataset.renderSpeed===String(speed)&&
            (speed>0?rendered>before+1000:rendered<before-1000);
        },{timeout:5000},{speed,before});
        const paint=await samplePlaybackProjection(page,speed>0?"forward":"reverse",4);
        assert.ok(paint.some(row=>row.speed===speed),"projection measured while signed transport runs");
      }finally{await page.mouse.up();}
      await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
        ?.dataset.renderRunning!=="true",{timeout:5000});
    };
    await holdTransport("#seek-forward",4);
    assert.equal(await page.$eval("#granular-speed-value",node=>node.dataset.canonicalValue),"1",
      "held 4x forward transport does not overwrite the configured speed");
    await holdTransport("#seek-backward",-4);
    assert.equal(await page.$eval("#granular-speed-value",node=>node.dataset.canonicalValue),"1",
      "held 4x reverse transport does not overwrite the configured speed");
    // U10: the actual Worklet must use 4x the configured magnitude, not
    // the old fixed +/-4. The forward/back buttons retain source direction.
    const setConfiguredSpeed=value=>page.$eval("#granular-speed-value",(el,value)=>{
      el.value=String(value);el.dispatchEvent(new Event("change",{bubbles:true}));
    },value);
    const centerSource=async()=>{
      await page.$eval("#wave",el=>el.scrollIntoView({block:"center"}));
      const r=await page.$eval("#wave",el=>{
        const b=el.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};
      });
      await page.mouse.click(r.x,r.y);
      await page.waitForFunction(()=>{
        const c=document.querySelector("#wave-detail");
        const p=Number(c.getAttribute("aria-valuenow")),n=Number(c.getAttribute("aria-valuemax"));
        return p>n*.3&&p<n*.7;
      },{timeout:5000});
    };
    for(const [configured,magnitude] of [[.5,2],[-.75,3],[3,8]]){
      await setConfiguredSpeed(configured);
      for(const [selector,direction] of [["#seek-forward",1],["#seek-backward",-1]]){
        await centerSource();
        await holdTransport(selector,direction*magnitude);
        assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),String(configured));
      }
    }
    await setConfiguredSpeed(1);
    console.log("U10_RELATIVE_SHUTTLE actualWorklet=+/-2,+/-3,+/-8 canonicalRestored=true");

    await page.click("#player-loop-toggle");
    await page.waitForFunction(()=>document.querySelector("#player-loop-toggle")
      ?.getAttribute("aria-pressed")==="false",{timeout:2000});
    assert.equal(await page.$eval("#player-loop-enabled",el=>el.checked),false);
    await new Promise(resolve=>setTimeout(resolve,180));
    const loopOffColor=await page.$eval("#player-loop-toggle",
      el=>getComputedStyle(el).backgroundColor);
    await page.click("#player-loop-toggle");
    await page.waitForFunction(()=>document.querySelector("#player-loop-toggle")
      ?.getAttribute("aria-pressed")==="true",{timeout:2000});
    await new Promise(resolve=>setTimeout(resolve,180));
    assert.notEqual(await page.$eval("#player-loop-toggle",
      el=>getComputedStyle(el).backgroundColor),loopOffColor,
      "Loop state is visible by button color as well as aria-pressed");
    await page.click("#player-marker-toggle");
    await page.waitForFunction(()=>document.querySelector("#player-marker-toggle")
      ?.dataset.markCount==="1",{timeout:2000});
    await new Promise(resolve=>setTimeout(resolve,180));
    const markedColor=await page.$eval("#player-marker-toggle",
      el=>getComputedStyle(el).backgroundColor);
    assert.equal(await page.$eval("#player-marker-toggle",
      el=>el.getAttribute("aria-pressed")),"true");
    await page.click("#player-marker-toggle");
    await page.waitForFunction(()=>document.querySelector("#player-marker-toggle")
      ?.dataset.markCount==="0",{timeout:2000});
    await new Promise(resolve=>setTimeout(resolve,180));
    assert.notEqual(await page.$eval("#player-marker-toggle",
      el=>getComputedStyle(el).backgroundColor),markedColor,
      "Mark state is visible by button color as well as its count");
    const sourceRate=Number((await page.$eval("#file-meta",el=>el.textContent)).match(/(\d+)Hz/)?.[1]);
    assert.ok(sourceRate>=8000);
    await page.evaluate(()=>{
      const set=(id,value)=>{
        const el=document.getElementById(id);
        el.value=value;el.dispatchEvent(new Event("change",{bubbles:true}));
      };
      set("granular-speed-value","0");
      set("granular-pitch-value","7.1234");
      set("player-loop-a","1000");
      set("player-loop-b","3000");
    });
    assert.equal(await page.$eval("#player-loop-a",el=>el.value),"1000");
    assert.equal(await page.$eval("#player-loop-b",el=>el.value),"3000");
    assert.equal(await page.$eval("#granular-pitch-value",el=>el.dataset.canonicalValue),"7.1234");
    await page.click("#play-main");
    await page.waitForFunction(()=>document.querySelector("#rt-telemetry")?.dataset.pcmTransport
      ==="granular-experimental",{timeout:20000});
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderPitch==="7.1234"&&document.querySelector("#granular-optin-status")
      ?.dataset.renderRunning==="true",{timeout:20000});
    const playingSummary=await page.$eval("#audio-state-summary",element=>({
      screenReaderOnly:element.classList.contains("sr-only"),
      rowHeight:element.closest(".audio-status-row").getBoundingClientRect().height,
      text:element.textContent
    }));
    assert.equal(playingSummary.screenReaderOnly,true,
      "normal playback state remains accessible without duplicating the transport label");
    assert.equal(playingSummary.rowHeight,0,
      "normal playback status does not consume player space");
    const starts=await page.$eval("#rt-telemetry",el=>Number(el.dataset.pcmNodeStarts));
    assert.equal(starts,1);
    // Real user function (R4), not another R2 quality benchmark: a single
    // primary button pauses and resumes without destroying the player or
    // losing pitch/tempo, A/B bounds or the canonical source position.
    await page.evaluate(()=>{
      const speed=document.getElementById("granular-speed-value");
      speed.value="1";speed.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderRunning==="true",{timeout:15000});
    const scratchBox=await page.$eval("#wave-detail",element=>{
      const rect=element.getBoundingClientRect();
      return {x:rect.x+rect.width*.6,y:rect.y+rect.height/2};
    });
    await page.mouse.move(scratchBox.x,scratchBox.y);
    await page.mouse.down();
    await page.mouse.move(scratchBox.x-36,scratchBox.y,{steps:4});
    await page.mouse.up();
    await page.waitForFunction(()=>{
      const speed=Number(document.querySelector("#granular-optin-status")
        ?.dataset.renderSpeed);
      return Number.isFinite(speed)&&Math.abs(speed-1)>.02;
    },{timeout:3000});
    await page.click("#seek-forward");
    await page.waitForFunction(()=>Math.abs(Number(document.querySelector(
      "#granular-optin-status")?.dataset.renderSpeed)-1)<.001,{timeout:3000});
    assert.equal(await page.$eval("#granular-optin-status",
      element=>element.dataset.renderSpeed),"1",
      "a skip during scrub return restores the saved playback rate");
    // Browser visibility is a real tab transition, not a synthetic event.
    // Audio must return to the saved speed even when display RAF stops.
    const backgroundTab=await browser.newPage();
    try{
      await backgroundTab.goto("about:blank");
      await page.bringToFront();
      await page.evaluate(()=>{
        window.__backgroundScrubProgress=[];
        const port=window.__loopTestPort;
        port.addEventListener("message",event=>{
          const data=event.data;
          if(data?.type==="progress"&&document.hidden)
            window.__backgroundScrubProgress.push({speed:data.speed,frame:data.sourceFrame,
              missing:data.missingFrames});
        });
        port.start();
      });
      const rect=await page.$eval("#wave-detail",el=>{
        const r=el.getBoundingClientRect();return {x:r.x+r.width*.6,y:r.y+r.height*.65};
      });
      await page.mouse.move(rect.x,rect.y);await page.mouse.down();
      await page.mouse.move(rect.x-32,rect.y,{steps:4});
      await page.waitForFunction(()=>Number(document.querySelector(
        "#granular-optin-status")?.dataset.renderSpeed)===0,{timeout:3000});
      await page.mouse.up();
      await backgroundTab.bringToFront();
      await page.waitForFunction(()=>document.hidden&&
        window.__backgroundScrubProgress.some(p=>p.speed===1),
        {polling:50,timeout:5000});
      const evidence=await page.evaluate(()=>{
        const progress=window.__backgroundScrubProgress;
        const first=progress.findIndex(p=>p.speed===1);
        return {hidden:document.hidden,first:progress[first],last:progress.at(-1),
          canonical:document.querySelector("#granular-speed-value").dataset.canonicalValue,
          running:document.querySelector("#granular-optin-status").dataset.renderRunning,
          starts:Number(document.querySelector("#rt-telemetry").dataset.pcmNodeStarts)};
      });
      assert.equal(evidence.hidden,true);
      assert.equal(evidence.first.speed,1);assert.equal(evidence.last.speed,1);
      assert.equal(evidence.canonical,"1");assert.equal(evidence.running,"true");
      assert.equal(evidence.starts,starts);
      console.log("BACKGROUND_SCRUB_RESTORE",JSON.stringify(evidence));
    }finally{
      await page.bringToFront();await backgroundTab.close();
    }
    // U2: audit the actual visible canvas during 28 browser animation frames.
    // Resizing either backing dimension on each moving frame discards pixels
    // and creates a paint hitch even when the audio Worklet is continuous.
    const waveDraw=await page.evaluate(async()=>{
      const canvas=document.getElementById("wave-detail");
      const proto=HTMLCanvasElement.prototype;
      const width=Object.getOwnPropertyDescriptor(proto,"width");
      const height=Object.getOwnPropertyDescriptor(proto,"height");
      let resets=0;const samples=[];
      Object.defineProperty(proto,"width",{...width,set(value){
        if(this===canvas)resets++;
        return width.set.call(this,value);
      }});
      Object.defineProperty(proto,"height",{...height,set(value){
        if(this===canvas)resets++;
        return height.set.call(this,value);
      }});
      try{
        await new Promise(resolve=>{
          let count=0;
          const frame=()=>{
            samples.push(Number(canvas.getAttribute("aria-valuenow")));
            if(++count>=28)resolve();
            else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        });
        return {resets,distinctFrames:new Set(samples).size};
      }finally{
        Object.defineProperty(proto,"width",width);
        Object.defineProperty(proto,"height",height);
      }
    });
    assert.equal(waveDraw.resets,0,
      "moving fixed-head waveform must not reset same-sized canvas backing on every paint");
    assert.ok(waveDraw.distinctFrames>=8,
      "browser must visibly update the source-frame head during actual audio: "+
      JSON.stringify(waveDraw));
    console.log("U2_REAL_CANVAS_PAINT "+JSON.stringify(waveDraw));
    const loopPaint=await samplePlaybackProjection(page,"forward-loop",16);
    assert.ok(loopPaint.some((row,index)=>index>0&&row.speed>0&&row.frame<loopPaint[index-1].frame),
      "measure a real forward loop wrap rather than only stationary source geometry: "+JSON.stringify(loopPaint));
    // A previously emitted "playing" warning can outlive actual transport.
    // Exercise real Worklet pause/resume with the stale warning retained.
    await page.evaluate(()=>{
      const status=document.querySelector("#status");
      status.dataset.kind="warning";
      status.textContent="再生中。警告の詳細は保持されています。";
    });
    await page.waitForFunction(()=>{
      const summary=document.querySelector("#audio-state-summary");
      return summary?.dataset.kind==="warning"&&
        summary.textContent.includes("警告の詳細は保持されています。");
    },{timeout:4000});
    await page.click("#play-main");
    await page.waitForFunction(()=>document.querySelector("#play-main")
      ?.getAttribute("aria-label")==="再生"&&
      document.querySelector("#granular-optin-status")?.dataset.renderRunning==="false",
      {timeout:15000});
    await page.waitForFunction(()=>document.querySelector("#audio-state-summary")
      ?.textContent.startsWith("一時停止中"),{timeout:4000});
    assert.ok(!await page.$eval("#audio-state-summary",
      el=>el.textContent.includes("一時停止中 · 再生中")),
      "stale playing warning cannot mask an actual Worklet pause");
    const paused=await page.evaluate(()=>({
      frame:Number(document.querySelector("#wave-detail")?.getAttribute("aria-valuenow")),
      speed:document.querySelector("#granular-speed-value")?.dataset.canonicalValue,
      pitch:document.querySelector("#granular-pitch-value")?.dataset.canonicalValue,
      a:document.querySelector("#player-loop-a")?.value,
      b:document.querySelector("#player-loop-b")?.value,
      worklets:Number(document.querySelector("#rt-telemetry")?.dataset.pcmNodeStarts),
      media:navigator.mediaSession?.playbackState
    }));
    await new Promise(resolve=>setTimeout(resolve,100));
    const still=Number(await page.$eval("#wave-detail",
      e=>e.getAttribute("aria-valuenow")));
    assert.ok(Math.abs(still-paused.frame)<=2,{paused,still});
    assert.equal(paused.worklets,starts);
    assert.equal(paused.speed,"1");
    assert.equal(paused.pitch,"7.1234");
    assert.equal(paused.a,"1000");
    assert.equal(paused.b,"3000");
    if(paused.media)assert.equal(paused.media,"paused");
    await page.click("#play-main");
    await page.waitForFunction(()=>document.querySelector("#play-main")
      ?.getAttribute("aria-label")==="一時停止"&&
      document.querySelector("#granular-optin-status")?.dataset.renderRunning==="true",
      {timeout:15000});
    await page.waitForFunction(()=>document.querySelector("#audio-state-summary")
      ?.textContent.startsWith("再生中"),{timeout:4000});
    assert.equal(await page.$eval("#rt-telemetry",
      el=>Number(el.dataset.pcmNodeStarts)),starts,
      "main pause/resume must reuse the identical audio worklet");
    assert.equal(await page.$eval("#granular-pitch-value",e=>e.dataset.canonicalValue),"7.1234");
    await page.evaluate(()=>{
      const speed=document.getElementById("granular-speed-value");
      speed.value="0";speed.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderRunning==="true",{timeout:10000});
    await page.evaluate(()=>{
      const a=document.getElementById("player-loop-a");
      // Grow the interval's end first; a transient A>=B is invalid by contract.
      const b=document.getElementById("player-loop-b");
      b.value="12000";b.dispatchEvent(new Event("change",{bubbles:true}));
      a.value="8000";a.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.waitForFunction(()=>document.querySelector("#player-loop-hint")
      ?.textContent.includes("反映が完了"),{timeout:20000});
    assert.equal(await page.$eval("#player-loop-a",el=>el.value),"8000");
    assert.equal(await page.$eval("#player-loop-b",el=>el.value),"12000");
    const renderedLoop=await page.$eval("#granular-optin-status",el=>({
      a:Number(el.dataset.renderLoopStart),b:Number(el.dataset.renderLoopEnd),
      enabled:el.dataset.renderLoopEnabled
    }));
    assert.deepEqual(renderedLoop,{a:8000,b:12000,enabled:"true"},
      "completion must describe the latest interval in a real output block");
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderSpeed==="0",{timeout:5000});
    const zeroPaint=await samplePlaybackProjection(page,"zero",4);
    assert.ok(zeroPaint.every(row=>row.speed===0&&Math.abs(row.frame-zeroPaint[0].frame)<=1),
      "real zero-speed source and projection remain fixed");
    // Voice Memos / AudioStretch interaction: a stationary central head,
    // a separately navigable overview, and zoomed sound under the finger.
    const centerAlignment=await page.$eval(".wave-center-head",el=>{
      const head=el.getBoundingClientRect(),wrap=el.parentElement.getBoundingClientRect();
      return Math.abs(head.left+head.width/2-(wrap.left+wrap.width/2));
    });
    assert.ok(centerAlignment<=2,"central playhead must remain stationary and centered");
    assert.equal(await page.$eval("#wave-detail",el=>getComputedStyle(el).touchAction),"none");
    const wave=await page.$eval("#wave-detail",el=>{
      const r=el.getBoundingClientRect();
      return {x:r.x,y:r.y,width:r.width,height:r.height};
    });
    assert.ok(wave.width>220&&wave.height>160,"large detailed waveform is visible");
    const initialSpan=await page.$eval("#wave-zoom-label",el=>el.textContent);
    await page.evaluate(()=>{
      window.__r4SeekCount=0;
      window.__r4NativePost=MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage=function(msg,...args){
        if(msg?.type==="seek-window")window.__r4SeekCount++;
        return window.__r4NativePost.call(this,msg,...args);
      };
    });
    await page.click("#wave-zoom-in");
    await page.click("#wave-zoom-in");
    const zoomSeekCount=await page.evaluate(()=>{
      MessagePort.prototype.postMessage=window.__r4NativePost;
      return window.__r4SeekCount;
    });
    assert.equal(zoomSeekCount,0,
      "centered visual zoom must not send an audible PCM seek/reset");
    assert.notEqual(await page.$eval("#wave-zoom-label",el=>el.textContent),initialSpan,
      "zoom controls must change the source-time viewport");
    await page.$eval("#wave-detail",el=>el.scrollIntoView({block:"center"}));
    const editingWave=await page.$eval("#wave-detail",el=>{
      const r=el.getBoundingClientRect();
      return {x:r.x,y:r.y,width:r.width,height:r.height};
    });
    const bHandle=await page.$eval("#wave-b-marker",el=>{
      const r=el.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2,visible:!el.hidden};
    });
    assert.ok(bHandle.visible,"B handle should be in the zoomed viewport");
    const bTarget=await page.evaluate(({x,y})=>{
      const e=document.elementFromPoint(x,y);
      return {id:e?.id,tag:e?.tagName,cls:e?.className};
    },{x:bHandle.x,y:bHandle.y});
    assert.equal(bTarget.id,"wave-detail",
      "physical B drag must hit the editable waveform, not an overlapping panel: "+JSON.stringify(bTarget));
    await page.evaluate(()=>{
      window.__r4PointerTrace=[];
      const wave=document.querySelector("#wave-detail");
      for(const type of ["pointerdown","pointermove","pointerup"])
        wave.addEventListener(type,event=>window.__r4PointerTrace.push({
          type,target:event.target?.id,x:event.clientX,y:event.clientY,
          buttons:event.buttons,pointerId:event.pointerId,
          captured:wave.hasPointerCapture(event.pointerId)
        }),true);
    });
    await page.mouse.move(bHandle.x,bHandle.y);
    await page.mouse.down();
    await page.mouse.move(bHandle.x+55,bHandle.y,{steps:6});
    await page.mouse.up();
    try{
      await page.waitForFunction(()=>Number(document.querySelector("#player-loop-b").value)>12000,
        {timeout:15000});
    }catch(error){
      const diagnostic=await page.evaluate(({x,y})=>{
        const handle=document.querySelector("#wave-b-marker"),rect=handle.getBoundingClientRect();
        const target=document.elementFromPoint(x,y);
        return {loopA:document.querySelector("#player-loop-a").value,
          loopB:document.querySelector("#player-loop-b").value,
          handle:{hidden:handle.hidden,left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom},
          releaseTarget:{id:target?.id,tag:target?.tagName,className:target?.className},
          pointerTrace:window.__r4PointerTrace};
      },{x:bHandle.x+55,y:bHandle.y});
      console.log("R4_AB_DRAG_DIAGNOSTIC",JSON.stringify(diagnostic));
      throw Error("B handle drag did not update the endpoint: "+JSON.stringify(diagnostic)+
        " / "+error.message);
    }
    const draggedB=Number(await page.$eval("#player-loop-b",el=>el.value));
    assert.ok(draggedB>12000);
    // Move the waveform under the fixed head (as opposed to moving a head
    // over a static whole-song overview).
    const beforePan=Number(await page.$eval("#wave-detail",el=>el.getAttribute("aria-valuenow")));
    // #63 U9/U10: observe REAL commands reaching the Worklet port during a
    // held waveform gesture and after the finger is thrown and released.
    await page.evaluate(()=>{
      window.__scratchSpeeds=[];
      const original=MessagePort.prototype.postMessage;
      if(!MessagePort.prototype.__scratchObserved){
        MessagePort.prototype.postMessage=function(data,...args){
          if((data?.type==="command"&&data.op==="speed")||
             data?.type==="scrub")
            window.__scratchSpeeds?.push(data.speed);
          return original.call(this,data,...args);
        };
        MessagePort.prototype.__scratchObserved=true;
      }
      const control=document.querySelector("#granular-speed-value");
      control.value="1";control.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.mouse.move(editingWave.x+editingWave.width*.20,editingWave.y+editingWave.height*.65);
    await page.mouse.down();
    await page.waitForFunction(()=>window.__scratchSpeeds?.includes(0),{timeout:8000});
    await page.mouse.move(editingWave.x+editingWave.width*.10,editingWave.y+editingWave.height*.65,{steps:8});
    console.log("U9_SCRUB_TRACE "+JSON.stringify(await page.evaluate(()=>({
      speeds:window.__scratchSpeeds,gesture:document.querySelector(".wave-detail-wrap")?.dataset.interaction,
      center:document.querySelector("#wave-detail")?.getAttribute("aria-valuenow"),
      span:document.querySelector("#wave-zoom-label")?.textContent,
      appliedSpeed:document.querySelector("#granular-optin-status")?.textContent
    }))));
    // The detailed viewport is zoomed to 0.75s; gesture velocity depends on
    // pointer event timing, so assert a positive signed command, not 1.5x.
    await page.waitForFunction(()=>window.__scratchSpeeds?.some(v=>v>0.05),{timeout:8000});
    const forwardDragHead=Number(await page.$eval("#wave-detail",
      el=>el.getAttribute("aria-valuenow")));
    // Reverse the record by moving the waveform in the opposite direction
    // before release; the Worklet must receive an actual negative speed.
    await page.mouse.move(editingWave.x+editingWave.width*.17,
      editingWave.y+editingWave.height*.65,{steps:8});
    await page.waitForFunction(()=>window.__scratchSpeeds?.some(v=>v<-.05),{timeout:8000});
    const reverseDragHead=Number(await page.$eval("#wave-detail",
      el=>el.getAttribute("aria-valuenow")));
    assert.ok(Number.isSafeInteger(forwardDragHead)&&Number.isSafeInteger(reverseDragHead),
      "real source-frame playhead must be reported during both gesture directions");
    assert.ok(reverseDragHead<forwardDragHead,
      "reversing the waveform must reverse the UI source-frame position: "+
      JSON.stringify({beforePan,forwardDragHead,reverseDragHead}));
    await page.mouse.up();
    await page.waitForFunction(()=>window.__scratchSpeeds?.length>=4&&
      window.__scratchSpeeds.at(-1)===1,{timeout:10000});
    const scratchSpeeds=await page.evaluate(()=>window.__scratchSpeeds);
    assert.ok(scratchSpeeds.some(v=>v>0.05),scratchSpeeds);
    assert.equal(scratchSpeeds.at(-1),1,
      "kinetic throw must restore canonical playback speed");
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"1",
      "scrub override must not rewrite the user's saved speed");
    // Restore the existing R4 test's 0x baseline for later positional checks.
    await page.evaluate(()=>{
      const speed=document.querySelector("#granular-speed-value");
      speed.value="0";speed.dispatchEvent(new Event("change",{bubbles:true}));
    });
    // With a short A/B loop and a reverse flick, the *post-release*
    // playhead may wrap and need not exceed the pre-drag position.
    // Direction is verified at each live mouse move above; here check
    // bounded final transport state and persistent worklet, not chronology.
    const finalScrubState=await page.$eval("#wave-detail",el=>({
      frame:Number(el.getAttribute("aria-valuenow")),
      maxFrame:Number(el.getAttribute("aria-valuemax"))
    }));
    const afterScrub=finalScrubState.frame;
    assert.ok(Number.isSafeInteger(afterScrub)&&afterScrub>=0&&
      afterScrub<=finalScrubState.maxFrame,
      "final sample position must remain within the actual source: "+
      JSON.stringify({beforePan,forwardDragHead,reverseDragHead,afterScrub}));
    assert.equal(await page.$eval("#rt-telemetry",el=>Number(el.dataset.pcmNodeStarts)),starts,
      "zoom/handle scrub may not create extra worklet nodes");
    // Native Chrome touchscreen injection: two simultaneous active contacts
    // must zoom the waveform without changing canonical A/B or Worklet count.
    const asSeconds=label=>label.startsWith("ms ")?Number(label.slice(3))/1000:
      Number(label.replace("秒",""));
    const beforePinchSpan=asSeconds(await page.$eval("#wave-zoom-label",
      el=>el.textContent));
    assert.ok(Number.isFinite(beforePinchSpan)&&beforePinchSpan>0);
    await page.evaluate(()=>{window.__scratchSpeeds=[];});
    const touch=await page.createCDPSession();
    await touch.send("Emulation.setTouchEmulationEnabled",
      {enabled:true,maxTouchPoints:2});
    const point=(fraction,id)=>({
      x:Math.round(editingWave.x+editingWave.width*fraction),
      y:Math.round(editingWave.y+editingWave.height*.40),id
    });
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",
      touchPoints:[point(.37,21),point(.63,22)]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchMove",
      touchPoints:[point(.22,21),point(.78,22)]});
    // CDP can return before Chrome dispatches the resulting pointer events.
    // Observe the actual zoom update before recording the no-jump baseline.
    await page.waitForFunction(before=>{
      const label=document.querySelector("#wave-zoom-label")?.textContent||"";
      const span=label.startsWith("ms ")?Number(label.slice(3))/1000:
        Number(label.replace("秒",""));
      return span<before;
    },{timeout:5000},beforePinchSpan);
    const zoomOnlyPinch=await page.evaluate(()=>({
      speeds:window.__scratchSpeeds,
      frame:Number(document.querySelector("#wave-detail").getAttribute("aria-valuenow"))
    }));
    assert.ok(zoomOnlyPinch.speeds.includes(0),
      "pinch start holds the shared source clock at 0x: "+JSON.stringify(zoomOnlyPinch));
    assert.ok(zoomOnlyPinch.speeds.every(speed=>Math.abs(speed)<.001),
      "symmetric pinch zoom must not scratch the source clock: "+JSON.stringify(zoomOnlyPinch));
    await touch.send("Input.dispatchTouchEvent",{type:"touchMove",
      touchPoints:[point(.27,21),point(.83,22)]});
    await page.waitForFunction(previous=>{
      const speeds=window.__scratchSpeeds||[];
      const frame=Number(document.querySelector("#wave-detail").getAttribute("aria-valuenow"));
      return speeds.some(speed=>speed<-.05)&&frame!==previous;
    },{timeout:5000},zoomOnlyPinch.frame);
    const frameAfterZoomMove=Number(await page.$eval("#wave-detail",
      el=>el.getAttribute("aria-valuenow")));
    // Snapshot emitted audible-seek commands after the intended pinch move.
    // A stale UI repaint can differ by subpixel sample rounding without
    // causing an audible seek, so verify the actual Worklet protocol.
    const beforePinchReleaseSeeks=await page.evaluate(()=>{
      window.__pinchReleaseSeeks=0;
      window.__pinchOriginalPost=MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage=function(msg,...args){
        if(msg?.type==="seek-window")window.__pinchReleaseSeeks++;
        return window.__pinchOriginalPost.call(this,msg,...args);
      };
      return window.__pinchReleaseSeeks;
    });
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await touch.send("Emulation.setTouchEmulationEnabled",{enabled:false});
    const pinchReleaseSeeks=await page.evaluate(()=>{
      MessagePort.prototype.postMessage=window.__pinchOriginalPost;
      return window.__pinchReleaseSeeks;
    });
    assert.equal(pinchReleaseSeeks,beforePinchReleaseSeeks,
      "pinch finger release must not command an additional audible seek");
    const afterPinchSpan=asSeconds(await page.$eval("#wave-zoom-label",
      el=>el.textContent));
    assert.ok(afterPinchSpan<beforePinchSpan,{beforePinchSpan,afterPinchSpan});
    const afterPinchFrame=Number(await page.$eval("#wave-detail",
      el=>el.getAttribute("aria-valuenow")));
    // Releasing a translated pinch intentionally enters the kinetic return
    // curve, so the source frame may continue advancing. The invariant is no
    // second seek-window command at pointerup and a valid source-frame cursor.
    const pinchFrameBounds=await page.$eval("#wave-detail",
      el=>Number(el.getAttribute("aria-valuemax")));
    assert.ok(Number.isSafeInteger(afterPinchFrame)&&afterPinchFrame>=0&&
      afterPinchFrame<=pinchFrameBounds,
      "pinch return remains inside the source clock: "+
      JSON.stringify({frameAfterZoomMove,afterPinchFrame,pinchFrameBounds}));
    assert.equal(await page.$eval("#player-loop-b",el=>el.value),String(draggedB));
    assert.equal(await page.$eval("#rt-telemetry",el=>Number(el.dataset.pcmNodeStarts)),starts,
      "pinch may not restart the audio engine");
    await page.click("#settings-open");
    await page.waitForFunction(()=>document.querySelector("#settings-dialog")?.open);
    await page.$eval("#scrub-inertia",el=>{
      el.value="180";el.dispatchEvent(new Event("input",{bubbles:true}));
    });
    assert.equal(await page.$eval("#scrub-inertia-value",el=>el.value),"180");
    assert.equal(await page.evaluate(()=>localStorage.getItem("audio-lab-scrub-inertia")),"180");
    assert.equal(await page.$eval("body",el=>el.dataset.mainTab),"player");
    assert.notEqual(await page.$eval("#audio-lab",el=>getComputedStyle(el).display),"none");
    assert.equal(await page.$eval("#lab-model",el=>el.value),"granular");
    assert.equal(await page.$eval("#main-tab-model",el=>el.getClientRects().length),0,
      "processing settings use the header gear instead of a model tab");
    await page.click("#settings-close");
    await page.waitForFunction(()=>!document.querySelector("#settings-dialog")?.open);
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"0");
    assert.equal(await page.$eval("#granular-pitch-value",el=>el.dataset.canonicalValue),"7.1234");
    assert.equal(await page.$eval("#player-loop-a",el=>el.value),"8000");
    assert.equal(await page.$eval("#player-loop-b",el=>el.value),String(draggedB));
    assert.equal(await page.$eval("#rt-telemetry",el=>Number(el.dataset.pcmNodeStarts)),starts,
      "opening and closing settings may not recreate the Worklet");
    await page.evaluate(()=>{
      const speed=document.getElementById("granular-speed-value");
      speed.value="-1.125";
      speed.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.click("#player-loop-toggle");
    try{
      await page.waitForFunction(()=>!document.querySelector("#player-loop-enabled")?.checked&&
        document.querySelector("#player-loop-hint")?.textContent.includes("反映が完了"),
        {timeout:20000});
    }catch(error){
      const state=await page.evaluate(()=>({
        hint:document.querySelector("#player-loop-hint")?.textContent,
        loopSectionHidden:document.querySelector("#player-loop-controls")?.hidden,
        loopChecked:document.querySelector("#player-loop-enabled")?.checked,
        selectedTab:document.body.dataset.mainTab,
        speed:document.querySelector("#granular-speed-value")?.dataset.canonicalValue,
        playerStatus:document.querySelector("#granular-optin-status")?.textContent,
        telemetry:{...document.querySelector("#rt-telemetry")?.dataset}
      }));
      console.log("R4_LOOP_SYNC_FAILURE "+JSON.stringify(state));
      throw error;
    }
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"-1.125");
    assert.equal(await page.$eval("#player-loop-enabled",el=>el.checked),false);
    assert.equal(await page.$eval("#granular-optin-status",el=>el.dataset.renderLoopEnabled),
      "false","loop-off completion must match an actual rendered block");
    assert.equal(await page.$eval("#rt-telemetry",el=>Number(el.dataset.pcmNodeStarts)),starts);
    // R4 sample-accurate range: the detailed editor must reach the very
    // last decoded source frame, not the old 1ms legacy seek cutoff.
    await page.evaluate(()=>{
      const speed=document.querySelector("#granular-speed-value");
      speed.value="0";speed.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.focus("#wave-detail");
    await page.keyboard.press("End");
    const finalSample=3*sourceRate-1;
    await page.waitForFunction(frame=>Number(document.querySelector("#granular-optin-status")
      ?.dataset.renderFrame)===frame,{timeout:20000},finalSample);
    // The detailed canvas is intentionally repainted at ~30fps, so its
    // accessible frame label can update one animation frame AFTER the audio
    // Worklet's render-applied receipt. Require convergence, not same-tick.
    await page.waitForFunction(frame=>Number(document.querySelector("#wave-detail")
      ?.getAttribute("aria-valuenow"))===frame,{timeout:10000},finalSample);
    // #63 U4: the user moves beyond old B and chooses "current position
    // as A". This must USE the tapped source sample, not reject it with a
    // browser validity bubble or require manually editing the old B first.
    assert.equal(await page.$eval("#player-loop-fields",el=>el.hidden),true);
    await page.click("#player-loop-a-now");
    await page.waitForFunction(frame=>Number(document.querySelector("#player-loop-a")?.value)===frame,
      {timeout:1500},finalSample);
    assert.equal(Number(await page.$eval("#player-loop-a",e=>e.value)),finalSample,
      "new A must be exactly the selected source frame even when A passes old B");
    assert.equal(Number(await page.$eval("#player-loop-b",e=>e.value)),3*sourceRate,
      "old B automatically follows new A to the sample-accurate source end");
    assert.equal(await page.$eval("#player-loop-a",e=>e.validationMessage),"");
    // Symmetric case: set B before the current A, while retaining an
    // end-exclusive nonempty sample interval and no blocking alert.
    await page.$eval("#player-loop-b",e=>{
      e.value="512";e.dispatchEvent(new Event("change",{bubbles:true}));
    });
    assert.equal(Number(await page.$eval("#player-loop-b",e=>e.value)),512);
    assert.equal(Number(await page.$eval("#player-loop-a",e=>e.value)),511);
    assert.equal(await page.$eval("#player-loop-b",e=>e.validationMessage),"");
    await page.waitForFunction(()=>document.querySelector("#player-loop-hint")
      ?.textContent.includes("反映が完了"),{timeout:15000});
    // Delay the first enable ACK, not the audio thread. The real Loop
    // button must still reach the processor with OFF before that ACK returns.
    await page.evaluate(()=>{
      const port=window.__loopTestPort,receive=port.onmessage;
      let held=null;
      port.onmessage=function(event){
        if(!held&&event.data?.type==="command-accepted"&&
           event.data?.op==="configuration"&&event.data?.loopEnabled===true){
          held=event;window.__loopTestHeld=true;return;
        }
        receive.call(port,event);
      };
      window.__releaseLoopTestAck=()=>{
        port.onmessage=receive;
        if(held)receive.call(port,held);
      };
    });
    try{
      await page.click("#player-loop-toggle");
      await page.waitForFunction(()=>window.__loopTestHeld===true,{timeout:3000});
      await page.click("#player-loop-toggle");
      await page.waitForFunction(()=>
        document.querySelector("#granular-optin-status")?.dataset.renderLoopEnabled==="false"&&
        document.querySelector("#player-loop-hint")?.textContent.includes("反映が完了"),
        {timeout:3000});
    }finally{await page.evaluate(()=>window.__releaseLoopTestAck());}
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(
      ()=>requestAnimationFrame(resolve))));
    assert.equal(await page.$eval("#granular-optin-status",el=>el.dataset.renderLoopEnabled),"false");
    assert.equal(await page.$eval("#player-loop-enabled",el=>el.checked),false);
    assert.match(await page.$eval("#player-loop-hint",el=>el.textContent),/反映が完了/);
    const visibleActions=await page.evaluate(()=>["play-main","stop","play-dry"]
      .filter(id=>document.getElementById(id).getClientRects().length>0));
    assert.deepEqual(visibleActions,["play-main"],
      "the public transport exposes one Play/Pause action");
    assert.deepEqual(errors,[]);
    console.log("R4_DEFAULT_PLAYER_REAL_RECORDING "+JSON.stringify({
      source:"Meta Open Sound recorded piano A0 CC0",decodedRate:sourceRate,
      mainTab:"player",controls:"±8/0 exact typed speed; independent ±12 pitch",
      loop:"source sample A/B 8000..12000 and OFF while playing",
      settings:"gear dialog opens/closes without reset or node reinit",
      publicActions:"Play/Pause only; Stop and original audition hidden",nodeStarts:starts,
      note:"browser functional route; no iPhone / subjective audio fidelity proof"
    }));
  }finally{
    await cleanupTestProcesses(browser,[server],"player-first R4 HTTP server");
  }
});
test("U1/U5 primary Play routes to REAL selected live/PV/Granular engines and one speed/pitch state",async()=>{
  const port=18772;
  const server=spawn(python,["-m","http.server",String(port),"--bind","127.0.0.1"],{
    cwd:siteRoot,stdio:"ignore"
  });
  let browser;
  try{
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required", "--mute-audio"]
    });
    const page=await browser.newPage(),errors=[];
    page.on("pageerror",err=>errors.push(err.message));
    await page.evaluateOnNewDocument(()=>{
      const Worklet=window.AudioWorkletNode,NativeWorker=window.Worker;
      window.__engineCreations=[];
      window.__workerMessages=[];
      window.__workerResponses=[];
      window.__workletFrames=[];
      window.__workletCommands=[];
      window.__lastPcmWorkletId=0;
      const nativePortPostMessage=MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage=function(data,...args){
        if(data?.type==="worker-seek-stage")
          window.__workletCommands.push({type:data.type,frame:data.frame,
            generation:data.generation,requestId:data.requestId,
            requiredChunks:data.requiredChunks});
        if((data?.type==="command"&&data.op==="speed")||
           data?.type==="scrub")
          window.__scratchSpeeds?.push(data.speed);
        return nativePortPostMessage.call(this,data,...args);
      };
      MessagePort.prototype.__scratchObserved=true;
      window.AudioWorkletNode=class extends Worklet{
        constructor(ctx,name,opts){
          super(ctx,name,opts);
          const id=window.__engineCreations.length+1;
          window.__engineCreations.push({kind:"worklet",name,id});
          if(name==="audio-lab-source-pcm")window.__lastPcmWorkletId=id;
          this.port.addEventListener("message",event=>{
            if(Number.isFinite(event.data?.sourceFrame))
              window.__workletFrames.push({id,type:event.data.type,
                sourceFrame:event.data.sourceFrame,
                generation:event.data.generation,
                requestId:event.data.requestId,
                missingFrames:event.data.missingFrames,
                reusedChunks:event.data.reusedChunks});
          });
        }
      };
      window.Worker=class extends NativeWorker{
        constructor(url,options){
          super(url,options);
          this.__labName=String(url);
          this.__labCreation={kind:"worker",name:String(url),terminated:false};
          window.__engineCreations.push(this.__labCreation);
          this.addEventListener("message",event=>{
            if(!String(this.__labName).includes("lab-processor.worker.mjs"))return;
            const data=event.data||{};
            window.__workerResponses.push({job:data.job,
              generation:data.generation,ok:data.ok});
          });
        }
        terminate(){
          if(this.__labCreation)this.__labCreation.terminated=true;
          return super.terminate();
        }
        postMessage(message,transfer){
          if(String(this.__labName||"").includes("lab-processor.worker.mjs")){
            window.__workerMessages.push({job:message?.job,
              generation:message?.generation,startFrame:message?.plan?.start,
              endFrame:message?.plan?.start+message?.plan?.core});
          }
          return super.postMessage(message,transfer);
        }
      };
      document.addEventListener("keydown",event=>{
        if(event.target?.id!=="wave"||event.key!=="ArrowRight")return;
        const id=window.__lastPcmWorkletId;
        const current=[...window.__workletFrames].reverse().find(x=>
          x.id===id&&Number.isFinite(x.sourceFrame));
        const canvas=document.getElementById("wave-detail");
        const fileMeta=document.getElementById("file-meta")?.textContent||"";
        const rate=Number(fileMeta.match(/(\d+)Hz/)?.[1]);
        const totalFrames=Number(canvas?.getAttribute("aria-valuemax"))+1;
        if(!current||!(rate>0&&totalFrames>1))return;
        const expectedFrame=Math.round(Math.min(
          (totalFrames-1)/rate,current.sourceFrame/rate+2)*rate);
        window.__expectedSeekFrame=expectedFrame;
        window.__seekKeyObservation={key:event.key,target:event.target?.id||"",
          workletId:id,currentFrame:current.sourceFrame,sampleRate:rate,
          totalFrames,expectedFrame,
          elapsedBefore:document.querySelector("#elapsed")?.textContent||"",
          loopA:document.querySelector("#player-loop-a")?.value||"",
          loopB:document.querySelector("#player-loop-b")?.value||"",
          loopEnabled:document.querySelector("#player-loop-enabled")?.checked};
      },true);
      document.addEventListener("keydown",event=>{
        if(event.target?.id!=="wave"||event.key!=="ArrowRight")return;
        window.__seekKeyObservation.afterBubble={
          elapsed:document.querySelector("#elapsed")?.textContent||"",
          playhead:document.querySelector("#playhead")?.style.left||"",
          commands:window.__workletCommands.map(x=>({frame:x.frame,generation:x.generation})),
          model:document.querySelector("#lab-model")?.value||"",
          transport:document.querySelector("#rt-telemetry")?.dataset.pcmTransport||"",
          status:document.querySelector("#lab-status")?.textContent||"",
          stopped:document.querySelector("#stop")?.disabled??true
        };
      },false);
    });
    await page.goto("http://127.0.0.1:"+port+"/?model=granular&legacyUi=1",{
      waitUntil:"domcontentloaded",timeout:20000
    });
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",
      {timeout:20000});
    assert.equal(await page.$eval("#lab-model",el=>el.value),"granular");
    await (await page.$("#audio-file")).uploadFile(recording);
    await page.waitForFunction(()=>document.querySelector("#file-meta")?.textContent
      .includes("meta-piano-a0-cc0-3s-48khz.wav"),{timeout:20000});
    await page.waitForSelector("#play-main:not([disabled])",{timeout:10000});
    const set=(id,value)=>page.evaluate(({id,value})=>{
      const el=document.getElementById(id);
      el.value=value;el.dispatchEvent(new Event("change",{bubbles:true}));
    },{id,value});
    await set("granular-speed-value","1.237");
    await set("granular-pitch-value","0.125");
    await set("player-loop-a","5000");
    await set("player-loop-b","16000");
    const detailGeometryReady=()=>page.waitForFunction(()=>{
      const canvas=document.querySelector("#wave-detail"),ratio=Math.min(devicePixelRatio||1,2);
      return canvas?.clientWidth>0&&canvas.clientHeight>0&&
        canvas.width===Math.round(canvas.clientWidth*ratio)&&
        canvas.height===Math.round(canvas.clientHeight*ratio);
    },{timeout:5000});
    await detailGeometryReady();
    const previousWidth=await page.$eval("#wave-detail",canvas=>canvas.width);
    const originalViewport=page.viewport();
    await page.click("#main-tab-model");
    assert.equal(await page.$eval("#wave-detail",canvas=>canvas.clientWidth),0,
      "the model tab intentionally hides the player waveform");
    // While the player is hidden a viewport resize cannot update its
    // backing store. Returning to it must update without a periodic RAF.
    await page.setViewport({...originalViewport,width:393,height:853});
    await page.click("#main-tab-player");
    await detailGeometryReady();
    assert.notEqual(await page.$eval("#wave-detail",canvas=>canvas.width),previousWidth,
      "returning to the stopped player updates the waveform backing width");
    await page.setViewport(originalViewport);
    await detailGeometryReady();
    await page.click("#main-tab-model");
    assert.equal(await page.$eval("#lab-model",el=>el.value),"granular");
    assert.equal(await page.$eval("#granular-pitch-value",el=>el.dataset.canonicalValue),"0.125");
    assert.equal(await page.$eval("#model-transport-host #play-main",el=>el.getClientRects().length>0),true);
    const movedTransport=await page.evaluate(()=>({
      playIcon:document.querySelector("#model-transport-host #play-main svg")
        .getBoundingClientRect().width,
      skipIcon:document.querySelector("#model-transport-host #seek-backward svg")
        .getBoundingClientRect().width
    }));
    assert.deepEqual(movedTransport,{playIcon:30,skipIcon:24},
      "shared transport SVGs keep compact dimensions after moving into the model tab");
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"1.237");
    await set("lab-model","live");
    try{
      await page.waitForFunction(()=>document.querySelector("#lab-status")?.textContent
        .includes("Rust/WASM"),{timeout:10000});
    }catch(error){
      const observed=await page.evaluate(()=>({
        model:document.querySelector("#lab-model").value,
        individual:document.querySelector("#lab-individual-periods").checked,
        speed:document.querySelector("#granular-speed-value").dataset.canonicalValue,
        pitch:document.querySelector("#granular-pitch-value").dataset.canonicalValue,
        status:document.querySelector("#lab-status").textContent,
        description:document.querySelector("#lab-model-description").textContent,
        compatibility:document.querySelector("#lab-model-compatibility").textContent
      }));
      throw Error("Rust model selection status did not settle: "+
        JSON.stringify({observed,errors})+" / "+error.message);
    }
    assert.equal(await page.$eval("#lab-long",el=>el.disabled),false,
      "Rust long-window slider must remain available for its supported setting");
    assert.equal(await page.$eval("#lab-long-value",el=>el.disabled),false,
      "Rust long-window numeric input must remain available");
    await page.click("#main-tab-player");
    await page.click("#play-main");
    await page.waitForFunction(()=>window.__engineCreations?.some(e=>
      e.kind==="worklet"&&e.name==="audio-lab-source-pcm"),{timeout:20000});
    await page.waitForFunction(()=>document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport==="rust-engine3-source-time"&&
      document.querySelector("#granular-optin-status")?.dataset.renderRunning==="true",
      {timeout:20000});
    assert.match(await page.$eval("#rt-indicator",el=>el.textContent),/Rust · 再生中/);
    assert.equal(await page.$eval("#lab-model-compatibility",el=>el.textContent),"",
      "supported Rust playback does not repeat its feature list as redundant copy");
    const rustNodeStarts=await page.$eval("#rt-telemetry",el=>el.dataset.pcmNodeStarts);
    assert.equal(await page.evaluate(()=>window.__engineCreations.filter(e=>
      e.kind==="worklet"&&e.name==="audio-lab-source-pcm").length),1,
      "Rust must render inside the shared PCM Worklet");
    assert.equal(await page.evaluate(()=>window.__engineCreations.some(e=>
      e.kind==="worklet"&&e.name==="frequency-warp-rust")),false,
      "Rust primary playback must not launch its separate legacy Worklet");
    // The Rust FFT size is fixed when its WASM renderer is constructed. A
    // live long-window edit replaces only the synth, retaining the shared
    // PCM node and transport rather than changing only the visible control.
    await page.click("#main-tab-model");
    const nodeStartsBeforeLongChange=Number(await page.$eval("#rt-telemetry",
      el=>el.dataset.pcmNodeStarts));
    const currentLong=await page.$eval("#lab-long",el=>el.value);
    const nextLong=currentLong==="12"?"11":"12";
    await set("lab-long",nextLong);
    await page.waitForFunction(before=>{
      const telemetry=document.querySelector("#rt-telemetry");
      return Number(telemetry?.dataset.pcmNodeStarts)===before&&
        telemetry?.dataset.pcmTransport==="rust-engine3-source-time"&&
        document.querySelector("#granular-optin-status").dataset.processingState==="applied"&&
        document.querySelector("#granular-optin-status")?.dataset.renderRunning==="true";
    },{timeout:20000},nodeStartsBeforeLongChange);
    const afterLongChange=await page.evaluate(()=>({
      starts:Number(document.querySelector("#rt-telemetry").dataset.pcmNodeStarts),
      route:document.querySelector("#rt-telemetry").dataset.pcmTransport,
      speed:document.querySelector("#granular-speed-value").dataset.canonicalValue,
      pitch:document.querySelector("#granular-optin-status").dataset.renderPitch,
      long:document.querySelector("#lab-long").value
    }));
    assert.equal(afterLongChange.starts,nodeStartsBeforeLongChange,
      "changing the Rust long window retains the shared audio node");
    assert.equal(afterLongChange.route,"rust-engine3-source-time");
    assert.equal(afterLongChange.speed,"1.237");
    assert.equal(afterLongChange.pitch,"0.125");
    assert.equal(afterLongChange.long,nextLong);
    await page.click("#main-tab-player");
    await page.click("#main-tab-model");
    await set("lab-model","pv");
    await page.waitForFunction(()=>document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport==="pv-phase-locked"&&
      document.querySelector("#granular-optin-status")?.dataset.renderRunning==="true",
      {timeout:20000});
    // Normal PV is now a real peak-phase-locked AudioWorklet, not the
    // historical 1.5s Worker buffer disguised as realtime scratch.
    assert.match(await page.$eval("#rt-indicator",el=>el.textContent),/PV · 再生中/);
    await set("lab-model","granular");
    await page.waitForFunction(()=>document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport==="granular-experimental",{timeout:20000});
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderRunning==="true",{timeout:20000});
    assert.equal(await page.$eval("#granular-speed-value",e=>e.dataset.canonicalValue),"1.237");
    assert.equal(await page.$eval("#granular-pitch-value",e=>e.dataset.canonicalValue),"0.125");
    assert.equal(await page.$eval("#player-loop-a",e=>e.value),"5000");
    assert.equal(await page.$eval("#player-loop-b",e=>e.value),"16000");
    // One shared edit surface replaces the duplicate model-tab sliders.
    await page.click("#main-tab-player");
    await set("granular-speed-value","1.5");
    await set("granular-pitch-value","0.7");
    await page.click("#main-tab-model");
    assert.equal(await page.$eval("#granular-speed-value",e=>e.dataset.canonicalValue),"1.5");
    assert.equal(await page.$eval("#granular-pitch-value",e=>e.dataset.canonicalValue),"0.7");
    // Rust supports audible 0x on the shared source clock. Switching from
    // Granular must activate Rust's partial+residual DSP in the same node.
    await page.click("#main-tab-player");
    await set("granular-speed-value","0");
    await page.click("#main-tab-model");
    const pcmRoutesBeforeRustZero=await page.$eval("#rt-telemetry",el=>el.dataset.pcmNodeStarts);
    await set("lab-model","live");
    await page.waitForFunction(()=>document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport==="rust-engine3-source-time"&&
      document.querySelector("#granular-optin-status")?.dataset.renderRunning==="true",
      {timeout:20000});
    assert.equal(await page.$eval("#runtime-hud",e=>e.getClientRects().length),1,
      "legacy regression mode retains the detailed engine HUD; public visibility is checked separately");
    assert.doesNotMatch(await page.$eval("#lab-status",el=>el.textContent),/適用待ち/);
    const rustAtZero=await page.evaluate(()=>({
      mode:document.querySelector("#rt-telemetry").dataset.pcmTransport,
      running:document.querySelector("#granular-optin-status").dataset.renderRunning,
      speed:document.querySelector("#granular-speed-value").dataset.canonicalValue,
      stopDisabled:document.querySelector("#stop").disabled,
      nodeStarts:document.querySelector("#rt-telemetry").dataset.pcmNodeStarts
    }));
    assert.equal(rustAtZero.mode,"rust-engine3-source-time",JSON.stringify(rustAtZero));
    assert.equal(rustAtZero.running,"true",JSON.stringify(rustAtZero));
    assert.equal(rustAtZero.speed,"0",JSON.stringify(rustAtZero));
    assert.equal(rustAtZero.stopDisabled,false);
    assert.equal(Number(rustAtZero.nodeStarts),Number(pcmRoutesBeforeRustZero),
      "selecting Rust retains the shared PCM Worklet");
    const rustRouteNodeCount=await page.evaluate(()=>window.__engineCreations.filter(e=>
      e.kind==="worklet"&&e.name==="audio-lab-source-pcm").length);
    const frozenAt=await page.$eval("#granular-optin-status",el=>el.dataset.renderFrame);
    await page.click("#main-tab-player");
    await page.focus("#wave");
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(before=>document.querySelector("#granular-optin-status")
      ?.dataset.renderFrame!==before,{timeout:8000},frozenAt);
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"0",
      "seek at audible 0x must preserve the selected speed");
    assert.equal(await page.$eval("#rt-telemetry",el=>el.dataset.pcmTransport),"rust-engine3-source-time");
    assert.equal(await page.evaluate(()=>window.__engineCreations.filter(e=>
      e.kind==="worklet"&&e.name==="audio-lab-source-pcm").length),rustRouteNodeCount,
      "zero-speed seek must not create another render path");
    // Preserve the old Worker-specific pending seek regression: it now
    // applies to PV+period-joint, which deliberately retains that backend.
    // The ordinary PV path above is a real signed-speed Worklet.
    await set("granular-speed-value","1.5");
    await page.click("#main-tab-model");
    await set("lab-model","pv");
    await page.$eval("#lab-individual-periods",el=>{
      el.checked=true;el.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.waitForFunction(()=>window.__engineCreations?.some(e=>
      e.kind==="worker"&&e.name.includes("lab-processor.worker.mjs")),{timeout:20000});
    await page.waitForFunction(()=>document.querySelector("#rt-indicator")
      ?.textContent.includes("モデル再生中"),{timeout:20000});
    await page.click("#main-tab-player");
    await set("granular-speed-value","0");
    await page.waitForFunction(()=>document.querySelector("#lab-status")
      ?.textContent.includes("適用待ち"),{timeout:10000});
    const beforeSeekWorkers=await page.evaluate(()=>{
      const workers=window.__engineCreations.filter(x=>x.kind==="worker"&&
        x.name.includes("lab-processor.worker.mjs"));
      return {created:workers.length,active:workers.filter(x=>!x.terminated).length};
    });
    const beforeSeekPcmNodes=await page.evaluate(()=>window.__engineCreations.filter(x=>
      x.kind==="worklet"&&x.name==="audio-lab-source-pcm").length);
    assert.equal(beforeSeekWorkers.active,1,
      "exactly one primary Worker is active before seek");
    const beforeSeekGeneration=await page.evaluate(()=>Math.max(-1,...window.__workletFrames
      .filter(x=>x.type==="worker-state-activated"&&
        Number.isSafeInteger(x.generation)).map(x=>x.generation)));
    const missingBeforeSeek=await page.evaluate(()=>
      [...window.__workletFrames].reverse().find(x=>
        x.type==="worker-state-activated")?.missingFrames||0);
    await page.focus("#wave");
    await page.keyboard.press("ArrowRight");
    const expectedSeekFrame=await page.evaluate(()=>window.__expectedSeekFrame);
    assert.ok(Number.isSafeInteger(expectedSeekFrame),
      "keyboard event must observe the shared source-frame cursor before seeking");
    const loopTarget=await page.evaluate(()=>({
      start:Number(document.querySelector("#player-loop-a")?.value),
      end:Number(document.querySelector("#player-loop-b")?.value),
      enabled:document.querySelector("#player-loop-enabled")?.checked
    }));
    const loopLength=loopTarget.end-loopTarget.start;
    const normalizedSeekFrame=loopTarget.enabled&&
      (expectedSeekFrame<loopTarget.start||expectedSeekFrame>=loopTarget.end)?
      loopTarget.start+((expectedSeekFrame-loopTarget.start)%loopLength+
        loopLength)%loopLength:expectedSeekFrame;
    try{
      await page.waitForFunction(({generation,frame})=>
        window.__workletCommands.some(x=>x.type==="worker-seek-stage"&&
          x.generation>generation&&x.frame===frame),
        {timeout:20000},{generation:beforeSeekGeneration,frame:normalizedSeekFrame});
    }catch(error){
      const diagnostic=await page.evaluate(({generation,frame})=>({
        expectedFrame:frame,
        keyObservation:window.__seekKeyObservation,
        activeWorkletId:window.__lastPcmWorkletId,
        latestActiveWorkletEvent:[...window.__workletFrames].reverse().find(x=>
          x.id===window.__lastPcmWorkletId),
        elapsedAtTimeout:document.querySelector("#elapsed")?.textContent||"",
        playheadAtTimeout:document.querySelector("#playhead")?.style.left||"",
        commands:window.__workletCommands.filter(x=>
          x.type==="worker-seek-stage"&&x.generation>generation),
        activations:window.__workletFrames.filter(x=>
          x.type==="worker-state-activated"&&x.generation>generation),
        latestEvents:window.__workletFrames.slice(-12)
      }),{generation:beforeSeekGeneration,frame:normalizedSeekFrame});
      throw Error("A/B-normalized source-frame command did not reach the Worklet: "+
        JSON.stringify(diagnostic)+" / "+error.message);
    }
    const seekCommand=await page.evaluate(({generation,frame})=>
      window.__workletCommands.findLast(x=>x.type==="worker-seek-stage"&&
        x.generation>generation&&x.frame===frame),
      {generation:beforeSeekGeneration,frame:normalizedSeekFrame});
    try{
      await page.waitForFunction(generation=>{
        const workers=window.__engineCreations.filter(x=>x.kind==="worker"&&
          x.name.includes("lab-processor.worker.mjs"));
        return window.__workletFrames.some(x=>
            x.type==="worker-state-activated"&&x.generation===generation)&&
          workers.filter(x=>!x.terminated).length===1;
      },{timeout:20000},seekCommand.generation);
    }catch(error){
      const diagnostic=await page.evaluate(generation=>{
        const workers=window.__engineCreations.filter(x=>x.kind==="worker"&&
          x.name.includes("lab-processor.worker.mjs"));
        return {workers:workers.map(x=>({terminated:x.terminated,name:x.name})),
          commands:window.__workletCommands.filter(x=>x.generation>generation),
          messages:window.__workerMessages.filter(x=>x.generation===generation),
          responses:window.__workerResponses.filter(x=>x.generation===generation),
          workletEvents:window.__workletFrames.slice(-20),
          workletEventTypes:[...new Set(window.__workletFrames.map(x=>x.type))]};
      },seekCommand.generation);
      throw Error("seek handoff lifecycle did not settle: "+JSON.stringify(diagnostic)+
        " / "+error.message);
    }
    const seekRender=await page.evaluate(generation=>({
      workers:window.__engineCreations.filter(x=>x.kind==="worker"&&
        x.name.includes("lab-processor.worker.mjs")),
      messages:window.__workerMessages.filter(x=>x.generation===generation),
      responses:window.__workerResponses.filter(x=>x.generation===generation),
      activations:window.__workletFrames.filter(x=>
        x.type==="worker-state-activated"&&x.generation===generation),
      pcmNodeCount:window.__engineCreations.filter(x=>
        x.kind==="worklet"&&x.name==="audio-lab-source-pcm").length
    }),seekCommand.generation);
    const addedSeekWorkers=seekRender.workers.length-beforeSeekWorkers.created;
    assert.ok(addedSeekWorkers===0||addedSeekWorkers===1,
      "seek reuses the active Worker or creates at most one temporary handoff Worker");
    assert.equal(seekRender.workers.filter(x=>!x.terminated).length,
      beforeSeekWorkers.active,
      "seek leaves the same number of Workers active after PCM activation");
    assert.equal(seekRender.pcmNodeCount,beforeSeekPcmNodes,
      "seek keeps the existing shared PCM Worklet");
    assert.equal(seekCommand.frame,normalizedSeekFrame,
      "the Worklet must receive the A/B-normalized seek source frame: "+
      JSON.stringify({seekCommand,expectedSeekFrame,normalizedSeekFrame,loopTarget}));
    assert.ok(seekRender.activations.length>0,
      "seek PCM must activate in the existing shared Worklet");
    assert.ok(seekRender.activations.some(x=>
      x.sourceFrame===normalizedSeekFrame&&x.missingFrames===missingBeforeSeek),
      "the shared clock must activate at the exact A/B-normalized frame without new PCM loss: "+
      JSON.stringify({normalizedSeekFrame,loopTarget,
        missingBeforeSeek,activations:seekRender.activations}));
    assert.ok(seekRender.messages.every(x=>
      x.startFrame<=normalizedSeekFrame&&x.endFrame>normalizedSeekFrame),
      "any newly rendered seek PCM must cover the requested source frame: "+
      JSON.stringify({normalizedSeekFrame,messages:seekRender.messages}));
    assert.ok(seekRender.responses.every(x=>x.ok===true),
      "any newly rendered seek Worker job must complete successfully");
    await page.waitForFunction(()=>{
      const text=document.querySelector("#rt-indicator")?.textContent||"";
      return text.includes("モデル再生中")&&text.includes("PV");
    },{timeout:20000});
    assert.equal(await page.$eval("#granular-speed-value",el=>el.dataset.canonicalValue),"0");
    assert.match(await page.$eval("#lab-status",el=>el.textContent),/適用待ち/);
    assert.match(await page.$eval("#rt-telemetry",el=>el.textContent),/Worker/,
      "active Worker status remains visible beside the unapplied speed request");
    assert.equal(await page.$eval("#stop",el=>el.disabled),false);
    assert.deepEqual(errors,[]);
    console.log("U1_U5_REAL_MODEL_ROUTE "+JSON.stringify({
      engines:await page.evaluate(()=>window.__engineCreations),
      speedPitch:"one canonical editable pair",ab:"preserved",
      rustZero:"audible frozen source cursor and shared-clock seek",
      individualPeriodWorkerZero:"pending without stopping last-good DSP"
    }));
  }finally{await cleanupTestProcesses(browser,[server],
    "player-first selected-model HTTP server");}
});

test("U7 touch tap seeks without autoplay; deliberate drag auditions PCM, paused remains paused",async()=>{
  const port=18775,server=spawn(python,["-m","http.server",String(port),"--bind","127.0.0.1"],{
    cwd:siteRoot,stdio:"ignore"
  });
  let browser;
  try{
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required", "--mute-audio"]
    });
    const page=await browser.newPage(),errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    await page.goto(`http://127.0.0.1:${port}/?model=granular&legacyUi=1`,{waitUntil:"domcontentloaded",timeout:20000});
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",{timeout:20000});
    await (await page.$("#audio-file")).uploadFile(recording);
    await page.waitForFunction(()=>document.querySelector("#file-meta")?.textContent
      .includes("meta-piano-a0-cc0-3s-48khz.wav"),{timeout:20000});
    await page.waitForSelector("#play-main:not([disabled])",{timeout:10000});
    const touch=await page.createCDPSession();
    await touch.send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:2});
    const point=async(selector,fraction,id)=>{
      const b=await page.$eval(selector,el=>{
        el.scrollIntoView({block:"center"});
        const r=el.getBoundingClientRect();
        return {x:r.x,y:r.y,w:r.width,h:r.height};
      });
      return {x:Math.round(b.x+b.w*fraction),y:Math.round(b.y+b.h*.67),id};
    };
    const tap=async(selector,id,fraction=.54)=>{
      const p=await point(selector,fraction,id);
      await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[p]});
      await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    };
    const audio=()=>page.evaluate(()=>({
      transport:document.querySelector("#rt-telemetry")?.dataset.pcmTransport||"",
      starts:Number(document.querySelector("#rt-telemetry")?.dataset.pcmNodeStarts||0),
      running:document.querySelector("#granular-optin-status")?.dataset.renderRunning||"",
      button:document.querySelector("#play-main")?.textContent
    }));
    const initial=await audio();
    assert.equal(initial.transport,"");
    await tap("#wave",31,.35);
    await new Promise(resolve=>setTimeout(resolve,350));
    const overviewTap=await audio();
    assert.equal(overviewTap.transport,"","overview tap must only seek: "+JSON.stringify(overviewTap));
    assert.equal(overviewTap.starts,initial.starts);
    await tap("#wave-detail",32);
    await new Promise(resolve=>setTimeout(resolve,350));
    const detailTap=await audio();
    assert.equal(detailTap.transport,"","detail tap must not autoplay: "+JSON.stringify(detailTap));
    assert.equal(detailTap.starts,initial.starts);
    // One-sample A/B remains separately selectable while the ordinary
    // waveform directly underneath the badges is still a seek surface.
    const setBounds=async(a,b)=>page.evaluate(({a,b})=>{
      for(const [edge,value] of [["a",a],["b",b]]){
        const field=document.querySelector("#player-loop-"+edge);
        field.value=String(value);field.dispatchEvent(new Event("change",{bubbles:true}));
      }
    },{a,b});
    const bounds=()=>page.evaluate(()=>["a","b"].map(edge=>
      Number(document.querySelector("#player-loop-"+edge).value)));
    await setBounds(36000,36001);
    const overlap=await page.evaluate(()=>{
      const a=document.querySelector("#wave-a-marker"),b=document.querySelector("#wave-b-marker");
      const ar=a.getBoundingClientRect(),br=b.getBoundingClientRect(),w=document.querySelector("#wave-detail").getBoundingClientRect();
      return {visible:!a.hidden&&!b.hidden,separate:ar.bottom<=br.top+.5,
        a:{x:Math.round(ar.left+ar.width/2),y:Math.round(ar.top+ar.height/2),id:36},
        b:{x:Math.round(br.left+br.width/2),y:Math.round(br.top+br.height/2),id:37},
        seek:{x:Math.round(ar.left+ar.width/2),y:Math.round(w.bottom-18),id:38}};
    });
    assert.ok(overlap.visible&&overlap.separate,JSON.stringify(overlap));
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[overlap.seek]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    assert.deepEqual(await bounds(),[36000,36001],"ordinary seek at same x must not edit A/B");
    await page.waitForFunction(()=>Math.abs(Number(document.querySelector("#wave-detail").getAttribute("aria-valuenow"))-36000)<1000);
    const bPoint=await page.$eval("#wave-b-marker",el=>{
      const r=el.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),id:37};
    });
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[bPoint]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{...bPoint,x:bPoint.x+32}]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    const moved=await bounds();
    assert.equal(moved[0],36000);assert.ok(moved[1]>36001,JSON.stringify(moved));
    const last=Number(await page.$eval("#wave-detail",el=>el.getAttribute("aria-valuemax")))+1;
    await setBounds(0,last);
    // Precision entry is transient and edits a draft, never the active
    // source/loop until Apply. Reuse the actual touch and native controls.
    await page.click("#elapsed");await page.click("#elapsed");
    await page.waitForSelector("#elapsed-edit:not([hidden])",{visible:true});
    const draftClock=await page.$eval("#elapsed-edit",el=>el.value);
    await page.focus("#position-options");
    assert.equal(await page.$eval("#elapsed-edit",el=>el.hidden),false,
      "moving focus does not commit or dismiss position input");
    assert.equal(await page.$eval("#elapsed-edit",el=>el.value),draftClock);
    await page.focus("#elapsed-edit");
    await page.keyboard.press("Escape");
    assert.equal(await page.$eval("#elapsed-edit",el=>el.hidden),true);
    const playerBefore=await page.$eval("#wave-detail",el=>{const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height,el.width,el.height];});
    await page.click("#position-options");
    await page.waitForSelector("#source-precision[open]");
    assert.equal(await page.$eval("#source-precision",el=>el.matches(":modal")),false);
    assert.deepEqual(await page.$eval("#wave-detail",el=>{const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height,el.width,el.height];}),playerBefore,
      "floating precision editor never alters waveform geometry");
    assert.equal(await page.$eval("#source-precision",el=>{
      const r=el.getBoundingClientRect();
      return getComputedStyle(el).position==="fixed"&&el.parentElement===document.body&&
        r.width<=310.1&&r.left>=0&&r.right<=innerWidth+.1&&r.bottom<=innerHeight+.1;
    }),true,"precision editor fits the viewport outside normal layout");
    await page.waitForFunction(()=>document.querySelector("#source-precision .settings-head").style.cursor==="grab");
    const floatingBefore=await page.$eval("#source-precision",el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y};});
    const grip=await page.$eval("#source-precision .settings-head",el=>{const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};});
    await page.mouse.move(grip.x,grip.y);await page.mouse.down();await page.mouse.move(grip.x-32,grip.y+42,{steps:5});await page.mouse.up();
    const floatingAfter=await page.$eval("#source-precision",el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y};});
    assert.ok(Math.abs(floatingAfter.x-floatingBefore.x)+Math.abs(floatingAfter.y-floatingBefore.y)>20,"precision floating window follows drag");
    assert.deepEqual(await page.$eval("#wave-detail",el=>{const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height,el.width,el.height];}),playerBefore);
    assert.equal(await page.$eval("#play-main",el=>{el.scrollIntoView({block:"nearest"});const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}),true,"inline editor must not make playback inert");
    const beforePrecision=await page.$eval("#wave-detail",el=>el.getAttribute("aria-valuenow"));
    const typePrecision=async(selector,value)=>page.$eval(selector,(el,value)=>{
      el.value=String(value);el.dispatchEvent(new Event("input",{bubbles:true}));
    },value);
    await typePrecision("#precision-sample",48000);
    await page.click("#precision-plus");
    assert.equal(await page.$eval("#precision-sample",el=>el.value),"48001");
    assert.equal(await page.$eval("#wave-detail",el=>el.getAttribute("aria-valuenow")),beforePrecision);
    await page.click("#precision-apply");
    await page.waitForFunction(()=>document.querySelector("#wave-detail").getAttribute("aria-valuenow")==="48001");
    await page.click("#position-options");await page.waitForSelector("#source-precision[open]");
    await page.select("#precision-target","a");
    await typePrecision("#precision-time","0:01.000");
    await page.click("#precision-apply");
    assert.equal((await bounds())[0],48000);
    await page.click("#position-options");await page.waitForSelector("#source-precision[open]");
    await page.select("#precision-target","b");
    await typePrecision("#precision-sample",48001);
    await page.click("#precision-apply");
    assert.deepEqual(await bounds(),[48000,48001]);
    await page.click("#position-options");await page.waitForSelector("#source-precision[open]");
    await page.select("#precision-target","shift");
    await typePrecision("#precision-sample",last-1);
    await page.click("#precision-apply");
    assert.deepEqual(await bounds(),[last-1,last]);
    await page.click("#position-options");await page.waitForSelector("#source-precision[open]");
    await typePrecision("#precision-time","1:60");
    assert.equal(await page.$eval("#precision-apply",el=>el.disabled),true);
    await page.click("#precision-cancel");
    assert.deepEqual(await bounds(),[last-1,last]);
    await setBounds(0,last);
    // W10: one visible precision surface for exact marker selection and
    // edits. Existing Mark taps and long press remain the primary shortcuts.
    const goFrame=async frame=>{
      await page.click("#position-options");await page.waitForSelector("#source-precision[open]");
      await typePrecision("#precision-sample",frame);await page.click("#precision-apply");
      await page.waitForFunction(frame=>Number(document.querySelector("#wave-detail").getAttribute("aria-valuenow"))===frame,{},frame);
    };
    const openMarkers=async()=>{
      await page.click("#position-options");await page.waitForSelector("#source-precision[open]");
      await page.select("#precision-target","marker");
    };
    const markerValues=()=>page.$eval("#precision-marker-select",el=>Array.from(el.options,option=>Number(option.value)));
    for(const frame of [12000,24000,24001]){
      await goFrame(frame);await page.click("#player-marker-toggle");
    }
    await openMarkers();
    assert.deepEqual(await markerValues(),[12000,24000,24001]);
    await page.select("#precision-marker-select","24000");
    await typePrecision("#precision-sample",24001);
    assert.equal(await page.$eval("#precision-apply",el=>el.disabled),true,"collision must not delete another marker");
    await typePrecision("#precision-sample",24002);
    await page.click("#precision-cancel");
    await openMarkers();assert.deepEqual(await markerValues(),[12000,24000,24001]);
    await page.select("#precision-marker-select","24000");
    await typePrecision("#precision-sample",24002);
    await page.click("#precision-apply");
    await openMarkers();assert.deepEqual(await markerValues(),[12000,24001,24002]);
    await page.select("#precision-marker-select","12000");
    await page.click("#precision-marker-jump");
    await page.waitForFunction(()=>document.querySelector("#wave-detail").getAttribute("aria-valuenow")==="12000");
    // Native dialog close events can arrive after an immediate reopen.
    // Exercise that ordering in one browser task, then use real controls.
    await page.evaluate(()=>{
      document.querySelector("#position-options").click();
      document.querySelector("#precision-cancel").click();
      document.querySelector("#position-options").click();
    });
    await page.waitForSelector("#source-precision[open]");
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    await page.select("#precision-target","marker");
    assert.deepEqual(await markerValues(),[12000,24001,24002]);
    const nextControl=await page.$eval("#precision-marker-next",el=>({disabled:el.disabled,
      sample:document.querySelector("#precision-sample").value,
      position:document.querySelector("#wave-detail").getAttribute("aria-valuenow")}));
    assert.equal(nextControl.disabled,false,JSON.stringify(nextControl));
    await page.click("#precision-marker-next");
    await page.waitForSelector("#source-precision[open]",{hidden:true,timeout:3000});
    assert.equal(await page.$eval("#wave-detail",el=>el.getAttribute("aria-valuenow")),"24001",
      "next marker must move one canonical position from the reopened dialog");
    // A real reopened dialog must navigate from the exact stopped frame.
    // Record hit and post-command state so a failure is actionable, not a
    // generic 30-second timeout.
    await openMarkers();
    const beforePrev=await page.$eval("#precision-marker-prev",el=>{
      el.scrollIntoView({block:"nearest"});
      const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
      return {disabled:el.disabled,hit:hit?.id,position:document.querySelector("#wave-detail").getAttribute("aria-valuenow"),
        selection:document.querySelector("#precision-marker-select").value,
        input:document.querySelector("#precision-sample").value,
        transport:document.querySelector("#rt-telemetry").dataset.pcmTransport||""};
    });
    assert.equal(beforePrev.position,"24001",JSON.stringify(beforePrev));
    assert.equal(beforePrev.disabled,false,JSON.stringify(beforePrev));
    assert.equal(beforePrev.hit,"precision-marker-prev",JSON.stringify(beforePrev));
    await page.click("#precision-marker-prev");
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    const afterPrev=await page.evaluate(()=>({
      open:document.querySelector("#source-precision").hasAttribute("open"),
      frame:document.querySelector("#wave-detail").getAttribute("aria-valuenow"),
      info:document.querySelector("#precision-info").textContent,
      transport:document.querySelector("#rt-telemetry").dataset.pcmTransport||""
    }));
    console.log("W10_MARKER_PREV "+JSON.stringify({beforePrev,afterPrev,errors}));
    assert.equal(afterPrev.open,false,JSON.stringify(afterPrev));
    assert.equal(afterPrev.frame,"12000",JSON.stringify(afterPrev));
    assert.equal(afterPrev.transport,"","closing a modal cannot start hover audition");
    await openMarkers();await page.click("#precision-marker-loop");
    assert.deepEqual(await bounds(),[12000,24001]);
    await openMarkers();await page.select("#precision-marker-select","24002");
    await page.click("#precision-marker-remove");
    await openMarkers();assert.deepEqual(await markerValues(),[12000,24001]);
    await page.click("#precision-marker-undo");
    await openMarkers();assert.deepEqual(await markerValues(),[12000,24001,24002]);
    await page.click("#precision-cancel");
    const mark=await point("#player-marker-toggle",.5,40);
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[mark]});
    await new Promise(resolve=>setTimeout(resolve,650));
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    assert.equal(await page.$eval("#player-marker-toggle",el=>el.dataset.markCount),"0");
    await openMarkers();assert.deepEqual(await markerValues(),[]);
    await page.click("#precision-marker-undo");
    await openMarkers();assert.deepEqual(await markerValues(),[12000,24001,24002]);
    assert.equal(await page.$eval("#precision-marker-undo",el=>el.disabled),true);
    await page.click("#precision-cancel");
    await setBounds(0,last);
    // W11: both waveform surfaces offer keyboard seek and explicit
    // precision entry, without starting audio or editing the interval.
    const keyboardBaseline=await audio();
    for(const target of ["#wave","#wave-detail"]){
      const label=await page.$eval(target,el=>el.getAttribute("aria-label"));
      assert.doesNotMatch(label,/精密指定/);
      assert.match(label,/EnterまたはSpaceで位置・区間・目印を編集/);
      await page.focus(target);await page.keyboard.press("End");
      await page.waitForFunction(()=>document.querySelector("#wave-detail").getAttribute("aria-valuenow")===
        document.querySelector("#wave-detail").getAttribute("aria-valuemax"));
      await page.keyboard.press("Home");
      await page.waitForFunction(()=>document.querySelector("#wave-detail").getAttribute("aria-valuenow")==="0");
      await page.keyboard.press("Enter");
      await page.waitForSelector("#source-precision[open]");
      assert.equal(await page.$eval("#source-precision",el=>
        el.tagName==="SECTION"&&el.getAttribute("aria-modal")!=="true"),true,
        "position editing remains a nonmodal floating section");
      await page.keyboard.press("Escape");
      await page.waitForSelector("#source-precision[open]",{hidden:true});
      await page.focus(target);await page.keyboard.press("Space");
      await page.waitForSelector("#source-precision[open]");
      await page.click("#precision-cancel");
    }
    assert.equal((await audio()).starts,keyboardBaseline.starts,"keyboard waveform navigation cannot autoplay");
    assert.deepEqual(await bounds(),[0,last]);
    await goFrame(30000);
    await page.focus("#player-marker-toggle");
    await page.keyboard.press("Space");
    await openMarkers();assert.deepEqual(await markerValues(),[12000,24001,24002,30000]);
    await page.click("#precision-cancel");
    // Cancel a real touch before the hold timeout, and a mouse moved
    // out of the target. Neither may toggle nor clear existing marks.
    const canceledMark=await point("#player-marker-toggle",.5,45);
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[canceledMark]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchCancel",touchPoints:[]});
    await new Promise(resolve=>setTimeout(resolve,600));
    assert.equal(await page.$eval("#player-marker-toggle",el=>el.dataset.markCount),"4");
    await page.mouse.move(canceledMark.x,canceledMark.y);await page.mouse.down();
    await page.mouse.move(canceledMark.x,canceledMark.y-50,{steps:3});
    await new Promise(resolve=>setTimeout(resolve,600));await page.mouse.up();
    assert.equal(await page.$eval("#player-marker-toggle",el=>el.dataset.markCount),"4");
    await openMarkers();await page.click("#precision-marker-clear");
    await openMarkers();assert.deepEqual(await markerValues(),[]);
    await page.click("#precision-marker-undo");
    await openMarkers();assert.deepEqual(await markerValues(),[12000,24001,24002,30000]);
    await page.click("#precision-cancel");
    // A real dragged touch, as opposed to a stationary tap, must still
    // initiate the actual granular PCM output path. This does not change
    // the saved speed/pitch and allows normal DJ-style release kinetics.
    const p=await point("#wave-detail",.56,33);
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[p]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[
      {...p,x:p.x-75}
    ]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await page.waitForFunction(()=>document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport==="granular-experimental"&&
      document.querySelector("#granular-optin-status")?.dataset.renderRunning==="true",
      {timeout:20000});
    const started=await audio();
    assert.ok(started.starts>=1,"drag must start an actual PCM Worklet");
    await page.click("#play-main");
    await page.waitForFunction(()=>document.querySelector("#granular-optin-status")
      ?.dataset.renderRunning==="false",{timeout:10000});
    await tap("#wave",34);
    await tap("#wave-detail",35);
    await new Promise(resolve=>setTimeout(resolve,200));
    const paused=await audio();
    assert.equal(paused.running,"false",
      "tap while explicitly paused must not silently unpause the Worklet");
    assert.equal(paused.starts,started.starts);
    await page.click("#stop");
    await page.waitForFunction(()=>!document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport,{timeout:10000});
    // Full-track overview must also start deliberate scratch *motion* from
    // stopped state, while a tap on the exact same surface did not.
    const overviewDrag=await point("#wave",.43,36);
    await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[overviewDrag]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[
      {...overviewDrag,x:overviewDrag.x+75}
    ]});
    await touch.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await page.waitForFunction(()=>document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport==="granular-experimental"&&
      document.querySelector("#granular-optin-status")?.dataset.renderRunning==="true",
      {timeout:20000});
    const overviewStarted=await audio();
    assert.ok(overviewStarted.starts>started.starts,
      "overview drag must start a new audible Worklet, not an inert seek");
    await touch.send("Emulation.setTouchEmulationEnabled",{enabled:false});
    assert.deepEqual(errors,[]);
    console.log("U7_REAL_TOUCH_INTENT "+JSON.stringify({
      overviewTap,detailTap,detailDrag:started,pausedTap:paused,
      overviewDrag:overviewStarted
    }));
  }finally{await cleanupTestProcesses(browser,[server],
    "player-first touch HTTP server");}
});


test("shared A/B updates every realtime model and compact numeric controls stay expanded",async()=>{
  const port=18809;
  const server=spawn(python,["-m","http.server",String(port),"--bind","127.0.0.1"],{
    cwd:siteRoot,stdio:"ignore"
  });
  let browser;
  try{
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required", "--mute-audio"]
    });
    const page=await browser.newPage();
    await page.goto("http://127.0.0.1:"+port+"/?legacyUi=1",{waitUntil:"domcontentloaded",timeout:20000});
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",{timeout:20000});
    await page.$eval(".model-info-controls",el=>{el.open=true;});
    await page.$eval(".model-extra-controls",el=>{el.open=true;});
    const ui=await page.evaluate(()=>({
      modelInfo:document.querySelector(".model-info-controls").open,
      modelDetails:document.querySelector(".model-extra-controls").open,
      loopDetails:document.querySelector("#player-loop-fields").hidden,
      inlinePitch:document.querySelector("#granular-pitch-value").closest(".player-tune-control")===
        document.querySelector("#granular-pitch").closest(".player-tune-control"),
      inlineSpeed:document.querySelector("#granular-speed-value").closest(".player-tune-control")===
        document.querySelector("#granular-speed").closest(".player-tune-control"),
      railRangeContext:!document.querySelector("#granular-range")&&
        document.querySelector("#granular-speed-label").getAttribute("aria-haspopup")==="menu",
      noDevelopmentQualityNote:document.querySelector(".player-quality-note")===null,
      inlineAB:document.querySelector("#player-loop-fields").hidden&&
        document.querySelectorAll("#player-loop-fields input[type=hidden]").length===2,
      modelNumbers:["lab-short","lab-long","lab-windows","lab-period-cycles"]
        .every(id=>document.querySelector("#"+id+"-value")?.type==="number"),
      hiddenOutputs:["granular-pitch-output","granular-speed-output","lab-short-output"]
        .every(id=>document.getElementById(id).hidden)
    }));
    assert.ok(Object.values(ui).every(Boolean),JSON.stringify(ui));
    await (await page.$("#audio-file")).uploadFile(recording);
    await page.waitForSelector("#play-main:not([disabled])",{timeout:20000});
    await page.click("#play-main");
    await page.waitForFunction(()=>document.querySelector("#rt-telemetry")
      ?.dataset.pcmTransport==="pv-phase-locked",{timeout:20000});
    const routes={spectral:"spectral-realtime",pv:"pv-phase-locked",
      wsola:"wsola-source-time",dual:"dual-transient-source-time",
      am:"am-envelope-source-time",granular:"granular-experimental"};
    for(const [index,[mode,route]] of Object.entries(routes).entries()){
      // Keep this route matrix independent of the user's current default model.
      await page.evaluate(selected=>{
        const input=document.getElementById("lab-model");
        input.value=selected;input.dispatchEvent(new Event("change",{bubbles:true}));
      },mode);
      await page.waitForFunction(expected=>
        document.querySelector("#rt-telemetry")?.dataset.pcmTransport===expected,
        {timeout:20000},route);
      const starts=Number(await page.$eval("#rt-telemetry",el=>el.dataset.pcmNodeStarts));
      const a=1000+index*150,b=4000+index*150;
      await page.evaluate(({a,b})=>{
        for(const [id,value] of [["player-loop-a",a],["player-loop-b",b]]){
          const input=document.getElementById(id);
          input.value=String(value);
          input.dispatchEvent(new Event("change",{bubbles:true}));
        }
      },{a,b});
      await page.waitForFunction(({a,b})=>{
        const hint=document.querySelector("#player-loop-hint")?.textContent||"";
        const frame=Number(document.querySelector("#granular-optin-status")?.dataset.renderFrame);
        return hint.includes("反映が完了")&&Number.isFinite(frame)&&frame>=a&&frame<b;
      },{timeout:12000},{a,b});
      const after=Number(await page.$eval("#rt-telemetry",el=>el.dataset.pcmNodeStarts));
      assert.equal(after,starts,mode+" must not recreate the Worklet on A/B edits");
    }
    // The number itself is editable; it is not an inert duplicate readout.
    await page.evaluate(()=>{
      const selected=document.querySelector("#lab-model");
      selected.value="dual";
      selected.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.waitForFunction(()=>document.querySelector("#lab-short-value")?.disabled===false,
      {timeout:10000});
    await page.evaluate(()=>{
      const input=document.querySelector("#lab-short-value");
      input.value="256";
      input.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.waitForFunction(()=>document.querySelector("#lab-short").value==="8"&&
      document.querySelector("#lab-short-value").value==="256"&&
      document.querySelector("#lab-short-output").textContent==="256 samples",
      {timeout:10000});
    await page.evaluate(()=>{
      const input=document.querySelector("#lab-short-value");
      input.value="300";
      input.dispatchEvent(new Event("change",{bubbles:true}));
    });
    assert.equal(await page.$eval("#lab-short",el=>el.value),"8",
      "invalid freeform FFT size must not silently change the model");
    assert.equal(await page.$eval("#lab-short-value",el=>el.validity.customError),true);
  }finally{
    await cleanupTestProcesses(browser,[server],
      "player-first settings HTTP server");
  }
});

test("progressive file selection: stale metadata cannot orphan a newer candidate; cancelling a large selection has no side effect",{
  timeout:60000
},async()=>{
  const port=18779;
  const dir=await mkdtemp(path.join(tmpdir(),"audio-lab-source-selection-"));
  const large=path.join(dir,"declined-large.wav");
  let server,browser,page;
  try{
    // Real file above the existing warning threshold, sparse on disk. It
    // must never be decoded because the native confirmation is dismissed.
    const fd=await open(large,"w");
    try{await fd.truncate(75_000_001);}finally{await fd.close();}
    const encoded=(await readFile(recording)).toString("base64");
    server=spawn(python,["-m","http.server",String(port),"--bind","127.0.0.1"],{
      cwd:siteRoot,stdio:"ignore"
    });
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required","--mute-audio"]
    });
    page=await browser.newPage();
    const errors=[];page.on("pageerror",err=>errors.push(err.message));
    await page.goto("http://127.0.0.1:"+port+"/",{waitUntil:"domcontentloaded",timeout:20000});
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",{timeout:20000});
    await (await page.$("#audio-file")).uploadFile(recording);
    await page.waitForFunction(()=>document.querySelector("#audio-picker-label")
      ?.textContent==="meta-piano-a0-cc0-3s-48khz.wav"&&
      !document.querySelector("#play-main")?.disabled,{timeout:15000});
    // Instrument ONLY the pinned decoder's metadata/PCM completion timing.
    // Actual File input, metadata decoder, app load and disposal remain real.
    // _blob and _track are test-only observations of the pinned 1.66.1 vendor.
    await page.evaluate(async encoded=>{
      const media=await import("./vendor/mediabunny-1.66.1.mjs");
      const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
      const events=[],gates={};
      for(const name of ["race-a.wav","race-b.wav","race-d.wav"]){
        let release;
        const wait=new Promise(resolve=>{release=resolve;});
        gates[name]={wait,release};
      }
      const inputName=input=>input.source?._blob?.name;
      const record=(type,name)=>{if(name)events.push({type,name});};
      const nativeCanRead=media.Input.prototype.canRead;
      const nativeDispose=media.Input.prototype.dispose;
      const nativeSamples=media.AudioSampleSink.prototype.samples;
      media.Input.prototype.canRead=async function(...args){
        const name=inputName(this);
        record("metadata",name);
        if(name==="race-a.wav")await gates[name].wait;
        return nativeCanRead.apply(this,args);
      };
      media.Input.prototype.dispose=function(...args){
        record("dispose",inputName(this));
        return nativeDispose.apply(this,args);
      };
      media.AudioSampleSink.prototype.samples=function(...args){
        const name=inputName(this._track.input);
        const original=nativeSamples.apply(this,args);
        if(name!=="race-b.wav"&&name!=="race-d.wav")return original;
        record("pcm",name);
        return (async function*(){await gates[name].wait;yield* original;})();
      };
      window.__sourceRace={events,gates,select(name){
        const input=document.querySelector("#audio-file");
        const transfer=new DataTransfer();
        transfer.items.add(new File([bytes],name,{type:"audio/wav"}));
        input.files=transfer.files;input.dispatchEvent(new Event("change",{bubbles:true}));
      },drop(name){
        const transfer=new DataTransfer();
        transfer.items.add(new File([bytes],name,{type:"audio/wav"}));
        const target=document.querySelector("#wave");
        const over=new DragEvent("dragover",{bubbles:true,cancelable:true,dataTransfer:transfer});
        target.dispatchEvent(over);
        const drop=new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:transfer});
        target.dispatchEvent(drop);
        return over.defaultPrevented&&drop.defaultPrevented;
      }};
    },encoded);
    const select=name=>page.evaluate(name=>window.__sourceRace.select(name),name);
    const waitEvent=(type,name)=>page.waitForFunction(({type,name})=>
      window.__sourceRace.events.some(e=>e.type===type&&e.name===name),
      {timeout:10000},{type,name});
    const release=name=>page.evaluate(name=>window.__sourceRace.gates[name].release(),name);
    const waitFile=name=>page.waitForFunction(name=>
      document.querySelector("#audio-picker-label")?.textContent===name&&
      !document.querySelector("#play-main")?.disabled,{timeout:15000},name);
    await select("race-a.wav");await waitEvent("metadata","race-a.wav");
    await select("race-b.wav");await waitEvent("pcm","race-b.wav");
    await release("race-a.wav");await waitEvent("dispose","race-a.wav");
    // A finishes stale while B owns an in-flight first PCM read. Selecting C
    // must dispose B BEFORE beginning C's metadata, not after B eventually
    // resolves. On the old code A unconditionally erased B's handle.
    assert.equal(await page.evaluate(()=>window.__sourceRace.drop("race-c.wav")),true,
      "file drop on the waveform is consumed by the existing source loader");
    await waitEvent("metadata","race-c.wav");
    const beforeRelease=await page.evaluate(()=>window.__sourceRace.events.slice());
    const disposeB=beforeRelease.findIndex(e=>e.type==="dispose"&&e.name==="race-b.wav");
    const metadataC=beforeRelease.findIndex(e=>e.type==="metadata"&&e.name==="race-c.wav");
    await release("race-b.wav");
    await waitFile("race-c.wav");
    assert.ok(disposeB>=0&&disposeB<metadataC,
      "obsolete B must be cancelled before C starts: "+JSON.stringify(beforeRelease));
    await select("race-d.wav");await waitEvent("pcm","race-d.wav");
    let dialogs=0,dialogText="";
    const dismissed=new Promise((resolve,reject)=>{
      page.once("dialog",async dialog=>{
        dialogs++;dialogText=dialog.message();
        try{await dialog.dismiss();resolve();}catch(e){reject(e);}
      });
    });
    await (await page.$("#audio-file")).uploadFile(large);
    await dismissed;
    const duringCancel=await page.evaluate(()=>({
      events:window.__sourceRace.events.slice(),
      picker:document.querySelector("#audio-picker-label").textContent,
      meta:document.querySelector("#file-meta").textContent
    }));
    assert.equal(dialogs,1);
    assert.match(dialogText,/75 MB/);
    assert.ok(!duringCancel.events.some(e=>e.name==="declined-large.wav"),
      "declined selection must never start metadata");
    assert.ok(!duringCancel.events.some(e=>e.type==="dispose"&&e.name==="race-d.wav"),
      "declining another file must not cancel the current pending source");
    assert.match(duringCancel.meta,/race-d\.wav/);
    await release("race-d.wav");await waitFile("race-d.wav");
    const result=await page.evaluate(()=>({events:window.__sourceRace.events.slice(),
      picker:document.querySelector("#audio-picker-label").textContent,
      meta:document.querySelector("#file-meta").textContent,
      a:document.querySelector("#player-loop-a").value,
      b:document.querySelector("#player-loop-b").value}));
    assert.equal(result.picker,"race-d.wav");
    assert.equal(result.a,"0");assert.equal(result.b,"144000");
    assert.deepEqual(errors,[]);
    console.log("SOURCE_SELECTION_OWNERSHIP "+JSON.stringify({beforeRelease,duringCancel,
      result,dialogs}));
  }finally{
    try{
      if(page)await page.evaluate(()=>Object.values(window.__sourceRace?.gates||{})
        .forEach(g=>g.release())).catch(()=>{});
      await cleanupTestProcesses(browser,server?[server]:[],"source-selection HTTP server");
    }finally{await rm(dir,{recursive:true,force:true});}
  }
});
