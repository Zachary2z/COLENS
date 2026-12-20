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

  /* -----------------------------------------------------------------------
     3. 单屏 16:9 光学视频剧场 (SoloTheater — FIG. 01 & FIG. 05)
     ----------------------------------------------------------------------- */
  const playableRegistry = [];

  class SoloTheater {
    constructor(key, containerEl) {
      this.key = key;
      this.cfg = CFG.solos[key];
      this.container = containerEl;
      this.hasVideo = Boolean(this.cfg.video);
      this.duration = this.cfg.duration || 14;
      this.time = 0;
      this.playing = false;
      this.inView = false;
      this.speed = 1;
      this.lastTick = null;
      this.rafId = null;

      this.render();
      this.bindEvents();
      this.updateUI();
    }

    buildFallbackMarkup() {
      if (this.cfg.fallbackType === "fig01_memory") {
        return `
          <div class="solo-col">
            <div class="solo-col-head">
              <span>CONVERSATION &amp; TOOL CALL</span>
              <span style="color:var(--opt-green);">SESSION #042</span>
            </div>
            <div style="display:flex;flex-direction:column;gap:9px;flex:1;justify-content:center;">
              <div class="msg user solo-step-block" data-step-min="0">
                <div class="msg-meta">01 · USER</div>
                帮我设个 5 分钟临时倒计时，等会出门拿快递。
              </div>
              <div class="msg agent solo-step-block" data-step-min="1">
                <div class="msg-meta">02 · TOOL CALL (EPHEMERAL)</div>
                已启动临时计时器，不写入固定微应用列表。
                <div class="inline-timer">
                  <span style="font-size:11px;color:var(--hw-muted);">临时倒计时 · 拿快递</span>
                  <span class="tabular" style="color:var(--opt-green);font-size:15px;">04:58</span>
                </div>
              </div>
              <div class="msg user solo-step-block" data-step-min="2">
                <div class="msg-meta">03 · SESSION OVERRIDE</div>
                今天手冲临时用 18g 豆子，别改我平时的默认习惯。
              </div>
              <div class="msg agent solo-step-block" data-step-min="3">
                <div class="msg-meta">04 · MEMORY ROUTER</div>
                明白，本次按 <span style="color:var(--opt-amber);">18g</span> 临时计算，长期默认 <span style="color:var(--opt-green);">15g / 92°C</span> 保持锁定。
              </div>
            </div>
          </div>

          <div class="solo-col">
            <div class="solo-col-head">
              <span>MEMORY LAYER · 分层记忆</span>
              <span style="color:var(--opt-green);">PERSISTENT + EPHEMERAL</span>
            </div>
            <div style="display:flex;flex-direction:column;gap:9px;flex:1;justify-content:center;">
              <div class="mem-pill solo-step-block" data-step-min="0">
                <span class="k">手冲默认参数 (长期)</span>
                <span class="v tabular">15g · 92°C · 1:15</span>
              </div>
              <div class="mem-pill solo-step-block" data-step-min="0">
                <span class="k">健身组间休息 (长期)</span>
                <span class="v tabular">60s · 4 组</span>
              </div>
              <div class="mem-pill solo-step-block" data-step-min="0">
                <span class="k">关注 NBA 球队 (长期)</span>
                <span class="v">Los Angeles Lakers</span>
              </div>
              <div class="mem-temp-box solo-step-block" data-step-min="2" data-temp-box>
                <div style="font-family:var(--font-mono);font-size:10px;opacity:0.8;margin-bottom:3px;">SCOPE: CURRENT SESSION ONLY</div>
                <div data-temp-text>手冲豆量临时覆盖为 18g（不污染长期偏好）</div>
              </div>
            </div>
          </div>
        `;
      }

      // FIG. 05 Demo Lab 占位演播
      return `
        <div class="solo-col">
          <div class="solo-col-head">
            <span>DEMO LAB · 3-DAY BEHAVIOR REPLAY</span>
            <span style="color:var(--opt-green);">ISOLATED SANDBOX</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;flex:1;justify-content:center;">
            <div class="lab-log-row solo-step-block" data-step-min="0">
              <span>MON 19:10 · 交替调用 [计数器 ×4] + [倒计时 60s]</span>
              <span style="color:var(--hw-muted);">PATTERN #1</span>
            </div>
            <div class="lab-log-row solo-step-block" data-step-min="0">
              <span>WED 19:24 · 交替调用 [计数器 ×4] + [倒计时 60s]</span>
              <span style="color:var(--hw-muted);">PATTERN #2</span>
            </div>
            <div class="lab-log-row solo-step-block" data-step-min="1">
              <span>FRI 19:05 · 第 3 次重复触发相同工具序列</span>
              <span style="color:var(--opt-green);">THRESHOLD HIT</span>
            </div>
            <div class="proactive-box solo-step-block" data-step-min="2">
              <div style="font-family:var(--font-mono);font-size:10.5px;color:var(--opt-green);margin-bottom:4px;">✦ PROACTIVE INSIGHT · CONFIDENCE 0.94</div>
              检测到本周 3 次在训练中交替使用计数器与 60s 倒计时，建议合成为专属 <strong style="color:var(--opt-green);font-weight:500;">「健身训练助手」</strong> 微应用。
            </div>
          </div>
        </div>

        <div class="solo-col">
          <div class="solo-col-head">
            <span>VIRTUAL CLOCK · 沙箱加速验收</span>
            <span style="color:var(--opt-amber);">5.0x ACCELERATION</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:12px;flex:1;justify-content:center;">
            <div class="mem-pill solo-step-block" data-step-min="1">
              <span class="k">沙箱虚拟时钟</span>
              <span class="v tabular" data-lab-clock>19:05:00</span>
            </div>
            <div class="sandbox-lens-mini solo-step-block" data-step-min="3">
              <div style="font-size:10px;opacity:0.72;margin-bottom:5px;">SANDBOX TRIAL · 健身训练助手</div>
              <div style="font-size:20px;" class="tabular">SET 1/4 · 00:45</div>
              <div style="font-size:11px;opacity:0.8;margin-top:4px;">隔离沙箱运行中 · 退出后零数据残留</div>
            </div>
          </div>
        </div>
      `;
    }

    render() {
      const fitClass = this.cfg.videoFit === "cover" ? "fit-cover" : "";
      const steps = this.cfg.steps;
      this.container.innerHTML = `
        <div class="hw-frame solo-frame" data-solo-frame>
          <span class="reticle tl"></span><span class="reticle tr"></span>
          <span class="reticle bl"></span><span class="reticle br"></span>
          <div class="hw-topbar">
            <div class="hw-topbar-left">
              <span class="led-dot"></span>
              <span>${this.cfg.topbarTitle}</span>
            </div>
            <span data-calibrate="${this.cfg.topbarBadge}">${this.cfg.topbarBadge}</span>
          </div>

          <div class="solo-viewport ${this.hasVideo ? "" : "is-fallback"}" data-solo-viewport>
            <video
              class="media-video-layer ${fitClass} ${this.hasVideo ? "is-active" : ""}"
              data-solo-video
              ${this.cfg.video ? `src="${this.cfg.video}"` : ""}
              ${this.cfg.poster ? `poster="${this.cfg.poster}"` : ""}
              muted
              playsinline
              preload="metadata"
            ></video>

            <div class="solo-fallback ${this.hasVideo ? "is-hidden" : ""}" data-solo-fallback>
              ${this.buildFallbackMarkup()}
            </div>
            ${this.hasVideo ? "" : `<span class="solo-placeholder-pill">录屏预览位 · 填入 config.js 即可替换为真实 MP4</span>`}
          </div>
        </div>

        <div class="theater-rail">
          <div class="rail-segments" style="--seg-count:${steps.length};" data-rail-segments>
            ${steps.map((st, idx) => `
              <button type="button" class="rail-seg-btn" data-seg-idx="${idx}">
                <div class="rail-seg-track"><div class="rail-seg-fill" data-seg-fill="${idx}"></div></div>
                <div class="rail-seg-label">
                  <span>${st.label.split(" ")[0]}</span>
                  <span class="seg-text">${st.label.split(" ").slice(1).join(" ")}</span>
                </div>
              </button>
            `).join("")}
          </div>
          <div class="rail-controls">
            <div class="rail-ctrl-group">
              <button type="button" class="rail-mini-btn" data-play-btn>⏸ 暂停</button>
              <button type="button" class="rail-mini-btn" data-speed-btn>1.0x</button>
              <button type="button" class="rail-mini-btn" data-replay-btn>↻ 重播</button>
              ${this.hasVideo ? `<button type="button" class="rail-mini-btn" data-fs-btn>⛶ 全屏</button>` : ""}
            </div>
            <div class="rail-ctrl-group">
              <span class="tabular" data-time-readout>00.0s / ${this.duration.toFixed(1)}s</span>
              <span style="color:var(--opt-green);opacity:0.75;">16:9 SOLO</span>
            </div>
          </div>
        </div>
      `;

      const q = (sel) => this.container.querySelector(sel);
      this.els = {
        video: q("[data-solo-video]"),
        viewport: q("[data-solo-viewport]"),
        railSegments: q("[data-rail-segments]"),
        playBtn: q("[data-play-btn]"),
        speedBtn: q("[data-speed-btn]"),
        replayBtn: q("[data-replay-btn]"),
        fsBtn: q("[data-fs-btn]"),
        timeReadout: q("[data-time-readout]"),
        stepBlocks: Array.from(this.container.querySelectorAll("[data-step-min]")),
        tempBox: q("[data-temp-box]"),
        tempText: q("[data-temp-text]"),
        labClock: q("[data-lab-clock]")
      };
    }

    bindEvents() {
      if (this.hasVideo) {
        this.els.video.addEventListener("loadedmetadata", () => {
          if (isFinite(this.els.video.duration) && this.els.video.duration > 0) {
            this.duration = this.els.video.duration;
            this.updateUI();
          }
        });
      }

      this.els.railSegments.querySelectorAll("[data-seg-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.getAttribute("data-seg-idx"));
          this.seekTo(this.cfg.steps[idx].t);
        });
      });

      this.els.playBtn.addEventListener("click", () => {
        this.playing = !this.playing;
        this.syncVideoPlay();
        this.els.playBtn.textContent = this.playing ? "⏸ 暂停" : "▶ 播放";
      });

      this.els.speedBtn.addEventListener("click", () => {
        this.speed = this.speed === 1 ? 1.5 : 1;
        if (this.hasVideo) this.els.video.playbackRate = this.speed;
        this.els.speedBtn.textContent = `${this.speed.toFixed(1)}x`;
        this.els.speedBtn.classList.toggle("active", this.speed > 1);
      });

      this.els.replayBtn.addEventListener("click", () => {
        this.seekTo(0);
        this.playing = true;
        this.syncVideoPlay();
        this.els.playBtn.textContent = "⏸ 暂停";
      });

      if (this.els.fsBtn) {
        this.els.fsBtn.addEventListener("click", () => {
          const target = this.els.video;
          if (target.requestFullscreen) target.requestFullscreen();
          else if (target.webkitEnterFullscreen) target.webkitEnterFullscreen();
        });
      }
    }

    seekTo(sec) {
      this.time = Math.max(0, Math.min(this.duration, sec));
      if (this.hasVideo) this.els.video.currentTime = this.time;
      this.updateUI();
    }

    syncVideoPlay() {
      if (!this.hasVideo) return;
      if (this.playing) this.els.video.play().catch(() => {});
      else this.els.video.pause();
    }

    getCurrentStepIndex() {
      let idx = 0;
      for (let i = 0; i < this.cfg.steps.length; i++) {
        if (this.time >= this.cfg.steps[i].t) idx = i;
      }
      return idx;
    }

    updateUI() {
      const steps = this.cfg.steps;
      const t = this.time;
      this.els.timeReadout.textContent = `${t.toFixed(1).padStart(4, "0")}s / ${this.duration.toFixed(1)}s`;

      steps.forEach((step, idx) => {
        const start = step.t;
        const end = idx < steps.length - 1 ? steps[idx + 1].t : this.duration;
        const btn = this.els.railSegments.querySelector(`[data-seg-idx="${idx}"]`);
        const fill = this.els.railSegments.querySelector(`[data-seg-fill="${idx}"]`);
        if (!btn || !fill) return;
        let pct = 0;
        if (t >= end) {
          pct = 100;
          btn.classList.add("done");
          btn.classList.remove("active");
        } else if (t >= start) {
          pct = ((t - start) / Math.max(0.1, end - start)) * 100;
          btn.classList.add("active");
          btn.classList.remove("done");
        } else {
          pct = 0;
          btn.classList.remove("active", "done");
        }
        fill.style.width = `${pct}%`;
      });

      // 占位演播按当前阶段高亮
      if (!this.hasVideo) {
        const stepIdx = this.getCurrentStepIndex();
        this.els.stepBlocks.forEach((blk) => {
          const minStep = Number(blk.getAttribute("data-step-min"));
          blk.classList.toggle("is-reached", stepIdx >= minStep);
          blk.classList.toggle("is-focus", stepIdx === minStep);
        });
        if (this.els.tempBox && this.els.tempText) {
          const protectedNow = stepIdx >= 3;
          this.els.tempBox.classList.toggle("is-cleared", protectedNow);
          this.els.tempText.textContent = protectedNow
            ? "新对话开启后临时覆盖自动清除，长期偏好 15g / 92°C 零污染"
            : "手冲豆量临时覆盖为 18g（仅当前会话生效，不回写长期库）";
        }
        if (this.els.labClock) {
          const sec = Math.floor(t * 5);
          this.els.labClock.textContent = `19:05:${String(sec % 60).padStart(2, "0")}`;
        }
      }
    }

    setInView(isIn) {
      this.inView = isIn;
      if (isIn) {
        this.playing = true;
        this.lastTick = performance.now();
        this.syncVideoPlay();
        this.els.playBtn.textContent = "⏸ 暂停";
        this.loop();
      } else {
        this.playing = false;
        this.syncVideoPlay();
        this.els.playBtn.textContent = "▶ 播放";
        if (this.rafId) cancelAnimationFrame(this.rafId);
      }
    }

    loop = (now = performance.now()) => {
      if (!this.inView) return;
      if (this.playing) {
        const dt = Math.min(0.12, (now - (this.lastTick || now)) / 1000) * this.speed;
        if (this.hasVideo && !this.els.video.paused && !isNaN(this.els.video.currentTime)) {
          this.time = this.els.video.currentTime;
          if (this.els.video.ended) {
            this.els.video.currentTime = 0;
            this.els.video.play().catch(() => {});
          }
        } else {
          this.time += dt;
          if (this.time >= this.duration) this.time = 0;
        }
        this.updateUI();
      }
      this.lastTick = now;
      this.rafId = requestAnimationFrame(this.loop);
    };
  }

  /* -----------------------------------------------------------------------
     4. 双屏主从时间戳同步剧场 (SyncTheater — FIG. 02 / 03 / 04)
     ----------------------------------------------------------------------- */
  class SyncTheater {
    constructor(key, containerEl) {
      this.key = key;
      this.cfg = CFG.theaters[key];
      this.container = containerEl;
      this.sceneId = this.cfg.defaultScene;
      this.scene = this.cfg.scenes[this.sceneId];
      this.duration = this.scene.duration || 14;
      this.time = 0;
      this.playing = false;
      this.inView = false;
      this.speed = 1;
      this.synced = false;
      this.mobilePane = "chat";
      this.lastTick = null;
      this.rafId = null;

      this.renderShell();
      this.bindTabs();
      this.loadScene(this.sceneId, false);
    }

    renderShell() {
      const isHot = this.cfg.mode === "hot-reload";
      this.container.innerHTML = `
        <div class="theater-grid">
          <!-- 左侧 Agent 工作台 -->
          <div class="hw-frame workbench-frame" data-wb-frame>
            <span class="reticle tl"></span><span class="reticle tr"></span>
            <span class="reticle bl"></span><span class="reticle br"></span>
            <div class="hw-topbar">
              <div class="hw-topbar-left">
                <span class="led-dot"></span>
                <span data-wb-title>WORKBENCH · ${this.scene.title}</span>
              </div>
              <span data-wb-badge data-calibrate="${isHot ? "PATCH DIFF READY" : "WEB HUD PREVIEW"}">${isHot ? "PATCH DIFF READY" : "WEB HUD PREVIEW"}</span>
            </div>

            <div class="wb-mobile-tabs">
              <button type="button" class="wb-mobile-tab active" data-pane-btn="chat">对话流</button>
              <button type="button" class="wb-mobile-tab" data-pane-btn="hud">内置 HUD 预演 ●</button>
            </div>

            <div class="wb-content" data-wb-content data-mobile-pane="chat">
              <video class="media-video-layer" data-wb-video muted playsinline preload="metadata"></video>
              <div class="wb-chat-col" data-wb-chat></div>
              <div class="wb-hud-col">
                <div class="hud-preview-label">
                  <span>WEB HUD · 532nm PREVIEW</span>
                  <span style="color:var(--opt-green);">${isHot ? "v2 PREVIEW" : "READY"}</span>
                </div>
                <div class="hud-screen" data-wb-hud></div>
                <div class="hud-sync-row">
                  <button type="button" class="sync-trigger-btn" data-sync-btn>
                    <span>${isHot ? "推送热更新至 RayNeo ↗" : "同步至 RayNeo ↗"}</span>
                  </button>
                  <span class="ghost-cursor" data-ghost-cursor></span>
                </div>
              </div>
            </div>
          </div>

          <!-- 中间 52px 光学通道 -->
          <div class="optical-bridge" data-bridge>
            <div class="bridge-label">TCP<br/>55087</div>
            <div class="bridge-track"><div class="bridge-pulse"></div></div>
          </div>

          <!-- 右侧 RayNeo Lite 模拟器 (360px 严格垂直对齐) -->
          <div class="hw-frame emu-frame" data-emu-frame>
            <span class="reticle tl"></span><span class="reticle tr"></span>
            <span class="reticle bl"></span><span class="reticle br"></span>
            <div class="hw-topbar">
              <div class="hw-topbar-left">
                <span class="led-dot dim" data-emu-led></span>
                <span>RAYNEO LITE · 532nm</span>
              </div>
              <span data-emu-state>${isHot ? "v1 RUNNING" : "STANDBY"}</span>
            </div>
            <div class="emu-viewport-wrap">
              <div class="lens-glass ${isHot ? "" : "is-standby"}" data-lens-glass>
                <video class="media-video-layer" data-emu-v1-video muted loop playsinline preload="metadata"></video>
                <img class="media-poster-layer" data-emu-v1-poster alt="RayNeo v1 state" />
                <video class="media-video-layer" data-emu-video muted playsinline preload="metadata"></video>
                <div class="laser-scanline"></div>
                <div class="lens-toast" data-lens-toast></div>
                <div data-lens-body style="height:100%;display:flex;flex-direction:column;justify-content:space-between;"></div>
              </div>
              <div class="crown-bar">
                <button type="button" class="crown-btn" data-crown="prev">▲ 上一项</button>
                <button type="button" class="crown-btn" data-crown="press">● 确认</button>
                <button type="button" class="crown-btn" data-crown="next">▼ 下一项</button>
              </div>
            </div>
          </div>
        </div>

        <!-- 方案 A：暗黑硬件底部一体化 5 段式章节进度轨 -->
        <div class="theater-rail">
          <div class="rail-segments" style="--seg-count:5;" data-rail-segments></div>
          <div class="rail-controls">
            <div class="rail-ctrl-group">
              <button type="button" class="rail-mini-btn" data-play-btn>⏸ 暂停</button>
              <button type="button" class="rail-mini-btn" data-speed-btn>1.0x</button>
              <button type="button" class="rail-mini-btn" data-replay-btn>↻ 重播</button>
            </div>
            <div class="rail-ctrl-group">
              <span class="tabular" data-time-readout>00.0s / 14.0s</span>
              <span style="color:var(--opt-green);opacity:0.75;" data-sync-tag>SYNC @ 07.4s</span>
            </div>
          </div>
        </div>
      `;

      const q = (sel) => this.container.querySelector(sel);
      this.els = {
        wbFrame: q("[data-wb-frame]"),
        wbTitle: q("[data-wb-title]"),
        wbBadge: q("[data-wb-badge]"),
        wbContent: q("[data-wb-content]"),
        wbChat: q("[data-wb-chat]"),
        wbHud: q("[data-wb-hud]"),
        wbVideo: q("[data-wb-video]"),
        syncBtn: q("[data-sync-btn]"),
        ghostCursor: q("[data-ghost-cursor]"),
        bridge: q("[data-bridge]"),
        emuFrame: q("[data-emu-frame]"),
        emuLed: q("[data-emu-led]"),
        emuState: q("[data-emu-state]"),
        lensGlass: q("[data-lens-glass]"),
        lensBody: q("[data-lens-body]"),
        lensToast: q("[data-lens-toast]"),
        emuV1Video: q("[data-emu-v1-video]"),
        emuV1Poster: q("[data-emu-v1-poster]"),
        emuVideo: q("[data-emu-video]"),
        railSegments: q("[data-rail-segments]"),
        playBtn: q("[data-play-btn]"),
        speedBtn: q("[data-speed-btn]"),
        replayBtn: q("[data-replay-btn]"),
        timeReadout: q("[data-time-readout]"),
        syncTag: q("[data-sync-tag]")
      };

      // 主从视频缓冲锁步兜底
      this.els.wbVideo.addEventListener("loadedmetadata", () => {
        if (isFinite(this.els.wbVideo.duration) && this.els.wbVideo.duration > 0) {
          this.duration = this.els.wbVideo.duration;
          this.updateProgressUI();
        }
      });
      this.els.wbVideo.addEventListener("waiting", () => {
        if (this.hasVideo) this.els.emuVideo.pause();
      });
      this.els.wbVideo.addEventListener("playing", () => {
        if (this.hasVideo && this.synced && this.playing) {
          this.els.emuVideo.play().catch(() => {});
        }
      });

      this.container.querySelectorAll("[data-pane-btn]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.mobilePane = btn.getAttribute("data-pane-btn");
          this.els.wbContent.setAttribute("data-mobile-pane", this.mobilePane);
          this.container.querySelectorAll("[data-pane-btn]").forEach((b) =>
            b.classList.toggle("active", b === btn)
          );
        });
      });

      this.els.syncBtn.addEventListener("click", () => {
        this.seekTo(this.scene.syncAt, true);
        if (window.innerWidth <= 960) {
          this.els.emuFrame.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });

      this.container.querySelectorAll("[data-crown]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const action = btn.getAttribute("data-crown");
          if (!this.synced && this.cfg.mode === "wake") {
            this.seekTo(this.scene.syncAt, true);
            return;
          }
          this.handleCrown(action);
        });
      });

      this.els.playBtn.addEventListener("click", () => {
        this.playing = !this.playing;
        this.syncVideoPlayState();
        this.els.playBtn.textContent = this.playing ? "⏸ 暂停" : "▶ 播放";
      });

      this.els.speedBtn.addEventListener("click", () => {
        this.speed = this.speed === 1 ? 1.5 : 1;
        this.els.wbVideo.playbackRate = this.speed;
        this.els.emuVideo.playbackRate = this.speed;
        this.els.emuV1Video.playbackRate = this.speed;
        this.els.speedBtn.textContent = `${this.speed.toFixed(1)}x`;
        this.els.speedBtn.classList.toggle("active", this.speed > 1);
      });

      this.els.replayBtn.addEventListener("click", () => {
        this.seekTo(0, false);
        this.playing = true;
        this.syncVideoPlayState();
        this.els.playBtn.textContent = "⏸ 暂停";
      });
    }

    bindTabs() {
      const tabsWrap = document.querySelector(`[data-scene-tabs="${this.key}"]`);
      if (!tabsWrap) return;
      const underline = tabsWrap.querySelector(".scene-tab-underline");
      const buttons = tabsWrap.querySelectorAll(".scene-tab");

      const moveUnderline = (activeBtn) => {
        if (!activeBtn || !underline) return;
        underline.style.width = `${activeBtn.offsetWidth}px`;
        underline.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
      };

      buttons.forEach((btn) => {
        btn.addEventListener("click", () => {
          buttons.forEach((b) => b.classList.remove("active"));
          btn.classList.add("active");
          moveUnderline(btn);
          this.loadScene(btn.getAttribute("data-scene"), true);
        });
      });

      requestAnimationFrame(() => moveUnderline(tabsWrap.querySelector(".scene-tab.active")));
      window.addEventListener("resize", () => moveUnderline(tabsWrap.querySelector(".scene-tab.active")));
    }

    loadScene(sceneId, animateSwitch) {
      this.sceneId = sceneId;
      this.scene = this.cfg.scenes[sceneId];
      this.duration = this.scene.duration || 14;
      this.time = 0;
      this.synced = false;
      this.hasVideo = Boolean(this.scene.workbenchVideo && this.scene.emulatorVideo);

      if (animateSwitch) {
        this.els.wbContent.classList.add("is-switching");
        this.els.wbFrame.classList.remove("glint-sweep");
        void this.els.wbFrame.offsetWidth;
        this.els.wbFrame.classList.add("glint-sweep");
        setTimeout(() => this.els.wbContent.classList.remove("is-switching"), 180);
      }

      this.els.wbTitle.textContent = `WORKBENCH · ${this.scene.title}`;
      this.els.syncTag.textContent = `SYNC @ ${this.scene.syncAt.toFixed(1)}s`;
      runCalibration(this.els.wbBadge);

      const isCover = this.scene.videoFit === "cover";
      [this.els.wbVideo, this.els.emuVideo, this.els.emuV1Video, this.els.emuV1Poster].forEach((el) => {
        el.classList.toggle("fit-cover", isCover);
      });

      // 挂载主从 MP4 与可选 v1 热更前置画面
      this.els.emuV1Video.pause();
      this.els.emuV1Video.classList.remove("is-active");
      this.els.emuV1Poster.classList.remove("is-active");

      if (this.hasVideo) {
        this.els.wbVideo.src = this.scene.workbenchVideo;
        if (this.scene.workbenchPoster) this.els.wbVideo.poster = this.scene.workbenchPoster;
        this.els.emuVideo.src = this.scene.emulatorVideo;
        if (this.scene.emulatorPoster) this.els.emuVideo.poster = this.scene.emulatorPoster;
        this.els.wbVideo.playbackRate = this.speed;
        this.els.emuVideo.playbackRate = this.speed;
        this.els.wbVideo.classList.add("is-active");
        this.els.emuVideo.classList.remove("is-active");

        if (this.cfg.mode === "hot-reload") {
          if (this.scene.emulatorV1Video) {
            this.els.emuV1Video.src = this.scene.emulatorV1Video;
            this.els.emuV1Video.classList.add("is-active");
          } else if (this.scene.emulatorV1Poster) {
            this.els.emuV1Poster.src = this.scene.emulatorV1Poster;
            this.els.emuV1Poster.classList.add("is-active");
          }
        }
      } else {
        this.els.wbVideo.classList.remove("is-active");
        this.els.emuVideo.classList.remove("is-active");
      }

      this.renderWorkbenchContent();
      this.renderLensState(false);
      this.renderRailSegments();
      this.updateProgressUI();
      this.syncVideoPlayState();
    }

    renderWorkbenchContent() {
      const s = this.scene;
      const isHot = this.cfg.mode === "hot-reload";
      const diffLines = (s.diff || "").split("\n");

      this.els.wbChat.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:10px;">
          <div class="msg user" style="max-width:100%;">
            <div class="msg-meta">USER · NATURAL LANGUAGE</div>
            ${s.prompt}
          </div>
          <div class="msg agent" style="max-width:100%;">
            <div class="msg-meta">COLENS · ${isHot ? "INCREMENTAL PATCH" : "APP GENERATOR"}</div>
            ${s.reply}
          </div>
          ${isHot && s.diff ? `<div class="diff-strip"><span class="diff-add">${diffLines[0]}</span><br/><span class="diff-keep">${diffLines[1] || ""}</span></div>` : ""}
        </div>
        <div style="font-family:var(--font-mono);font-size:10.5px;color:var(--hw-dim);display:flex;justify-content:space-between;">
          <span>SCHEMA: VALIDATED</span>
          <span>532nm MONO</span>
        </div>
      `;
      this.els.wbHud.innerHTML = this.buildLensMarkup(true);
    }

    buildLensMarkup(isTargetVersion) {
      const s = this.scene;
      if (s.type === "checklist") {
        const doneCount = s.checked.filter(Boolean).length;
        return `
          <div class="lens-head"><span>出门检查清单</span><span class="tabular">${doneCount}/${s.items.length}</span></div>
          <div class="lens-main">
            ${s.items.map((it, idx) => `
              <div class="lens-list-item ${idx === s.cursor ? "is-selected" : ""} ${s.checked[idx] ? "is-done" : ""}">
                <span>${s.checked[idx] ? "[✓]" : "[ ]"} ${it}</span>
                <span style="font-size:10px;opacity:0.6;">${idx === s.cursor ? "◀" : ""}</span>
              </div>
            `).join("")}
          </div>
          <div class="lens-foot"><span>▲/▼ 移动</span><span>● 勾选</span></div>
        `;
      }
      if (s.type === "fitness") {
        return `
          <div class="lens-head"><span>健身训练助手</span><span class="tabular">SET ${s.set}/${s.totalSets}</span></div>
          <div class="lens-main">
            <div style="font-size:11px;opacity:0.75;">组间自动休息倒计时</div>
            <div class="lens-big-num tabular">00:${String(s.restSec).padStart(2, "0")}</div>
            <div style="font-size:11.5px;opacity:0.85;">当前动作 · 哑铃卧推</div>
          </div>
          <div class="lens-foot"><span>● 完组计时</span><span>▲/▼ 切组</span></div>
        `;
      }
      if (s.type === "coffee") {
        const st = s.stages[s.stageIdx];
        return `
          <div class="lens-head"><span>手冲咖啡 · 15g/92°C</span><span class="tabular">${s.stageIdx + 1}/${s.stages.length}</span></div>
          <div class="lens-main">
            <div style="font-size:12px;">${st.name}</div>
            <div class="lens-big-num tabular">${st.time}</div>
            <div style="font-size:11.5px;opacity:0.85;">目标累计注水 · ${st.target}</div>
          </div>
          <div class="lens-foot"><span>▲/▼ 切换阶段</span><span>● 计时</span></div>
        `;
      }
      if (s.type === "speech") {
        const text = s.pages[s.pageIdx].replace(/\n/g, "<br/>");
        return `
          <div class="lens-head"><span>演讲提词助手</span><span class="tabular">PAGE ${s.pageIdx + 1}/${s.pages.length}</span></div>
          <div class="lens-main" style="font-size:12.5px;line-height:1.75;"><div>${text}</div></div>
          <div class="lens-foot"><span>▲ 上一页</span><span>▼ 下一页</span></div>
        `;
      }
      if (s.type === "api_pages") {
        const pg = s.pages[s.pageIdx];
        return `
          <div class="lens-head"><span>${s.city} · ${pg.title}</span><span class="tabular">${s.updatedAt}</span></div>
          <div class="lens-main">
            <div class="lens-big-num tabular">${pg.big}</div>
            ${pg.lines.map((l) => `<div style="font-size:11.5px;opacity:0.88;">${l}</div>`).join("")}
          </div>
          <div class="lens-foot"><span>▲/▼ 表冠切页</span><span>● 刷新快照</span></div>
        `;
      }
      if (s.type === "hot_checklist") {
        const ver = isTargetVersion ? s.v2 : s.v1;
        return `
          <div class="lens-head"><span>${ver.header}</span><span>${isTargetVersion ? "v2 LIVE" : "v1 RUN"}</span></div>
          <div class="lens-main">
            ${ver.items.map((it) => `
              <div class="lens-list-item ${it.done ? "is-done" : ""}">
                <span>${it.done ? "[✓]" : "[ ]"} ${it.name}</span>
              </div>
            `).join("")}
          </div>
          <div class="lens-foot"><span>${isTargetVersion ? "勾选状态 100% 保留" : "任务运行中途"}</span><span>532nm</span></div>
        `;
      }
      if (s.type === "hot_card") {
        const ver = isTargetVersion ? s.v2 : s.v1;
        return `
          <div class="lens-head"><span>${ver.header}</span><span>${isTargetVersion ? "v2 LIVE" : "v1 RUN"}</span></div>
          <div class="lens-main">
            <div class="lens-big-num tabular">${ver.big}</div>
            <div style="font-size:12px;opacity:0.9;line-height:1.6;">${ver.sub}</div>
          </div>
          <div class="lens-foot"><span>${ver.foot}</span><span>532nm</span></div>
        `;
      }
      return "";
    }

    renderLensState(isSynced) {
      const isHot = this.cfg.mode === "hot-reload";

      if (this.hasVideo) {
        if (isSynced) {
          this.els.emuV1Video.pause();
          this.els.emuV1Video.classList.remove("is-active");
          this.els.emuV1Poster.classList.remove("is-active");
          this.els.emuVideo.classList.add("is-active");
        } else {
          this.els.emuVideo.pause();
          this.els.emuVideo.classList.remove("is-active");
          if (isHot && this.scene.emulatorV1Video) this.els.emuV1Video.classList.add("is-active");
          if (isHot && !this.scene.emulatorV1Video && this.scene.emulatorV1Poster) this.els.emuV1Poster.classList.add("is-active");
        }
      }

      if (!isSynced && !isHot) {
        this.els.lensGlass.classList.add("is-standby");
        this.els.emuLed.classList.add("dim");
        this.els.emuState.textContent = "STANDBY · WAIT SYNC";
        this.els.lensBody.innerHTML = `
          <div class="lens-head" style="border-color:rgba(255,255,255,0.08);"><span>RAYNEO LITE</span><span>532nm</span></div>
          <div class="lens-main" style="align-items:center;text-align:center;">
            <div style="font-size:12px;letter-spacing:0.08em;">OPTICAL STANDBY</div>
            <div style="font-size:11px;opacity:0.65;">等待左侧 HUD 触发 TCP 55087 同步</div>
          </div>
          <div class="lens-foot" style="border-color:rgba(255,255,255,0.06);"><span>IDLE</span><span>0 mW</span></div>
        `;
        return;
      }

      this.els.lensGlass.classList.remove("is-standby");
      this.els.emuLed.classList.remove("dim");
      if (isHot) {
        this.els.emuState.textContent = isSynced ? "v2 HOT-RELOADED" : "v1 RUNNING";
        this.els.lensBody.innerHTML = this.buildLensMarkup(isSynced);
      } else {
        this.els.emuState.textContent = "SYNCED · LIVE";
        this.els.lensBody.innerHTML = this.buildLensMarkup(true);
      }
    }

    triggerThreeBeatSync() {
      const isHot = this.cfg.mode === "hot-reload";
      this.synced = true;

      // 第一拍：虚影光标波纹 + 跨框 532nm 光脉冲
      this.els.ghostCursor.classList.remove("fire");
      void this.els.ghostCursor.offsetWidth;
      this.els.ghostCursor.classList.add("fire");

      this.els.syncBtn.classList.add("is-clicking");
      setTimeout(() => this.els.syncBtn.classList.remove("is-clicking"), 240);

      this.els.bridge.classList.remove("firing");
      void this.els.bridge.offsetWidth;
      this.els.bridge.classList.add("firing");

      // 第二拍：镜片通电泛绿 + 2px 激光扫描线 + 右侧视频接管播放
      setTimeout(() => {
        this.els.emuFrame.classList.add("is-waking");
        this.els.lensGlass.classList.remove("scanning");
        void this.els.lensGlass.offsetWidth;
        this.els.lensGlass.classList.add("scanning");

        this.renderLensState(true);
        if (this.hasVideo) {
          this.els.emuVideo.currentTime = Math.max(0, this.time - this.scene.syncAt);
          if (this.playing) this.els.emuVideo.play().catch(() => {});
        }

        // 第三拍：顶部回执微标
        this.els.lensToast.textContent = isHot ? "v1 → v2 · 进度已保留" : "SYNCED · 532nm LIVE";
        this.els.lensToast.classList.add("show");
        setTimeout(() => this.els.emuFrame.classList.remove("is-waking"), 680);
        setTimeout(() => this.els.lensToast.classList.remove("show"), 2200);
      }, 210);
    }

    handleCrown(action) {
      const s = this.scene;
      if (s.type === "checklist") {
        if (action === "prev") s.cursor = (s.cursor - 1 + s.items.length) % s.items.length;
        if (action === "next") s.cursor = (s.cursor + 1) % s.items.length;
        if (action === "press") s.checked[s.cursor] = !s.checked[s.cursor];
      } else if (s.type === "fitness") {
        if (action === "prev") s.set = Math.max(1, s.set - 1);
        if (action === "next" || action === "press") s.set = s.set < s.totalSets ? s.set + 1 : 1;
      } else if (s.type === "coffee") {
        if (action === "prev") s.stageIdx = (s.stageIdx - 1 + s.stages.length) % s.stages.length;
        if (action === "next" || action === "press") s.stageIdx = (s.stageIdx + 1) % s.stages.length;
      } else if (s.type === "speech" || s.type === "api_pages") {
        if (action === "prev") s.pageIdx = (s.pageIdx - 1 + s.pages.length) % s.pages.length;
        if (action === "next") s.pageIdx = (s.pageIdx + 1) % s.pages.length;
        if (action === "press" && s.type === "api_pages") {
          const now = new Date();
          s.updatedAt = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
        }
      } else if (s.type === "hot_checklist" || s.type === "hot_card") {
        if (action === "press") {
          this.synced = !this.synced;
          this.renderLensState(this.synced);
          return;
        }
      }
      this.els.wbHud.innerHTML = this.buildLensMarkup(true);
      this.renderLensState(this.synced);
    }

    renderRailSegments() {
      const steps = this.scene.steps;
      this.els.railSegments.style.setProperty("--seg-count", String(steps.length));
      this.els.railSegments.innerHTML = steps.map((st, idx) => `
        <button type="button" class="rail-seg-btn" data-seg-idx="${idx}">
          <div class="rail-seg-track"><div class="rail-seg-fill" data-seg-fill="${idx}"></div></div>
          <div class="rail-seg-label">
            <span>${st.label.split(" ")[0]}</span>
            <span class="seg-text">${st.label.split(" ").slice(1).join(" ")}</span>
          </div>
        </button>
      `).join("");

      this.els.railSegments.querySelectorAll("[data-seg-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.getAttribute("data-seg-idx"));
          const t = this.scene.steps[idx].t;
          this.seekTo(t, t >= this.scene.syncAt);
        });
      });
    }

    seekTo(sec, fireSyncIfNeeded) {
      this.time = Math.max(0, Math.min(this.duration, sec));
      if (this.hasVideo) {
        this.els.wbVideo.currentTime = this.time;
        if (this.time >= this.scene.syncAt) {
          this.els.emuVideo.currentTime = Math.max(0, this.time - this.scene.syncAt);
        } else {
          this.els.emuVideo.pause();
          this.els.emuVideo.currentTime = 0;
        }
      }

      if (this.time < this.scene.syncAt) {
        this.synced = false;
        this.renderLensState(false);
        this.syncVideoPlayState();
      } else if (fireSyncIfNeeded || !this.synced) {
        this.triggerThreeBeatSync();
      }
      this.updateProgressUI();
    }

    updateProgressUI() {
      const s = this.scene;
      const t = this.time;
      this.els.timeReadout.textContent = `${t.toFixed(1).padStart(4, "0")}s / ${this.duration.toFixed(1)}s`;

      s.steps.forEach((step, idx) => {
        const start = step.t;
        const end = idx < s.steps.length - 1 ? s.steps[idx + 1].t : this.duration;
        const btn = this.els.railSegments.querySelector(`[data-seg-idx="${idx}"]`);
        const fill = this.els.railSegments.querySelector(`[data-seg-fill="${idx}"]`);
        if (!btn || !fill) return;
        let pct = 0;
        if (t >= end) {
          pct = 100;
          btn.classList.add("done");
          btn.classList.remove("active");
        } else if (t >= start) {
          pct = ((t - start) / Math.max(0.1, end - start)) * 100;
          btn.classList.add("active");
          btn.classList.remove("done");
        } else {
          pct = 0;
          btn.classList.remove("active", "done");
        }
        fill.style.width = `${pct}%`;
      });
    }

    syncVideoPlayState() {
      if (!this.hasVideo) return;
      if (this.playing) {
        this.els.wbVideo.play().catch(() => {});
        if (this.synced) {
          this.els.emuVideo.play().catch(() => {});
        } else if (this.cfg.mode === "hot-reload" && this.scene.emulatorV1Video) {
          this.els.emuV1Video.play().catch(() => {});
        }
      } else {
        this.els.wbVideo.pause();
        this.els.emuVideo.pause();
        this.els.emuV1Video.pause();
      }
    }

    setInView(isIn) {
      this.inView = isIn;
      if (isIn) {
        this.playing = true;
        this.lastTick = performance.now();
        this.syncVideoPlayState();
        this.els.playBtn.textContent = "⏸ 暂停";
        this.loop();
      } else {
        this.playing = false;
        this.syncVideoPlayState();
        this.els.playBtn.textContent = "▶ 播放";
        if (this.rafId) cancelAnimationFrame(this.rafId);
      }
    }

    loop = (now = performance.now()) => {
      if (!this.inView) return;
      if (this.playing) {
        const dt = Math.min(0.12, (now - (this.lastTick || now)) / 1000) * this.speed;
        const prev = this.time;

        if (this.hasVideo && !this.els.wbVideo.paused && !isNaN(this.els.wbVideo.currentTime)) {
          this.time = this.els.wbVideo.currentTime;
          if (this.synced && !this.els.emuVideo.paused) {
            const expectedEmu = Math.max(0, this.time - this.scene.syncAt);
            if (Math.abs(this.els.emuVideo.currentTime - expectedEmu) > 0.2) {
              this.els.emuVideo.currentTime = expectedEmu;
            }
          }
          if (this.els.wbVideo.ended) {
            this.seekTo(0, false);
            this.els.wbVideo.play().catch(() => {});
          }
        } else {
          this.time += dt;
        }

        if (prev < this.scene.syncAt && this.time >= this.scene.syncAt && !this.synced) {
          this.triggerThreeBeatSync();
        }

        if (!this.hasVideo && this.time >= this.duration) {
          this.seekTo(0, false);
        }
        this.updateProgressUI();
      }
      this.lastTick = now;
      this.rafId = requestAnimationFrame(this.loop);
    };
  }

  /* 挂载全 5 个光学剧场 */
  document.querySelectorAll("[data-solo]").forEach((el) => {
    const inst = new SoloTheater(el.getAttribute("data-solo"), el);
    playableRegistry.push({ el, inst });
  });
  document.querySelectorAll("[data-theater]").forEach((el) => {
    const inst = new SyncTheater(el.getAttribute("data-theater"), el);
    playableRegistry.push({ el, inst });
  });

  /* -----------------------------------------------------------------------
     5. 滚屏光学系统 (阅读进度、首屏沉降、画线快门入场、焦点景深、微视差、游标尺)
     ----------------------------------------------------------------------- */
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
        if (hit) hit.inst.setInView(entry.isIntersecting);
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
