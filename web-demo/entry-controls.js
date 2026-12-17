/** Small entry controls do not depend on the large audio/WASM module graph.
 * Settings and the native <input type=file> must remain discoverable even if
 * a DSP module or deployment resource fails to load.
 */
(()=>{
  // Legacy UI is available only for inherited engineering regression checks.
  // Audio Time users see the dedicated player/model interface by default.
  document.body.dataset.legacyTools=new URL(location.href).searchParams.get("legacyUi")==="1"?"1":"0";
  const $=id=>document.querySelector(id);
  const dialog=$("#settings-dialog");
  const opener=$("#settings-open");
  if(document.body.dataset.legacyTools!=="1"){
    $("#model-settings-host").appendChild($("#audio-lab"));
    dialog.querySelector(".settings-head").insertBefore($("#debug-mode-label"),$("#settings-close"));
    $("#model-settings-host").appendChild($("#debug-mode-feedback"));
    for(const id of ["stop","play-dry","play-wet"]){
      const control=$("#"+id);
      control.hidden=true;
      control.setAttribute("aria-hidden","true");
      control.tabIndex=-1;
    }
  }
  const show=()=>{
    if(dialog.open)return;
    try{if(typeof dialog.showModal!=="function")throw Error("no dialog API");dialog.showModal();}
    catch{dialog.setAttribute("open","");dialog.setAttribute("role","dialog");}
  };
  const close=()=>{
    if(!dialog.open)return;
    try{if(typeof dialog.close==="function")dialog.close();else dialog.removeAttribute("open");}
    catch{dialog.removeAttribute("open");}
    opener.focus();
  };
  const debug=$("#debug-mode");
  const debugKey="frequency-warp:debug-mode:v1";
  const initiallyRequested=new URL(location.href).searchParams.get("layout_editor")==="1";
  try{debug.checked=initiallyRequested||localStorage.getItem(debugKey)==="1";}
  catch{debug.checked=initiallyRequested;}
  const debugFeedback=$("#debug-mode-feedback");
  let debugRevision=0;
  async function updateDebug(persist){
    const revision=++debugRevision;
    const enabled=debug.checked;
    debugFeedback.hidden=true;
    debugFeedback.textContent="";
    if(persist)try{localStorage.setItem(debugKey,enabled?"1":"0");}catch{}
    if(!enabled){
      // Explicit settings switch takes precedence over a stale URL opt-in.
      const url=new URL(location.href);
      url.searchParams.delete("layout_editor");
      history.replaceState(history.state,"",url);
      window.dispatchEvent(new CustomEvent("fw:debug-change",{detail:{enabled:false}}));
      return;
    }
    try{
      await import("./visual-editor.mjs");
      // A late module must not re-enable an inspector after an OFF gesture.
      if(revision!==debugRevision||!debug.checked)return;
      window.dispatchEvent(new CustomEvent("fw:debug-change",{detail:{enabled:true}}));
    }catch(error){
      if(revision!==debugRevision||!debug.checked)return;
      debug.checked=false;
      try{localStorage.setItem(debugKey,"0");}catch{}
      debugFeedback.textContent="レイアウト編集を読み込めませんでした。接続を確認し、再度オンにしてください。";
      debugFeedback.hidden=false;
      console.warn("Frequency Warp debug editor could not load",error);
    }
  }
  debug.addEventListener("change",()=>void updateDebug(true));
  if(debug.checked)void updateDebug(false);
  for(const tip of document.querySelectorAll("details.info-tip,details.help-inline")){
    const close=()=>tip.open=false;
    tip.addEventListener("pointerenter",e=>{if(e.pointerType==="mouse")tip.open=true;});
    tip.addEventListener("pointerleave",e=>{if(e.pointerType==="mouse")close();});
    tip.addEventListener("focusout",e=>{if(!tip.contains(e.relatedTarget))close();});
    tip.addEventListener("keydown",e=>{if(e.key==="Escape"){close();e.stopPropagation();}});
  }
  document.addEventListener("pointerdown",e=>{
    for(const tip of document.querySelectorAll("details.info-tip[open],details.help-inline[open]"))
      if(!tip.contains(e.target))tip.open=false;
  },true);
  opener.addEventListener("click",show);
  $("#settings-inline").addEventListener("click",show);
  $("#settings-close").addEventListener("click",close);
  $("#settings-done").addEventListener("click",close);
  dialog.addEventListener("click",event=>{if(event.target===dialog)close();});
  // Independent of the Web DSP module: the HUD remains usable on load errors.
  const hud=$("#runtime-hud"),hudHead=$("#runtime-hud-head");
  const collapse=$("#runtime-hud-collapse"),hide=$("#runtime-hud-hide");
  const restore=$("#runtime-hud-restore"),brief=$("#runtime-hud-brief");
  const updateBrief=()=>{
    brief.textContent=($("#rt-indicator")?.textContent||"停止中").slice(0,55);
  };
  new MutationObserver(updateBrief).observe($("#rt-indicator"),{childList:true,subtree:true,characterData:true});
  updateBrief();
  // The existing HUD is the sole floating notice/details surface. Never
  // reparent it into the transport or allocate player space for errors.
  if(document.body.dataset.legacyTools!=="1"){
    const summary=$("#audio-state-summary"),detail=$("#audio-diagnostics-toggle");
    const statusRow=$("#audio-status-row");
    hud.insertBefore(statusRow,$("#runtime-hud-body"));
    detail.setAttribute("aria-controls","runtime-hud-body");
    statusRow.appendChild(hide);
    hide.setAttribute("aria-label","通知を閉じる");
    let dismissed=null;
    const indicator=$("#rt-indicator"),status=$("#status"),modelStatus=$("#lab-status");
    const displayState=()=>{
      const error=status.dataset.kind==="error";
      const warning=status.dataset.kind==="warning";
      const pending=modelStatus.textContent.includes("適用待ち");
      const actual=(indicator.textContent||"停止中").trim();
      const expanded=hud.classList.contains("is-expanded");
      const noticeKey=JSON.stringify([status.dataset.kind,status.textContent,pending]);
      if(dismissed!==noticeKey)dismissed=null;
      const visible=expanded||((error||warning||pending)&&dismissed!==noticeKey);
      const waitingForFile=$("#play-main")?.disabled===true&&!error&&!warning&&!expanded;
      summary.hidden=waitingForFile;
      summary.classList.toggle("sr-only",!visible);
      hud.dataset.notice=String(visible&&!waitingForFile);
      statusRow.dataset.visible=String(visible&&!waitingForFile);
      detail.hidden=waitingForFile||(!(error||warning)&&!expanded);
      if(waitingForFile)return;
      // Requested/legacy diagnostic warnings may outlive Play/Pause/Stop.
      // Render the REAL transport state first, not a stale "playing" verb
      // copied from a previous warning. Keep the warning itself discoverable.
      const transport=actual.split(" · ").find(part=>
        /再生中|一時停止中|停止中/.test(part))||actual.split(" · ")[0]||"停止中";
      summary.dataset.kind=error?"error":pending||warning?"warning":"info";
      if(expanded){
        summary.textContent="音声・処理状態";
      }else if(error){
        summary.textContent=status.textContent||"音声の処理状態を確認してください。";
      }else if(pending){
        summary.textContent=transport+" · モデル設定は適用待ち（指定値を保持）";
      }else if(warning){
        const note=(status.textContent||"").trim()
          .replace(/^(?:再生中|原音再生中|モデル再生中)[。:：・\s]+/,"").trim();
        summary.textContent=transport+" · "+(note||"処理上の注意があります。");
      }else{
        // A stopped transport can still be ready to play. File readiness
        // belongs in the visible status, not only the hidden diagnostic DOM.
        if(actual.startsWith("停止中")&&status.textContent.includes("読み込み完了")){
          summary.textContent="読み込み完了。再生できます。";
        }else if(actual.startsWith("停止中")&&status.textContent.includes("音声ファイルを選択")){
          summary.textContent="音声ファイルを選択してください。";
        }else{
          const short=actual.split(" · ").slice(0,2).join(" · ");
          summary.textContent=short.length>85?short.slice(0,84)+"…":short;
        }
      }
    };
    const monitor=new MutationObserver(displayState);
    monitor.observe(indicator,{childList:true,subtree:true,characterData:true});
    monitor.observe(modelStatus,{childList:true,subtree:true,characterData:true});
    monitor.observe(status,{childList:true,subtree:true,characterData:true,
      attributes:true,attributeFilter:["data-kind"]});
    monitor.observe($("#play-main"),{attributes:true,attributeFilter:["disabled"]});
    detail.addEventListener("click",()=>{
      const open=hud.classList.toggle("is-expanded");
      detail.setAttribute("aria-expanded",String(open));
      detail.textContent=open?"閉じる":"詳細";
      displayState();
    });
    hide.addEventListener("click",()=>{
      dismissed=JSON.stringify([status.dataset.kind,status.textContent,
        modelStatus.textContent.includes("適用待ち")]);
      hud.classList.remove("is-expanded");
      detail.setAttribute("aria-expanded","false");
      detail.textContent="詳細";
      displayState();
    });
    hud.addEventListener("keydown",event=>{
      if(event.key==="Escape"){hide.click();event.preventDefault();}
    });
    displayState();
  }
  collapse.addEventListener("click",()=>{
    const folded=hud.classList.toggle("is-collapsed");
    collapse.textContent=folded?"+":"−";
    collapse.setAttribute("aria-expanded",String(!folded));
    collapse.setAttribute("aria-label",folded?"処理状態の詳細を開く":"処理状態の詳細を畳む");
  });
  if(document.body.dataset.legacyTools==="1")hide.addEventListener("click",()=>{
    hud.classList.add("is-hidden");restore.hidden=false;updateBrief();
  });
  restore.addEventListener("click",()=>{
    hud.classList.remove("is-hidden");restore.hidden=true;
  });
  let drag=null;
  hudHead.addEventListener("pointerdown",event=>{
    if(event.button!==0||event.target.closest("button"))return;
    const box=hud.getBoundingClientRect();
    drag={id:event.pointerId,dx:event.clientX-box.left,dy:event.clientY-box.top};
    hudHead.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  hudHead.addEventListener("pointermove",event=>{
    if(!drag||drag.id!==event.pointerId)return;
    hud.style.right="auto";hud.style.bottom="auto";
    const width=hud.offsetWidth,height=hud.offsetHeight;
    hud.style.left=Math.max(0,Math.min(window.innerWidth-width,event.clientX-drag.dx))+"px";
    hud.style.top=Math.max(0,Math.min(window.innerHeight-height,event.clientY-drag.dy))+"px";
  });
  const endDrag=()=>{drag=null;};
  hudHead.addEventListener("pointerup",endDrag);
  hudHead.addEventListener("pointercancel",endDrag);
  window.addEventListener("resize",()=>{
    if(!hud.style.left)return;
    hud.style.left=Math.max(0,Math.min(innerWidth-hud.offsetWidth,parseFloat(hud.style.left)))+"px";
    hud.style.top=Math.max(0,Math.min(innerHeight-hud.offsetHeight,parseFloat(hud.style.top)))+"px";
  });
  // A missing top-level import prevents app.mjs from executing *any* handler.
  // Avoid a deceptively ready UI when this happens: settings stay usable and
  // native file chooser opens, while audio decoding reports the missing boot.
  setTimeout(()=>{
    if(document.documentElement.dataset.fwBoot!=="ready"){
      const status=$("#status");
      if(status){
        status.textContent="音声処理の起動に失敗しました。ページを再読込みしてください。";
        status.dataset.kind="error";
      }
    }
  },7000);
})();
