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
  // A short waveform-local notice and one retained settings record.
  // No timer is renewed by progress/telemetry or ordinary redraws.
  if(document.body.dataset.legacyTools!=="1"){
    const summary=$("#audio-state-summary"),detail=$("#audio-diagnostics-toggle");
    const statusRow=$("#audio-status-row");
    $(".wave-detail-wrap").appendChild(statusRow);
    dialog.querySelector(".settings-body").prepend(hud);
    const last=document.createElement("div");
    last.id="audio-last-notice";last.className="status";last.hidden=true;
    $("#runtime-hud-body").appendChild(last);
    const title=document.createElement("strong");
    title.textContent="音声・処理状態";
    hud.prepend(title);
    detail.setAttribute("aria-controls","settings-dialog");
    detail.removeAttribute("aria-expanded");
    detail.textContent="詳細";
    const indicator=$("#rt-indicator"),status=$("#status"),modelStatus=$("#lab-status");
    let noticeKey=null,visible=false,timer=null;
    const setVisible=value=>{
      visible=value;
      statusRow.dataset.visible=String(value);
      summary.classList.toggle("sr-only",!value);
      detail.hidden=!value;
    };
    const dismiss=()=>{
      clearTimeout(timer);timer=null;setVisible(false);
    };
    const displayState=()=>{
      const kind=status.dataset.kind;
      const error=kind==="error",warning=kind==="warning";
      const pending=modelStatus.textContent.includes("適用待ち");
      const actual=(indicator.textContent||"停止中").trim();
      const transport=actual.split(" · ").find(part=>
        /再生中|一時停止中|停止中/.test(part))||actual.split(" · ")[0]||"停止中";
      const raw=(status.textContent||"").trim();
      const key=error||warning?JSON.stringify([kind,raw]):pending?"pending":null;
      if(key!==noticeKey){
        noticeKey=key;
        clearTimeout(timer);timer=null;
        if(error||warning){
          last.textContent=raw||"音声の処理状態を確認してください。";
          last.dataset.kind=kind;last.hidden=false;
          hud.dataset.hasNotice="true";
        }
        setVisible(key!==null&&!dialog.open);
        if(visible)timer=setTimeout(dismiss,5000);
      }
      // Keep the last abnormal message even when playback recovers.
      // Current and retained message must never be shown twice in settings.
      status.hidden=!last.hidden&&raw===last.textContent.trim();
      summary.dataset.kind=error?"error":pending||warning?"warning":"info";
      let text;
      if(error)text=raw||"音声の処理状態を確認してください。";
      else if(pending)text=transport+" · モデル設定は適用待ち（指定値を保持）";
      else if(warning){
        const note=raw.replace(/^(?:再生中|原音再生中|モデル再生中)[。:：・\s]+/,"").trim();
        text=transport+" · "+(note||"処理上の注意があります。");
      }else if(actual.startsWith("停止中")&&raw.includes("読み込み完了")){
        text="読み込み完了。再生できます。";
      }else if(actual.startsWith("停止中")&&raw.includes("音声ファイルを選択")){
        text="音声ファイルを選択してください。";
      }else{
        const short=actual.split(" · ").slice(0,2).join(" · ");
        text=short.length>85?short.slice(0,84)+"…":short;
      }
      if(summary.textContent!==text)summary.textContent=text;
    };
    const monitor=new MutationObserver(displayState);
    monitor.observe(indicator,{childList:true,subtree:true,characterData:true});
    monitor.observe(modelStatus,{childList:true,subtree:true,characterData:true});
    monitor.observe(status,{childList:true,subtree:true,characterData:true,
      attributes:true,attributeFilter:["data-kind"]});
    monitor.observe($("#play-main"),{attributes:true,attributeFilter:["disabled"]});
    detail.addEventListener("click",()=>{
      dismiss();show();
      hud.scrollIntoView({block:"nearest"});
    });
    new MutationObserver(()=>{if(dialog.open)dismiss();}).observe(dialog,
      {attributes:true,attributeFilter:["open"]});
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
