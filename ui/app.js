(function () {
  "use strict";

  const root = document.documentElement;
  const themeBtn = document.getElementById("theme-toggle");
  const reducedMotion =
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Light-first Warm Paper default; user can toggle Dark Mode cleanly.
  function loadInitialTheme() {
    try {
      const saved = window.sessionStorage.getItem("llm_gw_blueprint_theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch (_err) {
      // ignore restricted storage
    }
    return "light";
  }

  function applyTheme(theme) {
    root.setAttribute("data-theme", theme);
    themeBtn.setAttribute("aria-pressed", String(theme === "dark"));
    themeBtn.textContent = theme === "dark" ? "Warm Paper" : "Dark Mode";
    try {
      window.sessionStorage.setItem("llm_gw_blueprint_theme", theme);
    } catch (_err) {
      // ignore restricted storage
    }
  }

  applyTheme(loadInitialTheme());
  themeBtn.addEventListener("click", () => {
    applyTheme(root.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtUsd(v) {
    return "$" + Number(v || 0).toFixed(6);
  }

  function fmtMs(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "n/a";
    return Number(v).toFixed(1) + " ms";
  }

  function fmtInt(v) {
    return Math.round(Number(v || 0)).toLocaleString("en-US");
  }

  async function fetchJsonChecked(url) {
    const resp = await fetch(url, { headers: { Accept: "application/json" } });
    if (!resp.ok) {
      throw new Error(url + " returned HTTP " + resp.status);
    }
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    const raw = await resp.text();
    const trimmed = raw.trim();
    if (ct.includes("text/html") || trimmed.startsWith("<")) {
      throw new Error(url + " returned HTML instead of JSON (check CloudFront S3 error mapping)");
    }
    return JSON.parse(trimmed);
  }

  function animateValue(el, formatter, from, to, durationMs) {
    if (!el) return;
    if (reducedMotion || durationMs <= 0) {
      el.textContent = formatter(to);
      return;
    }
    const start = performance.now();
    function step(now) {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = formatter(from + (to - from) * eased);
      if (t < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  // ---------- 2-Tab Architecture Viewer (Animated Flow + Zoomable Excalidraw) ----------
  function initArchitectureTabs() {
    const tabFlow = document.getElementById("tab-flow");
    const tabExcal = document.getElementById("tab-excal");
    const panelFlow = document.getElementById("panel-flow");
    const panelExcal = document.getElementById("panel-excal");
    const playbackBar = document.getElementById("flow-playback-bar");
    const zoomBar = document.getElementById("excal-zoom-bar");
    const excalImg = document.getElementById("excal-img");
    const zoomOutBtn = document.getElementById("zoom-out");
    const zoomResetBtn = document.getElementById("zoom-reset");
    const zoomInBtn = document.getElementById("zoom-in");

    let zoom = 1.0;
    function applyZoom(next) {
      zoom = Math.max(0.6, Math.min(2.2, next));
      excalImg.style.transform = "scale(" + zoom.toFixed(2) + ")";
      zoomResetBtn.textContent = Math.round(zoom * 100) + "%";
    }

    let isFlowVisible = true;
    function showTab(which) {
      const isFlow = which === "flow";
      isFlowVisible = isFlow;
      tabFlow.classList.toggle("active", isFlow);
      tabFlow.setAttribute("aria-selected", String(isFlow));
      tabExcal.classList.toggle("active", !isFlow);
      tabExcal.setAttribute("aria-selected", String(!isFlow));
      panelFlow.classList.toggle("hidden", !isFlow);
      panelExcal.classList.toggle("hidden", isFlow);
      playbackBar.classList.toggle("hidden", !isFlow);
      zoomBar.classList.toggle("hidden", isFlow);
    }

    tabFlow.addEventListener("click", () => showTab("flow"));
    tabExcal.addEventListener("click", () => showTab("excal"));
    zoomOutBtn.addEventListener("click", () => applyZoom(zoom - 0.15));
    zoomInBtn.addEventListener("click", () => applyZoom(zoom + 0.15));
    zoomResetBtn.addEventListener("click", () => applyZoom(1.0));

    return {
      showFlow: () => showTab("flow"),
      isFlowVisible: () => isFlowVisible,
    };
  }

  // ---------- Warm-Paper Neo-Brutalist Animated SVG Flow Controller ----------
  function createFlowController(results, traces, archTabs) {
    const SVG_NS = "http://www.w3.org/2000/svg";
    const pulseLayer = document.getElementById("pulse-layer");
    const stageDot = document.getElementById("flow-stage-dot");
    const stageText = document.getElementById("flow-stage-text");
    const trialPill = document.getElementById("flow-trial-pill");
    const playPauseBtn = document.getElementById("flow-play-pause");
    const replayBtn = document.getElementById("flow-replay");
    const speedBtn = document.getElementById("flow-speed");
    const modeButtons = Array.from(document.querySelectorAll("#flow-modes .mode-btn"));

    const edges = {
      c2g: document.getElementById("path-client-gw"),
      g2c: document.getElementById("path-gw-client"),
      g2p: document.getElementById("path-gw-primary"),
      p2g: document.getElementById("path-primary-gw"),
      g2f: document.getElementById("path-gw-fallback"),
      f2g: document.getElementById("path-fallback-gw"),
      cacheRet: document.getElementById("path-cache-return"),
      budgetRej: document.getElementById("path-budget-reject"),
    };

    const el = {
      clientBadge: document.getElementById("client-status-badge"),
      clientFill: document.getElementById("client-sse-fill"),
      clientPct: document.getElementById("client-sse-pct"),
      clientNote: document.getElementById("client-sse-note"),
      baseMiniBg: document.getElementById("baseline-mini-bg"),
      baseMiniText: document.getElementById("baseline-mini-text"),
      gwState: document.getElementById("gw-state-label"),
      subCache: document.getElementById("sub-cache"),
      subCacheVal: document.getElementById("sub-cache-val"),
      cacheSimBar: document.getElementById("cache-sim-bar"),
      subOrch: document.getElementById("sub-orch"),
      subOrchVal: document.getElementById("sub-orch-val"),
      subOrchL1: document.getElementById("sub-orch-line1"),
      subOrchL2: document.getElementById("sub-orch-line2"),
      subBudget: document.getElementById("sub-budget"),
      subBudgetVal: document.getElementById("sub-budget-val"),
      subBudgetL1: document.getElementById("sub-budget-line1"),
      subBudgetL2: document.getElementById("sub-budget-line2"),
      primaryBox: document.getElementById("primary-box"),
      primaryStatus: document.getElementById("primary-status"),
      primaryLive: document.getElementById("primary-live"),
      lightning: document.getElementById("tcp-lightning"),
      fallbackBox: document.getElementById("fallback-box"),
      fallbackStatus: document.getElementById("fallback-status"),
      fallbackLive: document.getElementById("fallback-live"),
      tickerLabel: document.getElementById("ticker-label"),
      tickerMetric: document.getElementById("ticker-metric"),
      tickerStream: document.getElementById("ticker-stream"),
    };

    const gwKills = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "mid_stream_kill"
    );
    const gwCache = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "semantic_paraphrase"
    );
    const baseCacheMap = {};
    traces
      .filter((t) => t.system === "baseline" && t.category === "semantic_paraphrase")
      .forEach((t) => {
        baseCacheMap[t.workload_id] = t;
      });

    let activeKill = gwKills[0] || null;
    const sampleCache = gwCache[0] || null;
    const sampleCacheBase = sampleCache ? baseCacheMap[sampleCache.workload_id] : null;
    const g20 = results.resilient_gateway.budget_contention_20;
    const b20 = results.baseline.budget_contention_20;
    const cacheStats = results.resilient_gateway.health_snapshot.cache;
    const providersSnap = results.resilient_gateway.health_snapshot.providers || [];
    const primarySnap = providersSnap.find((p) => p.provider === "primary");

    let mode = "kill";
    let playing = !reducedMotion;
    let speed = 1.0;
    let progress = 0;
    let lastTs = 0;
    const CYCLE_MS = { kill: 9600, cache: 6800, budget: 7600 };

    playPauseBtn.textContent = playing ? "Pause" : "Play";
    playPauseBtn.setAttribute("aria-pressed", String(playing));

    function clearPulses() {
      while (pulseLayer.firstChild) pulseLayer.removeChild(pulseLayer.firstChild);
    }

    // Crisp neo-brutalist bordered packet square/circle (no neon blur!)
    function addPacket(pathEl, frac, fillColor, size) {
      if (!pathEl || frac < 0 || frac > 1) return;
      const len = pathEl.getTotalLength();
      const pt = pathEl.getPointAtLength(len * frac);
      const half = size / 2;
      const r = document.createElementNS(SVG_NS, "rect");
      r.setAttribute("x", (pt.x - half).toFixed(1));
      r.setAttribute("y", (pt.y - half).toFixed(1));
      r.setAttribute("width", String(size));
      r.setAttribute("height", String(size));
      r.setAttribute("fill", fillColor);
      r.setAttribute("stroke", "#0F172A");
      r.setAttribute("stroke-width", "1.6");
      pulseLayer.appendChild(r);
    }

    function resetVisuals() {
      Object.values(edges).forEach((p) => {
        p.classList.remove(
          "active-cobalt",
          "active-pass",
          "active-fail",
          "active-violet",
          "active-amber"
        );
      });
      el.primaryBox.classList.remove("state-ok", "state-fail", "state-dim");
      el.fallbackBox.classList.remove("state-ok", "state-fail", "state-dim");
      el.subCache.classList.remove("state-ok", "state-violet", "state-cobalt");
      el.subOrch.classList.remove("state-ok", "state-amber", "state-cobalt");
      el.subBudget.classList.remove("state-ok", "state-amber", "state-cobalt");
      el.lightning.setAttribute("opacity", "0");
    }

    function setClientBar(pct, barClass, note) {
      const clamped = Math.max(0, Math.min(100, pct));
      el.clientFill.setAttribute("width", ((clamped / 100) * 150).toFixed(1));
      el.clientFill.setAttribute("class", barClass);
      el.clientPct.textContent = Math.round(clamped) + "%";
      el.clientNote.textContent = note;
    }

    function setMiniBase(cls, textCls, label) {
      el.baseMiniBg.setAttribute("class", "svg-mini-base " + cls);
      el.baseMiniText.setAttribute("class", "svg-mini-text " + textCls);
      el.baseMiniText.textContent = label;
    }

    function renderKillFrame(p) {
      const k = activeKill;
      if (!k) return;
      const ev = (k.failover_events && k.failover_events[0]) || {};
      const wid = k.workload_id;
      const preChunks = ev.tokens_emitted_before_kill != null ? ev.tokens_emitted_before_kill : 0;
      const prefixChars = ev.prefix_chars != null ? ev.prefix_chars : 0;
      const recMs = ev.recovery_ms != null ? Number(ev.recovery_ms).toFixed(1) : "n/a";
      const totalMs = Number(k.total_ms).toFixed(1);
      const fullResp = String(k.response_preview || "");
      const prefixText = fullResp.slice(0, prefixChars);
      const restText = fullResp.slice(prefixChars, prefixChars + 84);

      trialPill.textContent =
        "Trial " + wid + " · kill @" + preChunks + " chunks · recovery " + recMs + " ms · total " + totalMs + " ms";
      el.primaryLive.textContent =
        primarySnap && primarySnap.ewma_ttft_ms != null
          ? "EWMA TTFT: " + Number(primarySnap.ewma_ttft_ms).toFixed(1) + " ms"
          : "Kill @" + preChunks + " chunks";
      el.fallbackLive.textContent = "Recovery TTFT: " + recMs + " ms";
      el.subCacheVal.textContent = "BYPASSED";
      el.cacheSimBar.setAttribute("width", "0");
      el.subBudgetL2.textContent = "Overrun: $0.000000 (hard cap)";

      if (p < 0.14) {
        const f = p / 0.14;
        stageDot.className = "stage-dot";
        stageText.textContent = "Step 1/4: Admission -> SQLite WAL reserve -> Dispatch to Primary (Qwen-72B)";
        edges.c2g.classList.add("active-cobalt");
        edges.g2p.classList.add("active-cobalt");
        el.subBudget.classList.add("state-cobalt");
        el.gwState.textContent = "DISPATCH";
        el.gwState.setAttribute("class", "svg-badge-cobalt");
        el.clientBadge.textContent = "HTTP 200 OPEN";
        el.clientBadge.setAttribute("class", "svg-badge-cobalt");
        el.primaryStatus.textContent = "STREAMING";
        el.primaryStatus.setAttribute("class", "svg-badge-cobalt");
        el.fallbackStatus.textContent = "STANDBY";
        el.fallbackStatus.setAttribute("class", "svg-badge-muted");
        el.subOrchVal.textContent = "PRIMARY";
        el.subOrchL1.textContent = "Prefix buffer: 0 chars";
        el.subOrchL2.textContent = "Monitoring stream for abort/EOF";
        el.subBudgetVal.textContent = "RESERVED";
        el.subBudgetL1.textContent = "Worst-case * 1.15 locked";
        setClientBar(4, "svg-bar-cobalt", "SSE stream open...");
        setMiniBase("", "", "STREAMING...");
        el.tickerLabel.textContent = "PROMPT (" + wid + ")";
        el.tickerMetric.textContent = "Route: primary (Qwen2.5-72B)";
        el.tickerStream.textContent = String(k.prompt_preview || "").slice(0, 108);
        addPacket(edges.c2g, Math.min(1, f * 1.8), "#1D4ED8", 11);
        if (f > 0.35) addPacket(edges.g2p, (f - 0.35) / 0.65, "#1D4ED8", 11);
        return;
      }

      if (p < 0.36) {
        const f = (p - 0.14) / 0.22;
        const pct = 4 + f * 26;
        const shownChars = Math.max(1, Math.round(f * prefixText.length));
        stageDot.className = "stage-dot";
        stageText.textContent = "Step 2/4: Primary (Qwen-72B) streaming chunks 1.." + preChunks + " live to Client SSE";
        edges.p2g.classList.add("active-cobalt");
        edges.g2c.classList.add("active-cobalt");
        el.subOrch.classList.add("state-cobalt");
        el.gwState.textContent = "STREAMING";
        el.gwState.setAttribute("class", "svg-badge-cobalt");
        el.clientBadge.textContent = "HTTP 200 SSE";
        el.clientBadge.setAttribute("class", "svg-badge-cobalt");
        el.primaryStatus.textContent = "CHUNKS 1.." + preChunks;
        el.primaryStatus.setAttribute("class", "svg-badge-cobalt");
        el.subOrchVal.textContent = "BUFFERING";
        el.subOrchL1.textContent = "Prefix saved: " + Math.round(f * prefixChars) + " chars";
        el.subOrchL2.textContent = "Flushing tokens live to client";
        setClientBar(pct, "svg-bar-cobalt", "Receiving primary chunks...");
        setMiniBase("", "", "CHUNKS 1.." + preChunks);
        el.tickerLabel.textContent = "LIVE SSE STREAM (PRIMARY)";
        el.tickerMetric.textContent = "Emitted: " + Math.round(f * preChunks) + "/" + preChunks + " chunks";
        el.tickerStream.textContent = prefixText.slice(0, shownChars) + "_";
        for (let i = 0; i < 3; i++) {
          const offset = (f * 2.1 + i * 0.33) % 1;
          addPacket(edges.p2g, offset, "#1D4ED8", 10);
          addPacket(edges.g2c, offset, "#1D4ED8", 10);
        }
        return;
      }

      if (p < 0.56) {
        const f = (p - 0.36) / 0.20;
        stageDot.className = "stage-dot fail";
        stageText.textContent =
          "Step 3/4: Primary killed! Baseline dies (STREAM TRUNCATED); Gateway freezes " +
          prefixChars +
          "-char prefix & fails over to Llama-3.3-70B";
        edges.p2g.classList.add("active-fail");
        edges.g2f.classList.add("active-pass");
        el.primaryBox.classList.add("state-fail");
        el.fallbackBox.classList.add("state-ok");
        el.subOrch.classList.add("state-amber");
        el.lightning.setAttribute("opacity", f < 0.8 ? "1" : String((1 - f) / 0.2));
        el.gwState.textContent = "FAILOVER!";
        el.gwState.setAttribute("class", "svg-badge-amber");
        el.clientBadge.textContent = "HTTP 200 HELD";
        el.clientBadge.setAttribute("class", "svg-badge-amber");
        el.primaryStatus.textContent = "KILLED @" + preChunks;
        el.primaryStatus.setAttribute("class", "svg-badge-fail");
        el.fallbackStatus.textContent = "CONTINUING";
        el.fallbackStatus.setAttribute("class", "svg-badge-pass");
        el.subOrchVal.textContent = "FAILOVER";
        el.subOrchL1.textContent = "Frozen prefix: " + prefixChars + " chars";
        el.subOrchL2.textContent = "strip_prefix_overlap(40c window)";
        setClientBar(30, "svg-bar-amber", "Failover (" + recMs + " ms)...");
        setMiniBase("fail", "fail", "STREAM TRUNCATED");
        el.tickerLabel.textContent = "MID-STREAM FAILOVER HANDOFF";
        el.tickerMetric.textContent = "Primary killed -> Llama-3.3-70B continuation";
        el.tickerStream.textContent =
          "[FROZEN PREFIX] \"" + prefixText + "\"  ->  sending continuation prompt to Fallback 1...";
        addPacket(edges.g2f, f, "#059669", 12);
        return;
      }

      const f = (p - 0.56) / 0.44;
      const done = f > 0.84;
      const sf = Math.min(1, f / 0.84);
      const pct = 30 + sf * 70;
      const shownRest = Math.round(sf * restText.length);
      stageDot.className = "stage-dot ok";
      stageText.textContent = done
        ? "Step 4/4: Same HTTP 200 SSE connection finished [DONE] (" +
          totalMs +
          " ms) · Baseline remained TRUNCATED"
        : "Step 4/4: Fallback 1 (Llama-3.3-70B) streaming continuation over the same HTTP 200 SSE";
      edges.f2g.classList.add("active-pass");
      edges.g2c.classList.add("active-pass");
      el.primaryBox.classList.add("state-fail");
      el.fallbackBox.classList.add("state-ok");
      el.subOrch.classList.add("state-ok");
      el.subBudget.classList.add("state-ok");
      el.gwState.textContent = done ? "HTTP 200 [DONE]" : "RECOVERING";
      el.gwState.setAttribute("class", "svg-badge-pass");
      el.clientBadge.textContent = done ? "HTTP 200 [DONE]" : "HTTP 200 SSE";
      el.clientBadge.setAttribute("class", "svg-badge-pass");
      el.primaryStatus.textContent = "KILLED @" + preChunks;
      el.primaryStatus.setAttribute("class", "svg-badge-fail");
      el.fallbackStatus.textContent = done ? "COMPLETED" : "STREAMING";
      el.fallbackStatus.setAttribute("class", "svg-badge-pass");
      el.subOrchVal.textContent = "RECOVERED";
      el.subOrchL1.textContent = "Overlap trimmed (4..96c)";
      el.subOrchL2.textContent = "Budget settled before [DONE]";
      el.subBudgetVal.textContent = "FINALIZED";
      el.subBudgetL1.textContent = "Actual: " + fmtUsd(k.cost_usd);
      setClientBar(
        pct,
        "svg-bar-pass",
        done ? "HTTP 200 · [DONE] (" + totalMs + " ms)" : "Streaming fallback chunks..."
      );
      setMiniBase("fail", "fail", "STREAM TRUNCATED");
      el.tickerLabel.textContent = done
        ? "CLIENT OUTPUT (HTTP 200 RECOVERY · INSPECT SEAM IN §03)"
        : "LIVE SSE STREAM (FALLBACK 1 CONTINUATION)";
      el.tickerMetric.textContent =
        "Total: " + k.chunks + " chunks · finish=" + (k.finish_reason || "stop");
      el.tickerStream.textContent =
        prefixText + " | " + restText.slice(0, shownRest) + (done ? " [DONE]" : "_");

      if (!done) {
        for (let i = 0; i < 3; i++) {
          const offset = (sf * 2.7 + i * 0.33) % 1;
          addPacket(edges.f2g, offset, "#059669", 10);
          addPacket(edges.g2c, offset, "#059669", 10);
        }
      }
    }

    function renderCacheFrame(p) {
      if (!sampleCache) return;
      const sim = Number(sampleCache.cache_similarity);
      const gwMs = Number(sampleCache.total_ms);
      const baseMs = sampleCacheBase ? Number(sampleCacheBase.total_ms) : 0;
      const baseTtft = sampleCacheBase ? Number(sampleCacheBase.ttft_ms) : 0;
      const baseCost = sampleCacheBase ? fmtUsd(sampleCacheBase.cost_usd) : "$0";
      const avgGw = results.headline.semantic_cache_gateway_avg_ms;
      const avgBase = results.headline.semantic_cache_baseline_avg_ms;
      const speedup = results.headline.semantic_cache_speedup_x;

      trialPill.textContent =
        results.resilient_gateway.semantic_cache_phase.hits +
        "/" +
        results.resilient_gateway.semantic_cache_phase.count +
        " hits · avg " +
        avgGw.toFixed(1) +
        " ms vs " +
        avgBase.toFixed(1) +
        " ms (" +
        speedup +
        "x faster) · $0.00 upstream";
      el.primaryBox.classList.add("state-dim");
      el.fallbackBox.classList.add("state-dim");
      el.primaryStatus.textContent = "BYPASSED";
      el.primaryStatus.setAttribute("class", "svg-badge-muted");
      el.fallbackStatus.textContent = "BYPASSED";
      el.fallbackStatus.setAttribute("class", "svg-badge-muted");
      el.primaryLive.textContent = "0 upstream tokens billed";
      el.fallbackLive.textContent = "0 upstream calls made";
      el.subBudgetVal.textContent = "$0.00 COST";
      el.subBudgetL1.textContent = "No reservation required";
      el.subBudgetL2.textContent = "Zero upstream spend";
      el.subOrchVal.textContent = "CACHE HIT";
      el.subOrchL1.textContent = "Upstream providers bypassed";
      el.subOrchL2.textContent = "Replayed as standard SSE";

      if (p < 0.25) {
        const f = p / 0.25;
        stageDot.className = "stage-dot violet";
        stageText.textContent =
          "Step 1/3: Embedding paraphrased query locally with ONNX BAAI/bge-small-en-v1.5 (384-dim)";
        edges.c2g.classList.add("active-violet");
        el.subCache.classList.add("state-violet");
        el.gwState.textContent = "EMBEDDING";
        el.gwState.setAttribute("class", "svg-badge-violet");
        el.clientBadge.textContent = "EMBEDDING...";
        el.clientBadge.setAttribute("class", "svg-badge-violet");
        el.subCacheVal.textContent = "cos=" + (sim * f).toFixed(3);
        el.cacheSimBar.setAttribute("width", (222 * sim * f).toFixed(1));
        setClientBar(12 * f, "svg-bar-violet", "ONNX lookup (" + cacheStats.avg_hit_latency_ms.toFixed(1) + " ms avg)");
        setMiniBase("", "", "CALLING UPSTREAM...");
        el.tickerLabel.textContent = "PARAPHRASED QUERY (" + sampleCache.workload_id + ")";
        el.tickerMetric.textContent = "Threshold >= " + cacheStats.similarity_threshold;
        el.tickerStream.textContent = sampleCache.prompt_preview;
        addPacket(edges.c2g, f, "#6D28D9", 11);
        return;
      }

      if (p < 0.52) {
        const f = (p - 0.25) / 0.27;
        stageDot.className = "stage-dot ok";
        stageText.textContent =
          "Step 2/3: Cosine " + sim.toFixed(4) + " >= 0.92 HIT! Streaming cached response at $0.00 upstream cost";
        edges.cacheRet.classList.add("active-violet");
        el.subCache.classList.add("state-ok");
        el.gwState.textContent = "CACHE HIT";
        el.gwState.setAttribute("class", "svg-badge-pass");
        el.clientBadge.textContent = "HTTP 200 HIT";
        el.clientBadge.setAttribute("class", "svg-badge-pass");
        el.subCacheVal.textContent = "cos=" + sim.toFixed(4) + " HIT";
        el.cacheSimBar.setAttribute("width", (222 * sim).toFixed(1));
        setClientBar(12 + 88 * f, "svg-bar-pass", gwMs.toFixed(1) + " ms ($0.00)");
        setMiniBase("warn", "warn", "WAITING (" + baseTtft.toFixed(0) + "ms TTFT)");
        el.tickerLabel.textContent = "SEMANTIC CACHE HIT ($0.00 UPSTREAM)";
        el.tickerMetric.textContent = sampleCache.workload_id + ": " + gwMs.toFixed(1) + " ms vs " + baseMs.toFixed(1) + " ms";
        el.tickerStream.textContent = String(sampleCache.response_preview || "").slice(0, 108);
        addPacket(edges.cacheRet, f, "#059669", 11);
        return;
      }

      const f = (p - 0.52) / 0.48;
      stageDot.className = "stage-dot ok";
      stageText.textContent =
        "Step 3/3: Gateway finished in " +
        gwMs.toFixed(1) +
        " ms (" +
        speedup +
        "x faster avg); Baseline needs " +
        baseMs.toFixed(1) +
        " ms live inference";
      edges.cacheRet.classList.add("active-pass");
      el.subCache.classList.add("state-ok");
      el.gwState.textContent = "DONE (" + avgGw.toFixed(1) + "ms)";
      el.gwState.setAttribute("class", "svg-badge-pass");
      el.clientBadge.textContent = "200 CACHE HIT";
      el.clientBadge.setAttribute("class", "svg-badge-pass");
      el.subCacheVal.textContent = "10/10 HITS";
      el.cacheSimBar.setAttribute("width", (222 * sim).toFixed(1));
      setClientBar(100, "svg-bar-pass", "DONE in " + gwMs.toFixed(1) + " ms · $0.00");
      setMiniBase(
        "warn",
        "warn",
        f > 0.85
          ? "BASE: " + baseMs.toFixed(0) + "ms (" + baseCost + ")"
          : "BASE: " + Math.round(baseTtft + f * (baseMs - baseTtft)) + "ms..."
      );
      el.tickerLabel.textContent = "MEASURED PARAPHRASE SPEEDUP (10/10)";
      el.tickerMetric.textContent =
        "Mean cos " +
        results.resilient_gateway.semantic_cache_phase.avg_similarity.toFixed(4) +
        " · Steady-state -" +
        results.headline.steady_state_cost_savings_pct.toFixed(1) +
        "%";
      el.tickerStream.textContent =
        "Lookup avg " +
        cacheStats.avg_hit_latency_ms.toFixed(2) +
        " ms · E2E avg " +
        avgGw.toFixed(1) +
        " ms (p50 " +
        results.resilient_gateway.semantic_cache_phase.hit_p50_ms.toFixed(1) +
        " / p95 " +
        results.resilient_gateway.semantic_cache_phase.hit_p95_ms.toFixed(1) +
        " ms) vs Baseline " +
        avgBase.toFixed(1) +
        " ms.";
    }

    function renderBudgetFrame(p) {
      const limitStr = fmtUsd(g20.limit_usd);
      const gwSpent = fmtUsd(g20.spent_usd);
      const baseSpent = fmtUsd(b20.spent_usd);
      const overPct = ((b20.overrun_usd / b20.limit_usd) * 100).toFixed(1);
      const utilPct = ((g20.spent_usd / g20.limit_usd) * 100).toFixed(1);

      trialPill.textContent =
        g20.concurrency +
        " concurrent threads · Cap " +
        limitStr +
        " · Gateway " +
        g20.accepted_200 +
        "/" +
        g20.concurrency +
        " ok (" +
        fmtUsd(g20.overrun_usd) +
        " overrun) vs Baseline +" +
        overPct +
        "%";

      el.fallbackBox.classList.add("state-dim");
      el.fallbackStatus.textContent = "STANDBY";
      el.fallbackStatus.setAttribute("class", "svg-badge-muted");
      el.subCacheVal.textContent = "BYPASSED";
      el.cacheSimBar.setAttribute("width", "0");
      el.subOrchVal.textContent = g20.concurrency + " THREADS";
      el.subOrchL1.textContent = "Barrier burst: " + g20.concurrency + " simultaneous";
      el.subOrchL2.textContent = "SQLite WAL serializes writes";

      if (p < 0.35) {
        const f = p / 0.35;
        stageDot.className = "stage-dot warn";
        stageText.textContent =
          "Step 1/3: " + g20.concurrency + " concurrent threads hit SQLite WAL BEGIN IMMEDIATE for " + limitStr + " cap";
        edges.c2g.classList.add("active-cobalt");
        el.subBudget.classList.add("state-amber");
        el.gwState.textContent = "SERIALIZING";
        el.gwState.setAttribute("class", "svg-badge-amber");
        el.clientBadge.textContent = g20.concurrency + " CONCURRENT";
        el.clientBadge.setAttribute("class", "svg-badge-amber");
        el.subBudgetVal.textContent = "BEGIN IMMEDIATE";
        el.subBudgetL1.textContent = "Checking spent + reserved <= limit";
        el.subBudgetL2.textContent = "Hard Cap: " + limitStr;
        setClientBar(25 * f, "svg-bar-amber", "Acquiring SQLite write lock...");
        setMiniBase("fail", "fail", b20.accepted_200 + "/" + b20.concurrency + " BYPASS CHECK");
        el.tickerLabel.textContent = "CONCURRENT BUDGET CONTENTION WAVE";
        el.tickerMetric.textContent = "Hard Cap: " + limitStr;
        el.tickerStream.textContent =
          g20.concurrency + " threads arrive simultaneously. SQLite BEGIN IMMEDIATE serializes check-and-reserve.";
        for (let i = 0; i < 6; i++) {
          const offset = Math.min(1, f * 1.4 - i * 0.12);
          if (offset > 0) addPacket(edges.c2g, offset, "#D97706", 9);
        }
        return;
      }

      if (p < 0.72) {
        const f = (p - 0.35) / 0.37;
        stageDot.className = "stage-dot ok";
        stageText.textContent =
          "Step 2/3: Atomic lock admits " +
          g20.accepted_200 +
          " threads -> Primary; rejects " +
          g20.rejected_402 +
          " pre-dispatch with HTTP 402";
        edges.g2p.classList.add("active-pass");
        edges.budgetRej.classList.add("active-amber");
        el.primaryBox.classList.add("state-ok");
        el.subBudget.classList.add("state-ok");
        el.gwState.textContent = g20.accepted_200 + " OK / " + g20.rejected_402 + " x 402";
        el.gwState.setAttribute("class", "svg-badge-pass");
        el.clientBadge.textContent = g20.accepted_200 + "x200 · " + g20.rejected_402 + "x402";
        el.clientBadge.setAttribute("class", "svg-badge-pass");
        el.primaryStatus.textContent = g20.accepted_200 + " ADMITTED";
        el.primaryStatus.setAttribute("class", "svg-badge-pass");
        el.primaryLive.textContent = g20.rejected_402 + " blocked pre-dispatch";
        el.subBudgetVal.textContent = fmtUsd(g20.overrun_usd) + " OVERRUN";
        el.subBudgetL1.textContent = "Admitted: " + g20.accepted_200 + "/" + g20.concurrency + " (" + utilPct + "% util)";
        el.subBudgetL2.textContent = "Rejected: " + g20.rejected_402 + " x HTTP 402";
        setClientBar(25 + 65 * f, "svg-bar-pass", g20.accepted_200 + " admitted · " + g20.rejected_402 + " x 402");
        setMiniBase("fail", "fail", "BASE: " + b20.accepted_200 + "/" + b20.concurrency + " OVERRUN");
        el.tickerLabel.textContent = "PRE-DISPATCH ADMISSION GATE";
        el.tickerMetric.textContent =
          "Gateway: " + fmtUsd(g20.overrun_usd) + " overrun · Baseline: +" + fmtUsd(b20.overrun_usd);
        el.tickerStream.textContent =
          g20.accepted_200 +
          " reserved calls proceed to Qwen-72B; " +
          g20.rejected_402 +
          " excess threads receive instant HTTP 402.";
        addPacket(edges.g2p, (f * 1.4) % 1, "#059669", 11);
        for (let i = 0; i < 4; i++) {
          addPacket(edges.budgetRej, (f * 2.0 + i * 0.25) % 1, "#D97706", 9);
        }
        return;
      }

      stageDot.className = "stage-dot ok";
      stageText.textContent =
        "Step 3/3: Settled — Gateway spent " +
        gwSpent +
        " (" +
        utilPct +
        "% util, " +
        fmtUsd(g20.overrun_usd) +
        " overrun) vs Baseline " +
        baseSpent +
        " (+" +
        overPct +
        "% overrun)";
      edges.p2g.classList.add("active-pass");
      edges.g2c.classList.add("active-pass");
      el.primaryBox.classList.add("state-ok");
      el.subBudget.classList.add("state-ok");
      el.gwState.textContent = "$0.00 OVERRUN";
      el.gwState.setAttribute("class", "svg-badge-pass");
      el.clientBadge.textContent = "CAP ENFORCED";
      el.clientBadge.setAttribute("class", "svg-badge-pass");
      el.primaryStatus.textContent = g20.accepted_200 + " COMPLETED";
      el.primaryStatus.setAttribute("class", "svg-badge-pass");
      el.subBudgetVal.textContent = "FINALIZED";
      el.subBudgetL1.textContent = "Spent: " + gwSpent + " / " + limitStr;
      el.subBudgetL2.textContent = "Overrun: " + fmtUsd(g20.overrun_usd) + " (0.0%)";
      setClientBar(100, "svg-bar-pass", "Spent " + gwSpent + " · $0.00 overrun");
      setMiniBase("fail", "fail", "+" + overPct + "% OVERRUN");
      el.tickerLabel.textContent = "FINAL LEDGER INVARIANT";
      el.tickerMetric.textContent = "Trade-off: conservative reservations = " + utilPct + "% concurrent util";
      el.tickerStream.textContent =
        "Gateway: " +
        g20.accepted_200 +
        "x200, " +
        g20.rejected_402 +
        "x402, " +
        fmtUsd(g20.overrun_usd) +
        " overrun | Baseline: " +
        b20.accepted_200 +
        "x200, spent " +
        baseSpent +
        " (+" +
        overPct +
        "% over cap).";
    }

    function draw() {
      resetVisuals();
      clearPulses();
      if (mode === "kill") renderKillFrame(progress);
      else if (mode === "cache") renderCacheFrame(progress);
      else renderBudgetFrame(progress);
    }

    function tick(ts) {
      if (!lastTs) lastTs = ts;
      const dt = ts - lastTs;
      lastTs = ts;
      if (playing && archTabs.isFlowVisible()) {
        progress = (progress + dt / (CYCLE_MS[mode] / speed)) % 1;
        draw();
      }
      requestAnimationFrame(tick);
    }

    function setMode(nextMode, startPlaying) {
      mode = nextMode;
      progress = 0;
      modeButtons.forEach((b) => {
        const active = b.getAttribute("data-mode") === nextMode;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      if (startPlaying) {
        playing = true;
        playPauseBtn.textContent = "Pause";
        playPauseBtn.setAttribute("aria-pressed", "true");
      }
      draw();
    }

    modeButtons.forEach((btn) => {
      btn.addEventListener("click", () => setMode(btn.getAttribute("data-mode"), true));
    });

    playPauseBtn.addEventListener("click", () => {
      playing = !playing;
      playPauseBtn.textContent = playing ? "Pause" : "Play";
      playPauseBtn.setAttribute("aria-pressed", String(playing));
    });

    replayBtn.addEventListener("click", () => {
      progress = 0;
      playing = true;
      playPauseBtn.textContent = "Pause";
      playPauseBtn.setAttribute("aria-pressed", "true");
      draw();
    });

    speedBtn.addEventListener("click", () => {
      speed = speed === 1.0 ? 1.5 : 1.0;
      speedBtn.textContent = speed.toFixed(1) + "x";
    });

    draw();
    requestAnimationFrame(tick);

    return {
      replayKillTrial(trace) {
        activeKill = trace;
        archTabs.showFlow();
        setMode("kill", true);
        document
          .getElementById("architecture")
          .scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
      },
    };
  }

  // ---------- Full Dashboard Renderer ----------
  function renderDashboard(results, traces) {
    const h = results.headline;
    const base = results.baseline;
    const gw = results.resilient_gateway;
    const cacheStats = gw.health_snapshot.cache;
    const g20 = gw.budget_contention_20;
    const b20 = base.budget_contention_20;
    const g5 = gw.budget_5_probes;
    const b5 = base.budget_5_probes;
    const g20UtilPct = ((g20.spent_usd / g20.limit_usd) * 100).toFixed(1);
    const b20OverPct = ((b20.overrun_usd / b20.limit_usd) * 100).toFixed(1);

    const gwKills = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "mid_stream_kill"
    );
    const stopKills = gwKills.filter((t) => t.finish_reason === "stop").length;
    const lenKills = gwKills.filter((t) => t.finish_reason === "length").length;

    const bSteady = base.normal_streaming.cost_usd + base.semantic_cache_phase.cost_usd;
    const gSteady = gw.normal_streaming.cost_usd + gw.semantic_cache_phase.cost_usd;
    const bTotal35 = base.overall_streaming.total_cost_usd;
    const gTotal35 = gw.overall_streaming.total_cost_usd;
    const total35DeltaPct = (((gTotal35 - bTotal35) / bTotal35) * 100).toFixed(1);

    // Runtime pill & Deadpan brief live bullets
    document.getElementById("runtime-pill").innerHTML =
      '<span class="pulse-dot"></span> Live HF Router Run · ' +
      esc(results.recorded_at_utc) +
      " · n=" +
      results.dataset.counts.total +
      " + " +
      g20.concurrency +
      "-thread";

    document.getElementById("brief-metrics").innerHTML =
      "<li>Mid-stream kill survival: <strong>" +
      base.mid_stream_kill_phase.survived_http_200 +
      "/" +
      base.mid_stream_kill_phase.count +
      " &rarr; " +
      gw.mid_stream_kill_phase.survived_http_200 +
      "/" +
      gw.mid_stream_kill_phase.count +
      " (100.0%)</strong> HTTP 200 + <code>[DONE]</code> (avg recovery <strong>" +
      gw.mid_stream_kill_phase.avg_recovery_ms.toFixed(1) +
      " ms</strong>; " +
      stopKills +
      " stop / " +
      lenKills +
      " length)</li>" +
      "<li>Semantic cache paraphrases: <strong>" +
      gw.semantic_cache_phase.hits +
      "/" +
      gw.semantic_cache_phase.count +
      " hits</strong> at <strong>" +
      h.semantic_cache_gateway_avg_ms.toFixed(1) +
      " ms</strong> avg vs " +
      h.semantic_cache_baseline_avg_ms.toFixed(1) +
      " ms (<strong>" +
      h.semantic_cache_speedup_x +
      "x faster</strong>, mean cos " +
      gw.semantic_cache_phase.avg_similarity.toFixed(4) +
      ", steady-state <strong>-" +
      h.steady_state_cost_savings_pct.toFixed(1) +
      "%</strong> cost; whole-workload <strong>+" +
      total35DeltaPct +
      "%</strong> due to completing all 10 killed streams)</li>" +
      "<li>20-thread budget contention (cap " +
      fmtUsd(g20.limit_usd) +
      "): <strong>" +
      fmtUsd(b20.overrun_usd) +
      " (+" +
      b20OverPct +
      "%) &rarr; " +
      fmtUsd(g20.overrun_usd) +
      " overrun</strong> (" +
      g20.accepted_200 +
      "/" +
      g20.concurrency +
      " admitted, " +
      g20.rejected_402 +
      " &times; 402, " +
      g20UtilPct +
      "% utilization)</li>";

    // Problem card live stats
    document.getElementById("prob-stat-1").textContent =
      "Result: " +
      base.mid_stream_kill_phase.survived_http_200 +
      "/" +
      base.mid_stream_kill_phase.count +
      " -> " +
      gw.mid_stream_kill_phase.survived_http_200 +
      "/" +
      gw.mid_stream_kill_phase.count +
      " survival (avg " +
      gw.mid_stream_kill_phase.avg_recovery_ms.toFixed(1) +
      " ms recovery)";
    document.getElementById("prob-stat-2").textContent =
      "Result: " +
      gw.semantic_cache_phase.hits +
      "/" +
      gw.semantic_cache_phase.count +
      " hits · " +
      h.semantic_cache_gateway_avg_ms.toFixed(1) +
      " ms avg (" +
      h.semantic_cache_speedup_x +
      "x faster)";
    document.getElementById("prob-stat-3").textContent =
      "Result: " +
      fmtUsd(g20.overrun_usd) +
      " overrun (" +
      g20.accepted_200 +
      "/" +
      g20.concurrency +
      " ok vs Baseline +" +
      b20OverPct +
      "%)";

    // 4-Column KPI Strip with Count-Up Animation
    const kpiSpec = [
      {
        id: "kpi-survival",
        cls: "",
        from: 0,
        to: gw.mid_stream_kill_phase.survived_http_200,
        fmt: (v) =>
          base.mid_stream_kill_phase.survived_http_200 +
          "/" +
          base.mid_stream_kill_phase.count +
          " \u2192 " +
          Math.round(v) +
          "/" +
          gw.mid_stream_kill_phase.count,
        label: "Mid-Stream Kill Survival",
        sub:
          "100.0% HTTP 200 + [DONE] · avg " +
          gw.mid_stream_kill_phase.avg_recovery_ms.toFixed(1) +
          " ms recovery (" +
          stopKills +
          " stop / " +
          lenKills +
          " length)",
      },
      {
        id: "kpi-cache",
        cls: "kpi-teal",
        from: 1,
        to: h.semantic_cache_speedup_x,
        fmt: (v) => v.toFixed(1) + "x faster",
        label:
          "Semantic Cache (" +
          gw.semantic_cache_phase.hits +
          "/" +
          gw.semantic_cache_phase.count +
          " hits)",
        sub:
          h.semantic_cache_baseline_avg_ms.toFixed(1) +
          " \u2192 " +
          h.semantic_cache_gateway_avg_ms.toFixed(1) +
          " ms · " +
          cacheStats.avg_hit_latency_ms.toFixed(1) +
          " ms lookup · $0.00",
      },
      {
        id: "kpi-budget",
        cls: "kpi-pass",
        from: b20.overrun_usd,
        to: g20.overrun_usd,
        fmt: (v) => "$" + Math.max(0, v).toFixed(6),
        label: "20-Thread Budget Overrun",
        sub:
          g20.accepted_200 +
          "/" +
          g20.concurrency +
          " ok (" +
          g20.rejected_402 +
          "\u00d7402, " +
          g20UtilPct +
          "% util) vs Baseline +" +
          b20OverPct +
          "%",
      },
      {
        id: "kpi-ttft",
        cls: "kpi-violet",
        from: h.ttft_p95_baseline_ms,
        to: h.ttft_p95_gateway_ms,
        fmt: (v) => fmtInt(h.ttft_p95_baseline_ms) + " \u2192 " + fmtInt(v) + " ms",
        label: "Overall Streaming TTFT p95",
        sub:
          "p50 " +
          fmtInt(h.ttft_p50_baseline_ms) +
          " \u2192 " +
          fmtInt(h.ttft_p50_gateway_ms) +
          " ms · n=35 sequential (includes norm-01 cold start & 10 cache hits)",
      },
    ];

    document.getElementById("kpi-strip").innerHTML = kpiSpec
      .map(
        (k) =>
          '<div class="card kpi-card ' +
          k.cls +
          '"><div class="kpi-val" id="' +
          esc(k.id) +
          '"></div><div class="kpi-label">' +
          esc(k.label) +
          '</div><div class="kpi-sub">' +
          esc(k.sub) +
          "</div></div>"
      )
      .join("");

    kpiSpec.forEach((k) => {
      animateValue(document.getElementById(k.id), k.fmt, k.from, k.to, 850);
    });

    // Init Architecture 2-Tab Viewer & Flow Controller
    const archTabs = initArchitectureTabs();
    const flowCtrl = createFlowController(results, traces, archTabs);

    // ---------- §03 Interactive Trace Explorer Workbench ----------
    const baseKillMap = {};
    traces
      .filter((t) => t.system === "baseline" && t.category === "mid_stream_kill")
      .forEach((t) => {
        baseKillMap[t.workload_id] = t;
      });

    const killSelect = document.getElementById("kill-select");
    const killPills = document.getElementById("kill-pills");
    const btnReplayTrial = document.getElementById("btn-replay-trial");
    let currentKill = gwKills[0] || null;

    killSelect.innerHTML = gwKills
      .map((k) => {
        const ev = (k.failover_events && k.failover_events[0]) || {};
        return (
          '<option value="' +
          esc(k.workload_id) +
          '">' +
          esc(k.workload_id) +
          " [kill @" +
          esc(ev.tokens_emitted_before_kill ?? "?") +
          " chunks · recovery " +
          esc(ev.recovery_ms != null ? Number(ev.recovery_ms).toFixed(1) + " ms" : "n/a") +
          " · " +
          esc(k.finish_reason || "stop") +
          "] " +
          esc(String(k.prompt_preview || "").slice(0, 72)) +
          "</option>"
        );
      })
      .join("");

    killPills.innerHTML = gwKills
      .map(
        (k, idx) =>
          '<button type="button" class="pill' +
          (idx === 0 ? " active" : "") +
          '" data-wid="' +
          esc(k.workload_id) +
          '" aria-pressed="' +
          String(idx === 0) +
          '">' +
          esc(k.workload_id) +
          "</button>"
      )
      .join("");

    function selectKillTrial(wid) {
      const g = gwKills.find((x) => x.workload_id === wid) || gwKills[0];
      if (!g) return;
      currentKill = g;
      killSelect.value = g.workload_id;
      killPills.querySelectorAll(".pill").forEach((p) => {
        const active = p.getAttribute("data-wid") === g.workload_id;
        p.classList.toggle("active", active);
        p.setAttribute("aria-pressed", String(active));
      });

      const b = baseKillMap[g.workload_id];
      const ev = (g.failover_events && g.failover_events[0]) || {};
      const totalMs = Number(g.total_ms || 0);
      const preMs = ev.elapsed_ms != null ? Number(ev.elapsed_ms) : 0;
      const recMs = ev.recovery_ms != null ? Number(ev.recovery_ms) : 0;
      const postMs = Math.max(0, totalMs - preMs - recMs);
      const denom = Math.max(preMs + recMs + postMs, 1);

      const p1Pct = (preMs / denom) * 100;
      const recPct = (recMs / denom) * 100;
      const p2Pct = Math.max(0, 100 - p1Pct - recPct);
      const baseMs = b ? Number(b.total_ms || 0) : 0;
      const basePct = totalMs > 0 ? Math.min(100, (baseMs / totalMs) * 100) : 0;

      const preChunks = ev.tokens_emitted_before_kill != null ? Number(ev.tokens_emitted_before_kill) : null;
      const fbChunks = preChunks != null ? Math.max(0, Number(g.chunks || 0) - preChunks) : null;
      const prefixLen = ev.prefix_chars != null ? Number(ev.prefix_chars) : 0;
      const preview = String(g.response_preview || "");
      const seamPre = preview.slice(0, prefixLen);
      const seamPost = preview.slice(prefixLen);

      document.getElementById("wb-trial-meta").textContent =
        g.workload_id + " · req " + g.request_id + " · " + fmtUsd(g.cost_usd);
      document.getElementById("wb-prompt").textContent = g.prompt_preview || "";

      document.getElementById("wb-kv").innerHTML =
        '<div class="kv-box"><div class="kv-k">Failover Route</div><div class="kv-v">' +
        esc((g.providers_tried || []).join(" \u2192 ")) +
        "</div></div>" +
        '<div class="kv-box"><div class="kv-k">Primary Pre-Kill</div><div class="kv-v">' +
        esc(fmtMs(preMs)) +
        " (" +
        (preChunks != null ? esc(preChunks) + " chunks" : "n/a") +
        ")</div></div>" +
        '<div class="kv-box"><div class="kv-k">Fallback Recovery</div><div class="kv-v">' +
        esc(fmtMs(recMs)) +
        "</div></div>" +
        '<div class="kv-box"><div class="kv-k">Outcome &amp; Chunks</div><div class="kv-v">HTTP 200 · ' +
        esc(g.finish_reason || "stop") +
        " · " +
        (fbChunks != null ? esc(fbChunks) + " fb / " + esc(g.chunks) + " tot" : esc(g.chunks) + " tot") +
        "</div></div>";

      const rawBaseErr = b && b.error ? String(b.error) : "stream_aborted";
      const cleanBaseErr = rawBaseErr.includes("stream_aborted")
        ? "stream_aborted"
        : rawBaseErr.slice(0, 48);

      document.getElementById("wb-lanes").innerHTML =
        '<div class="lane-card">' +
        '<div class="lane-head"><strong>Resilient LLM Gateway</strong><span class="tag tag-pass">HTTP 200 · ' +
        esc(g.finish_reason || "stop") +
        " · " +
        esc(fmtMs(totalMs)) +
        "</span></div>" +
        '<div class="scale-track">' +
        '<div class="scale-seg seg-primary" style="width:' + p1Pct.toFixed(2) + '%"></div>' +
        '<div class="scale-seg seg-recovery" style="width:' + recPct.toFixed(2) + '%"></div>' +
        '<div class="scale-seg seg-fallback" style="width:' + p2Pct.toFixed(2) + '%"></div>' +
        "</div>" +
        '<div class="scale-legend">' +
        '<span><i class="swatch seg-primary"></i>Primary ' + esc(fmtMs(preMs)) + "</span>" +
        '<span><i class="swatch seg-recovery"></i>Recovery ' + esc(fmtMs(recMs)) + "</span>" +
        '<span><i class="swatch seg-fallback"></i>Fallback ' + esc(fmtMs(postMs)) + "</span>" +
        "</div></div>" +
        '<div class="lane-card">' +
        '<div class="lane-head"><strong>Naive Baseline Proxy</strong><span class="tag tag-fail">TRUNCATED · NO [DONE] · ' +
        esc(b ? fmtMs(b.total_ms) : "n/a") +
        "</span></div>" +
        '<div class="scale-track">' +
        '<div class="scale-seg seg-primary" style="width:' + basePct.toFixed(2) + '%"></div>' +
        '<div class="scale-seg seg-dead" style="width:' + Math.max(0, 100 - basePct).toFixed(2) + '%"></div>' +
        "</div>" +
        '<div class="scale-legend">' +
        '<span><i class="swatch seg-primary"></i>Died @' + esc(b ? b.chunks : "n/a") + " chunks</span>" +
        '<span><i class="swatch seg-recovery"></i>Error: ' + esc(cleanBaseErr) + "</span>" +
        "</div></div>";

      document.getElementById("wb-seam-title").textContent =
        "Cross-Model Splice Seam (" + prefixLen + " chars from Qwen-72B -> Llama-3.3-70B)";
      document.getElementById("wb-seam-box").innerHTML =
        '<span class="seam-prefix">' +
        esc(seamPre) +
        '</span><span class="seam-cut">KILL &rarr; FAILOVER</span><span class="seam-cont">' +
        esc(seamPost) +
        "</span>";

      document.getElementById("wb-json-id").textContent = g.workload_id;
      document.getElementById("wb-raw-json").textContent = JSON.stringify(
        { resilient_gateway: g, baseline: b || null },
        null,
        2
      );
    }

    if (gwKills.length > 0) {
      selectKillTrial(gwKills[0].workload_id);
      killSelect.addEventListener("change", () => selectKillTrial(killSelect.value));
      killPills.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-wid]");
        if (btn) selectKillTrial(btn.getAttribute("data-wid"));
      });
      btnReplayTrial.addEventListener("click", () => {
        if (currentKill) flowCtrl.replayKillTrial(currentKill);
      });
    }

    // Right Workbench: Semantic Cache Pairs
    const gwNormals = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "normal"
    );
    const gwCache = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "semantic_paraphrase"
    );
    const baseCacheMap = {};
    traces
      .filter((t) => t.system === "baseline" && t.category === "semantic_paraphrase")
      .forEach((t) => {
        baseCacheMap[t.workload_id] = t;
      });

    document.getElementById("cache-pairs").innerHTML = gwCache
      .map((g, idx) => {
        const orig = gwNormals[idx];
        const b = baseCacheMap[g.workload_id];
        const bMs = b ? Number(b.total_ms) : 0;
        const gMs = Number(g.total_ms);
        const speed = gMs > 0 ? (bMs / gMs).toFixed(1) + "x" : "n/a";
        return (
          '<div class="trace-item">' +
          '<div class="trace-head">' +
          '<strong class="mono" style="font-size:0.71rem;">' +
          esc(g.workload_id) +
          " · cos " +
          Number(g.cache_similarity).toFixed(4) +
          "</strong>" +
          '<span class="mono" style="font-size:0.69rem;">' +
          esc(bMs.toFixed(1)) +
          "ms &rarr; <strong>" +
          esc(gMs.toFixed(1)) +
          'ms</strong> <span class="tag tag-pass">' +
          esc(speed) +
          "</span></span></div>" +
          '<div class="pair-grid">' +
          '<div class="pair-col"><strong>Cached (' + esc(orig ? orig.workload_id : "norm") + ")</strong>" + esc(orig ? orig.prompt_preview : "") + "</div>" +
          '<div class="pair-col"><strong>Paraphrase ($0.00)</strong>' + esc(g.prompt_preview) + "</div>" +
          "</div></div>"
        );
      })
      .join("");

    // Right Workbench: 20-Thread Budget Admission Matrix (aggregate outcome counts)
    function makeDots(total, okCount, okCls, restCls, okLbl, restLbl) {
      let out = "";
      for (let i = 0; i < total; i++) {
        const isOk = i < okCount;
        out +=
          '<div class="req-dot ' +
          (isOk ? okCls : restCls) +
          '" title="Concurrent request outcome: HTTP ' +
          (isOk ? okLbl + " (admitted)" : restLbl + " (rejected pre-dispatch)") +
          '">' +
          (isOk ? okLbl : restLbl) +
          "</div>";
      }
      return out;
    }

    document.getElementById("budget-matrix").innerHTML =
      '<div class="rb-item">' +
      '<div class="trace-head"><strong class="mono" style="font-size:0.73rem;">Resilient Gateway · Cap ' +
      esc(fmtUsd(g20.limit_usd)) +
      '</strong><span class="tag tag-pass">' +
      esc(fmtUsd(g20.overrun_usd)) +
      " OVERRUN</span></div>" +
      '<div class="dot-grid">' +
      makeDots(g20.concurrency, g20.accepted_200, "ok", "rej", "200", "402") +
      "</div>" +
      '<div class="mono" style="font-size:0.68rem;color:var(--ink-muted);">Admitted ' +
      g20.accepted_200 +
      "/" +
      g20.concurrency +
      " (" +
      g20.rejected_402 +
      " &times; 402) · Spent " +
      fmtUsd(g20.spent_usd) +
      " (" +
      g20UtilPct +
      "% util)</div></div>" +
      '<div class="rb-item">' +
      '<div class="trace-head"><strong class="mono" style="font-size:0.73rem;">Naive Baseline · Cap ' +
      esc(fmtUsd(b20.limit_usd)) +
      '</strong><span class="tag tag-fail">+' +
      esc(b20OverPct) +
      "% OVERRUN</span></div>" +
      '<div class="dot-grid">' +
      makeDots(b20.concurrency, b20.accepted_200, "over", "rej", "200", "402") +
      "</div>" +
      '<div class="mono" style="font-size:0.68rem;color:var(--ink-muted);">Admitted ' +
      b20.accepted_200 +
      "/" +
      b20.concurrency +
      " (0 &times; 402) · Spent " +
      fmtUsd(b20.spent_usd) +
      " (+" +
      fmtUsd(b20.overrun_usd) +
      ") · 5-probe cap " +
      fmtUsd(g5.limit_usd) +
      ": GW " +
      g5.accepted_200 +
      "/5 ok vs Base " +
      b5.accepted_200 +
      "/5 ok</div></div>";

    // ---------- §04 Chunky Bordered Comparison Bars (100% True Proportional Scale) ----------
    function renderBarGroup(containerId, items) {
      document.getElementById(containerId).innerHTML = items
        .map((it) => {
          const baseLabelCls = it.baseW >= 62 ? "bar-label on-dark" : "bar-label";
          const gwLabelCls = it.gwW >= 62 ? "bar-label on-dark" : "bar-label";
          return (
            '<div class="bar-row">' +
            '<div class="bar-meta"><span>' +
            esc(it.title) +
            '</span><span class="mono" style="font-size:0.74rem;">' +
            esc(it.delta) +
            "</span></div>" +
            '<div class="bar-track"><div class="bar-fill ' +
            it.baseCls +
            '" style="width:' +
            it.baseW.toFixed(2) +
            '%"></div><span class="' +
            baseLabelCls +
            '">' +
            esc(it.baseTxt) +
            "</span></div>" +
            '<div class="bar-track"><div class="bar-fill ' +
            it.gwCls +
            '" style="width:' +
            it.gwW.toFixed(2) +
            '%"></div><span class="' +
            gwLabelCls +
            '">' +
            esc(it.gwTxt) +
            "</span></div></div>"
          );
        })
        .join("");
    }

    renderBarGroup("bench-bars-left", [
      {
        title: "Mid-Stream Kill Survival (" + gw.mid_stream_kill_phase.count + " live kills)",
        delta:
          base.mid_stream_kill_phase.survival_rate_pct.toFixed(1) +
          "% \u2192 " +
          gw.mid_stream_kill_phase.survival_rate_pct.toFixed(1) +
          "%",
        baseW: base.mid_stream_kill_phase.survival_rate_pct,
        gwW: gw.mid_stream_kill_phase.survival_rate_pct,
        baseCls: "bar-fail",
        gwCls: "bar-up",
        baseTxt:
          "Baseline " +
          base.mid_stream_kill_phase.survived_http_200 +
          "/" +
          base.mid_stream_kill_phase.count +
          " (" +
          base.mid_stream_kill_phase.survival_rate_pct.toFixed(1) +
          "%)",
        gwTxt:
          "Resilient Gateway " +
          gw.mid_stream_kill_phase.survived_http_200 +
          "/" +
          gw.mid_stream_kill_phase.count +
          " (avg " +
          gw.mid_stream_kill_phase.avg_recovery_ms.toFixed(1) +
          " ms recovery)",
      },
      {
        title: "Paraphrase Query Avg Latency (" + gw.semantic_cache_phase.count + " paraphrases)",
        delta: h.semantic_cache_speedup_x + "x faster",
        baseW: 100,
        gwW: (gw.semantic_cache_phase.avg_latency_ms / base.semantic_cache_phase.avg_latency_ms) * 100,
        baseCls: "bar-base",
        gwCls: "bar-up",
        baseTxt: "Baseline " + base.semantic_cache_phase.avg_latency_ms.toFixed(1) + " ms",
        gwTxt: "Gateway " + gw.semantic_cache_phase.avg_latency_ms.toFixed(1) + " ms (3.4% of baseline · $0.00)",
      },
      {
        title: "Normal-15 Cache-Miss TTFT p95 (Sequential Single Run)",
        delta:
          fmtInt(base.normal_streaming.ttft_p95_ms) +
          " \u2192 " +
          fmtInt(gw.normal_streaming.ttft_p95_ms) +
          " ms",
        baseW: 100,
        gwW: (gw.normal_streaming.ttft_p95_ms / base.normal_streaming.ttft_p95_ms) * 100,
        baseCls: "bar-base",
        gwCls: "bar-cobalt",
        baseTxt: "Baseline p95 " + base.normal_streaming.ttft_p95_ms.toFixed(0) + " ms",
        gwTxt: "Gateway p95 " + gw.normal_streaming.ttft_p95_ms.toFixed(0) + " ms",
      },
    ]);

    renderBarGroup("bench-bars-right", [
      {
        title: "20-Thread Contention Spend vs. " + fmtUsd(g20.limit_usd) + " Cap",
        delta: "Baseline +" + b20OverPct + "% vs Gateway " + fmtUsd(g20.overrun_usd) + " overrun",
        baseW: 100,
        gwW: (g20.spent_usd / b20.spent_usd) * 100,
        baseCls: "bar-fail",
        gwCls: "bar-up",
        baseTxt: "Baseline " + fmtUsd(b20.spent_usd) + " (" + b20.accepted_200 + "/" + b20.concurrency + " ok)",
        gwTxt: "Gateway " + fmtUsd(g20.spent_usd) + " (" + g20.accepted_200 + "/" + g20.concurrency + " ok · 10.0% of baseline spend)",
      },
      {
        title: "Steady-State Cost (15 normal + 10 paraphrases)",
        delta: "-" + h.steady_state_cost_savings_pct.toFixed(1) + "% (10/25 paraphrase mix)",
        baseW: 100,
        gwW: (gSteady / bSteady) * 100,
        baseCls: "bar-base",
        gwCls: "bar-up",
        baseTxt: "Baseline " + fmtUsd(bSteady),
        gwTxt: "Gateway " + fmtUsd(gSteady),
      },
      {
        title: "Whole-Workload Cost (All 35 streams incl. 10 kills)",
        delta: "+" + total35DeltaPct + "% (gateway finishes killed streams)",
        baseW: (bTotal35 / gTotal35) * 100,
        gwW: 100,
        baseCls: "bar-base",
        gwCls: "bar-amber",
        baseTxt: "Baseline " + fmtUsd(bTotal35) + " (died early)",
        gwTxt: "Gateway " + fmtUsd(gTotal35) + " (" + gw.overall_streaming.succeeded + "/" + gw.overall_streaming.count + " completed)",
      },
    ]);

    // ---------- §04 Full Benchmark Table (100% from results.json) ----------
    const rows = [
      [
        "Mid-stream kill survival (" + gw.mid_stream_kill_phase.count + " live kills)",
        base.mid_stream_kill_phase.survived_http_200 +
          "/" +
          base.mid_stream_kill_phase.count +
          " (" +
          base.mid_stream_kill_phase.survival_rate_pct.toFixed(1) +
          "%)",
        gw.mid_stream_kill_phase.survived_http_200 +
          "/" +
          gw.mid_stream_kill_phase.count +
          " (" +
          gw.mid_stream_kill_phase.survival_rate_pct.toFixed(1) +
          "%)",
        "Avg recovery " +
          fmtMs(gw.mid_stream_kill_phase.avg_recovery_ms) +
          " (" +
          stopKills +
          " stop / " +
          lenKills +
          " length)",
      ],
      [
        "Semantic cache hits (" + gw.semantic_cache_phase.count + " paraphrases)",
        base.semantic_cache_phase.hits +
          "/" +
          base.semantic_cache_phase.count +
          " (" +
          base.semantic_cache_phase.hit_rate_pct.toFixed(1) +
          "%)",
        gw.semantic_cache_phase.hits +
          "/" +
          gw.semantic_cache_phase.count +
          " (" +
          gw.semantic_cache_phase.hit_rate_pct.toFixed(1) +
          "%)",
        "Mean cosine " + Number(gw.semantic_cache_phase.avg_similarity).toFixed(4),
      ],
      [
        "Paraphrase latency (avg / p50 / p95)",
        fmtMs(base.semantic_cache_phase.avg_latency_ms) + " avg",
        fmtMs(gw.semantic_cache_phase.avg_latency_ms) +
          " avg (" +
          fmtMs(gw.semantic_cache_phase.hit_p50_ms) +
          " / " +
          fmtMs(gw.semantic_cache_phase.hit_p95_ms) +
          ")",
        h.semantic_cache_speedup_x +
          "x faster (" +
          cacheStats.avg_hit_latency_ms.toFixed(2) +
          " ms ONNX lookup) at $0.00 upstream",
      ],
      [
        "Steady-state cost (15 normal + 10 paraphrases)",
        fmtUsd(bSteady),
        fmtUsd(gSteady),
        h.steady_state_cost_savings_pct.toFixed(1) + "% savings (driven by 10/25 paraphrase mix)",
      ],
      [
        "Whole-workload cost (all 35 streams incl. 10 kills)",
        fmtUsd(bTotal35),
        fmtUsd(gTotal35),
        "+" + total35DeltaPct + "% because gateway pays to complete all 10 killed streams",
      ],
      [
        "20-thread contention (cap " + fmtUsd(g20.limit_usd) + ")",
        b20.accepted_200 + "/" + b20.concurrency + " ok · +" + b20OverPct + "% overrun",
        g20.accepted_200 + "/" + g20.concurrency + " ok (" + g20.rejected_402 + "\u00d7402) · " + fmtUsd(g20.overrun_usd),
        g20UtilPct + "% util; SQLite BEGIN IMMEDIATE eliminates double-spend",
      ],
      [
        "5-probe pre-dispatch gate (cap " + fmtUsd(g5.limit_usd) + ")",
        b5.accepted_200 + "/5 ok · overrun " + fmtUsd(b5.overrun_usd),
        g5.accepted_200 + "/5 ok (" + g5.rejected_402 + "\u00d7402) · overrun " + fmtUsd(g5.overrun_usd),
        "Worst-case reservation exceeds cap -> all 5 fail fast pre-dispatch",
      ],
      [
        "Overall streaming completion (35 streams)",
        base.overall_streaming.succeeded + "/" + base.overall_streaming.count + " (" + base.overall_streaming.success_rate_pct.toFixed(1) + "%)",
        gw.overall_streaming.succeeded + "/" + gw.overall_streaming.count + " (" + gw.overall_streaming.success_rate_pct.toFixed(1) + "%)",
        "Zero truncated client streams on resilient gateway",
      ],
      [
        "Normal-15 TTFT p50 / p95 (cache-miss)",
        fmtMs(base.normal_streaming.ttft_p50_ms) + " / " + fmtMs(base.normal_streaming.ttft_p95_ms),
        fmtMs(gw.normal_streaming.ttft_p50_ms) + " / " + fmtMs(gw.normal_streaming.ttft_p95_ms),
        "Sequential single run (baseline norm-01 cold start outlier)",
      ],
      [
        "Overall-35 TTFT p50 / p95 (incl. 10 cache hits)",
        fmtMs(base.overall_streaming.ttft_p50_ms) + " / " + fmtMs(base.overall_streaming.ttft_p95_ms),
        fmtMs(gw.overall_streaming.ttft_p50_ms) + " / " + fmtMs(gw.overall_streaming.ttft_p95_ms),
        "Noisy (n=35 sequential, cold-start outlier + gateway cache hits)",
      ],
    ];

    document.querySelector("#results-table tbody").innerHTML = rows
      .map(
        (r) =>
          "<tr><td><strong>" +
          esc(r[0]) +
          '</strong></td><td class="num">' +
          esc(r[1]) +
          '</td><td class="num">' +
          esc(r[2]) +
          "</td><td>" +
          esc(r[3]) +
          "</td></tr>"
      )
      .join("");

    // ---------- §04 Clickable Filterable 80-Trace Table ----------
    const allFilterBtn = document.getElementById("trace-filter-all");
    if (allFilterBtn) allFilterBtn.textContent = "All (" + traces.length + ")";

    const tracesTbody = document.querySelector("#traces-table tbody");
    function renderTraceRows(filter) {
      const filtered = filter === "all" ? traces : traces.filter((t) => t.category === filter);
      tracesTbody.innerHTML = filtered
        .map((t) => {
          let badge = '<span class="tag tag-pass">200 OK</span>';
          if (t.http_status === 402) badge = '<span class="tag tag-amber">402 Budget</span>';
          else if (!t.succeeded) badge = '<span class="tag tag-fail">Aborted</span>';
          else if (t.mid_stream_recovered) badge = '<span class="tag tag-cobalt">200 Recovered</span>';
          else if (t.cache_hit) badge = '<span class="tag tag-violet">200 Cache Hit</span>';

          const route = t.cache_hit
            ? "semantic_cache (cos=" + Number(t.cache_similarity || 0).toFixed(3) + ")"
            : t.providers_tried && t.providers_tried.length
              ? t.providers_tried.join(" -> ")
              : t.provider || "primary";

          const isKill = t.category === "mid_stream_kill";
          return (
            "<tr" +
            (isKill ? ' class="clickable" tabindex="0" data-kill-id="' + esc(t.workload_id) + '"' : "") +
            "><td><code>" +
            esc(t.workload_id) +
            "</code></td><td>" +
            esc(t.system) +
            "</td><td>" +
            badge +
            "</td><td><code>" +
            esc(route) +
            '</code></td><td class="num">' +
            (t.ttft_ms != null ? Number(t.ttft_ms).toFixed(1) : "-") +
            '</td><td class="num">' +
            Number(t.total_ms).toFixed(1) +
            '</td><td class="num">' +
            fmtUsd(t.cost_usd) +
            "</td></tr>"
          );
        })
        .join("");
    }

    renderTraceRows("all");
    function openKillRow(row) {
      if (!row) return;
      selectKillTrial(row.getAttribute("data-kill-id"));
      document
        .getElementById("workbench")
        .scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
    }
    tracesTbody.addEventListener("click", (e) => {
      openKillRow(e.target.closest("tr[data-kill-id]"));
    });
    tracesTbody.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const row = e.target.closest("tr[data-kill-id]");
      if (!row) return;
      e.preventDefault();
      openKillRow(row);
    });

    const filterRow = document.getElementById("trace-filters");
    filterRow.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-filter]");
      if (!btn) return;
      filterRow.querySelectorAll(".pill").forEach((p) => {
        const active = p === btn;
        p.classList.toggle("active", active);
        p.setAttribute("aria-pressed", String(active));
      });
      renderTraceRows(btn.getAttribute("data-filter"));
    });
  }

  async function boot() {
    const errBanner = document.getElementById("error-banner");
    const errMsg = document.getElementById("error-message");
    errBanner.classList.add("hidden");
    try {
      const [results, traces] = await Promise.all([
        fetchJsonChecked("./data/results.json"),
        fetchJsonChecked("./data/traces.json"),
      ]);
      renderDashboard(results, traces);
    } catch (err) {
      document.getElementById("runtime-pill").textContent = "Data Load Failed";
      errMsg.textContent = " " + (err && err.message ? err.message : String(err));
      errBanner.classList.remove("hidden");
    }
  }

  document.getElementById("retry-load").addEventListener("click", boot);
  boot();
})();
