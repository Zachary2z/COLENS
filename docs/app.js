/* =========================================================================
   COLENS Showcase — Optical Motion & Unified Video Theater Engine
   Zero-dependency vanilla ES6; supports both file:// local preview & GitHub Pages
   ========================================================================= */
(function () {
  "use strict";

  const CFG = window.SITE_CONFIG;
  if (!CFG) return;

  /* -----------------------------------------------------------------------
     1. 站点元信息与邮箱复制
     ----------------------------------------------------------------------- */
  ["heroGithubBtn", "footerGithubLink"].forEach((id) => {
    const el = document.getElementById(id);
    if (el && CFG.githubUrl) el.href = CFG.githubUrl;
  });

  const footerAuthor = document.getElementById("footerAuthor");
  if (footerAuthor && CFG.author && CFG.author !== "Your Name") {
    footerAuthor.textContent = `COLENS · Designed & Built by ${CFG.author}`;
  }

  const email = CFG.email?.trim();
  document.querySelectorAll("[data-copy-email]").forEach((btn) => {
    if (!email) { btn.remove(); return; }
    btn.append(document.getElementById("emailContent").content.cloneNode(true));
    const address = btn.querySelector("[data-email-address]");
    const notice = btn.querySelector(".copy-notice");
    address.textContent = email;
    btn.setAttribute("aria-label", "复制邮箱 " + email);
    let timer;
    btn.addEventListener("click", async () => {
      let copied = false;
      try {
        await navigator.clipboard.writeText(email);
        copied = true;
      } catch (_) {
        // Keep the address selected for manual copying if the browser denies access.
        const selection = window.getSelection();
        selection?.selectAllChildren(address);
        try { copied = document.execCommand("copy"); } catch (_) {}
        if (copied) selection?.removeAllRanges();
      }
      notice.textContent = copied ? "邮箱已复制" : "请手动复制邮箱";
      clearTimeout(timer);
      timer = setTimeout(() => { notice.textContent = ""; }, 1800);
    });
  });

  /* -----------------------------------------------------------------------
     2. 140ms 光学参数上电微校准 (Caliper Tick)
     ----------------------------------------------------------------------- */
  const CALIBRATE_CHARS = "0123456789ABCDEF·→";
  function runCalibration(el) {
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const target = el.getAttribute("data-calibrate") || el.textContent;
    const start = performance.now();
    const duration = 145;
    function frame(now) {
      const p = Math.min(1, (now - start) / duration);
      if (p >= 1) {
        el.textContent = target;
        return;
      }
      let out = "";
      for (let i = 0; i < target.length; i++) {
        out += (target[i] === " " || i / target.length < p)
          ? target[i]
          : CALIBRATE_CHARS[Math.floor(Math.random() * CALIBRATE_CHARS.length)];
      }
      el.textContent = out;
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }
  // Local film preview. Only a playing media element advances the time line.
  const playableRegistry = [];
  const two = n => String(n).padStart(2, "0");
  const clock = t => two(Math.floor(t/60)) + ":" + two(Math.floor(t%60));
  const reticles = ["tl","tr","bl","br"].map(x => `<span class="reticle ${x}"></span>`).join("");

  let currentOwner = null;
  let pendingOwner = null, autoPlayTimer = 0;
  function cancelScheduledPlayback() {
    clearTimeout(autoPlayTimer);
    pendingOwner = null;
  }
  function claimExclusivePlayback(owner) {
    cancelScheduledPlayback();
    currentOwner = owner;
    playableRegistry.forEach((item) => {
      if (item !== owner) item.inst.pauseFromCoordinator();
    });
  }

  function prepareRecordings(container) {
    container.querySelectorAll('video').forEach(v => { v.preload = 'auto'; });
  }

  function pane(name, type, media, heading, badge) {
    return `<div class="hw-frame ${type}-frame">${reticles}
      <div class="hw-topbar"><div class="hw-topbar-left"><span class="led-dot"></span>${heading}</div>
        <span data-badge>${badge}</span></div>
      <div class="film-window ${type==='solo'?'solo-viewport':''}">
        <video data-${name}-video aria-label="${heading}" class="media-video-layer is-active"
          src="${media.video}" poster="${media.poster}" playsinline muted preload="none"></video>
        <button type="button" class="film-action" hidden></button>
      </div></div>`;
  }
  function mount(el, scene, onClaim) {
    const {studio,lite,syncAt,steps} = scene;
    const main=pane('wb',lite?'workbench':'solo',studio,'COLENS STUDIO · '+scene.label,
      scene.key==='suggestion'?'模拟历史':'网页实录');
    const right=lite?pane('emu','emu',lite,'RAYNEO LITE','模拟器实录'):'';
    const bridge='<div class="optical-bridge"><div class="bridge-label">LITE</div><div class="bridge-track"><div class="bridge-pulse"></div></div></div>';
    el.innerHTML=(lite?`<div class="theater-grid">${main}${bridge}${right}</div>`:main)+
      `<div class="theater-rail">
       <div class="rail-segments" style="--seg-count:${steps.length}">
        ${steps.map(([t,label],i)=>`<div class="rail-seg-btn" data-seg-idx="${i}">
          <div class="rail-seg-hit" role="slider" tabindex="0" aria-label="${label}进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" data-seg-idx="${i}">
            <span class="rail-seg-track"><span class="rail-seg-fill"></span></span>
          </div>
          <button type="button" class="rail-seg-label" title="${label}" aria-label="跳至${label}" data-time="${t}"><span>${two(i+1)}</span><span class="seg-text">${label}</span></button>
        </div>`).join('')}
       </div>
       <div class="rail-controls">
        <div class="rail-ctrl-group">
         <button type="button" class="rail-mini-btn" data-play-btn>▶ 播放</button>
         <button type="button" class="rail-mini-btn" data-speed-btn>1.0×</button>
         <button type="button" class="rail-mini-btn" data-replay-btn>↻ 重播</button>
         <button type="button" class="rail-mini-btn" data-fs-btn>⛶ 全屏</button>
        </div>
        <div class="rail-ctrl-group"><span class="tabular" data-time-readout></span></div>
       </div></div>`;
    const q=s=>el.querySelector(s), videos=[...el.querySelectorAll('video')], [a,b]=videos;
    const play=q('[data-play-btn]'), speed=q('[data-speed-btn]'), replayBtn=q('[data-replay-btn]'), display=q('[data-time-readout]');
    const railSegments=q('.rail-segments');
    const segItems=[...el.querySelectorAll('.rail-seg-btn')];
    const segHits=[...el.querySelectorAll('.rail-seg-hit')];
    const segLabels=[...el.querySelectorAll('.rail-seg-label')];
    const alive=new AbortController(), opt={signal:alive.signal};
    let manual=false, manualPlay=false, running=false, done=false, joined=false, scrubbing=false, rate=1, generation=0, raf=0;
    const endA=()=>a.duration||studio.duration;
    const endB=()=>b?(b.duration||lite.duration):0;
    const total=()=>lite?Math.max(endA(),syncAt+endB()):endA();
    const stamp=()=>done?total():a.ended&&joined?Math.max(endA(),syncAt+b.currentTime):a.currentTime;
    const hint=(v,text)=>{
      const btn=v.nextElementSibling;
      btn.hidden=!text;btn.textContent=text||'';
    };
    function render(overrideTime){
      const len=total();
      const time=typeof overrideTime==='number'?Math.max(0,Math.min(len,overrideTime)):stamp();
      display.textContent=clock(Math.min(time,len))+' / '+clock(len);
      play.textContent=running&&videos.some(v=>!v.paused)?'Ⅱ 暂停':'▶ 播放';
      replayBtn.classList.toggle('is-finished',done);
      segItems.forEach((s,i)=>{
        const start=steps[i][0],end=steps[i+1]?.[0]??len;
        const pct=100*Math.max(0,Math.min(1,(time-start)/Math.max(0.001,end-start)));
        s.classList.toggle('active',!done&&time>=start&&time<end);
        s.classList.toggle('done',done||time>=end);
        s.querySelector('.rail-seg-fill').style.width=pct+'%';
        segHits[i].setAttribute('aria-valuenow',String(Math.round(pct)));
      });
    }
    function pause(byUser=false){
      if(byUser){manual=true;manualPlay=false;}
      generation++;running=false;
      cancelAnimationFrame(raf);
      videos.forEach(v=>v.pause());
      render();
    }
    function tryPlay(v) {
      if(v.ended||!v.paused)return;
      const token=generation;
      hint(v,'');
      v.playbackRate=rate;
      v.play().catch(err=>{
        if(token!==generation||!running||alive.signal.aborted)return;
        if(err.name==='AbortError' && v===b && !a.ended && !a.paused) return;
        if(v===a||a.ended)pause();
        hint(v,err.name==='NotAllowedError'?'点击播放':'加载失败 · 重试');
        render();
      });
    }
    function tick(){
      if(!running||scrubbing)return;
      if(b&&a.currentTime>=syncAt&&!joined){
        joined=true;tryPlay(b);
      }
      if(joined && !a.ended && !b.paused && !a.paused && !b.seeking && !a.seeking &&
        Math.abs(b.currentTime-(a.currentTime-syncAt))>.22 && b.readyState>=2)
        b.currentTime=Math.max(0,a.currentTime-syncAt);
      if(a.ended&&(!b||b.ended)){
        // Loop the whole scene, keeping Lite paused until its original cue.
        applyTime(0);
        tryPlay(a);
      }
      if(a.ended&&b&&b.paused&&!b.nextElementSibling.hidden){pause();return;}
      if(joined&&b.paused&&!b.ended&&!b.error&&b.nextElementSibling.hidden&&(!a.paused||a.ended)&&a.readyState>=3)tryPlay(b);
      render();raf=requestAnimationFrame(tick);
    }
    function resume(byUser=false){
      if(done){seek(0,true,byUser);return;}
      onClaim();
      manual=false;
      if(byUser)manualPlay=true;
      running=true;
      if(!a.ended)tryPlay(a);
      if(b&&joined)tryPlay(b);
      cancelAnimationFrame(raf);tick();
    }
    function applyTime(t){
      const len=total();
      const clamped=Math.max(0,Math.min(len,t));
      done=clamped>=len-0.05;
      joined=!!b&&clamped>=syncAt;
      videos.forEach(v=>hint(v,''));
      const aTarget=Math.min(clamped,endA());
      if(Math.abs(a.currentTime-aTarget)>0.01) a.currentTime=aTarget;
      if(b){
        const bTarget=joined?Math.max(0,Math.min(clamped-syncAt,endB())):0;
        if(!joined) b.pause();
        if(Math.abs(b.currentTime-bTarget)>0.01) b.currentTime=bTarget;
        const bridgeEl=q('.optical-bridge');
        if(bridgeEl) bridgeEl.classList.toggle('firing',joined);
      }
      render(clamped);
      return clamped;
    }
    function seek(t, autoPlay=true, byUser=true){
      pause(false);
      const clamped=applyTime(autoPlay&&t>=total()-0.05?0:t);
      if(done){
        manualPlay=false;
        render(total());
        return;
      }
      if(autoPlay) resume(byUser);
      else render(clamped);
    }
    function timeFromPointerX(clientX){
      const len=total();
      for(let i=0;i<segHits.length;i++){
        const rect=segHits[i].getBoundingClientRect();
        const start=steps[i][0],end=steps[i+1]?.[0]??len;
        if(clientX<=rect.right||i===segHits.length-1){
          const ratio=Math.max(0,Math.min(1,(clientX-rect.left)/Math.max(1,rect.width)));
          return start+ratio*(end-start);
        }
      }
      return 0;
    }
    segHits.forEach((hit, idx)=>{
      hit.addEventListener('pointerdown', (e)=>{
        if(e.button!==0||!e.isPrimary||scrubbing)return;
        e.preventDefault();
        hit.setPointerCapture?.(e.pointerId);
        const wasPlaying=running||done;
        const startX=e.clientX;
        const threshold=e.pointerType==='touch'?8:4;
        let didDrag=false;
        scrubbing=true;
        pause(false);
        const onMove=(ev)=>{
          if(ev.pointerId!==e.pointerId)return;
          if(!didDrag){
            if(Math.abs(ev.clientX-startX)<=threshold)return;
            didDrag=true;
            railSegments.classList.add('is-scrubbing');
          }
          applyTime(timeFromPointerX(ev.clientX));
        };
        const finish=(ev)=>{
          if(ev.pointerId!==e.pointerId)return;
          hit.removeEventListener('pointermove',onMove);
          hit.removeEventListener('pointerup',finish);
          hit.removeEventListener('pointercancel',finish);
          hit.removeEventListener('lostpointercapture',finish);
          scrubbing=false;
          railSegments.classList.remove('is-scrubbing');
          if(ev.type!=='pointerup'){
            if(wasPlaying&&!done)resume(true);
            return;
          }
          // Taps select a whole chapter. Only a deliberate drag seeks within it.
          const drag=didDrag||Math.abs(ev.clientX-startX)>threshold;
          seek(drag?timeFromPointerX(ev.clientX):steps[idx][0], !drag||wasPlaying, true);
        };
        hit.addEventListener('pointermove',onMove);
        hit.addEventListener('pointerup',finish);
        hit.addEventListener('pointercancel',finish);
        hit.addEventListener('lostpointercapture',finish);
      }, opt);
      hit.addEventListener('keydown', (e)=>{
        if(e.key==='Enter'||e.key===' '){
          e.preventDefault();
          seek(steps[idx][0],true,true);
          return;
        }
        if(!['ArrowLeft','ArrowRight'].includes(e.key))return;
        e.preventDefault();
        const delta=e.key==='ArrowRight'?2:-2;
        seek(stamp()+delta, running, true);
      }, opt);
    });
    segLabels.forEach((lbl)=>{
      lbl.addEventListener('click', ()=>seek(+lbl.dataset.time, true, true), opt);
    });
    for (const v of videos) {
      v.muted=true;
      v.addEventListener('loadedmetadata',()=>render(),opt);
      v.addEventListener('playing',()=>{
        if(!running){v.pause();return;}
        hint(v,'');
        if(v===b)q('.optical-bridge')?.classList.add('firing');
        if(v===a&&joined&&b.paused&&b.nextElementSibling.hidden)tryPlay(b);
        render();
      },opt);
      v.addEventListener('waiting',()=>{if(v===a&&joined&&!a.ended&&!a.seeking&&!b.seeking&&b.readyState>=3)b.pause();},opt);
      v.addEventListener('error',()=>{
        if(v===a||a.ended)pause();
        hint(v,'加载失败 · 重试');
      },opt);
      v.nextElementSibling.onclick=()=>{
        if(v.error)v.load();
        if(v===b&&!joined)seek(syncAt, true, true);
        else resume(true);
      };
      v.onclick=()=>{if(v===b&&!joined)seek(syncAt, true, true);else if(running)pause(true);else resume(true)};
    }
    play.onclick=()=>running?pause(true):resume(true);
    speed.onclick=()=>{
      rate=rate===1?1.5:1;
      speed.textContent=rate.toFixed(1)+'×';
      videos.forEach(v=>v.playbackRate=rate);
    };
    replayBtn.onclick=()=>seek(0, true, true);
    q('[data-fs-btn]').onclick=()=>{
      const v=joined?b:a;
      if(document.fullscreenElement)document.exitFullscreen();
      else if(el.requestFullscreen)el.requestFullscreen().catch(()=>v.webkitEnterFullscreen?.());
      else v.webkitEnterFullscreen?.();
    };
    render();
    return {
      autoPlay(){ if(!manual&&!done&&!running&&!scrubbing&&a.nextElementSibling.hidden) resume(false); },
      pauseAuto(){ if(running) pause(false); },
      resetManualOnExit(){ manual=false; manualPlay=false; },
      isRunning:()=>running,
      isManuallyPaused:()=>manual,
      isManuallyPlaying:()=>manualPlay&&running,
      close(){alive.abort();pause(false);videos.forEach(v=>{v.removeAttribute("src");v.load()})}
    };
  }
  document.querySelectorAll('[data-film]').forEach(el=>{
    const id=el.dataset.film,rows=CFG.figures[id],tabs=document.querySelector('[data-scene-tabs="'+id+'"]');
    let selected=-1,player;
    const entry={el,inst:null};
    if(rows.length===1)tabs.style.display='none';
    tabs.innerHTML=rows.map((r,i)=>`<button type="button" role="tab" aria-controls="${el.id}" class="scene-tab" data-scene="${r.key}"><span class="tab-num">${two(i+1)}</span>${r.label}</button>`).join('')+'<span class="scene-tab-underline"></span>';
    const buttons=[...tabs.querySelectorAll('button')];
    function underline(){
      const current=buttons[selected];
      const line=tabs.lastElementChild;
      if(!current||!line)return;
      line.style.width=current.offsetWidth+'px';
      line.style.transform='translateX('+current.offsetLeft+'px)';
    }
    function select(i, byUser=false){
      if(selected===i)return;
      const wasActive=currentOwner===entry;
      player?.close();
      selected=i;
      buttons.forEach((btn,j)=>{
        btn.classList.toggle('active',i===j);btn.setAttribute('aria-selected',String(i===j));
        btn.tabIndex=i===j?0:-1;
      });
      underline();
      player=mount(el,rows[i],()=>claimExclusivePlayback(entry));
      if((byUser||wasActive)&&!document.hidden){
        prepareRecordings(el);
        player.autoPlay();
      }
    }
    entry.inst={
      autoPlay:()=>player?.autoPlay(),
      pauseFromCoordinator:()=>player?.pauseAuto(),
      resetManualOnExit:()=>player?.resetManualOnExit(),
      isRunning:()=>Boolean(player?.isRunning()),
      isManuallyPaused:()=>Boolean(player?.isManuallyPaused()),
      isManuallyPlaying:()=>Boolean(player?.isManuallyPlaying()),
    };
    playableRegistry.push(entry);
    select(0, false);
    buttons.forEach((btn,i)=>{
      btn.onclick=()=>select(i, true);
      btn.onkeydown=e=>{
        if(!['ArrowLeft','ArrowRight'].includes(e.key))return;
        e.preventDefault();
        const j=(i+(e.key==='ArrowLeft'?-1:1)+rows.length)%rows.length;
        buttons[j].focus();select(j, true);
      };
    });
    window.addEventListener('resize',underline);
    document.fonts?.ready.then(underline);
  });

  const progressEl = document.getElementById("readingProgress");
  const heroInner = document.getElementById("heroInner");
  const exhibits = Array.from(document.querySelectorAll(".exhibit"));
  const navLinks = Array.from(document.querySelectorAll(".nav-link"));
  const spyLine = document.getElementById("navSpyLine");
  const vernierItems = Array.from(document.querySelectorAll(".vernier-item"));
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const revealObserver = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-revealed");
          // Warm up the selected recordings as their chapter arrives.
          prepareRecordings(entry.target);
          entry.target.querySelectorAll("[data-calibrate]").forEach((el) => runCalibration(el));
          revealObserver.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.14 }
  );
  exhibits.forEach((ex) => revealObserver.observe(ex));

  function measureVisibility(el) {
    const rect = el.getBoundingClientRect();
    const headerH = 65;
    const vh = window.innerHeight;
    const visTop = Math.max(rect.top, headerH);
    const visBot = Math.min(rect.bottom, vh);
    const visPx = Math.max(0, visBot - visTop);
    const available = Math.min(rect.height, vh - headerH);
    const ratio = available > 0 ? visPx / available : 0;
    const focusY = headerH + (vh - headerH) * 0.46;
    const centerY = rect.top + rect.height * 0.5;
    return { ratio, dist: Math.abs(centerY - focusY) };
  }

  function evaluatePlayback() {
    if (document.hidden) {
      cancelScheduledPlayback();
      playableRegistry.forEach((item) => item.inst.pauseFromCoordinator());
      currentOwner = null;
      return;
    }

    const metrics = playableRegistry.map((item) => ({
      item,
      ...measureVisibility(item.el),
    }));

    // Pause any theater that has scrolled out of view; clear manual lock once fully off-screen
    metrics.forEach(({ item, ratio }) => {
      if (ratio < 0.22 && item.inst.isRunning()) {
        item.inst.pauseFromCoordinator();
        if (currentOwner === item) currentOwner = null;
      }
      if (ratio < 0.05) {
        item.inst.resetManualOnExit();
      }
    });

    // Respect user-initiated playback as long as that theater remains meaningfully visible
    if (currentOwner && currentOwner.inst.isManuallyPlaying()) {
      const own = metrics.find((m) => m.item === currentOwner);
      if (own && own.ratio >= 0.25) return;
    }

    // Start preparing early, including on short screens with stacked recordings.
    const eligible = metrics
      .filter((m) => m.ratio >= 0.32)
      .sort((a, b) => a.dist - b.dist);

    if (eligible.length === 0) {
      cancelScheduledPlayback();
      if (currentOwner) {
        const own = metrics.find((m) => m.item === currentOwner);
        if (!own || own.ratio < 0.22) {
          currentOwner.inst.pauseFromCoordinator();
          currentOwner = null;
        }
      }
      return;
    }

    let winner = eligible[0];
    // Hysteresis: keep current playing chapter if still >= 40% visible and within 80px of challenger
    if (currentOwner && currentOwner !== winner.item) {
      const own = metrics.find((m) => m.item === currentOwner);
      if (own && own.ratio >= 0.40 && own.dist <= winner.dist + 80) {
        winner = own;
      }
    }

    // Pause all non-winners immediately so two chapters NEVER play simultaneously
    playableRegistry.forEach((item) => {
      if (item !== winner.item && item.inst.isRunning()) {
        item.inst.pauseFromCoordinator();
      }
    });

    const next = winner.item;
    if (pendingOwner === next) return;
    cancelScheduledPlayback();
    if (next.inst.isRunning() || next.inst.isManuallyPaused()) return;
    // One countdown per chapter. Continued scrolling within it never restarts it.
    pendingOwner = next;
    autoPlayTimer = window.setTimeout(() => {
      pendingOwner = null;
      if (!document.hidden && measureVisibility(next.el).ratio >= 0.32) next.inst.autoPlay();
    }, 850);
  }

  document.addEventListener("visibilitychange", evaluatePlayback);

  const playObserver = new IntersectionObserver(
    evaluatePlayback,
    { threshold: [0, 0.22, 0.32, 0.7] }
  );
  playableRegistry.forEach((item) => playObserver.observe(item.el));

  function updateActiveNav(activeId) {
    let activeLink = null;
    navLinks.forEach((link) => {
      const match = link.getAttribute("data-section") === activeId;
      link.classList.toggle("active", match);
      if (match) activeLink = link;
    });

    if (activeLink && spyLine) {
      spyLine.style.opacity = "1";
      spyLine.style.width = `${activeLink.offsetWidth}px`;
      spyLine.style.transform = `translateX(${activeLink.offsetLeft}px)`;
    } else if (spyLine) {
      spyLine.style.opacity = "0";
    }

    vernierItems.forEach((item) => {
      item.classList.toggle("active", item.getAttribute("data-target") === activeId);
    });
  }

  let ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      const scrollY = window.scrollY;
      const docH = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      progressEl.style.width = `${Math.min(100, (scrollY / docH) * 100)}%`;

      if (!reducedMotion && heroInner) {
        const heroH = heroInner.offsetHeight || 420;
        const ratio = Math.min(1, Math.max(0, scrollY / (heroH * 1.15)));
        heroInner.style.transform = `translateY(${(scrollY * 0.15).toFixed(1)}px)`;
        heroInner.style.opacity = String((1 - ratio * 0.65).toFixed(3));
      }

      const focusLine = window.innerHeight * 0.44;
      let closestId = null;
      let minDist = Infinity;

      exhibits.forEach((ex) => {
        const rect = ex.getBoundingClientRect();
        const center = rect.top + rect.height * 0.5;
        const dist = Math.abs(center - focusLine);
        if (rect.top < window.innerHeight * 0.52 && rect.bottom > window.innerHeight * 0.16) {
          if (dist < minDist) {
            minDist = dist;
            closestId = ex.id;
          }
        }
        if (!reducedMotion && window.innerWidth > 960) {
          const stage = ex.querySelector("[data-parallax]");
          if (stage) {
            const norm = Math.max(-1, Math.min(1, (center - focusLine) / window.innerHeight));
            stage.style.setProperty("--parallax-y", `${(norm * 10).toFixed(1)}px`);
          }
        }
      });

      exhibits.forEach((ex) => {
        if (closestId && window.innerWidth > 960) {
          ex.classList.toggle("is-dimmed", ex.id !== closestId);
        } else {
          ex.classList.remove("is-dimmed");
        }
      });

      updateActiveNav(closestId);
      evaluatePlayback();
      ticking = false;
    });
  }

  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll);
  onScroll();
})();
