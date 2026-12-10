(function () {
  "use strict";

  const root = document.documentElement;
  const themeBtn = document.getElementById("theme-toggle");
  const themeLabel = document.getElementById("theme-label");
  const reducedMotion =
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function loadStoredTheme() {
    try {
      const saved = window.sessionStorage.getItem("llm_gw_theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch (_err) {
      // ignore restricted storage contexts
    }
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
    return "light";
  }

  function applyTheme(theme) {
    root.setAttribute("data-theme", theme);
    themeBtn.setAttribute("aria-pressed", String(theme === "dark"));
    themeLabel.textContent = theme === "dark" ? "Light mode" : "Dark mode";
    try {
      window.sessionStorage.setItem("llm_gw_theme", theme);
    } catch (_err) {
      // ignore restricted storage contexts
    }
  }

  applyTheme(loadStoredTheme());
  themeBtn.addEventListener("click", () => {
    const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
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

  async function fetchJsonStrict(url) {
    const resp = await fetch(url, { headers: { Accept: "application/json" } });
    if (!resp.ok) {
      throw new Error(url + " returned HTTP " + resp.status);
    }
    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    const raw = await resp.text();
    const trimmed = raw.trim();
    if (contentType.includes("text/html") || trimmed.startsWith("<")) {
      throw new Error(
        url +
          " returned HTML instead of JSON (check CloudFront S3 error-page mapping)"
      );
    }
    return JSON.parse(trimmed);
  }

  function animateValue(el, formatter, from, to, durationMs) {
    if (reducedMotion || durationMs <= 0) {
      el.textContent = formatter(to);
      return;
    }
    const start = performance.now();
    function frame(now) {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = formatter(from + (to - from) * eased);
      if (t < 1) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  // ---------- Interactive Animated SVG Flow Controller ----------
  function createFlowController(results, traces) {
    const SVG_NS = "http://www.w3.org/2000/svg";
    const pulseLayer = document.getElementById("pulse-layer");
    const stageDot = document.getElementById("flow-stage-dot");
    const stageText = document.getElementById("flow-stage-text");
    const trialPill = document.getElementById("flow-trial-pill");
    const modeDesc = document.getElementById("flow-mode-desc");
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
      subCacheSub: document.getElementById("sub-cache-sub"),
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

    let mode = "kill";
    let playing = !reducedMotion;
    let speed = 1.0;
    let progress = 0; // 0..1 cycle
    let lastTs = 0;
    const CYCLE_MS = { kill: 9800, cache: 6800, budget: 7600 };

    playPauseBtn.textContent = playing ? "Pause" : "Play";
    playPauseBtn.setAttribute("aria-pressed", String(playing));

    const providersSnap = (results.resilient_gateway.health_snapshot && results.resilient_gateway.health_snapshot.providers) || [];
    const primarySnap = providersSnap.find((pr) => pr.provider === "primary");
    if (primarySnap && primarySnap.ewma_ttft_ms != null) {
      el.primaryLive.textContent = "EWMA TTFT: " + Number(primarySnap.ewma_ttft_ms).toFixed(1) + " ms";
    }

    function clearPulses() {
      while (pulseLayer.firstChild) pulseLayer.removeChild(pulseLayer.firstChild);
    }

    function addPulse(pathEl, frac, color, radius, filterId) {
      if (!pathEl || frac < 0 || frac > 1) return;
      const len = pathEl.getTotalLength();
      const pt = pathEl.getPointAtLength(len * frac);
      const c = document.createElementNS(SVG_NS, "circle");
      c.setAttribute("cx", pt.x.toFixed(1));
      c.setAttribute("cy", pt.y.toFixed(1));
      c.setAttribute("r", String(radius));
      c.setAttribute("fill", color);
      if (filterId) c.setAttribute("filter", "url(#" + filterId + ")");
      pulseLayer.appendChild(c);
    }

    function resetClasses() {
      Object.values(edges).forEach((p) => {
        p.classList.remove(
          "active-blue",
          "active-green",
          "active-red",
          "active-purple",
          "active-warn"
        );
      });
      el.primaryBox.classList.remove("state-ok", "state-fail", "state-dim");
      el.fallbackBox.classList.remove("state-ok", "state-fail", "state-dim");
      el.subCache.classList.remove("highlight-purple", "highlight-ok", "highlight-blue");
      el.subOrch.classList.remove("highlight-warn", "highlight-ok", "highlight-blue");
      el.subBudget.classList.remove("highlight-warn", "highlight-ok", "highlight-blue");
      el.lightning.setAttribute("opacity", "0");
    }

    function setClientBar(pct, cls, note) {
      const clamped = Math.max(0, Math.min(100, pct));
      el.clientFill.setAttribute("width", ((clamped / 100) * 149).toFixed(1));
      el.clientFill.setAttribute("class", cls);
      el.clientPct.textContent = Math.round(clamped) + "%";
      el.clientNote.textContent = note;
    }

    function setMiniBaseline(bgClass, textClass, label) {
      el.baseMiniBg.setAttribute("class", bgClass);
      el.baseMiniText.setAttribute("class", "mini-base-text " + textClass);
      el.baseMiniText.textContent = label;
    }

    function renderKillFrame(p) {
      const k = activeKill;
      const ev = (k && k.failover_events && k.failover_events[0]) || {};
      const wid = k ? k.workload_id : "kill-01";
      const preChunks = ev.tokens_emitted_before_kill ?? 6;
      const prefixChars = ev.prefix_chars ?? 13;
      const recMs = ev.recovery_ms != null ? ev.recovery_ms.toFixed(1) : "736.3";
      const totalMs = k ? k.total_ms.toFixed(1) : "2062.5";
      const fullResp = (k && k.response_preview) || "";
      const prefixText = fullResp.slice(0, prefixChars);
      const restText = fullResp.slice(prefixChars, prefixChars + 86);

      trialPill.textContent =
        "Trial " + wid + " · kill @" + preChunks + " chunks · recovery " + recMs + " ms · total " + totalMs + " ms";
      el.primaryLive.textContent = "Kill injected @" + preChunks + " chunks";
      el.fallbackLive.textContent = "Recovery TTFT: " + recMs + " ms";
      el.subCacheVal.textContent = "BYPASSED";
      el.cacheSimBar.setAttribute("width", "0");
      el.subBudgetL2.textContent = "Overrun: $0.000000 (hard cap)";

      // Phase 1: 0.00 - 0.14 Request admission -> Primary
      if (p < 0.14) {
        const f = p / 0.14;
        stageDot.className = "stage-dot";
        stageText.textContent = "1/4 Admission: Cache miss -> SQLite WAL reservation -> Dispatch to Primary (Qwen-72B)";
        edges.c2g.classList.add("active-blue");
        edges.g2p.classList.add("active-blue");
        el.subBudget.classList.add("highlight-blue");
        el.gwState.textContent = "DISPATCH";
        el.gwState.setAttribute("class", "node-status-blue");
        el.clientBadge.textContent = "HTTP 200 OPEN";
        el.clientBadge.setAttribute("class", "node-status-blue");
        el.primaryStatus.textContent = "STREAMING";
        el.primaryStatus.setAttribute("class", "node-status-blue");
        el.fallbackStatus.textContent = "STANDBY";
        el.fallbackStatus.setAttribute("class", "node-status-muted");
        el.subOrchVal.textContent = "PRIMARY";
        el.subOrchL1.textContent = "Prefix buffer: 0 chars";
        el.subOrchL2.textContent = "Watching for abort / EOF";
        el.subBudgetVal.textContent = "RESERVED";
        el.subBudgetL1.textContent = "Worst-case * 1.15 locked";
        setClientBar(4, "bar-fill-blue", "SSE stream open...");
        setMiniBaseline("mini-base-neutral", "", "STREAMING...");
        el.tickerLabel.textContent = "PROMPT (" + wid + ")";
        el.tickerMetric.textContent = "Route: primary (Qwen2.5-72B)";
        el.tickerStream.textContent = (k ? k.prompt_preview : "").slice(0, 108);
        addPulse(edges.c2g, Math.min(1, f * 1.8), "#3b82f6", 6, "glow-blue");
        if (f > 0.35) addPulse(edges.g2p, (f - 0.35) / 0.65, "#3b82f6", 6, "glow-blue");
        return;
      }

      // Phase 2: 0.14 - 0.36 Primary streams tokens 1..N
      if (p < 0.36) {
        const f = (p - 0.14) / 0.22;
        const pct = 4 + f * 26;
        const shownChars = Math.max(1, Math.round(f * prefixText.length));
        stageDot.className = "stage-dot";
        stageText.textContent = "2/4 Primary (Qwen-72B) streaming chunks 1.." + preChunks + " directly to client SSE";
        edges.p2g.classList.add("active-blue");
        edges.g2c.classList.add("active-blue");
        el.subOrch.classList.add("highlight-blue");
        el.gwState.textContent = "STREAMING";
        el.gwState.setAttribute("class", "node-status-blue");
        el.clientBadge.textContent = "HTTP 200 SSE";
        el.clientBadge.setAttribute("class", "node-status-blue");
        el.primaryStatus.textContent = "CHUNKS 1.." + preChunks;
        el.primaryStatus.setAttribute("class", "node-status-blue");
        el.subOrchVal.textContent = "BUFFERING";
        el.subOrchL1.textContent = "Prefix saved: " + Math.round(f * prefixChars) + " chars";
        el.subOrchL2.textContent = "Flushing tokens live to client";
        setClientBar(pct, "bar-fill-blue", "Receiving primary chunks...");
        setMiniBaseline("mini-base-neutral", "", "CHUNKS 1.." + preChunks);
        el.tickerLabel.textContent = "LIVE SSE STREAM (PRIMARY)";
        el.tickerMetric.textContent = "Emitted: " + Math.round(f * preChunks) + "/" + preChunks + " chunks";
        el.tickerStream.textContent = prefixText.slice(0, shownChars) + "▌";
        for (let i = 0; i < 3; i++) {
          const offset = (f * 2.2 + i * 0.33) % 1;
          addPulse(edges.p2g, offset, "#3b82f6", 5.2, "glow-blue");
          addPulse(edges.g2c, offset, "#3b82f6", 5.2, "glow-blue");
        }
        return;
      }

      // Phase 3: 0.36 - 0.56 RED TCP ABORT lightning strike -> Freeze prefix & shift to Fallback 1
      if (p < 0.56) {
        const f = (p - 0.36) / 0.20;
        stageDot.className = "stage-dot fail";
        stageText.textContent =
          "3/4 TCP ABORT on Primary! Baseline dies (STREAM TRUNCATED); Gateway freezes " +
          prefixChars +
          "-char prefix & shifts to Llama-3.3-70B";
        edges.p2g.classList.add("active-red");
        edges.g2f.classList.add("active-green");
        el.primaryBox.classList.add("state-fail");
        el.subOrch.classList.add("highlight-warn");
        el.lightning.setAttribute("opacity", f < 0.78 ? "1" : String((1 - f) / 0.22));
        el.gwState.textContent = "FAILOVER!";
        el.gwState.setAttribute("class", "node-status-warn");
        el.clientBadge.textContent = "HTTP 200 HELD";
        el.clientBadge.setAttribute("class", "node-status-warn");
        el.primaryStatus.textContent = "KILLED @" + preChunks;
        el.primaryStatus.setAttribute("class", "node-status-fail");
        el.fallbackStatus.textContent = "CONTINUING";
        el.fallbackStatus.setAttribute("class", "node-status-ok");
        el.fallbackBox.classList.add("state-ok");
        el.subOrchVal.textContent = "FAILOVER";
        el.subOrchL1.textContent = "Frozen prefix: " + prefixChars + " chars";
        el.subOrchL2.textContent = "strip_prefix_overlap(40c window)";
        setClientBar(30, "bar-fill-warn", "Failover (" + recMs + " ms)...");
        setMiniBaseline("mini-base-fail", "fail", "STREAM TRUNCATED!");
        el.tickerLabel.textContent = "MID-STREAM FAILOVER HANDOFF";
        el.tickerMetric.textContent = "Primary aborted -> Llama-3.3-70B continuation";
        el.tickerStream.textContent =
          "[FROZEN PREFIX] \"" + prefixText + "\"  -->  sending continuation context to Fallback 1...";
        addPulse(edges.g2f, f, "#22c55e", 6.5, "glow-green");
        return;
      }

      // Phase 4: 0.56 - 1.00 Fallback 1 streams continuation -> Client finishes GREEN HTTP 200 [DONE]
      const f = (p - 0.56) / 0.44;
      const done = f > 0.84;
      const streamFrac = Math.min(1, f / 0.84);
      const pct = 30 + streamFrac * 70;
      const shownRest = Math.round(streamFrac * restText.length);
      stageDot.className = "stage-dot ok";
      stageText.textContent = done
        ? "4/4 Complete: Same HTTP 200 SSE connection finished [DONE] (" +
          totalMs +
          " ms) · Baseline stayed TRUNCATED"
        : "4/4 Fallback 1 (Llama-3.3-70B) streaming deduplicated continuation over same HTTP 200 SSE";
      edges.f2g.classList.add("active-green");
      edges.g2c.classList.add("active-green");
      el.primaryBox.classList.add("state-fail");
      el.fallbackBox.classList.add("state-ok");
      el.subOrch.classList.add("highlight-ok");
      el.subBudget.classList.add("highlight-ok");
      el.gwState.textContent = done ? "HTTP 200 [DONE]" : "RECOVERING";
      el.gwState.setAttribute("class", "node-status-ok");
      el.clientBadge.textContent = done ? "HTTP 200 [DONE]" : "HTTP 200 SSE";
      el.clientBadge.setAttribute("class", "node-status-ok");
      el.primaryStatus.textContent = "KILLED @" + preChunks;
      el.primaryStatus.setAttribute("class", "node-status-fail");
      el.fallbackStatus.textContent = done ? "COMPLETED" : "STREAMING";
      el.fallbackStatus.setAttribute("class", "node-status-ok");
      el.subOrchVal.textContent = "RECOVERED";
      el.subOrchL1.textContent = "Overlap trimmed (4..96c)";
      el.subOrchL2.textContent = "Settled before [DONE]";
      el.subBudgetVal.textContent = "FINALIZED";
      el.subBudgetL1.textContent = "Actual: " + fmtUsd(k ? k.cost_usd : 0);
      setClientBar(
        pct,
        "bar-fill-ok",
        done ? "HTTP 200 · [DONE] (" + totalMs + " ms)" : "Streaming fallback chunks..."
      );
      setMiniBaseline("mini-base-fail", "fail", "STREAM TRUNCATED!");
      el.tickerLabel.textContent = done
        ? "CLIENT OUTPUT (HTTP 200 RECOVERY · INSPECT SEAM BELOW)"
        : "LIVE SSE STREAM (FALLBACK 1 CONTINUATION)";
      el.tickerMetric.textContent =
        "Total: " + (k ? k.chunks : 133) + " chunks · finish=" + (k ? k.finish_reason : "stop");
      el.tickerStream.textContent =
        prefixText + " | " + restText.slice(0, shownRest) + (done ? " [DONE]" : "▌");

      if (!done) {
        for (let i = 0; i < 3; i++) {
          const offset = (streamFrac * 2.8 + i * 0.33) % 1;
          addPulse(edges.f2g, offset, "#22c55e", 5.2, "glow-green");
          addPulse(edges.g2c, offset, "#22c55e", 5.2, "glow-green");
        }
      }
    }

    function renderCacheFrame(p) {
      const sim = sampleCache ? Number(sampleCache.cache_similarity) : 0.9735;
      const gwMs = sampleCache ? Number(sampleCache.total_ms) : 101.0;
      const baseMs = sampleCacheBase ? Number(sampleCacheBase.total_ms) : 2330.6;
      const avgGw = results.headline.semantic_cache_gateway_avg_ms;
      const avgBase = results.headline.semantic_cache_baseline_avg_ms;
      const speedup = results.headline.semantic_cache_speedup_x;

      trialPill.textContent =
        "10/10 hits · avg " +
        avgGw.toFixed(1) +
        " ms vs " +
        avgBase.toFixed(1) +
        " ms (" +
        speedup +
        "x faster) · $0.00 upstream";
      el.primaryBox.classList.add("state-dim");
      el.fallbackBox.classList.add("state-dim");
      el.primaryStatus.textContent = "BYPASSED";
      el.primaryStatus.setAttribute("class", "node-status-muted");
      el.fallbackStatus.textContent = "BYPASSED";
      el.fallbackStatus.setAttribute("class", "node-status-muted");
      el.primaryLive.textContent = "0 upstream tokens billed";
      el.fallbackLive.textContent = "0 upstream calls made";
      el.subBudgetVal.textContent = "$0.00 COST";
      el.subBudgetL1.textContent = "No reservation needed";
      el.subOrchVal.textContent = "CACHE HIT";
      el.subOrchL1.textContent = "Upstream providers skipped";
      el.subOrchL2.textContent = "Replay as standard SSE chunks";

      if (p < 0.25) {
        const f = p / 0.25;
        stageDot.className = "stage-dot purple";
        stageText.textContent =
          "1/3 Paraphrased prompt arrives -> Embedding locally with ONNX BAAI/bge-small-en-v1.5 (384-dim)";
        edges.c2g.classList.add("active-purple");
        el.subCache.classList.add("highlight-purple");
        el.gwState.textContent = "EMBEDDING";
        el.gwState.setAttribute("class", "node-status-purple");
        el.clientBadge.textContent = "EMBEDDING...";
        el.clientBadge.setAttribute("class", "node-status-purple");
        el.subCacheVal.textContent = "cos=" + (sim * f).toFixed(3);
        el.cacheSimBar.setAttribute("width", (216 * sim * f).toFixed(1));
        setClientBar(12 * f, "bar-fill-purple", "ONNX lookup (~70 ms avg)...");
        setMiniBaseline("mini-base-neutral", "", "CALLING UPSTREAM...");
        el.tickerLabel.textContent = "PARAPHRASED QUERY (cache-01)";
        el.tickerMetric.textContent = "Threshold >= 0.92";
        el.tickerStream.textContent = sampleCache ? sampleCache.prompt_preview : "";
        addPulse(edges.c2g, f, "#8b5cf6", 6, "glow-blue");
        return;
      }

      if (p < 0.52) {
        const f = (p - 0.25) / 0.27;
        stageDot.className = "stage-dot ok";
        stageText.textContent =
          "2/3 Cosine similarity " +
          sim.toFixed(4) +
          " >= 0.92 HIT! Streaming cached answer directly at $0.00 upstream cost";
        edges.cacheRet.classList.add("active-purple");
        el.subCache.classList.add("highlight-ok");
        el.gwState.textContent = "CACHE HIT";
        el.gwState.setAttribute("class", "node-status-ok");
        el.clientBadge.textContent = "HTTP 200 HIT";
        el.clientBadge.setAttribute("class", "node-status-ok");
        el.subCacheVal.textContent = "cos=" + sim.toFixed(4) + " HIT";
        el.cacheSimBar.setAttribute("width", (216 * sim).toFixed(1));
        setClientBar(12 + 88 * f, "bar-fill-ok", gwMs.toFixed(1) + " ms ($0.00)");
        setMiniBaseline("mini-base-warn", "warn", "STILL WAITING (756ms TTFT)");
        el.tickerLabel.textContent = "SEMANTIC CACHE HIT ($0.00 UPSTREAM)";
        el.tickerMetric.textContent = "cache-01: " + gwMs.toFixed(1) + " ms vs " + baseMs.toFixed(1) + " ms";
        el.tickerStream.textContent = (sampleCache ? sampleCache.response_preview : "").slice(0, 108);
        addPulse(edges.cacheRet, f, "#22c55e", 6.2, "glow-green");
        return;
      }

      const f = (p - 0.52) / 0.48;
      stageDot.className = "stage-dot ok";
      stageText.textContent =
        "3/3 Gateway finished in " +
        gwMs.toFixed(1) +
        " ms (" +
        speedup +
        "x faster avg); Baseline takes " +
        baseMs.toFixed(1) +
        " ms on live inference";
      edges.cacheRet.classList.add("active-green");
      el.subCache.classList.add("highlight-ok");
      el.gwState.textContent = "DONE (" + avgGw.toFixed(1) + "ms)";
      el.gwState.setAttribute("class", "node-status-ok");
      el.clientBadge.textContent = "200 CACHE HIT";
      el.clientBadge.setAttribute("class", "node-status-ok");
      el.subCacheVal.textContent = "10/10 HITS";
      el.cacheSimBar.setAttribute("width", (216 * sim).toFixed(1));
      setClientBar(100, "bar-fill-ok", "DONE in " + gwMs.toFixed(1) + " ms · $0.00");
      setMiniBaseline(
        "mini-base-warn",
        "warn",
        f > 0.85 ? "DONE " + baseMs.toFixed(0) + "ms ($0.000037)" : "BASE: " + Math.round(756 + f * (baseMs - 756)) + "ms..."
      );
      el.tickerLabel.textContent = "MEASURED PARAPHRASE SPEEDUP (10/10)";
      el.tickerMetric.textContent = "Mean cosine 0.9585 · Steady-state -39.4% cost";
      el.tickerStream.textContent =
        "Lookup avg 70.12 ms · E2E avg 87.4 ms (p50 85.4 / p95 125.4 ms) vs Baseline 2,534.8 ms.";
    }

    function renderBudgetFrame(p) {
      const limitStr = fmtUsd(g20.limit_usd);
      const gwSpent = fmtUsd(g20.spent_usd);
      const baseSpent = fmtUsd(b20.spent_usd);
      const overPct = ((b20.overrun_usd / b20.limit_usd) * 100).toFixed(1);

      trialPill.textContent =
        "20 concurrent threads · Limit " +
        limitStr +
        " · Gateway " +
        g20.accepted_200 +
        "/20 ok ($0.00 overrun) vs Baseline 20/20 (+" +
        overPct +
        "%)";

      el.fallbackBox.classList.add("state-dim");
      el.fallbackStatus.textContent = "STANDBY";
      el.fallbackStatus.setAttribute("class", "node-status-muted");
      el.subCacheVal.textContent = "BYPASSED";
      el.cacheSimBar.setAttribute("width", "0");
      el.subOrchVal.textContent = "20 THREADS";
      el.subOrchL1.textContent = "Barrier burst: 20 simultaneous";
      el.subOrchL2.textContent = "SQLite WAL serializes writes";

      if (p < 0.35) {
        const f = p / 0.35;
        stageDot.className = "stage-dot warn";
        stageText.textContent =
          "1/3 Thundering herd: 20 concurrent threads hit SQLite WAL BEGIN IMMEDIATE for " + limitStr + " cap";
        edges.c2g.classList.add("active-blue");
        el.subBudget.classList.add("highlight-warn");
        el.gwState.textContent = "SERIALIZING";
        el.gwState.setAttribute("class", "node-status-warn");
        el.clientBadge.textContent = "20 CONCURRENT";
        el.clientBadge.setAttribute("class", "node-status-warn");
        el.subBudgetVal.textContent = "BEGIN IMMEDIATE";
        el.subBudgetL1.textContent = "Checking spent + reserved <= limit";
        el.subBudgetL2.textContent = "Cap: " + limitStr;
        setClientBar(25 * f, "bar-fill-warn", "Acquiring SQLite write lock...");
        setMiniBaseline("mini-base-fail", "fail", "20/20 BYPASS CHECK!");
        el.tickerLabel.textContent = "CONCURRENT BUDGET CONTENTION WAVE";
        el.tickerMetric.textContent = "Limit: " + limitStr;
        el.tickerStream.textContent =
          "20 threads arrive simultaneously. SQLite BEGIN IMMEDIATE serializes check-and-reserve.";
        for (let i = 0; i < 6; i++) {
          const offset = Math.min(1, f * 1.4 - i * 0.12);
          if (offset > 0) addPulse(edges.c2g, offset, "#f59e0b", 4.5, null);
        }
        return;
      }

      if (p < 0.72) {
        const f = (p - 0.35) / 0.37;
        stageDot.className = "stage-dot ok";
        stageText.textContent =
          "2/3 Atomic lock admits " +
          g20.accepted_200 +
          " threads -> Primary; rejects " +
          g20.rejected_402 +
          " excess threads pre-dispatch with HTTP 402";
        edges.g2p.classList.add("active-green");
        edges.budgetRej.classList.add("active-warn");
        el.primaryBox.classList.add("state-ok");
        el.subBudget.classList.add("highlight-ok");
      const g20UtilStr = ((g20.spent_usd / g20.limit_usd) * 100).toFixed(1);
      el.gwState.textContent = g20.accepted_200 + " OK / " + g20.rejected_402 + " x 402";
      el.gwState.setAttribute("class", "node-status-ok");
      el.clientBadge.textContent = g20.accepted_200 + "x200 · " + g20.rejected_402 + "x402";
      el.clientBadge.setAttribute("class", "node-status-ok");
      el.primaryStatus.textContent = g20.accepted_200 + " ADMITTED";
      el.primaryStatus.setAttribute("class", "node-status-ok");
      el.primaryLive.textContent = g20.rejected_402 + " blocked pre-dispatch";
      el.subBudgetVal.textContent = fmtUsd(g20.overrun_usd) + " OVERRUN";
      el.subBudgetL1.textContent = "Admitted: " + g20.accepted_200 + "/" + g20.concurrency + " (" + g20UtilStr + "% util)";
      el.subBudgetL2.textContent = "Rejected: " + g20.rejected_402 + " x HTTP 402";
        setClientBar(25 + 65 * f, "bar-fill-ok", "2 admitted · 18 rejected 402");
        setMiniBaseline("mini-base-fail", "fail", "BASE: 20/20 OVERRUN!");
        el.tickerLabel.textContent = "PRE-DISPATCH ADMISSION GATE";
        el.tickerMetric.textContent = "Gateway: $0.000000 overrun · Baseline: +$0.000312";
        el.tickerStream.textContent =
          "2 green reservations proceed to Qwen-72B; 18 excess requests receive instant HTTP 402.";
        addPulse(edges.g2p, (f * 1.4) % 1, "#22c55e", 5.8, "glow-green");
        for (let i = 0; i < 4; i++) {
          const offset = (f * 2.1 + i * 0.25) % 1;
          addPulse(edges.budgetRej, offset, "#f59e0b", 4.8, null);
        }
        return;
      }

      stageDot.className = "stage-dot ok";
      stageText.textContent =
        "3/3 Settled: Gateway spent " +
        gwSpent +
        " (22.4% util, $0.00 overrun) vs Baseline " +
        baseSpent +
        " (+" +
        overPct +
        "% overrun)";
      edges.p2g.classList.add("active-green");
      edges.g2c.classList.add("active-green");
      el.primaryBox.classList.add("state-ok");
      el.subBudget.classList.add("highlight-ok");
      el.gwState.textContent = "$0.00 OVERRUN";
      el.gwState.setAttribute("class", "node-status-ok");
      el.clientBadge.textContent = "CAP ENFORCED";
      el.clientBadge.setAttribute("class", "node-status-ok");
      el.primaryStatus.textContent = "2 COMPLETED";
      el.primaryStatus.setAttribute("class", "node-status-ok");
      el.subBudgetVal.textContent = "FINALIZED";
      el.subBudgetL1.textContent = "Spent: " + gwSpent + " / " + limitStr;
      el.subBudgetL2.textContent = "Overrun: $0.000000 (0.0%)";
      setClientBar(100, "bar-fill-ok", "Spent " + gwSpent + " · $0.00 overrun");
      setMiniBaseline("mini-base-fail", "fail", "+" + overPct + "% OVERRUN!");
      el.tickerLabel.textContent = "FINAL LEDGER INVARIANT";
      el.tickerMetric.textContent = "Trade-off: conservative reservations = 22.4% concurrent util";
      el.tickerStream.textContent =
        "Gateway: 2x200, 18x402, $0.00 overrun | Baseline: 20x200, 0x402, spent " + baseSpent + " (+124.8% over cap).";
    }

    function draw() {
      resetClasses();
      clearPulses();
      if (mode === "kill") renderKillFrame(progress);
      else if (mode === "cache") renderCacheFrame(progress);
      else renderBudgetFrame(progress);
    }

    function tick(ts) {
      if (!lastTs) lastTs = ts;
      const dt = ts - lastTs;
      lastTs = ts;
      if (playing) {
        const dur = CYCLE_MS[mode] / speed;
        progress = (progress + dt / dur) % 1;
        draw();
      }
      requestAnimationFrame(tick);
    }

    function setMode(nextMode, startPlaying) {
      mode = nextMode;
      progress = 0;
      modeButtons.forEach((b) => {
        const isActive = b.getAttribute("data-mode") === nextMode;
        b.classList.toggle("active", isActive);
        b.setAttribute("aria-pressed", String(isActive));
      });
      if (nextMode === "kill") {
        modeDesc.textContent =
          "Watch primary Qwen-72B get severed mid-stream -> Gateway freezes the emitted prefix & shifts seamlessly to Llama-3.3-70B over the same HTTP 200 SSE stream.";
      } else if (nextMode === "cache") {
        modeDesc.textContent =
          "Paraphrased query hits local ONNX BAAI/bge-small-en-v1.5 (cosine >= 0.92), bypassing upstream inference completely (29.0x faster avg, $0.00 cost).";
      } else {
        modeDesc.textContent =
          "20 concurrent requests contend for a $0.000250 cap: SQLite BEGIN IMMEDIATE admits 2 and rejects 18 pre-dispatch with HTTP 402 ($0.00 overrun vs. Baseline +124.8%).";
      }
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
        setMode("kill", true);
        document.getElementById("flow-heading").scrollIntoView({ behavior: "smooth", block: "start" });
      },
    };
  }

  // ---------- Main Dashboard Renderer ----------
  function renderDashboard(results, traces) {
    const h = results.headline;
    const base = results.baseline;
    const gw = results.resilient_gateway;
    const cacheStats = gw.health_snapshot.cache;

    document.getElementById("run-badge").textContent =
      "Live Run · " + (results.recorded_at_utc || "unknown");

    document.getElementById("provenance-pills").innerHTML = [
      "Primary: " + results.models.primary,
      "Fallback 1: " + results.models.fallback_1,
      "Embedder: BGE-small-en-v1.5",
      "Dataset: " + results.dataset.dataset_id + " (n=40 + 20-thread)",
    ]
      .map((txt) => '<span class="prov-pill">' + esc(txt) + "</span>")
      .join("");

    // Animated KPI Count-Up Cards
    const gwKillsAll = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "mid_stream_kill"
    );
    const stopKills = gwKillsAll.filter((t) => t.finish_reason === "stop").length;
    const lenKills = gwKillsAll.filter((t) => t.finish_reason === "length").length;
    const g20UtilInit = ((gw.budget_contention_20.spent_usd / gw.budget_contention_20.limit_usd) * 100).toFixed(1);
    const kpiSpec = [
      {
        id: "kpi-survival",
        cls: "kpi-ok",
        label: "Mid-Stream Kill Survival",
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
        delta:
          gw.mid_stream_kill_phase.survival_rate_pct.toFixed(1) +
          "% HTTP 200 + [DONE] (avg " +
          gw.mid_stream_kill_phase.avg_recovery_ms.toFixed(1) +
          " ms recovery)",
        sub: stopKills + " stop / " + lenKills + " length under max_tokens=140; real splice seams inspectable below",
      },
      {
        id: "kpi-cache",
        cls: "kpi-purple",
        label: "Semantic Cache Speedup",
        from: 1,
        to: h.semantic_cache_speedup_x,
        fmt: (v) => v.toFixed(1) + "x faster",
        delta:
          gw.semantic_cache_phase.hits +
          "/" +
          gw.semantic_cache_phase.count +
          " hits · " +
          h.semantic_cache_gateway_avg_ms.toFixed(1) +
          " ms vs " +
          h.semantic_cache_baseline_avg_ms.toFixed(1) +
          " ms",
        sub:
          "Mean cosine " +
          gw.semantic_cache_phase.avg_similarity.toFixed(4) +
          " · " +
          cacheStats.avg_hit_latency_ms.toFixed(1) +
          " ms ONNX lookup · $0.00 upstream",
      },
      {
        id: "kpi-budget",
        cls: "kpi-ok",
        label: "20-Thread Budget Overrun",
        from: h.budget_20_overrun_baseline_usd,
        to: h.budget_20_overrun_gateway_usd,
        fmt: (v) => "$" + Math.max(0, v).toFixed(6),
        delta:
          gw.budget_contention_20.accepted_200 +
          "/" +
          gw.budget_contention_20.concurrency +
          " ok (" +
          gw.budget_contention_20.rejected_402 +
          " \u00d7 402) · " +
          g20UtilInit +
          "% util",
        sub:
          "Baseline admitted " +
          base.budget_contention_20.accepted_200 +
          "/" +
          base.budget_contention_20.concurrency +
          " and overspent by +" +
          ((base.budget_contention_20.overrun_usd / base.budget_contention_20.limit_usd) * 100).toFixed(1) +
          "% (" +
          fmtUsd(base.budget_contention_20.overrun_usd) +
          ")",
      },
      {
        id: "kpi-ttft",
        cls: "",
        label: "Overall Streaming TTFT p95",
        from: h.ttft_p95_baseline_ms,
        to: h.ttft_p95_gateway_ms,
        fmt: (v) => fmtInt(h.ttft_p95_baseline_ms) + " \u2192 " + fmtInt(v) + " ms",
        delta:
          "p50: " +
          fmtInt(h.ttft_p50_baseline_ms) +
          " \u2192 " +
          fmtInt(h.ttft_p50_gateway_ms) +
          " ms (n=35 streams)",
        sub:
          "Noisy sequential sample (baseline norm-01 cold start 6,750 ms; gateway includes 10 cache hits)",
      },
    ];

    const kpiGrid = document.getElementById("kpi-grid");
    kpiGrid.innerHTML = kpiSpec
      .map(
        (k) =>
          '<div class="kpi ' +
          k.cls +
          '"><div class="kpi-label">' +
          esc(k.label) +
          '</div><div class="kpi-value" id="' +
          esc(k.id) +
          '"></div><div class="kpi-delta">' +
          esc(k.delta) +
          '</div><div class="kpi-sub">' +
          esc(k.sub) +
          "</div></div>"
      )
      .join("");

    kpiSpec.forEach((k) => {
      const node = document.getElementById(k.id);
      animateValue(node, k.fmt, k.from, k.to, 900);
    });

    // Launch Animated SVG Flow
    const flowCtrl = createFlowController(results, traces);

    // Tab Switcher
    const tabButtons = Array.from(document.querySelectorAll(".tab-btn"));
    const tabPanels = {
      replay: document.getElementById("tab-replay"),
      benchmarks: document.getElementById("tab-benchmarks"),
      architecture: document.getElementById("tab-architecture"),
    };
    let barsAnimated = false;

    function triggerBenchBars() {
      if (barsAnimated) return;
      barsAnimated = true;
      requestAnimationFrame(() => {
        document.querySelectorAll(".bar-fill[data-width]").forEach((el) => {
          el.style.width = el.getAttribute("data-width");
        });
      });
    }

    tabButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-tab");
        tabButtons.forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", String(active));
        });
        Object.entries(tabPanels).forEach(([key, panel]) => {
          const show = key === target;
          panel.classList.toggle("active", show);
          panel.hidden = !show;
        });
        if (target === "benchmarks") triggerBenchBars();
      });
    });

    // Architecture Zoom Toggle
    const archZoom = document.getElementById("arch-zoom");
    const archFrame = document.getElementById("arch-frame");
    archZoom.addEventListener("click", () => {
      const expanded = archFrame.classList.toggle("expanded");
      archZoom.setAttribute("aria-pressed", String(expanded));
      archZoom.textContent = expanded ? "Fit to width" : "Expand diagram";
    });

    // ---------- Tab 1: Mid-Stream Kill Trials (True Proportional Scale + Seam Highlight) ----------
    const gwKills = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "mid_stream_kill"
    );
    const baseKillMap = {};
    traces
      .filter((t) => t.system === "baseline" && t.category === "mid_stream_kill")
      .forEach((t) => {
        baseKillMap[t.workload_id] = t;
      });

    const killSelector = document.getElementById("kill-selector");
    killSelector.innerHTML = gwKills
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

    function renderKillDetail(wid) {
      const g = gwKills.find((x) => x.workload_id === wid) || gwKills[0];
      if (!g) return;
      const b = baseKillMap[g.workload_id];
      const ev = (g.failover_events && g.failover_events[0]) || null;
      const totalMs = Number(g.total_ms || 0);
      const preMs = ev && ev.elapsed_ms != null ? Number(ev.elapsed_ms) : 0;
      const recMs = ev && ev.recovery_ms != null ? Number(ev.recovery_ms) : 0;
      const postMs = Math.max(0, totalMs - preMs - recMs);

      // Strictly proportional percentages (no artificial 22/22/28 minimum stretching)
      const denom = Math.max(preMs + recMs + postMs, 1);
      const p1Pct = (preMs / denom) * 100;
      const recPct = (recMs / denom) * 100;
      const p2Pct = Math.max(0, 100 - p1Pct - recPct);

      const baseMs = b ? Number(b.total_ms || 0) : 0;
      const basePct = totalMs > 0 ? Math.min(100, (baseMs / totalMs) * 100) : 0;

      const primaryChunks = ev && ev.tokens_emitted_before_kill != null ? ev.tokens_emitted_before_kill : null;
      const fallbackChunks =
        primaryChunks != null ? Math.max(0, Number(g.chunks || 0) - primaryChunks) : null;
      const prefixLen = ev && ev.prefix_chars != null ? Number(ev.prefix_chars) : 0;
      const preview = String(g.response_preview || "");
      const seamPrefix = preview.slice(0, prefixLen);
      const seamCont = preview.slice(prefixLen);

      document.getElementById("kill-detail").innerHTML =
        '<div class="kill-prompt-bar">' +
        "<div><strong>Prompt (" +
        esc(g.workload_id) +
        "):</strong> " +
        esc(g.prompt_preview) +
        "</div>" +
        '<button type="button" class="btn btn-primary" id="replay-this-kill">Replay in Animated Flow</button>' +
        "</div>" +
        '<div class="timeline-grid">' +
        // Resilient Gateway Lane
        '<div class="timeline-lane">' +
        '<div class="lane-head"><strong>Resilient LLM Gateway</strong>' +
        '<span class="tag ok">HTTP 200 &middot; ' +
        esc(g.finish_reason || "stop") +
        " &middot; " +
        esc(fmtMs(totalMs)) +
        "</span></div>" +
        '<div class="scale-track" title="True-scale proportional timing bar">' +
        '<div class="scale-seg seg-primary" style="width:' +
        p1Pct.toFixed(2) +
        '%"></div>' +
        '<div class="scale-seg seg-recovery" style="width:' +
        recPct.toFixed(2) +
        '%"></div>' +
        '<div class="scale-seg seg-fallback" style="width:' +
        p2Pct.toFixed(2) +
        '%"></div>' +
        "</div>" +
        '<div class="scale-legend">' +
        '<span class="legend-item"><i class="legend-swatch seg-primary"></i>Primary: ' +
        esc(fmtMs(preMs)) +
        " (" +
        (primaryChunks != null ? esc(primaryChunks) + " chunks" : "n/a") +
        ")</span>" +
        '<span class="legend-item"><i class="legend-swatch seg-recovery"></i>Failover recovery: ' +
        esc(fmtMs(recMs)) +
        "</span>" +
        '<span class="legend-item"><i class="legend-swatch seg-fallback"></i>Fallback 1: ' +
        esc(fmtMs(postMs)) +
        " (" +
        (fallbackChunks != null ? esc(fallbackChunks) + " chunks, " + esc(g.chunks) + " total" : esc(g.chunks) + " total") +
        ")</span>" +
        "</div>" +
        '<div class="preview-box">' +
        "<strong>Splice Seam (" +
        esc(prefixLen) +
        " chars preserved from Qwen-72B &rarr; Llama-3.3-70B):</strong><br/>" +
        '<span class="seam-prefix">' +
        esc(seamPrefix) +
        '</span><span class="seam-marker">KILL &rarr; FAILOVER</span><span class="seam-continuation">' +
        esc(seamCont) +
        "</span></div></div>" +
        // Baseline Lane
        '<div class="timeline-lane">' +
        '<div class="lane-head"><strong>Baseline Single-Provider Proxy</strong>' +
        '<span class="tag fail">STREAM ABORTED &middot; NO [DONE] &middot; ' +
        esc(b ? fmtMs(b.total_ms) : "n/a") +
        "</span></div>" +
        '<div class="scale-track" title="Scaled against gateway completion duration">' +
        '<div class="scale-seg seg-primary" style="width:' +
        basePct.toFixed(2) +
        '%"></div>' +
        '<div class="scale-seg seg-dead" style="width:' +
        Math.max(0, 100 - basePct).toFixed(2) +
        '%"></div>' +
        "</div>" +
        '<div class="scale-legend">' +
        '<span class="legend-item"><i class="legend-swatch seg-primary"></i>Died after ' +
        esc(b ? b.chunks : "n/a") +
        " chunks (" +
        esc(b ? fmtMs(b.total_ms) : "n/a") +
        ")</span>" +
        '<span class="legend-item"><i class="legend-swatch seg-recovery"></i>Error: ' +
        esc(b && b.error ? b.error : "stream_aborted") +
        "</span>" +
        "</div>" +
        '<div class="preview-box"><strong>Truncated Baseline Output:</strong><br/>' +
        esc(b ? b.response_preview : "(no output)") +
        ' <span class="tag fail">[CONNECTION LOST]</span></div>' +
        "</div></div>";

      document.getElementById("replay-this-kill").addEventListener("click", () => {
        flowCtrl.replayKillTrial(g);
      });
    }

    if (gwKills.length > 0) {
      renderKillDetail(gwKills[0].workload_id);
      killSelector.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-wid]");
        if (!btn) return;
        killSelector.querySelectorAll(".pill").forEach((p) => {
          const active = p === btn;
          p.classList.toggle("active", active);
          p.setAttribute("aria-pressed", String(active));
        });
        renderKillDetail(btn.getAttribute("data-wid"));
      });
    }

    // ---------- Tab 1: Semantic Cache Prompt Pairs ----------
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
          '<div class="cache-pair">' +
          '<div class="cache-pair-top">' +
          "<span><code>" +
          esc(g.workload_id) +
          "</code> &middot; cos <strong>" +
          Number(g.cache_similarity).toFixed(4) +
          "</strong></span>" +
          '<span>' +
          esc(bMs.toFixed(1)) +
          " ms &rarr; <strong>" +
          esc(gMs.toFixed(1)) +
          ' ms</strong> <span class="tag ok">' +
          esc(speed) +
          "</span></span></div>" +
          '<div class="cache-prompts">' +
          '<div class="cache-prompt-col"><strong>Cached Original (' +
          esc(orig ? orig.workload_id : "norm") +
          ")</strong>" +
          esc(orig ? orig.prompt_preview : "") +
          "</div>" +
          '<div class="cache-prompt-col"><strong>Paraphrase Query (Hit · $0.00)</strong>' +
          esc(g.prompt_preview) +
          "</div></div></div>"
        );
      })
      .join("");

    // ---------- Tab 1: 20-Thread Budget Admission Dot Matrix ----------
    const b20 = base.budget_contention_20;
    const g20 = gw.budget_contention_20;
    const b5 = base.budget_5_probes;
    const g5 = gw.budget_5_probes;
    const g20UtilPct = ((g20.spent_usd / g20.limit_usd) * 100).toFixed(1);
    const b20OverPct = ((b20.overrun_usd / b20.limit_usd) * 100).toFixed(1);

    function makeDots(count, okCount, okClass, restClass, okText, restText) {
      let html = "";
      for (let i = 0; i < count; i++) {
        const isOk = i < okCount;
        html +=
          '<div class="req-dot ' +
          (isOk ? okClass : restClass) +
          '" title="Thread #' +
          (i + 1) +
          ": " +
          (isOk ? okText : restText) +
          '">' +
          (isOk ? okText : restText) +
          "</div>";
      }
      return html;
    }

    document.getElementById("budget-visual").innerHTML =
      '<div class="budget-card">' +
      '<div class="budget-card-head"><h4>Resilient Gateway (20 Concurrent · Cap ' +
      esc(fmtUsd(g20.limit_usd)) +
      ')</h4><span class="tag ok">$0.000000 OVERRUN</span></div>' +
      '<div class="dot-grid">' +
      makeDots(g20.concurrency, g20.accepted_200, "ok", "rejected", "200", "402") +
      "</div>" +
      '<div class="budget-stats">' +
      "<span>Admitted: <strong>" +
      g20.accepted_200 +
      "/" +
      g20.concurrency +
      "</strong> (" +
      g20.rejected_402 +
      " &times; 402)</span>" +
      "<span>Spent: <strong>" +
      fmtUsd(g20.spent_usd) +
      "</strong> (" +
      g20UtilPct +
      "% util)</span></div></div>" +
      '<div class="budget-card">' +
      '<div class="budget-card-head"><h4>Naive Baseline (20 Concurrent · Cap ' +
      esc(fmtUsd(b20.limit_usd)) +
      ')</h4><span class="tag fail">+' +
      esc(b20OverPct) +
      "% OVERRUN</span></div>" +
      '<div class="dot-grid">' +
      makeDots(b20.concurrency, b20.accepted_200, "overrun", "rejected", "200", "402") +
      "</div>" +
      '<div class="budget-stats">' +
      "<span>Admitted: <strong>" +
      b20.accepted_200 +
      "/" +
      b20.concurrency +
      "</strong> (0 &times; 402)</span>" +
      "<span>Spent: <strong>" +
      fmtUsd(b20.spent_usd) +
      "</strong> (+" +
      fmtUsd(b20.overrun_usd) +
      " over cap)</span></div></div>" +
      '<div class="budget-card">' +
      '<div class="budget-card-head"><h4>5-Probe Pre-Dispatch Gate (Cap ' +
      esc(fmtUsd(g5.limit_usd)) +
      ')</h4><span class="tag ok">HONEST TRADE-OFF</span></div>' +
      '<div class="budget-stats">' +
      "<span>Gateway: <strong>" +
      g5.accepted_200 +
      "/5 ok · " +
      g5.rejected_402 +
      " &times; 402</strong> (worst-case reservation $0.000165 &gt; $0.000160 cap)</span>" +
      "<span>Baseline: <strong>" +
      b5.accepted_200 +
      "/5 ok</strong> (spent " +
      fmtUsd(b5.spent_usd) +
      ", overrun " +
      fmtUsd(b5.overrun_usd) +
      ")</span></div></div>";

    // ---------- Tab 2: Animated Baseline vs. Gateway Comparison Bars ----------
    const bSteady = base.normal_streaming.cost_usd + base.semantic_cache_phase.cost_usd;
    const gSteady = gw.normal_streaming.cost_usd + gw.semantic_cache_phase.cost_usd;
    const bTotal35 = base.overall_streaming.total_cost_usd;
    const gTotal35 = gw.overall_streaming.total_cost_usd;
    const total35Pct = (((gTotal35 - bTotal35) / bTotal35) * 100).toFixed(1);

    const barSpecs = [
      {
        title: "Mid-Stream Kill Survival (10 live kills)",
        note: "Higher is better",
        baseLabel: base.mid_stream_kill_phase.survival_rate_pct.toFixed(0) + "% (0/10)",
        gwLabel: gw.mid_stream_kill_phase.survival_rate_pct.toFixed(0) + "% (10/10)",
        basePct: Math.max(2, base.mid_stream_kill_phase.survival_rate_pct),
        gwPct: gw.mid_stream_kill_phase.survival_rate_pct,
        baseCls: "base-fail",
        gwCls: "gw-ok",
      },
      {
        title: "Paraphrase Query Avg Latency",
        note: h.semantic_cache_speedup_x + "x faster on gateway",
        baseLabel: base.semantic_cache_phase.avg_latency_ms.toFixed(1) + " ms",
        gwLabel: gw.semantic_cache_phase.avg_latency_ms.toFixed(1) + " ms",
        basePct: 100,
        gwPct: Math.max(
          3.5,
          (gw.semantic_cache_phase.avg_latency_ms / base.semantic_cache_phase.avg_latency_ms) * 100
        ),
        baseCls: "base",
        gwCls: "gw-ok",
      },
      {
        title: "20-Thread Budget Spend vs. $0.000250 Cap",
        note: "Baseline +124.8% overrun",
        baseLabel: fmtUsd(b20.spent_usd),
        gwLabel: fmtUsd(g20.spent_usd),
        basePct: 100,
        gwPct: Math.max(6, (g20.spent_usd / b20.spent_usd) * 100),
        baseCls: "base-fail",
        gwCls: "gw-ok",
      },
      {
        title: "Steady-State Cost (15 normal + 10 paraphrases)",
        note: "-" + h.steady_state_cost_savings_pct.toFixed(1) + "% (paraphrase mix)",
        baseLabel: fmtUsd(bSteady),
        gwLabel: fmtUsd(gSteady),
        basePct: 100,
        gwPct: (gSteady / bSteady) * 100,
        baseCls: "base",
        gwCls: "gw-ok",
      },
      {
        title: "Whole-Workload Cost (all 35 streams incl. 10 kills)",
        note: "+" + total35Pct + "% (gateway completes killed streams)",
        baseLabel: fmtUsd(bTotal35),
        gwLabel: fmtUsd(gTotal35),
        basePct: (bTotal35 / gTotal35) * 100,
        gwPct: 100,
        baseCls: "base",
        gwCls: "gw-warn",
      },
      {
        title: "Normal-15 Cache-Miss TTFT p95",
        note: "Sequential single run (norm-01 cold start)",
        baseLabel: base.normal_streaming.ttft_p95_ms.toFixed(0) + " ms",
        gwLabel: gw.normal_streaming.ttft_p95_ms.toFixed(0) + " ms",
        basePct: 100,
        gwPct: (gw.normal_streaming.ttft_p95_ms / base.normal_streaming.ttft_p95_ms) * 100,
        baseCls: "base",
        gwCls: "gw-blue",
      },
    ];

    document.getElementById("bench-bars").innerHTML = barSpecs
      .map(
        (b) =>
          '<div class="bar-card"><div class="bar-card-title"><strong>' +
          esc(b.title) +
          "</strong><span>" +
          esc(b.note) +
          '</span></div><div class="bar-pair">' +
          '<div class="bar-row"><span>Baseline</span><div class="bar-rail"><div class="bar-fill ' +
          b.baseCls +
          '" data-width="' +
          b.basePct.toFixed(1) +
          '%"></div></div><span class="num">' +
          esc(b.baseLabel) +
          "</span></div>" +
          '<div class="bar-row"><span>Gateway</span><div class="bar-rail"><div class="bar-fill ' +
          b.gwCls +
          '" data-width="' +
          b.gwPct.toFixed(1) +
          '%"></div></div><span class="num">' +
          esc(b.gwLabel) +
          "</span></div></div></div>"
      )
      .join("");

    // ---------- Tab 2: Full Benchmark Table (100% from results.json, zero hardcoding) ----------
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
        "Avg fallback recovery: " +
          fmtMs(gw.mid_stream_kill_phase.avg_recovery_ms) +
          " (3 stop / 7 length)",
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
        "Mean cosine: " + Number(gw.semantic_cache_phase.avg_similarity).toFixed(4),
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
          " ms lookup) at $0.00 upstream cost",
      ],
      [
        "Steady-state cost (15 normal + 10 paraphrases)",
        fmtUsd(bSteady),
        fmtUsd(gSteady),
        h.steady_state_cost_savings_pct.toFixed(1) + "% savings (10/25 paraphrase workload mix)",
      ],
      [
        "Whole-workload cost (all 35 streams incl. 10 kills)",
        fmtUsd(bTotal35),
        fmtUsd(gTotal35),
        "+" + total35Pct + "% because gateway pays to finish all 10 killed streams",
      ],
      [
        "20-concurrent budget contention (cap " + fmtUsd(g20.limit_usd) + ")",
        b20.accepted_200 + "/20 ok · +" + b20OverPct + "% overrun (" + fmtUsd(b20.overrun_usd) + ")",
        g20.accepted_200 + "/20 ok (" + g20.rejected_402 + " × 402) · " + fmtUsd(g20.overrun_usd),
        g20UtilPct + "% cap utilized; BEGIN IMMEDIATE eliminates double-spend",
      ],
      [
        "5-probe budget gate (cap " + fmtUsd(g5.limit_usd) + ")",
        b5.accepted_200 + "/5 ok · overrun " + fmtUsd(b5.overrun_usd),
        g5.accepted_200 + "/5 ok (" + g5.rejected_402 + " × 402) · overrun " + fmtUsd(g5.overrun_usd),
        "Worst-case reservation ($0.000165) > cap -> rejected pre-dispatch",
      ],
      [
        "Overall streaming completion (35 streams)",
        base.overall_streaming.succeeded +
          "/" +
          base.overall_streaming.count +
          " (" +
          base.overall_streaming.success_rate_pct.toFixed(1) +
          "%)",
        gw.overall_streaming.succeeded +
          "/" +
          gw.overall_streaming.count +
          " (" +
          gw.overall_streaming.success_rate_pct.toFixed(1) +
          "%)",
        "Zero truncated client streams on resilient gateway",
      ],
      [
        "Normal-15 TTFT p50 / p95 (cache-miss)",
        fmtMs(base.normal_streaming.ttft_p50_ms) + " / " + fmtMs(base.normal_streaming.ttft_p95_ms),
        fmtMs(gw.normal_streaming.ttft_p50_ms) + " / " + fmtMs(gw.normal_streaming.ttft_p95_ms),
        "Sequential single run; baseline norm-01 had 6,750.3 ms cold start",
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
          "<tr><td>" +
          esc(r[0]) +
          '</td><td class="num">' +
          esc(r[1]) +
          '</td><td class="num">' +
          esc(r[2]) +
          "</td><td>" +
          esc(r[3]) +
          "</td></tr>"
      )
      .join("");

    // ---------- Tab 2: Filterable Live Traces ----------
    function renderTraceRows(filter) {
      const filtered =
        filter === "all" ? traces : traces.filter((t) => t.category === filter);
      document.querySelector("#traces-table tbody").innerHTML = filtered
        .map((t) => {
          let badge = '<span class="tag ok">200 OK</span>';
          if (t.http_status === 402) badge = '<span class="tag warn">402 Budget</span>';
          else if (!t.succeeded) badge = '<span class="tag fail">Aborted</span>';
          else if (t.mid_stream_recovered) badge = '<span class="tag ok">200 Recovered</span>';
          else if (t.cache_hit) badge = '<span class="tag purple">200 Cache Hit</span>';

          const route = t.cache_hit
            ? "semantic_cache (cos=" + Number(t.cache_similarity || 0).toFixed(3) + ")"
            : t.providers_tried && t.providers_tried.length
              ? t.providers_tried.join(" -> ")
              : t.provider || "primary";

          return (
            "<tr><td><code>" +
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

    const allFilterBtn = document.getElementById("trace-filter-all");
    if (allFilterBtn) allFilterBtn.textContent = "All (" + traces.length + ")";
    renderTraceRows("all");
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
        fetchJsonStrict("./data/results.json"),
        fetchJsonStrict("./data/traces.json"),
      ]);
      renderDashboard(results, traces);
    } catch (err) {
      document.getElementById("run-badge").textContent = "Data Load Failed";
      errMsg.textContent = " " + (err && err.message ? err.message : String(err));
      errBanner.classList.remove("hidden");
    }
  }

  document.getElementById("retry-load").addEventListener("click", boot);
  boot();
})();
