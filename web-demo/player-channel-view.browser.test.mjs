import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import puppeteer from "puppeteer-core";
import {cleanupTestProcesses} from "./test-process-cleanup.mjs";

const siteRoot=process.env.AUDIO_LAB_TEST_SITE||"_site";
const python=process.env.PYTHON_EXECUTABLE||"python3";

function stereoWaveFile(){
  const rate=48_000,frames=rate*2,dataBytes=frames*4;
  const bytes=new ArrayBuffer(44+dataBytes),view=new DataView(bytes);
  const text=(offset,value)=>[...value].forEach((char,index)=>
    view.setUint8(offset+index,char.charCodeAt(0)));
  text(0,"RIFF");view.setUint32(4,36+dataBytes,true);text(8,"WAVE");
  text(12,"fmt ");view.setUint32(16,16,true);view.setUint16(20,1,true);
  view.setUint16(22,2,true);view.setUint32(24,rate,true);
  view.setUint32(28,rate*4,true);view.setUint16(32,4,true);
  view.setUint16(34,16,true);text(36,"data");view.setUint32(40,dataBytes,true);
  for(let frame=0;frame<frames;frame++){
    const left=Math.round(Math.sin(2*Math.PI*330*frame/rate)*.72*32767);
    const right=Math.round(Math.sin(2*Math.PI*880*frame/rate)*.18*32767);
    view.setInt16(44+frame*4,left,true);
    view.setInt16(46+frame*4,right,true);
  }
  return bytes;
}

