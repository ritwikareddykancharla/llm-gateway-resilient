(function () {
  "use strict";

  const root = document.documentElement;
  const themeBtn = document.getElementById("theme-toggle");
  const reducedMotion =
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function loadInitialTheme() {
    try {
      const saved = window.sessionStorage.getItem("llm_gw_theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch (_err) {
      // ignore restricted storage
    }
    return "light";
  }

  function applyTheme(theme) {
    root.setAttribute("data-theme", theme);
    themeBtn.setAttribute("aria-pressed", String(theme === "dark"));
    themeBtn.textContent = theme === "dark" ? "Light Mode" : "Dark Mode";
    try {
      window.sessionStorage.setItem("llm_gw_theme", theme);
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

  function fmtSpeed(v) {
    return Number(v || 0).toFixed(1) + "x";
  }

  function fmtSystem(sys) {
    return sys === "resilient_gateway" ? "Resilient Gateway" : "Baseline Proxy";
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
      throw new Error(url + " returned HTML instead of JSON");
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

  function buildMechanismSpecs(results, traces) {
    const gw = results.resilient_gateway;
    const base = results.baseline;
    const h = results.headline;
    const g20 = gw.budget_contention_20;
    const b20 = base.budget_contention_20;
    const g5 = gw.budget_5_probes;
    const cacheStats = gw.health_snapshot.cache;
    const avgBasePerReq = b20.spent_usd / b20.concurrency;
    const avgGwPerReq = g20.spent_usd / g20.accepted_200;
    const g20UtilPct = ((g20.spent_usd / g20.limit_usd) * 100).toFixed(1);
    const b20OverPct = ((b20.overrun_usd / b20.limit_usd) * 100).toFixed(1);
    const speedupStr = fmtSpeed(h.semantic_cache_speedup_x);

    const missTraces = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "normal" && t.cache_lookup_ms > 0
    );
    const missLookups = missTraces.map((t) => Number(t.cache_lookup_ms));
    const missAvgMs = missLookups.length
      ? (missLookups.reduce((a, b) => a + b, 0) / missLookups.length).toFixed(1)
      : cacheStats.avg_hit_latency_ms.toFixed(1);
    const warmMisses = missLookups.slice(1);
    const warmMissAvgMs = warmMisses.length
      ? (warmMisses.reduce((a, b) => a + b, 0) / warmMisses.length).toFixed(1)
      : missAvgMs;
    const firstMissMs = missLookups.length ? missLookups[0].toFixed(1) : missAvgMs;
    const firstMissId = missTraces.length ? missTraces[0].workload_id : "norm-01";

    return {
      kill: {
        kicker: "Mechanism 01 · Mid-Stream SSE Failover",
        title: "Recovering an aborted token stream on the same HTTP 200 connection",
        source: "src/llm_gateway/streaming.py + providers.py",
        whyFails:
          "<strong>Why a naive proxy fails on the wire</strong>" +
          "Once HTTP 200 headers and the first 6\u20137 SSE chunks flush to the client, a reverse proxy cannot retry the HTTP request from scratch. When the upstream connection closes without <code>[DONE]</code>, the client receives a truncated answer and an abrupt EOF.",
        steps: [
          {
            title: "Reserve budget & dispatch to Primary (Qwen2.5-72B-Instruct)",
            body:
              "Before returning <code>StreamingResponse</code>, <code>prepare_request()</code> reserves worst-case cost via SQLite <code>BEGIN IMMEDIATE</code>. Kill trials pass <code>X-Cache-Bypass: true</code> so the semantic cache is skipped.",
          },
          {
            title: "Buffer emitted prefix while flushing tokens to the client",
            body:
              "Every primary SSE chunk is streamed immediately to the client while appended to <code>accumulated_text</code>. The chunk <code>id</code> (<code>trace.request_id</code>) stays constant across the entire client stream.",
          },
          {
            title: "Detect mid-stream abort & build continuation context",
            body:
              "In the recorded run, <code>X-Chaos-Kill-After-Tokens: 6|7</code> calls <code>resp.aclose()</code> in <code>providers.py</code> and raises <code>MidStreamAbortError</code> (the provider client also detects TCP resets, 15 s inter-token timeouts, malformed JSON, and premature EOF without <code>[DONE]</code>). The orchestrator appends <code>accumulated_text</code> as an <code>assistant</code> message plus a continuation instruction and dispatches to <code>Llama-3.3-70B-Instruct</code>.",
          },
          {
            title: "Buffer ~40 fallback chars, run overlap check, finish with [DONE]",
            body:
              "The orchestrator holds back incoming fallback text until <code>len(overlap_buffer) &ge; 40</code>, then runs <code>strip_prefix_overlap()</code> to strip a repeated prefix or a 4+ char tail match (bounded by the buffered head, capped at 96 chars if a single chunk is larger; echoes longer than the buffer are not caught). Failover stall (<code>recovery_ms</code>, avg " +
              gw.mid_stream_kill_phase.avg_recovery_ms.toFixed(1) +
              " ms) is measured from fallback dispatch to the first post-check chunk.",
          },
        ],
        notes:
          "<strong>Details:</strong> Chunk <code>model</code> switches from primary to fallback on continuation chunks, and prefix tokens are re-billed as fallback input (worst-case reservation covers one priciest-candidate call &times; 1.15, not multi-hop re-billing; <code>finalize()</code> clamps debited spend at <code>limit_usd</code>). If fallback also fails, the loop tries up to <code>max_failover_attempts = 3</code> (next: <code>DeepSeek-V3</code>). The gateway does not detect JSON-mode or tool-call schemas on abort, and completed spliced answers are cached when <code>temperature &le; 0.3</code> and bypass is unset.",
        codeFile: "src/llm_gateway/streaming.py",
        codeFn: "build_continuation_messages() & strip_prefix_overlap()",
        code: [
          "def build_continuation_messages(original_messages, already_generated_prefix):",
          "    continuation = [dict(m) for m in original_messages]",
          '    continuation.append({"role": "assistant", "content": already_generated_prefix})',
          '    continuation.append({"role": "user", "content": (',
          '        "The previous response was cut off mid-stream. Continue seamlessly from the "',
          '        "exact character where your previous assistant message stopped. Output ONLY "',
          '        "the remaining continuation text; do NOT repeat any words already written.")})',
          "    return continuation",
          "",
          "def strip_prefix_overlap(already_emitted: str, continuation_chunk: str) -> str:",
          "    stripped = already_emitted.strip()",
          "    if stripped and continuation_chunk.lstrip().startswith(stripped):",
          "        idx = continuation_chunk.find(stripped)",
          "        return continuation_chunk[idx + len(stripped):]",
          "    max_overlap = min(len(already_emitted), len(continuation_chunk), 96)",
          "    for k in range(max_overlap, 3, -1):  # min 4 chars; caller buffers >= 40 chars",
          "        if already_emitted.endswith(continuation_chunk[:k]):",
          "            return continuation_chunk[k:]",
          "    return continuation_chunk",
        ].join("\n"),
        wireTitle: "Illustrative SSE Wire Seam & Overlap Boundary (kill-02)",
        wire: [
          'data: {"id":"chatcmpl-..","model":"Qwen2.5-72B","choices":[{"delta":{"content":" a sudden p"}}]}',
          "--- injected abort after 6 chunks (no finish_reason, no [DONE]) ---",
          'fallback head (40-char buffer): "p99 latency spike in a Kubernetes micros"',
          'overlap = "p" (1 char) < min 4 chars -> kept -> "sudden pp99 latency spike"',
          'data: {"id":"chatcmpl-..","model":"Llama-3.3-70B","choices":[{"delta":{"content":"p99 latency..."}}]}',
          "data: [DONE]",
        ].join("\n"),
      },

      cache: {
        kicker: "Mechanism 02 · Local ONNX Semantic Cache",
        title: "Serving paraphrased low-temperature prompts at zero upstream spend",
        source: "src/llm_gateway/streaming.py + semantic_cache.py",
        whyFails:
          "<strong>Why exact-string caching misses paraphrases</strong>" +
          "Hashing the raw prompt string misses whenever a user rephrases a question (\"TCP three-way handshake\" vs. \"TCP 3-way handshake sets up a connection\"). Every miss pays full upstream inference latency (" +
          h.semantic_cache_baseline_avg_ms.toFixed(1) +
          " ms avg) and token cost.",
        steps: [
          {
            title: "Gate on temperature & partition by sha256(system_messages)",
            body:
              "Requests skip caching when <code>temperature &gt; 0.3</code> or <code>X-Cache-Bypass: true</code>. Otherwise, <code>build_cache_key()</code> hashes all <code>system</code> messages into a 16-hex-char namespace so identical user questions under different system instructions never collide, and joins non-system turns into <code>query</code>.",
          },
          {
            title: "Embed locally via ONNX & score cosine similarity",
            body:
              "<code>FastEmbedder</code> runs <code>BAAI/bge-small-en-v1.5</code> locally on CPU (384-dim L2-normalized float32 vector), then multiplies against the in-memory matrix (<code>self._matrix @ qvec</code>) filtered by namespace and 3600 s TTL (LRU cap 2048). Average hit lookup is " +
              cacheStats.avg_hit_latency_ms.toFixed(2) +
              " ms (CPU tokenization, ONNX forward pass, and matrix dot product timed together).",
          },
          {
            title: "Replay cached answer as standard OpenAI SSE chunks",
            body:
              "When similarity &ge; <code>" +
              cacheStats.similarity_threshold +
              "</code>, the gateway skips budget reservation and upstream dispatch, emitting 8-word SSE frames ending in <code>[DONE]</code>. End-to-end latency averages " +
              h.semantic_cache_gateway_avg_ms.toFixed(1) +
              " ms (p50 " +
              gw.semantic_cache_phase.hit_p50_ms.toFixed(1) +
              " ms / p95 " +
              gw.semantic_cache_phase.hit_p95_ms.toFixed(1) +
              " ms) vs. " +
              h.semantic_cache_baseline_avg_ms.toFixed(1) +
              " ms on Baseline Proxy (" +
              speedupStr +
              " faster).",
          },
        ],
        notes:
          "<strong>Costs &amp; caveats:</strong> Every cache miss also pays local ONNX lookup latency before calling the upstream (avg " +
          missAvgMs +
          " ms across " +
          missLookups.length +
          " recorded misses, or " +
          warmMissAvgMs +
          " ms excluding <code>" +
          esc(firstMissId) +
          "</code>'s " +
          firstMissMs +
          " ms first lookup). The recorded 10/10 hit rate measures paraphrase recall (mean cosine " +
          gw.semantic_cache_phase.avg_similarity.toFixed(4) +
          "), not precision against adversarial hard negatives (e.g., \"enable replication\" vs. \"disable replication\"). Steady-state cost reduction (" +
          h.steady_state_cost_savings_pct.toFixed(1) +
          "%) tracks the workload's 40% (10/25) paraphrase share.",
        codeFile: "src/llm_gateway/streaming.py + semantic_cache.py",
        codeFn: "_can_use_cache(), build_cache_key() & lookup()",
        code: [
          "def _can_use_cache(self, temperature: float, bypass_cache: bool) -> bool:",
          "    return self.config.cache_enabled and not bypass_cache and temperature <= 0.3",
          "",
          "namespace = hashlib.sha256(json.dumps(sys_parts, sort_keys=True).encode()).hexdigest()[:16]",
          "qvec = self.embedder.embed(query)  # 384-dim L2-normalized ONNX vector",
          "",
          "with self._lock:",
          "    sims = self._matrix @ qvec     # cosine similarity (unit vectors)",
          "    for idx, entry in enumerate(self._entries):",
          "        if entry.namespace != namespace or now - entry.created_at > self.ttl_seconds:",
          "            continue",
          "        if float(sims[idx]) > best_sim:",
          "            best_sim, best_idx = float(sims[idx]), idx",
          "    if best_idx >= 0 and best_sim >= self.similarity_threshold:  # >= 0.92",
          "        return CacheLookupResult(True, best_sim, lookup_ms, matched)",
        ].join("\n"),
        wireTitle: "Paraphrase Latency Breakdown (10 Hits)",
        wire: [
          "Cache gate : temperature <= 0.3 AND X-Cache-Bypass != true",
          "Local ONNX : " + cacheStats.avg_hit_latency_ms.toFixed(2) + " ms avg (tokenize + bge-small-en-v1.5 + numpy scan)",
          "SSE replay : " + (h.semantic_cache_gateway_avg_ms - cacheStats.avg_hit_latency_ms).toFixed(2) + " ms avg (derived: E2E minus lookup)",
          "Total E2E  : " + h.semantic_cache_gateway_avg_ms.toFixed(1) + " ms avg vs " + h.semantic_cache_baseline_avg_ms.toFixed(1) + " ms upstream (" + speedupStr + " faster)",
        ].join("\n"),
      },

      budget: {
        kicker: "Mechanism 03 · Two-Phase Atomic Budget Ledger",
        title: "Stopping concurrent budget races with SQLite BEGIN IMMEDIATE",
        source: "src/llm_gateway/budget.py + streaming.py",
        whyFails:
          "<strong>Why check-then-act overruns under concurrency</strong>" +
          "In Baseline Proxy, all " +
          b20.concurrency +
          " concurrent threads read <code>spent = $0.000000 &lt; " +
          fmtUsd(b20.limit_usd) +
          "</code> before any 2\u20133 s LLM call returns. All " +
          b20.accepted_200 +
          " dispatch simultaneously and spend " +
          fmtUsd(b20.spent_usd) +
          " (+" +
          b20OverPct +
          "% over cap).",
        steps: [
          {
            title: "Phase 1 — Acquire SQLite write lock up front (BEGIN IMMEDIATE)",
            body:
              "WAL mode enables concurrent readers, while <code>BEGIN IMMEDIATE</code> acquires SQLite's write lock <em>before</em> reading <code>spent_usd + reserved_usd</code>. Each hold reserves worst-case cost across all routing candidates: <code>max(p.cost_usd(prompt, max_tokens)) &times; 1.15</code> (driven by <code>DeepSeek-V3</code> at $0.27/1M input, $1.10/1M output).",
          },
          {
            title: "Commit hold before upstream call; reject excess with HTTP 402",
            body:
              "On the 20-thread test (34 est. prompt tokens, <code>max_tokens=90</code>, cap <code>" +
              fmtUsd(g20.limit_usd) +
              "</code>), each hold is <code>(34 &times; $0.27 + 90 &times; $1.10) / 1M &times; 1.15 = $0.00012441</code>. Two requests reserve <code>$0.000249 &le; $0.000250</code> and release the SQLite write lock before the upstream HTTP call starts; requests 3\u201320 see <code>$0.000373 &gt; $0.000250</code> and receive <code>HTTP 402</code> pre-dispatch.",
          },
          {
            title: "Phase 2 — Settle actual tokens before [DONE] (or in finally)",
            body:
              "When the " +
              g20.accepted_200 +
              " admitted calls complete on <code>Qwen2.5-72B-Instruct</code>, <code>finalize()</code> subtracts the <code>$0.000124</code> hold and adds actual spend (~<code>" +
              fmtUsd(avgGwPerReq) +
              "</code> each = <code>" +
              fmtUsd(g20.spent_usd) +
              "</code> total, " +
              g20UtilPct +
              "% of cap, <code>" +
              fmtUsd(g20.overrun_usd) +
              "</code> overrun). Pre-token errors call <code>release()</code>; abrupt disconnects settle partial tokens in <code>finally</code>.",
          },
        ],
        notes:
          "<strong>Safety vs. utilization arithmetic:</strong> Actual cost averaged <code>" +
          fmtUsd(avgBasePerReq) +
          "</code>/request, so ~8 requests fit inside <code>" +
          fmtUsd(g20.limit_usd) +
          "</code> on actual cost; with a <code>$0.000124</code> headroom requirement per new call, this gateway admits <strong>5 serially</strong> and <strong>" +
          g20.accepted_200 +
          " concurrently</strong>. On the 5-probe test (44 prompt tokens, <code>max_tokens=120</code>, cap <code>" +
          fmtUsd(g5.limit_usd) +
          "</code>), one hold is <code>(44 &times; $0.27 + 120 &times; $1.10) / 1M &times; 1.15 = $0.000165</code> (&gt; cap), admitting <code>0/5</code> even serially.",
        codeFile: "src/llm_gateway/budget.py",
        codeFn: "AtomicBudgetStore.reserve() & finalize()",
        code: [
          "cur.execute('BEGIN IMMEDIATE')  # acquires SQLite write lock BEFORE reading balance",
          "row = self._ensure_user_row(cur, user_id, now)",
          "if float(row['spent_usd']) + float(row['reserved_usd']) + est_usd > limit_usd + 1e-12:",
          "    cur.execute('UPDATE user_budgets SET rejected_count = rejected_count + 1 WHERE user_id = ?', (user_id,))",
          "    cur.execute('COMMIT')",
          "    raise BudgetExhaustedError(user_id, ...)  # mapped to HTTP 402 before streaming",
          "",
          "cur.execute('''UPDATE user_budgets",
          "    SET reserved_usd = reserved_usd + ?, request_count = request_count + 1",
          "    WHERE user_id = ?''', (est_usd, user_id))",
          "cur.execute('COMMIT')           # write lock released before upstream HTTP call starts",
          "",
          "# ... upstream LLM stream runs with no DB lock held ...",
          "# before [DONE] (or in finally on disconnect): finalize() settles actual spent_usd",
        ].join("\n"),
        wireTitle: "TOCTOU Interleaving vs. Serialized Reservation",
        wire: [
          "Baseline Proxy    : T1..T" +
            b20.concurrency +
            " read spent=$0.000000 < " +
            fmtUsd(b20.limit_usd) +
            " -> " +
            b20.accepted_200 +
            "/" +
            b20.concurrency +
            " call upstream -> " +
            fmtUsd(b20.spent_usd) +
            " (+" +
            b20OverPct +
            "%)",
          "Resilient Gateway : T1 reserves $0.000124 (held $0.000124) -> COMMIT -> dispatch",
          "                    T2 reserves $0.000124 (held $0.000249) -> COMMIT -> dispatch",
          "                    T3..T" +
            g20.concurrency +
            " see $0.000249 + $0.000124 ($0.000373) > " +
            fmtUsd(g20.limit_usd) +
            " -> HTTP 402 pre-dispatch",
          "                    T1, T2 finalize actual " +
            fmtUsd(g20.spent_usd) +
            " total -> " +
            fmtUsd(g20.overrun_usd) +
            " overrun",
        ].join("\n"),
      },

      breaker: {
        kicker: "Mechanism 04 · Sliding-Window Circuit Breaker",
        title: "Preventing cascading stalls with dispatch-only HALF_OPEN probing",
        source: "src/llm_gateway/circuit_breaker.py",
        whyFails:
          "<strong>Why naive retry loops and leaky probes break</strong>" +
          "Sending every request to a degraded upstream adds timeout latency to every user. Meanwhile, naive circuit breakers that claim a <code>HALF_OPEN</code> probe during candidate ranking (or forget to release it on cancellation) either burn the probe unused or wedge the breaker in <code>HALF_OPEN</code>.",
        steps: [
          {
            title: "CLOSED — Track 30 s sliding window & EWMA TTFT",
            body:
              "Each provider maintains a 30-second deque of outcomes. A provider trips to <code>OPEN</code> when either <code>consecutive_failures &ge; 3</code> or rolling error rate is <code>&ge; 50%</code> across <code>&ge; 4</code> window samples. EWMA TTFT (<code>0.3 &times; ttft + 0.7 &times; ewma</code>) is exposed in <code>/v1/health</code> for observability (routing order is priority + breaker health).",
          },
          {
            title: "OPEN — Skip unhealthy provider with exponential cooldown",
            body:
              "While <code>OPEN</code>, <code>ordered_candidates()</code> calls side-effect-free <code>can_route()</code> and routes directly to <code>fallback_1</code>. Cooldown doubles on failed probes: <code>10 s &rarr; 20 s &rarr; 40 s &rarr; 60 s</code> max. If every breaker is open, the router fails open to the candidate closest to cooldown expiry.",
          },
          {
            title: "HALF_OPEN — Claim single probe only at dispatch, release on cancel",
            body:
              "Once cooldown elapses, <code>can_route()</code> reports ready without mutating state. Right before dispatch, <code>allow_request()</code> atomically sets <code>_half_open_in_flight = True</code> so one request probes the provider while concurrent traffic continues to fallback. If that request cancels before recording an outcome, <code>finally</code> calls <code>release_probe()</code>.",
          },
          {
            title: "Recovery — Clear stale pre-open errors on probe success",
            body:
              "When the single probe succeeds, <code>record_success()</code> clears pre-open failure samples from the 30 s deque and resets cooldown to <code>10 s</code> so a recovered provider does not immediately re-trip on historical errors.",
          },
        ],
        notes:
          "<strong>Evaluation scope note:</strong> In the recorded HF Router run, <code>bench/run_live_bench.py</code> resets breakers (<code>DELETE /admin/faults</code>) before each of the 10 kill trials so every trial exercises primary &rarr; abort &rarr; fallback recovery instead of short-circuiting trials 4\u201310. Full <code>CLOSED &rarr; OPEN &rarr; HALF_OPEN</code> transitions, probe cancellation release, and end-to-end probe recovery are verified deterministically in <code>tests/unit/test_circuit_breaker.py</code> and <code>tests/integration/test_tcp_chaos.py</code>.",
        codeFile: "src/llm_gateway/circuit_breaker.py",
        codeFn: "can_route(), allow_request() & release_probe()",
        code: [
          "def can_route(self) -> bool:  # side-effect-free (used for candidate ordering)",
          "    with self._lock:",
          "        now = self._clock()",
          "        if self._state == BreakerState.CLOSED: return True",
          "        if self._state == BreakerState.OPEN:",
          "            return now - self._opened_at >= self._current_cooldown",
          "        return not self._half_open_in_flight",
          "",
          "def allow_request(self) -> bool:  # called only right before dispatch",
          "    with self._lock:",
          "        now = self._clock()",
          "        if self._state == BreakerState.OPEN and now - self._opened_at >= self._current_cooldown:",
          "            self._state = BreakerState.HALF_OPEN",
          "            self._half_open_in_flight = True",
          "            return True",
          "        if self._state == BreakerState.HALF_OPEN and not self._half_open_in_flight:",
          "            self._half_open_in_flight = True",
          "            return True",
          "        return self._state == BreakerState.CLOSED",
          "",
          "# streaming.py finally: if acquired_slot and not outcome_recorded: breaker.release_probe()",
        ].join("\n"),
        wireTitle: "Breaker Parameters & State Transitions",
        wire: [
          "Window : 30.0 s  | Trip : >= 3 consecutive failures OR >= 50% error rate (min 4 samples)",
          "Backoff: 10 s -> 20 s -> 40 s -> 60 s max cooldown on failed HALF_OPEN probe",
          "Probe  : 1 concurrent request via allow_request(); freed by release_probe() on cancel",
          "Tests  : 4 unit tests + test_half_open_probe_reaches_primary_and_closes_breaker_end_to_end",
        ].join("\n"),
      },
    };
  }

  function createFlowController(results, traces, archTabs) {
    const SVG_NS = "http://www.w3.org/2000/svg";
    const pulseLayer = document.getElementById("pulse-layer");
    const stageDot = document.getElementById("flow-stage-dot");
    const stageText = document.getElementById("flow-stage-text");
    const trialPill = document.getElementById("flow-trial-pill");
    const prevStepBtn = document.getElementById("flow-prev-step");
    const nextStepBtn = document.getElementById("flow-next-step");
    const playPauseBtn = document.getElementById("flow-play-pause");
    const replayBtn = document.getElementById("flow-replay");
    const speedBtn = document.getElementById("flow-speed");
    const modeButtons = Array.from(document.querySelectorAll("#flow-modes .mode-btn"));

    const expEl = {
      kicker: document.getElementById("explainer-kicker"),
      title: document.getElementById("explainer-title"),
      source: document.getElementById("explainer-source"),
      whyFails: document.getElementById("explainer-why-fails"),
      steps: document.getElementById("explainer-steps"),
      notes: document.getElementById("explainer-notes"),
      codeFile: document.getElementById("explainer-code-file"),
      codeFn: document.getElementById("explainer-code-fn"),
      code: document.getElementById("explainer-code"),
      wireTitle: document.getElementById("explainer-wire-title"),
      wire: document.getElementById("explainer-wire"),
    };

    const specs = buildMechanismSpecs(results, traces);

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

    const STEP_ANCHORS = {
      kill: [0.06, 0.24, 0.45, 0.90],
      cache: [0.12, 0.42, 0.90],
      budget: [0.16, 0.50, 0.90],
      breaker: [0.10, 0.36, 0.62, 0.90],
    };
    const CYCLE_MS = { kill: 12000, cache: 9000, budget: 9600, breaker: 11200 };

    let mode = "kill";
    let playing = !reducedMotion;
    let speed = 1.0;
    let progress = 0;
    let lastTs = 0;
    let currentStepIdx = -1;

    playPauseBtn.textContent = playing ? "Pause" : "Play";
    playPauseBtn.setAttribute("aria-pressed", String(playing));

    function renderExplainer(nextMode) {
      const s = specs[nextMode];
      if (!s) return;
      expEl.kicker.textContent = s.kicker;
      expEl.title.textContent = s.title;
      expEl.source.textContent = s.source;
      expEl.whyFails.innerHTML = s.whyFails;
      expEl.steps.innerHTML = s.steps
        .map(
          (st, i) =>
            '<li class="step-item" data-step-idx="' +
            i +
            '"><span class="step-num">0' +
            (i + 1) +
            '</span><div class="step-body"><strong>' +
            esc(st.title) +
            "</strong>" +
            st.body +
            "</div></li>"
        )
        .join("");
      expEl.notes.innerHTML = s.notes;
      expEl.codeFile.textContent = s.codeFile;
      expEl.codeFn.textContent = s.codeFn;
      expEl.code.textContent = s.code;
      expEl.wireTitle.textContent = s.wireTitle;
      expEl.wire.textContent = s.wire;
      currentStepIdx = -1;
    }

    function highlightStep(idx) {
      if (idx === currentStepIdx) return;
      currentStepIdx = idx;
      expEl.steps.querySelectorAll(".step-item").forEach((li, i) => {
        li.classList.toggle("active-step", i === idx);
      });
    }

    function clearPulses() {
      while (pulseLayer.firstChild) pulseLayer.removeChild(pulseLayer.firstChild);
    }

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

    function setClientBar(fillFrac, barClass, counterLabel, note) {
      const clamped = Math.max(0, Math.min(1, fillFrac));
      el.clientFill.setAttribute("width", (clamped * 150).toFixed(1));
      el.clientFill.setAttribute("class", barClass);
      el.clientPct.textContent = counterLabel;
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
      const totalChunks = Number(k.chunks || preChunks);
      const prefixChars = ev.prefix_chars != null ? ev.prefix_chars : 0;
      const recMs = ev.recovery_ms != null ? Number(ev.recovery_ms).toFixed(1) : "n/a";
      const totalMs = Number(k.total_ms).toFixed(1);
      const fullResp = String(k.response_preview || "");
      const prefixText = fullResp.slice(0, prefixChars);
      const restText = fullResp.slice(prefixChars, prefixChars + 84);

      trialPill.textContent =
        "Trial " +
        wid +
        " · abort @" +
        preChunks +
        " chunks · failover stall " +
        recMs +
        " ms · total " +
        totalMs +
        " ms";
      el.primaryLive.textContent =
        primarySnap && primarySnap.ewma_ttft_ms != null
          ? "EWMA TTFT: " + Number(primarySnap.ewma_ttft_ms).toFixed(1) + " ms"
          : "Abort @" + preChunks + " chunks";
      el.fallbackLive.textContent = "Failover stall: " + recMs + " ms";
      el.subCacheVal.textContent = "SKIPPED";
      el.cacheSimBar.setAttribute("width", "0");
      el.subBudgetVal.textContent = "RESERVED";
      el.subBudgetL1.textContent = "Worst-case x 1.15 held";
      el.subBudgetL2.textContent = "Overrun: $0.000000";

      if (p < 0.14) {
        highlightStep(0);
        const f = p / 0.14;
        stageDot.className = "stage-dot";
        stageText.textContent =
          "Step 1/4: Reserve worst-case cost via BEGIN IMMEDIATE \u2192 dispatch to Qwen2.5-72B-Instruct";
        edges.c2g.classList.add("active-cobalt");
        edges.g2p.classList.add("active-cobalt");
        el.subBudget.classList.add("state-cobalt");
        el.gwState.textContent = "DISPATCH";
        el.gwState.setAttribute("class", "svg-badge-cobalt");
        el.clientBadge.textContent = "STREAM OPEN";
        el.clientBadge.setAttribute("class", "svg-badge-cobalt");
        el.primaryStatus.textContent = "CLOSED · ACTIVE";
        el.primaryStatus.setAttribute("class", "svg-badge-cobalt");
        el.fallbackStatus.textContent = "STANDBY";
        el.fallbackStatus.setAttribute("class", "svg-badge-muted");
        el.subOrchVal.textContent = "PRIMARY";
        el.subOrchL1.textContent = "Prefix buffer: 0 chars";
        el.subOrchL2.textContent = "Breaker: CLOSED (cache bypass)";
        setClientBar(0.05, "svg-bar-cobalt", "0 chunks", "SSE stream open");
        setMiniBase("", "", "STREAMING");
        el.tickerLabel.textContent = "PROMPT (" + wid + ")";
        el.tickerMetric.textContent = "Route: primary (Qwen2.5-72B-Instruct)";
        el.tickerStream.textContent = String(k.prompt_preview || "").slice(0, 108);
        addPacket(edges.c2g, Math.min(1, f * 1.8), "#1D4ED8", 11);
        if (f > 0.35) addPacket(edges.g2p, (f - 0.35) / 0.65, "#1D4ED8", 11);
        return;
      }

      if (p < 0.35) {
        highlightStep(1);
        const f = (p - 0.14) / 0.21;
        const emittedNow = Math.max(1, Math.round(f * preChunks));
        const shownChars = Math.max(1, Math.round(f * prefixText.length));
        stageDot.className = "stage-dot";
        stageText.textContent =
          "Step 2/4: Primary streams chunks 1\u2013" +
          preChunks +
          " while gateway buffers prefix (" +
          prefixChars +
          " chars)";
        edges.p2g.classList.add("active-cobalt");
        edges.g2c.classList.add("active-cobalt");
        el.subOrch.classList.add("state-cobalt");
        el.gwState.textContent = "STREAMING";
        el.gwState.setAttribute("class", "svg-badge-cobalt");
        el.clientBadge.textContent = "RECEIVING SSE";
        el.clientBadge.setAttribute("class", "svg-badge-cobalt");
        el.primaryStatus.textContent = "CHUNKS 1.." + preChunks;
        el.primaryStatus.setAttribute("class", "svg-badge-cobalt");
        el.fallbackStatus.textContent = "STANDBY";
        el.fallbackStatus.setAttribute("class", "svg-badge-muted");
        el.subOrchVal.textContent = "BUFFERING";
        el.subOrchL1.textContent = "Prefix saved: " + Math.round(f * prefixChars) + " chars";
        el.subOrchL2.textContent = "Breaker: CLOSED";
        setClientBar(
          0.08 + f * 0.2,
          "svg-bar-cobalt",
          emittedNow + " chunks",
          "Primary flushing SSE..."
        );
        setMiniBase("", "", "CHUNKS 1.." + preChunks);
        el.tickerLabel.textContent = "PRIMARY SSE CHUNKS";
        el.tickerMetric.textContent = "Emitted: " + emittedNow + "/" + preChunks + " before abort";
        el.tickerStream.textContent = prefixText.slice(0, shownChars) + "_";
        for (let i = 0; i < 3; i++) {
          const offset = (f * 2.1 + i * 0.33) % 1;
          addPacket(edges.p2g, offset, "#1D4ED8", 10);
          addPacket(edges.g2c, offset, "#1D4ED8", 10);
        }
        return;
      }

      if (p < 0.56) {
        highlightStep(2);
        const f = (p - 0.35) / 0.21;
        stageDot.className = "stage-dot fail";
        stageText.textContent =
          "Step 3/4: Injected abort after " +
          preChunks +
          " chunks \u2192 Baseline Proxy truncates; Gateway sends " +
          prefixChars +
          "-char prefix to Llama-3.3-70B";
        edges.p2g.classList.add("active-fail");
        edges.g2f.classList.add("active-pass");
        el.primaryBox.classList.add("state-fail");
        el.fallbackBox.classList.add("state-ok");
        el.subOrch.classList.add("state-amber");
        el.lightning.setAttribute("opacity", f < 0.85 ? "1" : String((1 - f) / 0.15));
        el.gwState.textContent = "FAILOVER";
        el.gwState.setAttribute("class", "svg-badge-amber");
        el.clientBadge.textContent = "STREAM OPEN";
        el.clientBadge.setAttribute("class", "svg-badge-amber");
        el.primaryStatus.textContent = "ABORTED @" + preChunks;
        el.primaryStatus.setAttribute("class", "svg-badge-fail");
        el.fallbackStatus.textContent = "CONTINUING";
        el.fallbackStatus.setAttribute("class", "svg-badge-pass");
        el.subOrchVal.textContent = "FAILOVER";
        el.subOrchL1.textContent = "Frozen prefix: " + prefixChars + " chars";
        el.subOrchL2.textContent = "40-char overlap buffer active";
        setClientBar(
          0.28,
          "svg-bar-amber",
          preChunks + " chunks",
          "Failover stall: " + recMs + " ms"
        );
        setMiniBase("fail", "fail", "ABORTED · NO [DONE]");
        el.tickerLabel.textContent = "CONTINUATION HANDOFF";
        el.tickerMetric.textContent = "Qwen2.5-72B aborted \u2192 Llama-3.3-70B continuation";
        el.tickerStream.textContent =
          'Frozen prefix: "' + prefixText + '" \u2192 dispatching continuation prompt to fallback';
        addPacket(edges.g2f, f, "#059669", 12);
        return;
      }

      highlightStep(3);
      const f = (p - 0.56) / 0.44;
      const done = f > 0.62;
      const sf = Math.min(1, f / 0.62);
      const chunksNow = Math.round(preChunks + sf * (totalChunks - preChunks));
      const shownRest = Math.round(sf * restText.length);
      stageDot.className = "stage-dot ok";
      stageText.textContent = done
        ? "Step 4/4: Fallback finished [DONE] on same SSE stream (" +
          totalMs +
          " ms, finish_reason=" +
          (k.finish_reason || "stop") +
          ")"
        : "Step 4/4: Fallback runs 40-char overlap check and resumes streaming on same SSE connection";
      edges.f2g.classList.add("active-pass");
      edges.g2c.classList.add("active-pass");
      el.primaryBox.classList.add("state-fail");
      el.fallbackBox.classList.add("state-ok");
      el.subOrch.classList.add("state-ok");
      el.subBudget.classList.add("state-ok");
      el.gwState.textContent = done ? "DONE" : "RECOVERING";
      el.gwState.setAttribute("class", "svg-badge-pass");
      el.clientBadge.textContent = done ? "REACHED [DONE]" : "RECEIVING SSE";
      el.clientBadge.setAttribute("class", "svg-badge-pass");
      el.primaryStatus.textContent = "ABORTED @" + preChunks;
      el.primaryStatus.setAttribute("class", "svg-badge-fail");
      el.fallbackStatus.textContent = done ? "COMPLETED" : "STREAMING";
      el.fallbackStatus.setAttribute("class", "svg-badge-pass");
      el.subOrchVal.textContent = "RECOVERED";
      el.subOrchL1.textContent = "Overlap check (40-char head)";
      el.subOrchL2.textContent = "Settled before [DONE]";
      el.subBudgetVal.textContent = "FINALIZED";
      el.subBudgetL1.textContent = "Actual: " + fmtUsd(k.cost_usd);
      setClientBar(
        0.28 + sf * 0.72,
        "svg-bar-pass",
        chunksNow + " chunks",
        done ? "[DONE] in " + totalMs + " ms" : "Fallback streaming..."
      );
      setMiniBase("fail", "fail", "ABORTED · NO [DONE]");
      el.tickerLabel.textContent = done ? "COMPLETED SSE STREAM" : "FALLBACK CONTINUATION CHUNKS";
      el.tickerMetric.textContent =
        "Total: " + totalChunks + " chunks · finish_reason=" + (k.finish_reason || "stop");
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
      const speedupStr = fmtSpeed(results.headline.semantic_cache_speedup_x);
      const hitsCount = results.resilient_gateway.semantic_cache_phase.hits;
      const totalCount = results.resilient_gateway.semantic_cache_phase.count;

      trialPill.textContent =
        hitsCount +
        "/" +
        totalCount +
        " hits · avg " +
        avgGw.toFixed(1) +
        " ms vs " +
        avgBase.toFixed(1) +
        " ms (" +
        speedupStr +
        " faster)";
      el.primaryBox.classList.add("state-dim");
      el.fallbackBox.classList.add("state-dim");
      el.primaryStatus.textContent = "NOT CALLED";
      el.primaryStatus.setAttribute("class", "svg-badge-muted");
      el.fallbackStatus.textContent = "NOT CALLED";
      el.fallbackStatus.setAttribute("class", "svg-badge-muted");
      el.primaryLive.textContent = "0 upstream tokens";
      el.fallbackLive.textContent = "0 upstream calls";
      el.subBudgetVal.textContent = "SKIPPED";
      el.subBudgetL1.textContent = "No reservation needed";
      el.subBudgetL2.textContent = "Upstream cost: $0.000000";
      el.subOrchVal.textContent = "CACHE PATH";
      el.subOrchL1.textContent = "Namespace: sha256(system)";
      el.subOrchL2.textContent = "Gate: temperature <= 0.3";

      if (p < 0.28) {
        highlightStep(0);
        const f = p / 0.28;
        stageDot.className = "stage-dot violet";
        stageText.textContent =
          "Step 1/3: Verify temperature <= 0.3 and hash system messages into namespace partition";
        edges.c2g.classList.add("active-violet");
        el.subCache.classList.add("state-violet");
        el.gwState.textContent = "CACHE GATE";
        el.gwState.setAttribute("class", "svg-badge-violet");
        el.clientBadge.textContent = "CHECKING GATE";
        el.clientBadge.setAttribute("class", "svg-badge-violet");
        el.subCacheVal.textContent = "temp <= 0.3";
        el.cacheSimBar.setAttribute("width", "0");
        setClientBar(0.08, "svg-bar-violet", "0 chunks", "Hashing system namespace");
        setMiniBase("", "", "CALLING UPSTREAM");
        el.tickerLabel.textContent = "PARAPHRASED QUERY (" + sampleCache.workload_id + ")";
        el.tickerMetric.textContent = "Threshold >= " + cacheStats.similarity_threshold;
        el.tickerStream.textContent = sampleCache.prompt_preview;
        addPacket(edges.c2g, f, "#6D28D9", 11);
        return;
      }

      if (p < 0.58) {
        highlightStep(1);
        const f = (p - 0.28) / 0.30;
        const scored = f > 0.45;
        stageDot.className = scored ? "stage-dot ok" : "stage-dot violet";
        stageText.textContent = scored
          ? "Step 2/3: Local ONNX embed + numpy dot product scored cos=" +
            sim.toFixed(4) +
            " (>= " +
            cacheStats.similarity_threshold +
            " hit)"
          : "Step 2/3: Embedding query locally with ONNX bge-small-en-v1.5 (" +
            cacheStats.avg_hit_latency_ms.toFixed(1) +
            " ms avg)";
        el.subCache.classList.add(scored ? "state-ok" : "state-violet");
        el.gwState.textContent = scored ? "CACHE HIT" : "EMBEDDING";
        el.gwState.setAttribute("class", scored ? "svg-badge-pass" : "svg-badge-violet");
        el.clientBadge.textContent = scored ? "MATCH FOUND" : "EMBEDDING";
        el.clientBadge.setAttribute("class", scored ? "svg-badge-pass" : "svg-badge-violet");
        el.subCacheVal.textContent = scored ? "cos=" + sim.toFixed(4) : "EMBEDDING...";
        el.cacheSimBar.setAttribute("width", scored ? (222 * sim).toFixed(1) : "0");
        setClientBar(
          0.14,
          scored ? "svg-bar-pass" : "svg-bar-violet",
          "0 chunks",
          scored ? "Matched in " + cacheStats.avg_hit_latency_ms.toFixed(1) + " ms" : "Running ONNX..."
        );
        setMiniBase("warn", "warn", "WAIT (" + baseTtft.toFixed(0) + " ms TTFT)");
        el.tickerLabel.textContent = scored ? "COSINE SIMILARITY HIT" : "LOCAL ONNX EMBEDDING";
        el.tickerMetric.textContent =
          scored
            ? sampleCache.workload_id + " · cos=" + sim.toFixed(4) + " >= " + cacheStats.similarity_threshold
            : "384-dim unit vector · same namespace";
        el.tickerStream.textContent = scored
          ? String(sampleCache.response_preview || "").slice(0, 108)
          : sampleCache.prompt_preview;
        return;
      }

      highlightStep(2);
      const f = (p - 0.58) / 0.42;
      const done = f > 0.5;
      const sf = Math.min(1, f / 0.5);
      stageDot.className = "stage-dot ok";
      stageText.textContent = done
        ? "Step 3/3: Replayed cached SSE to [DONE] in " +
          gwMs.toFixed(1) +
          " ms (" +
          speedupStr +
          " faster avg); Baseline Proxy needs " +
          baseMs.toFixed(1) +
          " ms"
        : "Step 3/3: Replaying cached response as 8-word OpenAI SSE chunks ($0 upstream)";
      edges.cacheRet.classList.add("active-pass");
      el.subCache.classList.add("state-ok");
      el.gwState.textContent = done ? "DONE (" + avgGw.toFixed(1) + "ms)" : "REPLAYING";
      el.gwState.setAttribute("class", "svg-badge-pass");
      el.clientBadge.textContent = done ? "REACHED [DONE]" : "CACHE REPLAY";
      el.clientBadge.setAttribute("class", "svg-badge-pass");
      el.subCacheVal.textContent = hitsCount + "/" + totalCount + " HITS";
      el.cacheSimBar.setAttribute("width", (222 * sim).toFixed(1));
      setClientBar(
        0.15 + 0.85 * sf,
        "svg-bar-pass",
        Math.max(1, Math.round(sf * sampleCache.chunks)) + " chunks",
        done ? "[DONE] in " + gwMs.toFixed(1) + " ms" : "Replaying SSE..."
      );
      setMiniBase(
        "warn",
        "warn",
        done
          ? "BASE: " + baseMs.toFixed(0) + " ms (" + baseCost + ")"
          : "BASE: " + Math.round(baseTtft + sf * (baseMs - baseTtft)) + " ms..."
      );
      el.tickerLabel.textContent = "PARAPHRASE PHASE SUMMARY (" + hitsCount + "/" + totalCount + ")";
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
        " ms) vs Baseline Proxy " +
        avgBase.toFixed(1) +
        " ms.";
      if (!done) addPacket(edges.cacheRet, sf, "#059669", 11);
    }

    function renderBudgetFrame(p) {
      const limitStr = fmtUsd(g20.limit_usd);
      const gwSpent = fmtUsd(g20.spent_usd);
      const baseSpent = fmtUsd(b20.spent_usd);
      const overPct = ((b20.overrun_usd / b20.limit_usd) * 100).toFixed(1);
      const utilPct = ((g20.spent_usd / g20.limit_usd) * 100).toFixed(1);
      const okRejLabel = g20.accepted_200 + " ok · " + g20.rejected_402 + "x402";

      trialPill.textContent =
        g20.concurrency +
        " concurrent · Cap " +
        limitStr +
        " · Gateway " +
        g20.accepted_200 +
        "/" +
        g20.concurrency +
        " ok (" +
        fmtUsd(g20.overrun_usd) +
        " overrun) vs Baseline Proxy +" +
        overPct +
        "%";

      el.fallbackBox.classList.add("state-dim");
      el.fallbackStatus.textContent = "STANDBY";
      el.fallbackStatus.setAttribute("class", "svg-badge-muted");
      el.fallbackLive.textContent = "Not invoked";
      el.subCacheVal.textContent = "SKIPPED";
      el.cacheSimBar.setAttribute("width", "0");
      el.subOrchVal.textContent = g20.concurrency + " CONCURRENT";
      el.subOrchL1.textContent = g20.concurrency + " simultaneous requests";
      el.subOrchL2.textContent = "Cache bypass header set";

      if (p < 0.32) {
        highlightStep(0);
        const f = p / 0.32;
        stageDot.className = "stage-dot warn";
        stageText.textContent =
          "Step 1/3: " +
          g20.concurrency +
          " concurrent requests acquire SQLite BEGIN IMMEDIATE write lock ($0.000124 hold each)";
        edges.c2g.classList.add("active-cobalt");
        el.subBudget.classList.add("state-amber");
        el.gwState.textContent = "SERIALIZING";
        el.gwState.setAttribute("class", "svg-badge-amber");
        el.clientBadge.textContent = g20.concurrency + " CONCURRENT";
        el.clientBadge.setAttribute("class", "svg-badge-amber");
        el.primaryStatus.textContent = "WAITING";
        el.primaryStatus.setAttribute("class", "svg-badge-muted");
        el.primaryLive.textContent = "Pending admission gate";
        el.subBudgetVal.textContent = "BEGIN IMMEDIATE";
        el.subBudgetL1.textContent = "Checking spent + reserved <= cap";
        el.subBudgetL2.textContent = "Cap: " + limitStr + " ($0.000124/req)";
        setClientBar(
          0.25 * f,
          "svg-bar-amber",
          g20.concurrency + " requests",
          "Serializing write lock..."
        );
        setMiniBase("fail", "fail", b20.accepted_200 + "/" + b20.concurrency + " RACED CHECK");
        el.tickerLabel.textContent = "CONCURRENT RESERVATION CHECK";
        el.tickerMetric.textContent = "Hard Cap: " + limitStr + " · Hold: $0.000124";
        el.tickerStream.textContent =
          "BEGIN IMMEDIATE serializes check-and-reserve and releases the lock before any upstream call starts.";
        for (let i = 0; i < 6; i++) {
          const offset = Math.min(1, f * 1.4 - i * 0.12);
          if (offset > 0) addPacket(edges.c2g, offset, "#D97706", 9);
        }
        return;
      }

      if (p < 0.66) {
        highlightStep(1);
        const f = (p - 0.32) / 0.34;
        stageDot.className = "stage-dot ok";
        stageText.textContent =
          "Step 2/3: Admits " +
          g20.accepted_200 +
          " requests ($0.000249 held) \u2192 Primary; rejects " +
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
        el.primaryLive.textContent = g20.rejected_402 + " rejected pre-dispatch";
        el.subBudgetVal.textContent = fmtUsd(g20.overrun_usd) + " OVERRUN";
        el.subBudgetL1.textContent = "Held: $0.000249 / " + limitStr;
        el.subBudgetL2.textContent = "Rejected: " + g20.rejected_402 + " x HTTP 402";
        setClientBar(0.25 + 0.55 * f, "svg-bar-pass", okRejLabel, "Lock released before call");
        setMiniBase("fail", "fail", "BASE: " + b20.accepted_200 + "/" + b20.concurrency + " ADMITTED");
        el.tickerLabel.textContent = "PRE-DISPATCH ADMISSION GATE";
        el.tickerMetric.textContent =
          "Gateway overrun: " +
          fmtUsd(g20.overrun_usd) +
          " · Baseline overrun: +" +
          fmtUsd(b20.overrun_usd);
        el.tickerStream.textContent =
          g20.accepted_200 +
          " reserved calls dispatch to Qwen2.5-72B-Instruct; " +
          g20.rejected_402 +
          " excess requests receive HTTP 402.";
        addPacket(edges.g2p, (f * 1.4) % 1, "#059669", 11);
        for (let i = 0; i < 4; i++) {
          addPacket(edges.budgetRej, (f * 2.0 + i * 0.25) % 1, "#D97706", 9);
        }
        return;
      }

      highlightStep(2);
      stageDot.className = "stage-dot ok";
      stageText.textContent =
        "Step 3/3: Settled \u2014 Resilient Gateway spent " +
        gwSpent +
        " (" +
        utilPct +
        "% of cap, " +
        fmtUsd(g20.overrun_usd) +
        " overrun) vs Baseline Proxy " +
        baseSpent +
        " (+" +
        overPct +
        "%)";
      edges.p2g.classList.add("active-pass");
      edges.g2c.classList.add("active-pass");
      el.primaryBox.classList.add("state-ok");
      el.subBudget.classList.add("state-ok");
      el.gwState.textContent = "$0 OVERRUN";
      el.gwState.setAttribute("class", "svg-badge-pass");
      el.clientBadge.textContent = "CAP ENFORCED";
      el.clientBadge.setAttribute("class", "svg-badge-pass");
      el.primaryStatus.textContent = g20.accepted_200 + " COMPLETED";
      el.primaryStatus.setAttribute("class", "svg-badge-pass");
      el.primaryLive.textContent = g20.accepted_200 + " finalized · " + g20.rejected_402 + " rejected";
      el.subBudgetVal.textContent = "FINALIZED";
      el.subBudgetL1.textContent = "Spent: " + gwSpent + " / " + limitStr;
      el.subBudgetL2.textContent = "Overrun: " + fmtUsd(g20.overrun_usd) + " (" + utilPct + "% used)";
      setClientBar(1.0, "svg-bar-pass", okRejLabel, "Spent " + gwSpent);
      setMiniBase("fail", "fail", "+" + overPct + "% OVERRUN");
      el.tickerLabel.textContent = "FINAL TOTALS";
      el.tickerMetric.textContent = "Trade-off: worst-case holds = " + utilPct + "% cap utilization";
      el.tickerStream.textContent =
        "Resilient Gateway: " +
        g20.accepted_200 +
        "x200, " +
        g20.rejected_402 +
        "x402, " +
        gwSpent +
        " spent | Baseline Proxy: " +
        b20.accepted_200 +
        "x200, " +
        baseSpent +
        " spent (+" +
        overPct +
        "% over cap).";
    }

    function renderBreakerFrame(p) {
      trialPill.textContent =
        "Window 30 s · Trip >= 3 consecutive or >= 50% (n >= 4) · Cooldown 10 s \u2192 60 s · Verified in pytest";
      el.subCacheVal.textContent = "N/A";
      el.cacheSimBar.setAttribute("width", "0");
      el.subBudgetVal.textContent = "RESERVED";
      el.subBudgetL1.textContent = "Budget check independent";
      el.subBudgetL2.textContent = "Released on upstream fail";

      if (p < 0.24) {
        highlightStep(0);
        const f = p / 0.24;
        stageDot.className = "stage-dot";
        stageText.textContent =
          "Step 1/4: CLOSED \u2014 Sliding window records 3 consecutive primary failures (or >= 50% over >= 4 samples)";
        edges.c2g.classList.add("active-cobalt");
        edges.g2p.classList.add("active-fail");
        el.primaryBox.classList.add("state-fail");
        el.subOrch.classList.add("state-amber");
        el.gwState.textContent = "TRIPPING";
        el.gwState.setAttribute("class", "svg-badge-amber");
        el.clientBadge.textContent = "ROUTING";
        el.clientBadge.setAttribute("class", "svg-badge-cobalt");
        el.primaryStatus.textContent = "FAIL 3/3";
        el.primaryStatus.setAttribute("class", "svg-badge-fail");
        el.primaryLive.textContent = "Window: 3 consecutive errs";
        el.fallbackStatus.textContent = "STANDBY";
        el.fallbackStatus.setAttribute("class", "svg-badge-muted");
        el.fallbackLive.textContent = "Ready as fallback";
        el.subOrchVal.textContent = "CLOSED \u2192 OPEN";
        el.subOrchL1.textContent = "30 s sliding error deque";
        el.subOrchL2.textContent = "Threshold reached (3 fails)";
        setClientBar(0.25, "svg-bar-amber", "3 failures", "Tripping breaker...");
        setMiniBase("fail", "fail", "KEEPS HITTING PRIMARY");
        el.tickerLabel.textContent = "CIRCUIT BREAKER STATE MACHINE";
        el.tickerMetric.textContent = "State: CLOSED \u2192 OPEN";
        el.tickerStream.textContent =
          "record_failure() hits consecutive_failures >= 3 \u2192 transitions primary to OPEN (10 s cooldown).";
        addPacket(edges.g2p, f, "#DC2626", 10);
        return;
      }

      if (p < 0.50) {
        highlightStep(1);
        const f = (p - 0.24) / 0.26;
        stageDot.className = "stage-dot warn";
        stageText.textContent =
          "Step 2/4: OPEN (10 s cooldown) \u2014 can_route() skips primary without a network call; traffic goes straight to fallback";
        edges.c2g.classList.add("active-cobalt");
        edges.g2f.classList.add("active-pass");
        edges.f2g.classList.add("active-pass");
        edges.g2c.classList.add("active-pass");
        el.primaryBox.classList.add("state-dim");
        el.fallbackBox.classList.add("state-ok");
        el.subOrch.classList.add("state-ok");
        el.gwState.textContent = "SHORT-CIRCUIT";
        el.gwState.setAttribute("class", "svg-badge-pass");
        el.clientBadge.textContent = "FALLBACK ROUTE";
        el.clientBadge.setAttribute("class", "svg-badge-pass");
        el.primaryStatus.textContent = "OPEN (10 s)";
        el.primaryStatus.setAttribute("class", "svg-badge-fail");
        el.primaryLive.textContent = "Skipped by can_route()";
        el.fallbackStatus.textContent = "SERVING";
        el.fallbackStatus.setAttribute("class", "svg-badge-pass");
        el.fallbackLive.textContent = "Serving traffic directly";
        el.subOrchVal.textContent = "OPEN";
        el.subOrchL1.textContent = "Primary skipped by can_route()";
        el.subOrchL2.textContent = "Cooldown: 10s \u2192 20s \u2192 40s \u2192 60s";
        setClientBar(0.55, "svg-bar-pass", "Bypassed", "Direct to Llama-3.3-70B");
        setMiniBase("fail", "fail", "STALLS ON TIMEOUTS");
        el.tickerLabel.textContent = "OPEN SHORT-CIRCUIT";
        el.tickerMetric.textContent = "State: OPEN · Primary skipped";
        el.tickerStream.textContent =
          "ordered_candidates() uses side-effect-free can_route(); requests route directly to Llama-3.3-70B.";
        addPacket(edges.g2f, (f * 1.8) % 1, "#059669", 10);
        addPacket(edges.f2g, (f * 1.8 + 0.5) % 1, "#059669", 10);
        return;
      }

      if (p < 0.76) {
        highlightStep(2);
        const f = (p - 0.50) / 0.26;
        stageDot.className = "stage-dot warn";
        stageText.textContent =
          "Step 3/4: HALF_OPEN \u2014 allow_request() grants 1 probe slot at dispatch; concurrent requests stay on fallback";
        edges.c2g.classList.add("active-cobalt");
        edges.g2p.classList.add("active-amber");
        edges.g2f.classList.add("active-pass");
        el.primaryBox.classList.add("state-ok");
        el.fallbackBox.classList.add("state-ok");
        el.subOrch.classList.add("state-amber");
        el.gwState.textContent = "PROBING (1)";
        el.gwState.setAttribute("class", "svg-badge-amber");
        el.clientBadge.textContent = "SINGLE PROBE";
        el.clientBadge.setAttribute("class", "svg-badge-amber");
        el.primaryStatus.textContent = "HALF_OPEN";
        el.primaryStatus.setAttribute("class", "svg-badge-amber");
        el.primaryLive.textContent = "1 probe in flight";
        el.fallbackStatus.textContent = "OTHER TRAFFIC";
        el.fallbackStatus.setAttribute("class", "svg-badge-pass");
        el.fallbackLive.textContent = "Absorbs concurrent load";
        el.subOrchVal.textContent = "HALF_OPEN";
        el.subOrchL1.textContent = "_half_open_in_flight = True";
        el.subOrchL2.textContent = "release_probe() guards cancel";
        setClientBar(0.78, "svg-bar-amber", "1 probe", "Testing primary health");
        setMiniBase("fail", "fail", "NO PROBE GATING");
        el.tickerLabel.textContent = "DISPATCH-ONLY SINGLE PROBE";
        el.tickerMetric.textContent = "State: HALF_OPEN (1 slot)";
        el.tickerStream.textContent =
          "allow_request() claims the sole probe slot only at dispatch; finally releases it if client disconnects.";
        addPacket(edges.g2p, f, "#D97706", 11);
        addPacket(edges.g2f, (f * 1.5) % 1, "#059669", 9);
        return;
      }

      highlightStep(3);
      stageDot.className = "stage-dot ok";
      stageText.textContent =
        "Step 4/4: CLOSED \u2014 Probe succeeds; stale pre-open failures cleared and cooldown resets to 10 s";
      edges.g2p.classList.add("active-pass");
      edges.p2g.classList.add("active-pass");
      edges.g2c.classList.add("active-pass");
      el.primaryBox.classList.add("state-ok");
      el.fallbackBox.classList.add("state-dim");
      el.subOrch.classList.add("state-ok");
      el.gwState.textContent = "CLOSED";
      el.gwState.setAttribute("class", "svg-badge-pass");
      el.clientBadge.textContent = "PRIMARY RESTORED";
      el.clientBadge.setAttribute("class", "svg-badge-pass");
      el.primaryStatus.textContent = "CLOSED";
      el.primaryStatus.setAttribute("class", "svg-badge-pass");
      el.primaryLive.textContent =
        primarySnap && primarySnap.ewma_ttft_ms != null
          ? "EWMA TTFT: " + Number(primarySnap.ewma_ttft_ms).toFixed(1) + " ms"
          : "Healthy";
      el.fallbackStatus.textContent = "STANDBY";
      el.fallbackStatus.setAttribute("class", "svg-badge-muted");
      el.fallbackLive.textContent = "Back on standby";
      el.subOrchVal.textContent = "CLOSED";
      el.subOrchL1.textContent = "Pre-open error deque cleared";
      el.subOrchL2.textContent = "Cooldown reset to 10.0 s";
      setClientBar(1.0, "svg-bar-pass", "Recovered", "Primary serving again");
      setMiniBase("", "", "NO BREAKER");
      el.tickerLabel.textContent = "RECOVERY COMPLETE";
      el.tickerMetric.textContent = "State: HALF_OPEN \u2192 CLOSED";
      el.tickerStream.textContent =
        "record_success() clears pre-open error samples so primary does not re-trip on historical failures.";
    }

    function draw() {
      resetVisuals();
      clearPulses();
      if (mode === "kill") renderKillFrame(progress);
      else if (mode === "cache") renderCacheFrame(progress);
      else if (mode === "budget") renderBudgetFrame(progress);
      else renderBreakerFrame(progress);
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

    function setPlaying(next) {
      playing = next;
      playPauseBtn.textContent = playing ? "Pause" : "Play";
      playPauseBtn.setAttribute("aria-pressed", String(playing));
    }

    function setMode(nextMode, startPlaying) {
      mode = nextMode;
      progress = 0;
      modeButtons.forEach((b) => {
        const active = b.getAttribute("data-mode") === nextMode;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderExplainer(nextMode);
      if (startPlaying) setPlaying(true);
      draw();
    }

    function jumpStep(delta) {
      const anchors = STEP_ANCHORS[mode];
      const nextIdx = (Math.max(0, currentStepIdx) + delta + anchors.length) % anchors.length;
      setPlaying(false);
      progress = anchors[nextIdx];
      draw();
    }

    modeButtons.forEach((btn) => {
      btn.addEventListener("click", () => setMode(btn.getAttribute("data-mode"), true));
    });
    prevStepBtn.addEventListener("click", () => jumpStep(-1));
    nextStepBtn.addEventListener("click", () => jumpStep(1));
    playPauseBtn.addEventListener("click", () => setPlaying(!playing));
    replayBtn.addEventListener("click", () => {
      progress = 0;
      setPlaying(true);
      draw();
    });
    speedBtn.addEventListener("click", () => {
      speed = speed === 1.0 ? 1.5 : 1.0;
      speedBtn.textContent = speed.toFixed(1) + "x";
    });

    renderExplainer(mode);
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
    const speedupStr = fmtSpeed(h.semantic_cache_speedup_x);

    const missTraces = traces.filter(
      (t) => t.system === "resilient_gateway" && t.category === "normal" && t.cache_lookup_ms > 0
    );
    const missLookups = missTraces.map((t) => Number(t.cache_lookup_ms));
    const missAvgMs = missLookups.length
      ? missLookups.reduce((a, b) => a + b, 0) / missLookups.length
      : cacheStats.avg_hit_latency_ms;
    const warmMisses = missLookups.slice(1);
    const warmMissAvgMs = warmMisses.length
      ? warmMisses.reduce((a, b) => a + b, 0) / warmMisses.length
      : missAvgMs;
    const firstMissMs = missLookups.length ? missLookups[0] : missAvgMs;
    const firstMissId = missTraces.length ? missTraces[0].workload_id : "norm-01";
    const tradeoffOnnxEl = document.getElementById("tradeoff-onnx-ms");
    if (tradeoffOnnxEl) {
      tradeoffOnnxEl.innerHTML =
        missAvgMs.toFixed(1) +
        " ms avg local CPU ONNX lookup latency (" +
        warmMissAvgMs.toFixed(1) +
        " ms excluding <code>" +
        esc(firstMissId) +
        "</code>'s " +
        firstMissMs.toFixed(1) +
        " ms first lookup)";
    }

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

    const bCostPerCompleted = bTotal35 / base.overall_streaming.succeeded;
    const gCostPerCompleted = gTotal35 / gw.overall_streaming.succeeded;
    const unitCostDeltaNum =
      ((gCostPerCompleted - bCostPerCompleted) / bCostPerCompleted) * 100;
    const unitCostDeltaStr =
      (unitCostDeltaNum <= 0 ? "" : "+") + unitCostDeltaNum.toFixed(1) + "%";
    const unitCostDirection =
      Math.abs(unitCostDeltaNum).toFixed(1) +
      "% " +
      (unitCostDeltaNum <= 0 ? "cheaper" : "costlier");

    document.getElementById("runtime-pill").textContent =
      "Recorded HF Router Run · " +
      results.recorded_at_utc +
      " · " +
      results.dataset.counts.total +
      " requests + " +
      g20.concurrency +
      "-thread burst";

    document.getElementById("dataset-legend").innerHTML =
      "<strong>Workload counts:</strong> " +
      results.dataset.counts.normal +
      " normal + " +
      results.dataset.counts.semantic_paraphrase +
      " paraphrases + " +
      results.dataset.counts.mid_stream_kill +
      " injected mid-stream kills + " +
      results.dataset.counts.budget_probe +
      " tight-cap probes = <strong>" +
      results.dataset.counts.total +
      " requests per system (" +
      traces.length +
      " traces)</strong>, plus a separate <strong>" +
      g20.concurrency +
      "-thread</strong> concurrency burst. Upstream requests ran against hosted models on Hugging Face Router (cache hits and HTTP 402 rejections short-circuited locally).";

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
        label: "Mid-Stream Kill Recovery",
        sub:
          "Reached [DONE] · " +
          gw.mid_stream_kill_phase.avg_recovery_ms.toFixed(1) +
          " ms avg failover stall (" +
          stopKills +
          " natural stop, " +
          lenKills +
          " hit max_tokens)",
      },
      {
        id: "kpi-cache",
        cls: "kpi-teal",
        from: 1,
        to: Number(h.semantic_cache_speedup_x),
        fmt: (v) => v.toFixed(1) + "x faster",
        label:
          "Semantic Cache (" +
          gw.semantic_cache_phase.hits +
          "/" +
          gw.semantic_cache_phase.count +
          " hits)",
        sub:
          fmtInt(h.semantic_cache_baseline_avg_ms) +
          " \u2192 " +
          h.semantic_cache_gateway_avg_ms.toFixed(1) +
          " ms avg · " +
          cacheStats.avg_hit_latency_ms.toFixed(1) +
          " ms ONNX lookup",
      },
      {
        id: "kpi-budget",
        cls: "kpi-pass",
        from: b20.overrun_usd,
        to: g20.overrun_usd,
        fmt: (v) => "$" + Math.max(0, v).toFixed(6),
        label: "20-Thread Cap Overrun",
        sub:
          g20.accepted_200 +
          "/" +
          g20.concurrency +
          " admitted (" +
          g20.rejected_402 +
          "\u00d7402, " +
          g20UtilPct +
          "% of cap used) vs Baseline +" +
          b20OverPct +
          "%",
      },
      {
        id: "kpi-unit-cost",
        cls: "kpi-violet",
        from: 0,
        to: unitCostDeltaNum,
        fmt: (v) => (v <= 0 ? "" : "+") + v.toFixed(1) + "%",
        label: "Cost per Completed Stream",
        sub:
          fmtUsd(bCostPerCompleted) +
          " \u2192 " +
          fmtUsd(gCostPerCompleted) +
          " (" +
          base.overall_streaming.succeeded +
          "/" +
          base.overall_streaming.count +
          " \u2192 " +
          gw.overall_streaming.succeeded +
          "/" +
          gw.overall_streaming.count +
          " completed)",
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
      animateValue(document.getElementById(k.id), k.fmt, k.from, k.to, 750);
    });

    const archTabs = initArchitectureTabs();
    const flowCtrl = createFlowController(results, traces, archTabs);

    // §03 Trace Inspector
    const baseKillMap = {};
    traces
      .filter((t) => t.system === "baseline" && t.category === "mid_stream_kill")
      .forEach((t) => {
        baseKillMap[t.workload_id] = t;
      });

    const killPills = document.getElementById("kill-pills");
    const btnReplayTrial = document.getElementById("btn-replay-trial");
    let currentKill = gwKills[0] || null;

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

      const preChunks =
        ev.tokens_emitted_before_kill != null ? Number(ev.tokens_emitted_before_kill) : null;
      const fbChunks = preChunks != null ? Math.max(0, Number(g.chunks || 0) - preChunks) : null;
      const prefixLen = ev.prefix_chars != null ? Number(ev.prefix_chars) : 0;
      const preview = String(g.response_preview || "");
      const seamPre = preview.slice(0, prefixLen);
      const seamPost = preview.slice(prefixLen);

      document.getElementById("wb-trial-meta").textContent =
        g.workload_id + " · Trace ID " + g.request_id + " · " + fmtUsd(g.cost_usd);
      document.getElementById("wb-prompt").textContent = g.prompt_preview || "";

      document.getElementById("wb-kv").innerHTML =
        '<div class="kv-box"><div class="kv-k">Failover Route</div><div class="kv-v">' +
        esc((g.providers_tried || []).join(" \u2192 ")) +
        "</div></div>" +
        '<div class="kv-box"><div class="kv-k">Primary Before Abort</div><div class="kv-v">' +
        esc(fmtMs(preMs)) +
        " (" +
        (preChunks != null ? esc(preChunks) + " chunks" : "n/a") +
        ")</div></div>" +
        '<div class="kv-box"><div class="kv-k">Failover Stall (recovery_ms)</div><div class="kv-v">' +
        esc(fmtMs(recMs)) +
        "</div></div>" +
        '<div class="kv-box"><div class="kv-k">Completion &amp; Chunks</div><div class="kv-v">finish=' +
        esc(g.finish_reason || "stop") +
        " · " +
        (fbChunks != null
          ? esc(fbChunks) + " fallback / " + esc(g.chunks) + " total"
          : esc(g.chunks) + " total") +
        "</div></div>";

      const rawBaseErr = b && b.error ? String(b.error) : "stream_aborted";
      const cleanBaseErr = rawBaseErr.includes("stream_aborted")
        ? "stream_aborted"
        : rawBaseErr.slice(0, 48);

      document.getElementById("wb-lanes").innerHTML =
        '<div class="lane-card">' +
        '<div class="lane-head"><strong>Resilient Gateway</strong><span class="tag tag-pass">[DONE] · ' +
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
        '<span><i class="swatch seg-recovery"></i>Failover stall ' + esc(fmtMs(recMs)) + "</span>" +
        '<span><i class="swatch seg-fallback"></i>Fallback ' + esc(fmtMs(postMs)) + "</span>" +
        "</div></div>" +
        '<div class="lane-card">' +
        '<div class="lane-head"><strong>Baseline Proxy (scaled to Gateway total)</strong><span class="tag tag-fail">ABORTED · NO [DONE] · ' +
        esc(b ? fmtMs(b.total_ms) : "n/a") +
        "</span></div>" +
        '<div class="scale-track">' +
        '<div class="scale-seg seg-primary" style="width:' + basePct.toFixed(2) + '%"></div>' +
        '<div class="scale-seg seg-dead" style="width:' + Math.max(0, 100 - basePct).toFixed(2) + '%"></div>' +
        "</div>" +
        '<div class="scale-legend">' +
        '<span><i class="swatch seg-primary"></i>Aborted @' + esc(b ? b.chunks : "n/a") + " chunks</span>" +
        '<span><i class="swatch seg-dead"></i>Stream dead (' + esc(cleanBaseErr) + ")</span>" +
        "</div></div>";

      document.getElementById("wb-seam-title").textContent =
        "Splice Seam (" +
        prefixLen +
        "-char prefix from Qwen2.5-72B-Instruct \u2192 continuation from Llama-3.3-70B-Instruct)";
      document.getElementById("wb-seam-box").innerHTML =
        '<span class="seam-prefix">' +
        esc(seamPre) +
        '</span><span class="seam-cut">ABORT &rarr; FAILOVER</span><span class="seam-cont">' +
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
      killPills.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-wid]");
        if (btn) selectKillTrial(btn.getAttribute("data-wid"));
      });
      btnReplayTrial.addEventListener("click", () => {
        if (currentKill) flowCtrl.replayKillTrial(currentKill);
      });
    }

    // Secondary row: Semantic Cache Paraphrase Pairs (joined by numeric ID suffix)
    const gwNormalById = {};
    traces
      .filter((t) => t.system === "resilient_gateway" && t.category === "normal")
      .forEach((t) => {
        gwNormalById[t.workload_id] = t;
      });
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
      .map((g) => {
        const expectedNormId = String(g.workload_id || "").replace(/^cache-/, "norm-");
        const orig = gwNormalById[expectedNormId] || null;
        const b = baseCacheMap[g.workload_id];
        const bMs = b ? Number(b.total_ms) : 0;
        const gMs = Number(g.total_ms);
        const speed = gMs > 0 ? (bMs / gMs).toFixed(1) + "x" : "n/a";
        return (
          '<div class="trace-item">' +
          '<div class="trace-head">' +
          '<strong class="mono">' +
          esc(g.workload_id) +
          " · cos " +
          Number(g.cache_similarity).toFixed(4) +
          "</strong>" +
          '<span class="mono">' +
          esc(bMs.toFixed(1)) +
          " ms &rarr; <strong>" +
          esc(gMs.toFixed(1)) +
          ' ms</strong> <span class="tag tag-pass">' +
          esc(speed) +
          "</span></span></div>" +
          '<div class="pair-grid">' +
          '<div class="pair-col"><strong>Source prompt (' +
          esc(orig ? orig.workload_id : expectedNormId) +
          ")</strong>" +
          esc(orig ? orig.prompt_preview : "") +
          "</div>" +
          '<div class="pair-col"><strong>Paraphrase (' +
          esc(g.workload_id) +
          ")</strong>" +
          esc(g.prompt_preview) +
          "</div></div></div>"
        );
      })
      .join("");

    // Secondary row: 20-Thread Aggregate Budget Admission Matrix
    function makeStatusDots(items) {
      return items
        .map(
          (it) =>
            '<div class="req-dot ' +
            it.cls +
            '" title="' +
            esc(it.title) +
            '">' +
            esc(it.label) +
            "</div>"
        )
        .join("");
    }

    const gwDots = [];
    for (let i = 0; i < g20.concurrency; i++) {
      gwDots.push(
        i < g20.accepted_200
          ? { cls: "ok", label: "200", title: "Admitted (HTTP 200)" }
          : { cls: "rej", label: "402", title: "Rejected pre-dispatch (HTTP 402)" }
      );
    }

    const avgBase20 = b20.spent_usd / b20.accepted_200;
    const estWithinCap = Math.min(b20.accepted_200, Math.floor(b20.limit_usd / avgBase20));
    const baseDots = [];
    for (let i = 0; i < b20.concurrency; i++) {
      baseDots.push(
        i < estWithinCap
          ? {
              cls: "within",
              label: "200",
              title:
                "Within " +
                fmtUsd(b20.limit_usd) +
                " cap (~" +
                estWithinCap +
                " requests fit at " +
                fmtUsd(avgBase20) +
                " avg)",
            }
          : {
              cls: "over",
              label: "200",
              title:
                "Admitted past cap due to check-then-act race (+" + b20OverPct + "% overrun)",
            }
      );
    }

    document.getElementById("budget-matrix").innerHTML =
      '<div class="rb-item">' +
      '<div class="trace-head"><strong class="mono">Resilient Gateway · Cap ' +
      esc(fmtUsd(g20.limit_usd)) +
      '</strong><span class="tag tag-pass">' +
      esc(fmtUsd(g20.overrun_usd)) +
      " OVERRUN</span></div>" +
      '<div class="dot-grid">' +
      makeStatusDots(gwDots) +
      "</div>" +
      '<div class="stage-pill">Aggregate counts: ' +
      g20.accepted_200 +
      " admitted ($0.000124 held each), " +
      g20.rejected_402 +
      " rejected (HTTP 402) · Spent " +
      fmtUsd(g20.spent_usd) +
      " (" +
      g20UtilPct +
      "% of cap)</div></div>" +
      '<div class="rb-item">' +
      '<div class="trace-head"><strong class="mono">Baseline Proxy · Cap ' +
      esc(fmtUsd(b20.limit_usd)) +
      '</strong><span class="tag tag-fail">+' +
      esc(b20OverPct) +
      "% OVERRUN</span></div>" +
      '<div class="dot-grid">' +
      makeStatusDots(baseDots) +
      "</div>" +
      '<div class="stage-pill">All ' +
      b20.accepted_200 +
      "/" +
      b20.concurrency +
      " raced past check simultaneously (~" +
      estWithinCap +
      " fit in cap; ~" +
      (b20.accepted_200 - estWithinCap) +
      " pushed spend to " +
      fmtUsd(b20.spent_usd) +
      ", +" +
      fmtUsd(b20.overrun_usd) +
      " over)</div></div>";

    document.getElementById("probe5-note").innerHTML =
      "<strong>Separate 5-probe cap test (" +
      fmtUsd(g5.limit_usd) +
      " cap, max_tokens=120):</strong> One worst-case hold is <code>$0.000165</code> (&gt; cap), so Resilient Gateway admitted <strong>" +
      g5.accepted_200 +
      "/5</strong> (" +
      g5.rejected_402 +
      " &times; HTTP 402, <code>" +
      fmtUsd(g5.overrun_usd) +
      "</code> overrun), while Baseline Proxy admitted <strong>" +
      b5.accepted_200 +
      "/5</strong> and spent <code>" +
      fmtUsd(b5.spent_usd) +
      "</code> (+" +
      fmtUsd(b5.overrun_usd) +
      " over cap).";

    // §04 Evaluation Results
    document.getElementById("bench-guide").innerHTML =
      "<strong>Reconciling the three cost metrics:</strong> On <strong>cost per completed stream</strong>, Resilient Gateway is <strong>" +
      unitCostDirection +
      "</strong> (<code>" +
      fmtUsd(gCostPerCompleted) +
      "</code> across " +
      gw.overall_streaming.succeeded +
      " completed streams vs. <code>" +
      fmtUsd(bCostPerCompleted) +
      "</code> across " +
      base.overall_streaming.succeeded +
      " on Baseline Proxy). Total 35-stream spend is <strong>+" +
      total35DeltaPct +
      "%</strong> higher because Baseline Proxy aborted all 10 killed streams after 6\u20137 tokens while Resilient Gateway paid to finish them on Llama-3.3-70B. On the 25 steady-state requests (15 normal + 10 paraphrases), cache hits cut cost by <strong>" +
      h.steady_state_cost_savings_pct.toFixed(1) +
      "%</strong>, matching the 40% paraphrase mix.";

    function renderBarGroup(containerId, items) {
      document.getElementById(containerId).innerHTML = items
        .map((it) => {
          const baseLabelCls = it.baseW >= 62 ? "bar-label on-dark" : "bar-label";
          const gwLabelCls = it.gwW >= 62 ? "bar-label on-dark" : "bar-label";
          const capHtml =
            it.capPct != null
              ? '<div class="cap-marker" style="left:' +
                it.capPct.toFixed(2) +
                '%" title="Budget cap (' +
                esc(it.capLabel || "") +
                ')"></div>'
              : "";
          const noteHtml = it.note
            ? '<div class="cap-legend-note">' + esc(it.note) + "</div>"
            : "";
          return (
            '<div class="bar-row">' +
            '<div class="bar-meta"><span>' +
            esc(it.title) +
            '</span><span class="mono">' +
            esc(it.delta) +
            "</span></div>" +
            '<div class="bar-track"><div class="bar-fill ' +
            it.baseCls +
            '" style="width:' +
            it.baseW.toFixed(2) +
            '%"></div>' +
            capHtml +
            '<span class="' +
            baseLabelCls +
            '">' +
            esc(it.baseTxt) +
            "</span></div>" +
            '<div class="bar-track"><div class="bar-fill ' +
            it.gwCls +
            '" style="width:' +
            it.gwW.toFixed(2) +
            '%"></div>' +
            capHtml +
            '<span class="' +
            gwLabelCls +
            '">' +
            esc(it.gwTxt) +
            "</span></div>" +
            noteHtml +
            "</div>"
          );
        })
        .join("");
    }

    const cacheLatPct = (
      (gw.semantic_cache_phase.avg_latency_ms / base.semantic_cache_phase.avg_latency_ms) *
      100
    ).toFixed(1);

    renderBarGroup("bench-bars-left", [
      {
        title: "Mid-Stream Kill Recovery (" + gw.mid_stream_kill_phase.count + " injected kills)",
        delta:
          base.mid_stream_kill_phase.survived_http_200 +
          "/" +
          base.mid_stream_kill_phase.count +
          " \u2192 " +
          gw.mid_stream_kill_phase.survived_http_200 +
          "/" +
          gw.mid_stream_kill_phase.count +
          " reached [DONE]",
        baseW: base.mid_stream_kill_phase.survival_rate_pct,
        gwW: gw.mid_stream_kill_phase.survival_rate_pct,
        baseCls: "bar-fail",
        gwCls: "bar-up",
        baseTxt:
          "Baseline Proxy " +
          base.mid_stream_kill_phase.survived_http_200 +
          "/" +
          base.mid_stream_kill_phase.count +
          " (aborted)",
        gwTxt:
          "Resilient Gateway " +
          gw.mid_stream_kill_phase.survived_http_200 +
          "/" +
          gw.mid_stream_kill_phase.count +
          " (avg " +
          gw.mid_stream_kill_phase.avg_recovery_ms.toFixed(1) +
          " ms failover stall)",
      },
      {
        title: "Paraphrase Query Avg Latency (" + gw.semantic_cache_phase.count + " paraphrases)",
        delta: speedupStr + " faster",
        baseW: 100,
        gwW: (gw.semantic_cache_phase.avg_latency_ms / base.semantic_cache_phase.avg_latency_ms) * 100,
        baseCls: "bar-base",
        gwCls: "bar-up",
        baseTxt: "Baseline Proxy " + base.semantic_cache_phase.avg_latency_ms.toFixed(1) + " ms",
        gwTxt:
          "Resilient Gateway " +
          gw.semantic_cache_phase.avg_latency_ms.toFixed(1) +
          " ms (" +
          cacheLatPct +
          "% of baseline)",
      },
      {
        title: "Cost per Completed Stream",
        delta: unitCostDeltaStr + " per completed stream",
        baseW: 100,
        gwW: (gCostPerCompleted / bCostPerCompleted) * 100,
        baseCls: "bar-base",
        gwCls: "bar-cobalt",
        baseTxt:
          "Baseline Proxy " +
          fmtUsd(bCostPerCompleted) +
          " (" +
          base.overall_streaming.succeeded +
          " completed)",
        gwTxt:
          "Resilient Gateway " +
          fmtUsd(gCostPerCompleted) +
          " (" +
          gw.overall_streaming.succeeded +
          " completed)",
      },
    ]);

    const capMarkerPct = (g20.limit_usd / b20.spent_usd) * 100;
    const baseCapMultiple = (b20.spent_usd / g20.limit_usd).toFixed(2);

    renderBarGroup("bench-bars-right", [
      {
        title: "20-Thread Contention Spend vs. " + fmtUsd(g20.limit_usd) + " Cap",
        delta: "Baseline +" + b20OverPct + "% vs Gateway " + g20UtilPct + "% of cap used",
        baseW: 100,
        gwW: (g20.spent_usd / b20.spent_usd) * 100,
        capPct: capMarkerPct,
        capLabel: fmtUsd(g20.limit_usd),
        baseCls: "bar-fail",
        gwCls: "bar-up",
        baseTxt:
          "Baseline Proxy " +
          fmtUsd(b20.spent_usd) +
          " (" +
          b20.accepted_200 +
          "/" +
          b20.concurrency +
          " admitted)",
        gwTxt:
          "Resilient Gateway " +
          fmtUsd(g20.spent_usd) +
          " (" +
          g20.accepted_200 +
          "/" +
          g20.concurrency +
          " admitted)",
        note:
          "Vertical line marks the " +
          fmtUsd(g20.limit_usd) +
          " cap (Baseline Proxy spent " +
          baseCapMultiple +
          "x the cap). Resilient Gateway admitted " +
          g20.accepted_200 +
          " concurrent reservations and stayed under cap.",
      },
      {
        title: "Steady-State Cost (15 normal + 10 paraphrases)",
        delta: "-" + h.steady_state_cost_savings_pct.toFixed(1) + "% (40% paraphrase mix)",
        baseW: 100,
        gwW: (gSteady / bSteady) * 100,
        baseCls: "bar-base",
        gwCls: "bar-up",
        baseTxt: "Baseline Proxy " + fmtUsd(bSteady),
        gwTxt: "Resilient Gateway " + fmtUsd(gSteady),
      },
      {
        title: "Total 35-Stream Cost (incl. 10 mid-stream kills)",
        delta: "+" + total35DeltaPct + "% total (completes 10 extra streams)",
        baseW: (bTotal35 / gTotal35) * 100,
        gwW: 100,
        baseCls: "bar-base",
        gwCls: "bar-amber",
        baseTxt: "Baseline Proxy " + fmtUsd(bTotal35) + " (10 aborted mid-stream)",
        gwTxt:
          "Resilient Gateway " +
          fmtUsd(gTotal35) +
          " (" +
          gw.overall_streaming.succeeded +
          "/" +
          gw.overall_streaming.count +
          " completed)",
      },
    ]);

    const rows = [
      [
        "Mid-stream kill recovery (" + gw.mid_stream_kill_phase.count + " injected kills)",
        base.mid_stream_kill_phase.survived_http_200 +
          "/" +
          base.mid_stream_kill_phase.count +
          " (0%)",
        gw.mid_stream_kill_phase.survived_http_200 +
          "/" +
          gw.mid_stream_kill_phase.count +
          " (100%)",
        "Avg failover stall " +
          fmtMs(gw.mid_stream_kill_phase.avg_recovery_ms) +
          " (" +
          stopKills +
          " natural stop, " +
          lenKills +
          " hit max_tokens)",
      ],
      [
        "Semantic cache hits (" + gw.semantic_cache_phase.count + " paraphrases)",
        base.semantic_cache_phase.hits + "/" + base.semantic_cache_phase.count,
        gw.semantic_cache_phase.hits + "/" + gw.semantic_cache_phase.count,
        "Mean cosine " +
          Number(gw.semantic_cache_phase.avg_similarity).toFixed(4) +
          " (threshold >= " +
          cacheStats.similarity_threshold +
          ")",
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
        speedupStr +
          " faster (" +
          cacheStats.avg_hit_latency_ms.toFixed(2) +
          " ms local ONNX lookup)",
      ],
      [
        "Cost per completed stream",
        fmtUsd(bCostPerCompleted) + " (" + base.overall_streaming.succeeded + " completed)",
        fmtUsd(gCostPerCompleted) + " (" + gw.overall_streaming.succeeded + " completed)",
        unitCostDirection + " per completed stream",
      ],
      [
        "Steady-state cost (15 normal + 10 paraphrases)",
        fmtUsd(bSteady),
        fmtUsd(gSteady),
        h.steady_state_cost_savings_pct.toFixed(1) + "% cost reduction (tracks 40% paraphrase share)",
      ],
      [
        "Total 35-stream cost (incl. 10 kills)",
        fmtUsd(bTotal35),
        fmtUsd(gTotal35),
        "+" + total35DeltaPct + "% because gateway completes all 10 killed streams",
      ],
      [
        "20-thread contention (cap " + fmtUsd(g20.limit_usd) + ")",
        b20.accepted_200 + "/" + b20.concurrency + " ok · +" + b20OverPct + "% overrun",
        g20.accepted_200 +
          "/" +
          g20.concurrency +
          " ok (" +
          g20.rejected_402 +
          "\u00d7402) · " +
          fmtUsd(g20.overrun_usd) +
          " overrun",
        g20UtilPct + "% of cap used; BEGIN IMMEDIATE prevents budget overrun",
      ],
      [
        "5-probe tight cap (" + fmtUsd(g5.limit_usd) + ", max_tokens=120)",
        b5.accepted_200 + "/5 ok · +" + fmtUsd(b5.overrun_usd) + " overrun",
        g5.accepted_200 +
          "/5 ok (" +
          g5.rejected_402 +
          "\u00d7402) · " +
          fmtUsd(g5.overrun_usd) +
          " overrun",
        "One $0.000165 worst-case hold exceeds cap \u2192 0/5 admitted",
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
        "0 client-visible stream truncations on Resilient Gateway (10 on Baseline Proxy)",
      ],
      [
        "Normal-15 TTFT p50 / p95 (cache-miss)",
        fmtMs(base.normal_streaming.ttft_p50_ms) + " / " + fmtMs(base.normal_streaming.ttft_p95_ms),
        fmtMs(gw.normal_streaming.ttft_p50_ms) + " / " + fmtMs(gw.normal_streaming.ttft_p95_ms),
        "Sequential single run; Baseline Proxy norm-01 hit a 6.75 s upstream cold start",
      ],
      [
        "Overall-35 TTFT p50 / p95 (incl. 10 cache hits)",
        fmtMs(base.overall_streaming.ttft_p50_ms) + " / " + fmtMs(base.overall_streaming.ttft_p95_ms),
        fmtMs(gw.overall_streaming.ttft_p50_ms) + " / " + fmtMs(gw.overall_streaming.ttft_p95_ms),
        "Informational only (n=35 sequential; mixes cold start and cache hits)",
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

    // Full Trace Log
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

          let route = "\u2014";
          if (t.http_status === 402) {
            route = "\u2014 (pre-dispatch)";
          } else if (t.cache_hit) {
            route = "semantic_cache (cos=" + Number(t.cache_similarity || 0).toFixed(3) + ")";
          } else if (t.providers_tried && t.providers_tried.length) {
            route = t.providers_tried.join(" \u2192 ");
          } else if (t.provider) {
            route = t.provider;
          }

          const isKill = t.category === "mid_stream_kill";
          return (
            "<tr" +
            (isKill
              ? ' class="clickable" tabindex="0" data-kill-id="' + esc(t.workload_id) + '"'
              : "") +
            "><td><code>" +
            esc(t.workload_id) +
            "</code></td><td>" +
            esc(fmtSystem(t.system)) +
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
