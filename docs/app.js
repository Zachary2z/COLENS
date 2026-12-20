/* =========================================================================
   COLENS Showcase — Optical Motion & Unified Video Theater Engine
   Zero-dependency vanilla ES6; supports both file:// local preview & GitHub Pages
   ========================================================================= */
(function () {
  "use strict";

  const CFG = window.SITE_CONFIG;
  if (!CFG) return;

  /* -----------------------------------------------------------------------
     1. 站点元信息绑定 & 邮箱原地变形复制
     ----------------------------------------------------------------------- */
  ["navGithubBtn", "heroGithubBtn", "footerGithubLink"].forEach((id) => {
    const el = document.getElementById(id);
    if (el && CFG.githubUrl) el.href = CFG.githubUrl;
  });

  const footerAuthor = document.getElementById("footerAuthor");
  if (footerAuthor && CFG.author && CFG.author !== "Your Name") {
    footerAuthor.textContent = `COLENS · Designed & Built by ${CFG.author}`;
  }

  document.querySelectorAll("[data-copy-email]").forEach((btn) => {
    if (!CFG.email || !CFG.email.trim()) { btn.remove(); return; }
    const original = btn.textContent.trim();
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(CFG.email);
      } catch (_) {
        const ta = document.createElement("textarea");
        ta.value = CFG.email;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      btn.textContent = `✓ 已复制 ${CFG.email}`;
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => {
        btn.textContent = original;
      }, 2200);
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
  function pane(name, type, media, heading, badge) {
    return `<div class="hw-frame ${type}-frame">${reticles}
      <div class="hw-topbar"><div class="hw-topbar-left"><span class="led-dot"></span>${heading}</div>
        <span data-badge>${badge}</span></div>
      <div class="film-window ${type==='solo'?'solo-viewport':''}">
        <video data-${name}-video aria-label="${heading}" class="media-video-layer is-active"
          src="${media.video}" poster="${media.poster}" playsinline muted preload="metadata"></video>
        <button type="button" class="film-action" hidden></button>
      </div></div>`;
  }
  function mount(el, scene) {
    const {studio,lite,syncAt,steps} = scene;
    const main=pane('wb',lite?'workbench':'solo',studio,'COLENS STUDIO · '+scene.label,
      scene.key==='suggestion'?'模拟历史':'网页实录');
    const right=lite?pane('emu','emu',lite,'RAYNEO LITE','模拟器实录'):'';
    const bridge='<div class="optical-bridge"><div class="bridge-label">LITE</div><div class="bridge-track"><div class="bridge-pulse"></div></div></div>';
    el.innerHTML=(lite?`<div class="theater-grid">${main}${bridge}${right}</div>`:main)+
      `<div class="theater-rail">
       <div class="rail-segments" style="--seg-count:${steps.length}">
        ${steps.map(([t,label],i)=>`<button class="rail-seg-btn" title="${label}" aria-label="跳至${label}" data-time="${t}">
          <span class="rail-seg-track"><span class="rail-seg-fill"></span></span>
          <span class="rail-seg-label"><span>${two(i+1)}</span><span class="seg-text">${label}</span></span>
        </button>`).join('')}
       </div>
       <div class="rail-controls">
        <div class="rail-ctrl-group">
         <button class="rail-mini-btn" data-play-btn>▶ 播放</button>
         <button class="rail-mini-btn" data-speed-btn>1.0×</button>
         <button class="rail-mini-btn" data-replay-btn>↻ 重播</button>
         <button class="rail-mini-btn" data-fs-btn>⛶ 全屏</button>
        </div>
        <div class="rail-ctrl-group"><span class="tabular" data-time-readout></span></div>
       </div></div>`;
    const q=s=>el.querySelector(s), videos=[...el.querySelectorAll('video')], [a,b]=videos;
    const play=q('[data-play-btn]'), speed=q('[data-speed-btn]'), display=q('[data-time-readout]');
    const segs=[...el.querySelectorAll('[data-time]')];
    const alive=new AbortController(), opt={signal:alive.signal};
    let manual=false, running=false, done=false, joined=false, rate=1, generation=0, raf=0;
    const endA=()=>a.duration||studio.duration;
    const total=()=>lite?Math.max(endA(),syncAt+(b.duration||lite.duration)):endA();
    const stamp=()=>done?total():a.ended&&joined?Math.max(endA(),syncAt+b.currentTime):a.currentTime;
    const hint=(v,text)=>{
      const btn=v.nextElementSibling;
      btn.hidden=!text;btn.textContent=text||'';
    };
    function render(){
      const time=stamp(), len=total();
      display.textContent=clock(Math.min(time,len))+' / '+clock(len);
      play.textContent=done?'↻ 重播':running&&videos.some(v=>!v.paused)?'Ⅱ 暂停':'▶ 播放';
      segs.forEach((s,i)=>{
        const start=steps[i][0],end=steps[i+1]?.[0]??len;
        s.classList.toggle('active',time>=start&&time<end);
        s.classList.toggle('done',time>=end);
        s.querySelector('.rail-seg-fill').style.width=100*Math.max(0,Math.min(1,(time-start)/(end-start)))+'%';
      });
    }
    function pause(byUser=false){
      manual ||= byUser;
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
      if(!running)return;
      if(b&&a.currentTime>=syncAt&&!joined){
        joined=true;tryPlay(b);
      }
      if(joined && !a.ended && !b.paused && !a.paused && !b.seeking && !a.seeking &&
        Math.abs(b.currentTime-(a.currentTime-syncAt))>.22 && b.readyState>=2)
        b.currentTime=Math.max(0,a.currentTime-syncAt);
      if(a.ended&&(!b||b.ended)){
        done=true;pause();return;
      }
      if(a.ended&&b&&b.paused&&!b.nextElementSibling.hidden){pause();return;}
      if(joined&&b.paused&&!b.ended&&!b.error&&b.nextElementSibling.hidden&&(!a.paused||a.ended)&&a.readyState>=3)tryPlay(b);
      render();raf=requestAnimationFrame(tick);
    }
    function resume(){
      if(done){seek(0);return;}
      manual=false;running=true;
      if(!a.ended)tryPlay(a);
      if(b&&joined)tryPlay(b);
      cancelAnimationFrame(raf);tick();
    }
    function seek(t){
      pause();
      done=false;joined=!!b&&t>=syncAt;
      videos.forEach(v=>hint(v,''));
      a.currentTime=Math.min(t,endA());
      if(b) {
        b.currentTime=joined?t-syncAt:0;
        if(!joined)q('.optical-bridge').classList.remove('firing');
      }
      resume();
    }
    for (const v of videos) {
      v.muted=true;
      v.addEventListener('loadedmetadata',render,opt);
      v.addEventListener('playing',()=>{
        if(!running){v.pause();return;}
        hint(v,'');
        if(v===b)q('.optical-bridge').classList.add('firing');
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
        if(v===b&&!joined)seek(syncAt);
        else resume();
      };
      v.onclick=()=>{if(v===b&&!joined)seek(syncAt);else if(running)pause(true);else resume()};
    }
    play.onclick=()=>running?pause(true):resume();
    speed.onclick=()=>{
      rate=rate===1?1.5:1;
      speed.textContent=rate.toFixed(1)+'×';
      videos.forEach(v=>v.playbackRate=rate);
    };
    q('[data-replay-btn]').onclick=()=>seek(0);
    q('[data-fs-btn]').onclick=()=>{
      const v=joined?b:a;
      if(document.fullscreenElement)document.exitFullscreen();
      else if(el.requestFullscreen)el.requestFullscreen().catch(()=>v.webkitEnterFullscreen?.());
      else v.webkitEnterFullscreen?.();
    };
    segs.forEach(s=>s.onclick=()=>seek(+s.dataset.time));
    render();
    return {
      view:yes=>{if(!yes)pause();else if(!manual&&!done&&!running)resume()},
      close(){alive.abort();pause();videos.forEach(v=>{v.removeAttribute("src");v.load()})}
    };
  }
  document.querySelectorAll('[data-film]').forEach(el=>{
    const id=el.dataset.film,rows=CFG.figures[id],tabs=document.querySelector('[data-scene-tabs="'+id+'"]');
    let selected=-1,inView=false,player;
    if(rows.length===1)tabs.style.display='none';
    tabs.innerHTML=rows.map((r,i)=>`<button type="button" role="tab" aria-controls="${el.id}" class="scene-tab" data-scene="${r.key}"><span class="tab-num">${two(i+1)}</span>${r.label}</button>`).join('')+'<span class="scene-tab-underline"></span>';
    const buttons=[...tabs.querySelectorAll('button')];
    function underline(){
      const current=buttons[selected];
      const line=tabs.lastElementChild;
      line.style.width=current.offsetWidth+'px';
      line.style.transform='translateX('+current.offsetLeft+'px)';
    }
    function select(i){
      if(selected===i)return;
      player?.close();
      selected=i;
      buttons.forEach((btn,j)=>{
        btn.classList.toggle('active',i===j);btn.setAttribute('aria-selected',String(i===j));
        btn.tabIndex=i===j?0:-1;
      });
      underline();player=mount(el,rows[i]);player.view(inView&&!document.hidden);
    }
    select(0);
    buttons.forEach((btn,i)=>{
      btn.onclick=()=>select(i);
      btn.onkeydown=e=>{
        if(!['ArrowLeft','ArrowRight'].includes(e.key))return;
        e.preventDefault();
        const j=(i+(e.key==='ArrowLeft'?-1:1)+rows.length)%rows.length;
        buttons[j].focus();select(j);
      };
    });
    window.addEventListener('resize',underline);
    document.fonts?.ready.then(underline);
    document.addEventListener('visibilitychange',()=>player.view(inView&&!document.hidden));
    playableRegistry.push({el,inst:{setInView(yes){inView=yes;player.view(yes&&!document.hidden)}}});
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
          entry.target.querySelectorAll("[data-calibrate]").forEach((el) => runCalibration(el));
          revealObserver.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.14 }
  );
  exhibits.forEach((ex) => revealObserver.observe(ex));

  const playObserver = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        const hit = playableRegistry.find((item) => item.el === entry.target);
        if (hit) hit.inst.setInView(entry.isIntersecting && entry.intersectionRatio >= .32);
      });
    },
    { threshold: 0.32 }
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
        if (rect.top < window.innerHeight * 0.82 && rect.bottom > window.innerHeight * 0.12) {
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
      ticking = false;
    });
  }

  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll);
  onScroll();
})();