async function waitForServer(url,server){
  const deadline=Date.now()+10_000;
  while(Date.now()<deadline){
    if(server.exitCode!==null)throw Error("stereo waveform test server exited");
    try{const response=await fetch(url);if(response.ok)return;}
    catch{}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw Error("stereo waveform test server did not become ready");
}

test("real page preserves stereo identity through mouse, keyboard and fade interactions",{
  timeout:90_000
},async()=>{
  const port=18793;
  const server=spawn(python,["-m","http.server",String(port),"--bind","127.0.0.1"],{
    cwd:siteRoot,stdio:"ignore"
  });
  let browser;
  try{
    await waitForServer(`http://127.0.0.1:${port}/`,server);
    browser=await puppeteer.launch({
      executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",
      headless:true,args:["--no-sandbox","--disable-dev-shm-usage","--mute-audio"]
    });
    const page=await browser.newPage();
    await page.setViewport({width:393,height:853,deviceScaleFactor:1.5,
      isMobile:true,hasTouch:true});
    await page.goto(`http://127.0.0.1:${port}/`,{waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.documentElement.dataset.fwBoot==="ready",
      {timeout:20_000});
    const wav=Buffer.from(stereoWaveFile()).toString("base64");
    await page.evaluate(encoded=>{
      const binary=atob(encoded),bytes=new Uint8Array(binary.length);
      for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
      const file=new File([bytes],"stereo-channel-contract.wav",{type:"audio/wav"});
      const transfer=new DataTransfer();transfer.items.add(file);
      const input=document.querySelector("#audio-file");input.files=transfer.files;
      input.dispatchEvent(new Event("change",{bubbles:true}));
    },wav);
    await page.waitForFunction(()=>document.querySelector("#file-meta")?.textContent
      .includes("stereo-channel-contract.wav"),{timeout:20_000});
    await page.waitForFunction(()=>{
      const button=document.querySelector("#wave-channel-toggle");
      return button&&!button.hidden&&button.textContent==="LR";
    },{timeout:20_000});

    const colorCounts=()=>page.$eval("#wave-detail",canvas=>{
      if(!canvas.width||!canvas.height)return {left:0,right:0};
      const data=canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
      const bounds=canvas.getBoundingClientRect(),marker=document.querySelector("#wave-a-marker"),
        markerBounds=marker&&!marker.hidden?marker.getBoundingClientRect():null,
        markerX=markerBounds&&bounds.width?
          (markerBounds.left+markerBounds.width/2-bounds.left)*canvas.width/bounds.width:null,
        markerRadius=4*canvas.width/Math.max(1,bounds.width);
      let left=0,right=0;
      for(let i=0;i<data.length;i+=4){
        const x=(i/4)%canvas.width;
        // The A marker is drawn on the same canvas in a similar green.
        if(markerX!==null&&Math.abs(x-markerX)<=markerRadius)continue;
        const r=data[i],g=data[i+1],b=data[i+2];
        if(r<155&&g>180&&b>160&&g>b)left++;
        if((r>200&&g>140&&g<220&&b>210)||(r>95&&r<135&&g>135&&g<175&&b>175&&b<210))right++;
      }
      return {left,right};
    });
    const waitForColors=async view=>{
      try{
        await page.waitForFunction(view=>{
          const canvas=document.querySelector("#wave-detail");
          if(!canvas?.width||!canvas.height)return false;
          const data=canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
          const bounds=canvas.getBoundingClientRect(),marker=document.querySelector("#wave-a-marker"),
            markerBounds=marker&&!marker.hidden?marker.getBoundingClientRect():null,
            markerX=markerBounds&&bounds.width?
              (markerBounds.left+markerBounds.width/2-bounds.left)*canvas.width/bounds.width:null,
            markerRadius=4*canvas.width/Math.max(1,bounds.width);
          let left=0,right=0;
          for(let i=0;i<data.length;i+=4){
            const x=(i/4)%canvas.width;
            // Keep source channel checks independent from the A-marker guide.
            if(markerX!==null&&Math.abs(x-markerX)<=markerRadius)continue;
            const r=data[i],g=data[i+1],b=data[i+2];
            if(r<155&&g>180&&b>160&&g>b)left++;
            if((r>200&&g>140&&g<220&&b>210)||(r>95&&r<135&&g>135&&g<175&&b>175&&b<210))right++;
          }
          return view==="LR"?left>0&&right>0:
            view==="L"?left>0&&right===0:left===0&&right>0;
        },{timeout:15_000},view);
      }catch(error){
        const diagnostic=await page.$eval("#wave-detail",canvas=>{
          const context=canvas.width&&canvas.height?canvas.getContext("2d"):null;
          const data=context?.getImageData(0,0,canvas.width,canvas.height).data??
            new Uint8ClampedArray(0);
          const bounds=canvas.getBoundingClientRect(),marker=document.querySelector("#wave-a-marker"),
            markerBounds=marker&&!marker.hidden?marker.getBoundingClientRect():null,
            markerX=markerBounds&&bounds.width?
              (markerBounds.left+markerBounds.width/2-bounds.left)*canvas.width/bounds.width:null,
            markerRadius=4*canvas.width/Math.max(1,bounds.width);
          let left=0,right=0,greenDominant=0,blueDominant=0,nonBackground=0;
          for(let i=0;i<data.length;i+=4){
            const x=(i/4)%canvas.width;
            if(markerX!==null&&Math.abs(x-markerX)<=markerRadius)continue;
            const r=data[i],g=data[i+1],b=data[i+2];
            if(r<155&&g>180&&b>160&&g>b)left++;
            if((r>200&&g>140&&g<220&&b>210)||(r>95&&r<135&&g>135&&g<175&&b>175&&b<210))right++;
            if(g>b+20&&g>r+25)greenDominant++;
            if(b>g+20&&b>r+25)blueDominant++;
            if(r>20||g>35||b>40)nonBackground++;
          }
          const button=document.querySelector("#wave-channel-toggle");
          const wrap=canvas.closest(".wave-detail-wrap");
          return {view:button?.textContent,selected:button?.dataset.channelView,
            hidden:button?.hidden,availability:wrap?.dataset.waveformAvailability,
            mode:wrap?.dataset.waveformMode,canvas:{width:canvas.width,height:canvas.height,
              busy:canvas.getAttribute("aria-busy"),frame:canvas.getAttribute("aria-valuenow")},
            excludedMarkerX:markerX,markerRadius,
            pixels:{left,right,greenDominant,blueDominant,nonBackground}};
        });
        console.error("CHANNEL_VIEW_FAILURE "+JSON.stringify(diagnostic));
        throw error;
      }
    };
    await waitForColors("LR");
    const blend=await page.evaluate(async()=>{
      const {drawOverviewPeaks}=await import("./waveform-range-peaks.mjs");
      const c=document.createElement("canvas");c.style.width="16px";document.body.append(c);
      drawOverviewPeaks(c,Array.from({length:16},()=>[[-.6,.2],[-.2,.6]]),{ratio:2,cssHeight:40,minWidth:1,channelView:"LR"});
      const ctx=c.getContext("2d"),at=y=>Array.from(ctx.getImageData(8,y,1,1).data);
      const result={left:at(56),right:at(24),overlap:at(40),empty:at(4)};c.remove();return result;
    });
    assert.deepEqual(blend.left,[117,217,197,255]);
    assert.deepEqual(blend.right,[255,184,250,255]);
    assert.ok(blend.overlap.slice(0,3).every((v,i)=>Math.abs(v-[117,157,193][i])<=1)&&blend.overlap[3]===255,JSON.stringify(blend));
    assert.equal(blend.empty[3],0);
    const sampleBlend=await page.evaluate(async()=>{
      const {createPlayerWaveEditor}=await import("./player-wave-editor.mjs");
      const wrap=document.createElement("div");wrap.style.cssText="position:fixed;left:-1000px;top:0;width:128px;height:100px";
      const canvas=document.createElement("canvas");canvas.style.cssText="display:block;width:128px;height:100px";
      wrap.append(canvas);document.body.append(wrap);
      const node=()=>document.createElement("div");
      const editor=createPlayerWaveEditor({canvas,wrap,overviewSelection:node(),markerA:node(),markerB:node(),
        zoomIn:node(),zoomOut:node(),zoomLabel:node(),getPosition:()=>4/48000,onPosition(){},onStart(){},
        onAB:()=>({a:0,b:8,enabled:false}),onScrubState(){}});
      const at=value=>Array.from(canvas.getContext("2d").getImageData(Math.floor(canvas.width/2),
        Math.floor(canvas.height*(.5-.4*value)),1,1).data);
      try{
        editor.setSource([new Float32Array(8).fill(.25),new Float32Array(8).fill(-.5)],48000);
        const separate=at(-.5);
        editor.setSource([new Float32Array(8).fill(.25),new Float32Array(8).fill(.25)],48000);
        return {separate,overlap:at(.25)};
      }finally{editor.setSource(null,48000);wrap.remove();}
    });
    assert.deepEqual(sampleBlend.separate,[255,184,250,255],"R-only sample dot must not multiply with its own line");
    assert.ok(sampleBlend.overlap.slice(0,3).every((v,i)=>Math.abs(v-[117,157,193][i])<=1)&&sampleBlend.overlap[3]===255,JSON.stringify(sampleBlend));
    // Normal settings expose the same existing inspector; changes affect
    // both waveforms immediately without changing the playhead or LR mode.
    await page.click("#settings-open");
    assert.equal(await page.$eval("#debug-mode",el=>el.getClientRects().length>0),true);
    await page.click("#debug-mode");
    await page.waitForFunction(()=>document.querySelector("#fw-layout-inspector")?.shadowRoot?.querySelector('[data-wave-color="left"]'));
    await page.click("#settings-close");
    const colorFrame=await page.$eval("#wave-detail",el=>el.getAttribute("aria-valuenow"));
    await page.evaluate(()=>{
      const root=document.querySelector("#fw-layout-inspector").shadowRoot;
      const input=root.querySelector('[data-wave-color="left"]');
      input.value="#ff00ff";input.dispatchEvent(new Event("input",{bubbles:true}));input.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.waitForFunction(()=>{
      return ["#wave","#wave-detail"].every(id=>{
        const canvas=document.querySelector(id),data=canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
        for(let i=0;i<data.length;i+=4)if(data[i]>150&&data[i+1]<90&&data[i+2]>150&&data[i+3]>50)return true;
        return false;
      });
    });
    assert.equal(await page.$eval("#wave-detail",el=>el.getAttribute("aria-valuenow")),colorFrame);
    assert.equal(await page.$eval("#wave-channel-toggle",el=>el.textContent),"LR");
    await page.evaluate(()=>document.querySelector("#fw-layout-inspector").shadowRoot.querySelector('[data-wave-alpha="left"]').value="128");
    await page.evaluate(()=>{
      const el=document.querySelector("#fw-layout-inspector").shadowRoot.querySelector('[data-wave-alpha="left"]');
      el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));
    });
    assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("audio-lab:waveform-appearance:v1")).left),"#ff00ff80");
    await page.evaluate(()=>document.querySelector("#fw-layout-inspector").shadowRoot.querySelector("#wave-appearance-reset").click());
    await page.click("#settings-open");await page.click("#debug-mode");await page.click("#settings-close");
    await page.waitForFunction(()=>document.querySelector("#fw-layout-inspector").hidden);
    await waitForColors("LR");
    const geometry=await page.evaluate(()=>{
      const wrap=document.querySelector(".wave-detail-wrap").getBoundingClientRect();
      const button=document.querySelector("#wave-channel-toggle").getBoundingClientRect();
      const zoom=document.querySelector(".wave-zoom-actions").getBoundingClientRect();
      const canvas=document.querySelector("#wave-detail");
      return {left:button.left,top:button.top,right:button.right,
        wrapLeft:wrap.left,wrapTop:wrap.top,zoomLeft:zoom.left,
        frame:canvas.getAttribute("aria-valuenow")};
    });
    assert.ok(geometry.left>=geometry.wrapLeft&&geometry.top>=geometry.wrapTop&&
      geometry.right<geometry.zoomLeft,"selector stays in the waveform top-left clear of zoom controls");
    const button=page.locator("#wave-channel-toggle");
    await button.click();await page.waitForFunction(()=>
      document.querySelector("#wave-channel-toggle")?.textContent==="L");
    await waitForColors("L");
    assert.equal(await page.$eval("#wave-detail",canvas=>canvas.getAttribute("aria-valuenow")),
      geometry.frame,"channel selection does not seek");
    await button.click();await page.waitForFunction(()=>
      document.querySelector("#wave-channel-toggle")?.textContent==="R");
    await waitForColors("R");
    await button.click();await page.waitForFunction(()=>
      document.querySelector("#wave-channel-toggle")?.textContent==="LR");
    await waitForColors("LR");
    const bothChannels=await colorCounts();
    assert.ok(bothChannels.left>0&&bothChannels.right>0,
      "both independently colored channels remain visible in LR mode");

    await page.evaluate(()=>document.activeElement?.blur());
    await page.mouse.move(2,2);
    await new Promise(resolve=>setTimeout(resolve,3200));
    assert.ok(Math.abs(Number(await page.$eval("#wave-channel-toggle",
      el=>getComputedStyle(el).opacity))-.2)<.02,
      "the inactive selector fades after three seconds");
    await page.focus("#wave-channel-toggle");
    await page.keyboard.press("Space");
    await page.waitForFunction(()=>document.querySelector("#wave-channel-toggle")?.textContent==="L");
    await waitForColors("L");
  }finally{
    await cleanupTestProcesses(browser,[server],"stereo waveform test HTTP server");
  }
});
