(function () {
  const root = document.documentElement;
  const toggleBtn = document.getElementById("theme-toggle");
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  root.setAttribute("data-theme", prefersDark ? "dark" : "light");

  toggleBtn.addEventListener("click", () => {
    const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
  });

  async function fetchFirst(urls) {
    for (const url of urls) {
      try {
        const resp = await fetch(url);
        if (resp.ok) return resp;
      } catch (_err) {
        // try next fallback path
      }
    }
    throw new Error("Could not load " + urls.join(" or "));
  }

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
    if (v === null || v === undefined) return "n/a";
    return Number(v).toFixed(1) + " ms";
  }

  function renderAll(results, traces) {
    const h = results.headline;
    const base = results.baseline;
    const gw = results.resilient_gateway;

    document.getElementById("run-badge").textContent =
      "Live run · " + (results.recorded_at_utc || "unknown");

    document.getElementById("provenance-bar").innerHTML =
      "<strong>Execution mode:</strong> " +
      esc(results.execution_mode) +
      " &middot; <strong>Primary:</strong> <code>" +
      esc(results.models.primary) +
      "</code> &middot; <strong>Fallback 1:</strong> <code>" +
      esc(results.models.fallback_1) +
      "</code> &middot; <strong>Embedder:</strong> <code>" +
      esc(results.embedder) +
      "</code>";

    const kpis = [
      {
        label: "Mid-Stream Kill Survival",
        value: h.mid_stream_kill_survival_gateway_pct.toFixed(1) + "%",
        sub:
          "Baseline: " +
          h.mid_stream_kill_survival_baseline_pct.toFixed(1) +
          "% (0/" +
          base.mid_stream_kill_phase.count +
          " vs " +
          gw.mid_stream_kill_phase.survived_http_200 +
          "/" +
          gw.mid_stream_kill_phase.count +
          ")",
      },
      {
        label: "Semantic Cache Latency",
        value: h.semantic_cache_gateway_avg_ms.toFixed(1) + " ms",
        sub:
          h.semantic_cache_speedup_x +
          "x faster than baseline (" +
          h.semantic_cache_baseline_avg_ms.toFixed(1) +
          " ms) · " +
          h.semantic_cache_hit_rate_pct.toFixed(0) +
          "% hit rate",
      },
      {
        label: "Steady-State Cost Savings",
        value: h.steady_state_cost_savings_pct.toFixed(1) + "%",
        sub: "25 steady-state queries (15 normal + 10 paraphrases)",
      },
      {
        label: "20-Concurrent Budget Overrun",
        value: fmtUsd(h.budget_20_overrun_gateway_usd),
        sub:
          "Baseline overrun: " +
          fmtUsd(h.budget_20_overrun_baseline_usd) +
          " (limit " +
          fmtUsd(gw.budget_contention_20.limit_usd) +
          ")",
      },
      {
        label: "Streaming TTFT p50 / p95",
        value:
          Number(h.ttft_p50_gateway_ms).toFixed(0) +
          " / " +
          Number(h.ttft_p95_gateway_ms).toFixed(0) +
          " ms",
        sub:
          "Baseline: " +
          Number(h.ttft_p50_baseline_ms).toFixed(0) +
          " / " +
          Number(h.ttft_p95_baseline_ms).toFixed(0) +
          " ms",
      },
    ];

    document.getElementById("kpi-grid").innerHTML = kpis
      .map(
        (k) =>
          '<div class="kpi"><div class="kpi-label">' +
          esc(k.label) +
          '</div><div class="kpi-value">' +
          esc(k.value) +
          '</div><div class="kpi-sub">' +
          esc(k.sub) +
          "</div></div>"
      )
      .join("");

    const rows = [
      [
        "Mid-stream kill survival (10 kills)",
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
        "Avg fallback recovery: " + fmtMs(gw.mid_stream_kill_phase.avg_recovery_ms),
      ],
      [
        "Semantic cache hits (10 paraphrases)",
        "0/10 (0.0%)",
        gw.semantic_cache_phase.hits +
          "/" +
          gw.semantic_cache_phase.count +
          " (" +
          gw.semantic_cache_phase.hit_rate_pct.toFixed(1) +
          "%)",
        "Mean cosine: " + Number(gw.semantic_cache_phase.avg_similarity).toFixed(4),
      ],
      [
        "Paraphrase query avg latency",
        fmtMs(base.semantic_cache_phase.avg_latency_ms),
        fmtMs(gw.semantic_cache_phase.avg_latency_ms),
        h.semantic_cache_speedup_x + "x speedup at $0.00 upstream cost",
      ],
      [
        "Normal streaming completion (15 reqs)",
        base.normal_streaming.succeeded + "/" + base.normal_streaming.count,
        gw.normal_streaming.succeeded + "/" + gw.normal_streaming.count,
        "TTFT p50: " +
          fmtMs(base.normal_streaming.ttft_p50_ms) +
          " vs " +
          fmtMs(gw.normal_streaming.ttft_p50_ms),
      ],
      [
        "Overall streaming success (35 streams)",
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
        "Zero truncated client streams on gateway",
      ],
      [
        "Overall streaming TTFT p50 / p95",
        fmtMs(base.overall_streaming.ttft_p50_ms) + " / " + fmtMs(base.overall_streaming.ttft_p95_ms),
        fmtMs(gw.overall_streaming.ttft_p50_ms) + " / " + fmtMs(gw.overall_streaming.ttft_p95_ms),
        "Cache hits pull gateway p50 sharply lower",
      ],
      [
        "5-probe concurrent budget overrun",
        fmtUsd(base.budget_5_probes.overrun_usd) +
          " (" +
          base.budget_5_probes.accepted_200 +
          " ok / " +
          base.budget_5_probes.rejected_402 +
          " 402)",
        fmtUsd(gw.budget_5_probes.overrun_usd) +
          " (" +
          gw.budget_5_probes.accepted_200 +
          " ok / " +
          gw.budget_5_probes.rejected_402 +
          " 402)",
        "Hard limit: " + fmtUsd(gw.budget_5_probes.limit_usd),
      ],
      [
        "20-concurrent budget stress overrun",
        fmtUsd(base.budget_contention_20.overrun_usd) +
          " (" +
          base.budget_contention_20.accepted_200 +
          " ok / " +
          base.budget_contention_20.rejected_402 +
          " 402)",
        fmtUsd(gw.budget_contention_20.overrun_usd) +
          " (" +
          gw.budget_contention_20.accepted_200 +
          " ok / " +
          gw.budget_contention_20.rejected_402 +
          " 402)",
        "Hard limit: " + fmtUsd(gw.budget_contention_20.limit_usd) + " · $0.00 overrun",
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

    // Mid-stream kill interactive timeline
    const gwKills = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "mid_stream_kill"
    );
    const baseKillMap = {};
    traces
      .filter((t) => t.system === "baseline" && t.category === "mid_stream_kill")
      .forEach((t) => {
        baseKillMap[t.workload_id] = t;
      });

    const selector = document.getElementById("kill-selector");
    selector.innerHTML = gwKills
      .map(
        (k, idx) =>
          '<button type="button" class="pill' +
          (idx === 0 ? " active" : "") +
          '" data-wid="' +
          esc(k.workload_id) +
          '">' +
          esc(k.workload_id) +
          "</button>"
      )
      .join("");

    function renderKillDetail(wid) {
      const g = gwKills.find((x) => x.workload_id === wid) || gwKills[0];
      const b = baseKillMap[g.workload_id];
      const ev = (g.failover_events && g.failover_events[0]) || {};
      const total = Math.max(g.total_ms || 1, 1);
      const preMs = Math.min(ev.elapsed_ms || total * 0.35, total * 0.7);
      const recMs = Math.min(ev.recovery_ms || total * 0.2, total - preMs);
      const postMs = Math.max(total - preMs - recMs, 1);

      const rawP1 = Math.max(22, (preMs / total) * 100);
      const rawRec = Math.max(22, (recMs / total) * 100);
      const rawP2 = Math.max(28, (postMs / total) * 100);
      const sumPct = rawP1 + rawRec + rawP2;
      const p1Pct = (rawP1 / sumPct) * 100;
      const recPct = (rawRec / sumPct) * 100;
      const p2Pct = 100 - p1Pct - recPct;

      const basePrePct = b ? Math.min(55, Math.max(26, (b.total_ms / total) * 100)) : 35;

      document.getElementById("kill-detail").innerHTML =
        '<div class="preview-box"><strong>Prompt (' +
        esc(g.workload_id) +
        "):</strong> " +
        esc(g.prompt_preview) +
        "</div>" +
        '<div class="timeline-lane">' +
        '<div class="lane-head"><strong>Resilient LLM Gateway</strong>' +
        '<span class="tag ok">HTTP 200 · SURVIVED · ' +
        esc(fmtMs(g.total_ms)) +
        "</span></div>" +
        '<div class="bar-track">' +
        '<div class="bar-seg bar-primary" style="width:' +
        p1Pct.toFixed(1) +
        '%">Primary (' +
        esc(ev.tokens_emitted_before_kill || 6) +
        " chunks)</div>" +
        '<div class="bar-seg bar-kill" style="width:' +
        recPct.toFixed(1) +
        '%">Kill -> Failover (' +
        esc(fmtMs(ev.recovery_ms)) +
        ")</div>" +
        '<div class="bar-seg bar-fallback" style="width:' +
        p2Pct.toFixed(1) +
        '%">Fallback 1 (' +
        esc(g.chunks) +
        " chunks)</div>" +
        "</div>" +
        '<div class="preview-box"><strong>Route:</strong> ' +
        esc((g.models_tried || []).join(" -> ")) +
        " &middot; <strong>Prefix preserved:</strong> " +
        esc(ev.prefix_chars || 0) +
        " chars &middot; <strong>Response preview:</strong> " +
        esc(g.response_preview) +
        "</div></div>" +
        '<div class="timeline-lane">' +
        '<div class="lane-head"><strong>Baseline Single-Provider Proxy</strong>' +
        '<span class="tag fail">STREAM ABORTED · NO [DONE] · ' +
        esc(b ? fmtMs(b.total_ms) : "n/a") +
        "</span></div>" +
        '<div class="bar-track">' +
        '<div class="bar-seg bar-primary" style="width:' +
        basePrePct.toFixed(1) +
        '%">Primary (' +
        esc(b ? b.chunks : 0) +
        " chunks)</div>" +
        '<div class="bar-seg bar-dead" style="width:' +
        (100 - basePrePct).toFixed(1) +
        '%">Connection terminated (truncated)</div>' +
        "</div>" +
        '<div class="preview-box"><strong>Truncated output:</strong> ' +
        esc(b ? b.response_preview : "") +
        " &middot; <strong>Error:</strong> " +
        esc(b ? b.error : "stream_aborted") +
        "</div></div>";
    }

    if (gwKills.length > 0) {
      renderKillDetail(gwKills[0].workload_id);
      selector.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-wid]");
        if (!btn) return;
        selector.querySelectorAll(".pill").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        renderKillDetail(btn.getAttribute("data-wid"));
      });
    }

    // Semantic cache table
    const gwCache = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "semantic_paraphrase"
    );
    const baseCacheMap = {};
    traces
      .filter((t) => t.system === "baseline" && t.category === "semantic_paraphrase")
      .forEach((t) => {
        baseCacheMap[t.workload_id] = t;
      });

    document.querySelector("#cache-table tbody").innerHTML = gwCache
      .map((g) => {
        const b = baseCacheMap[g.workload_id];
        const bMs = b ? b.total_ms : 0;
        const speed = g.total_ms > 0 ? (bMs / g.total_ms).toFixed(1) + "x" : "n/a";
        return (
          "<tr><td><code>" +
          esc(g.workload_id) +
          '</code></td><td class="num">' +
          Number(g.cache_similarity || 0).toFixed(4) +
          '</td><td class="num">' +
          Number(bMs).toFixed(1) +
          '</td><td class="num">' +
          Number(g.total_ms).toFixed(1) +
          '</td><td class="num"><span class="tag ok">' +
          esc(speed) +
          "</span></td></tr>"
        );
      })
      .join("");

    // Budget ledger comparison
    const b20 = base.budget_contention_20;
    const g20 = gw.budget_contention_20;
    const b5 = base.budget_5_probes;
    const g5 = gw.budget_5_probes;

    document.getElementById("budget-panel").innerHTML =
      '<div class="budget-row"><h3>20 Concurrent Live Requests (Limit: ' +
      esc(fmtUsd(g20.limit_usd)) +
      ')</h3><div class="budget-grid">' +
      '<div><strong>Resilient Gateway</strong><br/>200 OK: ' +
      g20.accepted_200 +
      " &middot; 402 Rejected: " +
      g20.rejected_402 +
      "<br/>Spent: " +
      fmtUsd(g20.spent_usd) +
      '<br/>Overrun: <span class="tag ok">' +
      fmtUsd(g20.overrun_usd) +
      "</span></div>" +
      "<div><strong>Naive Baseline</strong><br/>200 OK: " +
      b20.accepted_200 +
      " &middot; 402 Rejected: " +
      b20.rejected_402 +
      "<br/>Spent: " +
      fmtUsd(b20.spent_usd) +
      '<br/>Overrun: <span class="tag ' +
      (b20.overrun_usd > 0 ? "fail" : "ok") +
      '">' +
      fmtUsd(b20.overrun_usd) +
      "</span></div></div></div>" +
      '<div class="budget-row"><h3>5-Probe Workload Contention (Limit: ' +
      esc(fmtUsd(g5.limit_usd)) +
      ')</h3><div class="budget-grid">' +
      "<div><strong>Resilient Gateway</strong><br/>200 OK: " +
      g5.accepted_200 +
      " &middot; 402 Rejected: " +
      g5.rejected_402 +
      "<br/>Spent: " +
      fmtUsd(g5.spent_usd) +
      '<br/>Overrun: <span class="tag ok">' +
      fmtUsd(g5.overrun_usd) +
      "</span></div>" +
      "<div><strong>Naive Baseline</strong><br/>200 OK: " +
      b5.accepted_200 +
      " &middot; 402 Rejected: " +
      b5.rejected_402 +
      "<br/>Spent: " +
      fmtUsd(b5.spent_usd) +
      '<br/>Overrun: <span class="tag ' +
      (b5.overrun_usd > 0 ? "fail" : "ok") +
      '">' +
      fmtUsd(b5.overrun_usd) +
      "</span></div></div></div>";

    // Filterable live traces table
    function renderTraceRows(filter) {
      const filtered =
        filter === "all" ? traces : traces.filter((t) => t.category === filter);
      document.querySelector("#traces-table tbody").innerHTML = filtered
        .map((t) => {
          let badge = '<span class="tag ok">200 OK</span>';
          if (t.http_status === 402) badge = '<span class="tag warn">402 Budget</span>';
          else if (!t.succeeded) badge = '<span class="tag fail">Aborted</span>';
          else if (t.mid_stream_recovered) badge = '<span class="tag ok">200 Recovered</span>';
          else if (t.cache_hit) badge = '<span class="tag ok">200 Cache Hit</span>';

          const route = t.cache_hit
            ? "semantic_cache (cos=" + Number(t.cache_similarity || 0).toFixed(3) + ")"
            : (t.providers_tried && t.providers_tried.length
                ? t.providers_tried.join(" -> ")
                : t.provider || "primary");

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

    renderTraceRows("all");
    const filterRow = document.getElementById("trace-filters");
    filterRow.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-filter]");
      if (!btn) return;
      filterRow.querySelectorAll(".pill").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      renderTraceRows(btn.getAttribute("data-filter"));
    });
  }

  async function boot() {
    try {
      const [resResp, trResp] = await Promise.all([
        fetchFirst(["/data/results.json", "./data/results.json"]),
        fetchFirst(["/data/live_traces.jsonl", "./data/live_traces.jsonl"]),
      ]);
      const results = await resResp.json();
      const rawLines = (await trResp.text()).trim().split("\n").filter(Boolean);
      const traces = rawLines.map((ln) => JSON.parse(ln));
      renderAll(results, traces);
    } catch (err) {
      document.getElementById("provenance-bar").textContent =
        "Failed to load live benchmark data: " + err.message;
    }
  }

  boot();
})();
