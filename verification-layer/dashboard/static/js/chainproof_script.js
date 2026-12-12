/*
 * ChainProof dashboard.
 *
 * Verification happens here, in the visitor's browser:
 *   1. keccak256 over each decision's canonical JSON (the published data),
 *   2. the stored commitment read from ChainProofRegistry on Sepolia,
 *   3. the signer recovered from the stored EIP-191 signature.
 * The server only supplies the published decisions. It never supplies a
 * hash or a verdict.
 */
(function () {
  "use strict";

  const EXPLORER = "https://sepolia.etherscan.io";
  const REGISTRY_ABI = [
    "function getCommitmentCount() view returns (uint256)",
    "function getCommitment(uint256 index) view returns (bytes32 commitmentHash, string action, uint256 timestamp, address signer, bytes signature)",
  ];
  const VALIDATION_ABI = [
    "function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)",
    "function getSummary(uint256 agentId, address[] validatorAddresses, string tag) view returns (uint64 count, uint8 averageResponse)",
  ];
  const SIGNALS = ["BUY", "SELL", "HOLD"];
  const VISIBLE_ROWS = 10;
  const ACTIONS = ["BUY", "SELL", "STOP_LOSS", "TAKE_PROFIT", "SIGNAL"];

  const $ = (id) => document.getElementById(id);
  const { pyJson } = window.ChainProofCanonical;

  let DATA = null;
  const onchain = {}; // index -> { hash, signer, signature }
  const results = {}; // index -> { hashOk, signerOk, recomputed, recovered }
  const openRows = new Set();
  let providerPromise = null;
  let rpcHost = "";
  let lastRun = null; // { at, block, count } from the latest verification
  let filter = "all";

  // ------------------------------------------------------------- helpers
  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  const short = (h, n = 6) => (h ? `${h.slice(0, n + 2)}…${h.slice(-4)}` : "");
  const usd = (n) => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function fmtDate(ts) {
    const d = new Date(String(ts).replace(" ", "T"));
    if (Number.isNaN(d.getTime())) return String(ts);
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  }
  const ACTION_LABEL = { BUY: "Buy", SELL: "Sell", STOP_LOSS: "Stop-loss", TAKE_PROFIT: "Take-profit", SIGNAL: "Exit on signal" };
  const actionLabel = (a) => ACTION_LABEL[a] || a;
  const hasEthers = () => typeof ethers !== "undefined";
  const hashOf = (text) => hasEthers() ? ethers.keccak256(ethers.toUtf8Bytes(text)) : "needs ethers.js, which didn't load";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const copyBtn = (text, label = "Copy") =>
    `<button class="copy-btn" type="button" data-copy="${esc(text)}" aria-label="${esc(label)}">${esc(label)}</button>`;

  document.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-copy]");
    if (!btn) return;
    const before = btn.textContent;
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Copy failed";
    }
    setTimeout(() => (btn.textContent = before), 1400);
  });

  // One shared tooltip. Content goes in with textContent: it is data, not markup.
  const tip = {
    show(evt, title, lines) {
      const el = $("tooltip");
      el.replaceChildren();
      const strong = document.createElement("strong");
      strong.textContent = title;
      el.appendChild(strong);
      lines.forEach((l) => {
        const row = document.createElement("span");
        row.textContent = l;
        el.appendChild(row);
      });
      el.hidden = false;
      let x, y;
      if (evt.clientX !== undefined && evt.type.startsWith("pointer")) {
        x = evt.clientX;
        y = evt.clientY;
      } else {
        const r = evt.target.getBoundingClientRect();
        x = r.left + r.width / 2;
        y = r.top;
      }
      const w = el.offsetWidth, h = el.offsetHeight;
      el.style.left = `${Math.min(Math.max(8, x - w / 2), window.innerWidth - w - 8)}px`;
      el.style.top = `${y - h - 14 < 8 ? y + 18 : y - h - 14}px`;
    },
    hide() {
      $("tooltip").hidden = true;
    },
  };

  function bindTips(svg, describe, onActivate) {
    const handler = (evt) => {
      const t = evt.target.closest("[data-i]");
      if (!t) return;
      const [title, lines] = describe(Number(t.dataset.i));
      tip.show(evt, title, lines);
    };
    svg.addEventListener("pointermove", handler);
    svg.addEventListener("focusin", handler);
    svg.addEventListener("pointerleave", tip.hide);
    svg.addEventListener("focusout", tip.hide);
    if (onActivate) {
      svg.addEventListener("click", (evt) => {
        const t = evt.target.closest("[data-i]");
        if (t) onActivate(Number(t.dataset.i));
      });
      svg.addEventListener("keydown", (evt) => {
        const t = evt.target.closest("[data-i]");
        if (t && (evt.key === "Enter" || evt.key === " ")) {
          evt.preventDefault();
          onActivate(Number(t.dataset.i));
        }
      });
    }
  }

  async function retry(fn, tries = 4) {
    let last;
    for (let i = 0; i < tries; i++) {
      try {
        return await fn();
      } catch (err) {
        last = err;
        await sleep(500 * 2 ** i);
      }
    }
    throw last;
  }

  // ------------------------------------------------------------ provider
  function getProvider() {
    if (!providerPromise) {
      providerPromise = (async () => {
        const net = ethers.Network.from(DATA.chain_id);
        for (const url of DATA.rpc_urls) {
          try {
            const p = new ethers.JsonRpcProvider(url, net, { staticNetwork: net, batchMaxCount: 1 });
            await p.getBlockNumber();
            rpcHost = new URL(url).host;
            return p;
          } catch {
            /* try the next one */
          }
        }
        providerPromise = null;
        throw new Error("Couldn't reach the Sepolia network. Check your connection and try again.");
      })();
    }
    return providerPromise;
  }

  async function registry() {
    return new ethers.Contract(DATA.contract, REGISTRY_ABI, await getProvider());
  }

  async function fetchCommitment(i) {
    if (onchain[i]) return onchain[i];
    const c = await registry();
    const r = await retry(() => c.getCommitment(i));
    onchain[i] = { hash: String(r[0]).toLowerCase(), signer: r[3], signature: r[4] };
    return onchain[i];
  }

  // -------------------------------------------------------- verification
  async function checkOne(i) {
    const d = DATA.decisions[i];
    const oc = await fetchCommitment(i);
    const recomputed = hashOf(d.canonical).toLowerCase();
    const hashOk = recomputed === oc.hash;
    let recovered = null;
    try {
      recovered = ethers.verifyMessage(ethers.getBytes(oc.hash), oc.signature);
    } catch {
      recovered = null;
    }
    const a = DATA.attester.toLowerCase();
    const signerOk = Boolean(recovered) && recovered.toLowerCase() === a && String(oc.signer).toLowerCase() === a;
    results[i] = { hashOk, signerOk, recomputed, recovered };
    renderRow(i);
  }

  // Each step's row in the checklist under the Verify button
  function step(id, state, detail) {
    const li = $(`step-${id}`);
    if (!li) return;
    li.className = state ? `is-${state}` : "";
    if (detail !== undefined) li.querySelector(".step-detail").textContent = detail;
  }

  let running = false;
  async function verifyAll() {
    if (running) return;
    running = true;
    const btn = $("verify-btn");
    btn.disabled = true;
    btn.textContent = "Verifying…";
    // A fresh run: forget earlier answers and read the chain again
    Object.keys(results).forEach((k) => delete results[k]);
    Object.keys(onchain).forEach((k) => delete onchain[k]);
    DATA.decisions.forEach((d) => {
      const chip = $(`chip-${d.index}`);
      if (chip) chip.className = "chip chip-wait";
      renderRow(d.index);
    });
    ["connect", "read", "hash", "sign"].forEach((id) => step(id, "", ""));
    $("verify-steps").hidden = false;
    $("verify-result").innerHTML = "";
    setNavStatus("running", 0, DATA.decisions.length);
    const t0 = performance.now();
    let current = "connect";
    try {
      step("connect", "active", "");
      const c = await registry();
      const block = await retry(async () => (await getProvider()).getBlockNumber());
      step("connect", "done", `block ${block.toLocaleString("en-US")}`);
      $("step-connect").title = `Read through ${rpcHost}`;

      current = "read";
      step("read", "active", "");
      const count = Number(await retry(() => c.getCommitmentCount()));
      const n = Math.min(count, DATA.decisions.length);
      step("hash", "active", "");
      step("sign", "active", "");

      let read = 0, hashOk = 0, sigOk = 0, checked = 0;
      const queue = [...Array(n).keys()];
      const worker = async () => {
        while (queue.length) {
          const i = queue.shift();
          const chip = $(`chip-${i}`);
          if (chip) chip.className = "chip chip-checking";
          await checkOne(i);
          read++;
          checked++;
          if (results[i].hashOk) hashOk++;
          if (results[i].signerOk) sigOk++;
          step("read", "active", `${read} of ${n}`);
          step("hash", "active", `${hashOk} of ${checked} match`);
          step("sign", "active", `${sigOk} of ${checked} by the ChainProof key`);
          setNavStatus("running", checked, n);
        }
      };
      current = "read";
      await Promise.all([worker(), worker(), worker()]);

      const allGood = hashOk === n && sigOk === n;
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      step("read", "done", `${n} of ${n}${count !== n ? ` (the contract holds ${count})` : ""}`);
      step("hash", hashOk === n ? "done" : "bad", `${hashOk} of ${n} match`);
      step("sign", sigOk === n ? "done" : "bad", `${sigOk} of ${n} by ${short(DATA.attester, 4)}`);

      const failed = n - Object.values(results).filter((r) => r.hashOk && r.signerOk).length;
      lastRun = { at: new Date().toISOString(), block, count, n, hashes: hashOk, sigs: sigOk, secs: Number(secs) };
      $("report-btn").hidden = false;
      const failedBtn = document.querySelector('[data-filter="failed"]');
      failedBtn.disabled = false;
      failedBtn.title = "";
      failedBtn.textContent = `Failed checks (${failed})`;
      if (!allGood) setFilter("failed");
      setNavStatus(allGood ? "ok" : "bad", n - failed, n);
      $("verify-result").innerHTML = allGood
        ? `<p class="result-line good">All ${n} decisions verified in ${secs} s.</p>
           <p class="muted small">Every hash your browser computed matches the one stored on Sepolia, and every
           signature recovers to the ChainProof key. Records were read through ${esc(rpcHost)}; nothing here came
           from this server except the published data.</p>`
        : `<p class="result-line bad">${failed} of ${n} decisions failed the check.</p>
           <p class="muted small">${n - hashOk} ${n - hashOk === 1 ? "hash differs" : "hashes differ"} and ${n - sigOk}
           ${n - sigOk === 1 ? "signature doesn't" : "signatures don't"} recover to the ChainProof key. The table below now shows only the failures.</p>`;
      btn.textContent = "Verify again";
    } catch (err) {
      console.error(err);
      step(current, "bad", "failed");
      setNavStatus("error");
      $("verify-result").innerHTML = `<p class="result-line bad">${esc(err.message || "Verification failed.")}</p>`;
      btn.textContent = "Try again";
    } finally {
      running = false;
      btn.disabled = false;
      if (openRows.size) openRows.forEach(renderDetail);
      updateTamper();
    }
  }

  // The status badge in the sticky header. It shows only once the hero's
  // Verify button has scrolled out of view, so there is never a duplicate.
  let navState = "idle";
  function setNavStatus(state, done, n) {
    navState = state;
    const el = $("nav-status");
    el.className = `nav-status nav-${state}`;
    el.disabled = state === "running";
    el.textContent = {
      idle: `Verify all ${DATA.decisions.length}`,
      running: `Verifying ${done}/${n}`,
      ok: `✓ ${done}/${n} verified`,
      bad: `✕ ${n - done} of ${n} failed`,
      error: "Couldn't reach Sepolia · retry",
    }[state];
  }

  function setupNavStatus() {
    const el = $("nav-status");
    setNavStatus("idle");
    el.addEventListener("click", () => {
      if (navState === "idle" || navState === "error") {
        verifyAll();
      }
      if (navState === "bad") {
        $("decisions").scrollIntoView({ behavior: "smooth" });
      } else {
        $("verify-btn").scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
    if (!("IntersectionObserver" in window)) {
      el.hidden = false;
      return;
    }
    new IntersectionObserver(([entry]) => {
      el.hidden = entry.isIntersecting;
    }).observe($("verify-btn"));
  }

  function downloadReport() {
    if (!lastRun) return;
    const report = {
      generated_at: lastRun.at,
      generated_by: "ChainProof dashboard, in the visitor's browser",
      chain_id: DATA.chain_id,
      rpc: rpcHost,
      latest_block: lastRun.block,
      elapsed_seconds: lastRun.secs,
      contract: DATA.contract,
      expected_attester: DATA.attester,
      onchain_record_count: lastRun.count,
      summary: { checked: lastRun.n, hashes_matched: lastRun.hashes, signatures_valid: lastRun.sigs },
      decisions: DATA.decisions.map((d) => {
        const r = results[d.index] || {};
        const oc = onchain[d.index] || {};
        return {
          index: d.index,
          timestamp: d.payload.timestamp,
          action: d.payload.action,
          canonical_json: d.canonical,
          keccak256_computed: r.recomputed || null,
          keccak256_onchain: oc.hash || null,
          hash_match: r.hashOk ?? null,
          recovered_signer: r.recovered || null,
          signer_ok: r.signerOk ?? null,
          tx_hash: d.tx_hash,
          block_number: d.block_number,
        };
      }),
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `chainproof-verification-${lastRun.at.slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // --------------------------------------------------------------- table
  function statusCell(i) {
    const r = results[i];
    if (!r) return `<span class="status status-pending">Not checked</span>`;
    if (r.hashOk && r.signerOk) return `<span class="status status-good">Verified</span>`;
    if (!r.hashOk) return `<span class="status status-bad">Hash differs</span>`;
    return `<span class="status status-bad">Bad signature</span>`;
  }

  function renderTable() {
    $("decision-rows").innerHTML = DATA.decisions
      .map((d) => {
        const p = d.payload;
        return `
        <tr id="row-${d.index}" class="decision-row${d.index >= VISIBLE_ROWS ? " extra" : ""}">
          <td class="mono">${d.index}</td>
          <td>${esc(fmtDate(p.timestamp))}</td>
          <td><span class="role role-${p.role === "ENTRY" ? "entry" : "exit"}">${p.role === "ENTRY" ? "Entry" : "Exit"}</span> ${esc(actionLabel(p.action))}</td>
          <td class="num">${usd(p.price)}</td>
          <td>${votesCell(p)}</td>
          <td id="status-${d.index}">${statusCell(d.index)}</td>
          <td>${d.tx_hash ? `<a class="tx-link" href="${EXPLORER}/tx/${esc(d.tx_hash)}" target="_blank" rel="noreferrer">${esc(short(d.tx_hash, 4))}</a>` : "–"}</td>
          <td class="num"><button class="link-button" aria-expanded="false" aria-controls="detail-${d.index}" data-toggle="${d.index}">Details</button></td>
        </tr>
        <tr id="detail-${d.index}" class="detail-row${d.index >= VISIBLE_ROWS ? " extra" : ""}" hidden><td colspan="8"></td></tr>`;
      })
      .join("");
    const toggle = $("rows-toggle");
    if (DATA.decisions.length > VISIBLE_ROWS) {
      toggle.hidden = false;
      toggle.textContent = `Show all ${DATA.decisions.length} decisions`;
      toggle.addEventListener("click", () => {
        const collapsed = $("decisions-table").classList.toggle("collapsed");
        toggle.textContent = collapsed ? `Show all ${DATA.decisions.length} decisions` : `Show the first ${VISIBLE_ROWS} only`;
      });
    }
    $("decision-rows").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-toggle]");
      if (!btn) return;
      const i = Number(btn.dataset.toggle);
      setDetail(i, $(`detail-${i}`).hidden);
    });
    document.querySelectorAll("[data-filter]").forEach((b) => b.addEventListener("click", () => setFilter(b.dataset.filter)));
    updateFilterCount();
  }

  const VOTE_KEYS = [
    ["ind_rsi_signal", "RSI"],
    ["ind_macd_signal", "MACD"],
    ["ind_ma_signal", "SMA"],
    ["ind_bb_signal", "BB"],
  ];
  function votesCell(p) {
    const ind = p.indicators || {};
    return `<span class="votes">${VOTE_KEYS.filter(([k]) => k in ind)
      .map(([k, label]) => {
        const v = String(ind[k]);
        const cls = v === "BUY" ? "vote-buy" : v === "SELL" ? "vote-sell" : "vote-hold";
        return `<span class="vote ${cls}" title="${label}: ${esc(v)}">${label}<span class="sr-only"> ${esc(v)}</span></span>`;
      })
      .join("")}</span>`;
  }

  function setDetail(i, open) {
    const row = $(`detail-${i}`);
    const btn = document.querySelector(`[data-toggle="${i}"]`);
    row.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
    btn.textContent = open ? "Hide" : "Details";
    if (open) {
      openRows.add(i);
      renderDetail(i);
    } else {
      openRows.delete(i);
    }
  }

  // Open a decision's details, make sure its row is visible, and scroll to it.
  function focusDecision(i, updateUrl = true) {
    if (!DATA.decisions[i]) return;
    const row = $(`row-${i}`);
    if (row.classList.contains("filtered-out")) setFilter("all");
    if (i >= VISIBLE_ROWS && $("decisions-table").classList.contains("collapsed")) $("rows-toggle").click();
    setDetail(i, true);
    if (updateUrl) history.replaceState(null, "", `#d-${i}`);
    row.scrollIntoView({ behavior: "smooth", block: "center" });
    row.classList.add("flash");
    setTimeout(() => row.classList.remove("flash"), 1600);
  }

  function rowMatches(i) {
    const p = DATA.decisions[i].payload;
    const r = results[i];
    if (filter === "entry") return p.role === "ENTRY";
    if (filter === "exit") return p.role === "EXIT";
    if (filter === "failed") return Boolean(r) && !(r.hashOk && r.signerOk);
    return true;
  }

  function setFilter(f) {
    filter = f;
    document.querySelectorAll("[data-filter]").forEach((b) => {
      const on = b.dataset.filter === f;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    const table = $("decisions-table");
    table.classList.toggle("filtering", f !== "all");
    DATA.decisions.forEach((d) => {
      const hide = !rowMatches(d.index);
      $(`row-${d.index}`).classList.toggle("filtered-out", hide);
      $(`detail-${d.index}`).classList.toggle("filtered-out", hide);
    });
    $("rows-toggle").hidden = f !== "all" || DATA.decisions.length <= VISIBLE_ROWS;
    updateFilterCount();
  }

  function updateFilterCount() {
    const shown = DATA.decisions.filter((d) => rowMatches(d.index)).length;
    $("filter-count").textContent = filter === "all" ? "" : `${shown} of ${DATA.decisions.length} shown`;
    const empty = $("filter-empty");
    if (shown === 0 && !empty) {
      $("decision-rows").insertAdjacentHTML("beforeend", `<tr id="filter-empty"><td colspan="8" class="muted">Nothing to show. Every checked decision passed.</td></tr>`);
    } else if (shown > 0 && empty) {
      empty.remove();
    }
  }

  function renderLedger() {
    $("ledger").innerHTML = DATA.decisions
      .map((d) => {
        const hash = hasEthers() ? `, hash ${hashOf(d.canonical).toLowerCase().slice(0, 10)}…` : "";
        return `<li><button type="button" id="chip-${d.index}" class="chip chip-wait" data-focus="${d.index}"
          title="#${d.index} ${esc(actionLabel(d.payload.action))}, ${esc(fmtDate(d.payload.timestamp))}${hash}"
          aria-label="Decision ${d.index}: ${esc(actionLabel(d.payload.action))} on ${esc(fmtDate(d.payload.timestamp))}. Show details.">${d.index}</button></li>`;
      })
      .join("");
    $("ledger").addEventListener("click", (e) => {
      const b = e.target.closest("[data-focus]");
      if (b) focusDecision(Number(b.dataset.focus));
    });
  }

  function renderRow(i) {
    const cell = $(`status-${i}`);
    if (cell) cell.innerHTML = statusCell(i);
    const chip = $(`chip-${i}`);
    const r = results[i];
    if (chip && r) chip.className = `chip ${r.hashOk && r.signerOk ? "chip-ok" : "chip-bad"}`;
    if (openRows.has(i)) renderDetail(i);
  }

  function renderDetail(i) {
    const d = DATA.decisions[i];
    const oc = onchain[i];
    const r = results[i];
    const recomputed = hashOf(d.canonical).toLowerCase();
    const match = oc ? recomputed === oc.hash : null;
    $(`detail-${i}`).firstElementChild.innerHTML = `
      <div class="detail">
        <div class="detail-col">
          <h4>What was hashed</h4>
          <pre class="payload">${esc(JSON.stringify(d.payload, null, 2))}</pre>
          <details>
            <summary>Exact bytes (sorted keys, no spaces)</summary>
            <code class="canonical">${esc(d.canonical)}</code>
          </details>
        </div>
        <div class="detail-col">
          <h4>The check</h4>
          <dl class="proof">
            <dt>keccak256 of those bytes, computed in your browser</dt>
            <dd><code class="hash">${recomputed}</code> ${copyBtn(recomputed)}</dd>
            <dt>Hash stored on Sepolia</dt>
            <dd>${oc ? `<code class="hash">${oc.hash}</code> ${copyBtn(oc.hash)}` : `<span class="muted">Press “Verify” above to read it from the chain.</span>`}</dd>
            ${match === null ? "" : `<dd class="${match ? "good" : "bad"}">${match ? "Same" : "Different"}</dd>`}
            <dt>Signed by</dt>
            <dd>${
              r && r.recovered
                ? `<code class="hash">${r.recovered}</code> ${r.signerOk ? '<span class="good">(the ChainProof key)</span>' : '<span class="bad">(not the ChainProof key)</span>'}`
                : `<span class="muted">Recovered after verification.</span>`
            }</dd>
            <dt>Recorded in</dt>
            <dd>${
              d.tx_hash
                ? `<a href="${EXPLORER}/tx/${esc(d.tx_hash)}" target="_blank" rel="noreferrer">transaction ${esc(short(d.tx_hash))}</a>${d.block_number ? `, block ${d.block_number.toLocaleString("en-US")}` : ""}`
                : "–"
            }</dd>
          </dl>
          <p class="detail-links">
            ${copyBtn(`${location.origin}${location.pathname}#d-${i}`, "Copy link to this decision")}
            ${copyBtn(d.canonical, "Copy exact bytes")}
          </p>
        </div>
      </div>`;
  }

  // --------------------------------------------------------- price chart
  function renderChart() {
    const ds = DATA.decisions;
    // Drawn at the container's own width so axis text stays at its real size
    const W = Math.max(320, Math.round($("price-chart").clientWidth || 960));
    const H = W < 600 ? 220 : 260, M = { t: 16, r: 12, b: 34, l: W < 600 ? 52 : 72 };
    const PW = W - M.l - M.r, PH = H - M.t - M.b;
    const prices = ds.map((d) => d.payload.price);
    let lo = Math.min(...prices), hi = Math.max(...prices);
    const pad = (hi - lo) * 0.1 || 1;
    lo -= pad;
    hi += pad;
    const x = (i) => M.l + (ds.length === 1 ? PW / 2 : (i / (ds.length - 1)) * PW);
    const y = (v) => M.t + PH - ((v - lo) / (hi - lo)) * PH;
    const ticks = [lo + pad, (lo + hi) / 2, hi - pad];
    const line = ds.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d.payload.price).toFixed(1)}`).join("");
    const dots = ds
      .map(
        (d, i) => `<g class="pt" data-i="${i}" tabindex="0" role="button" aria-label="Decision ${i}: ${esc(actionLabel(d.payload.action))} at ${usd(d.payload.price)} on ${esc(fmtDate(d.payload.timestamp))}. Open details.">
          <circle class="hit" cx="${x(i).toFixed(1)}" cy="${y(d.payload.price).toFixed(1)}" r="13"/>
          <circle class="${d.payload.role === "ENTRY" ? "pt-entry" : "pt-exit"}" cx="${x(i).toFixed(1)}" cy="${y(d.payload.price).toFixed(1)}" r="5"/>
        </g>`
      )
      .join("");
    const first = fmtDate(ds[0].payload.timestamp), last = fmtDate(ds[ds.length - 1].payload.timestamp);
    $("price-chart").innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="BTC-USD price at each of the ${ds.length} decisions, ${first} to ${last}.">
        ${ticks
          .map(
            (t) => `<line class="grid" x1="${M.l}" x2="${M.l + PW}" y1="${y(t)}" y2="${y(t)}"/>
                    <text class="tick" x="${M.l - 10}" y="${y(t) + 4}" text-anchor="end">${"$" + Math.round(t / 1000) + "k"}</text>`
          )
          .join("")}
        <line class="axis" x1="${M.l}" x2="${M.l + PW}" y1="${M.t + PH}" y2="${M.t + PH}"/>
        <text class="tick" x="${M.l}" y="${H - 8}">${esc(first)}</text>
        <text class="tick" x="${M.l + PW}" y="${H - 8}" text-anchor="end">${esc(last)}</text>
        <path class="price-line" d="${line}"/>
        ${dots}
      </svg>`;
    bindTips(
      $("price-chart").querySelector("svg"),
      (i) => {
        const p = ds[i].payload;
        const r = results[i];
        return [
          usd(p.price),
          [
            `#${i} · ${p.role === "ENTRY" ? "Entry" : "Exit"}: ${actionLabel(p.action)}`,
            fmtDate(p.timestamp),
            r ? (r.hashOk && r.signerOk ? "Verified on-chain" : "Check failed") : "Not checked yet",
            "Click for details",
          ],
        ];
      },
      (i) => focusDecision(i)
    );
  }

  // --------------------------------------------------------------- trades
  function buildTrades() {
    const ds = DATA.decisions;
    const trades = [];
    for (let i = 0; i < ds.length - 1; i++) {
      const a = ds[i].payload, b = ds[i + 1].payload;
      if (a.role !== "ENTRY" || b.role !== "EXIT") continue;
      const days = Math.round((new Date(b.timestamp.replace(" ", "T")) - new Date(a.timestamp.replace(" ", "T"))) / 86400000);
      trades.push({ n: trades.length + 1, entry: i, exit: i + 1, a, b, days, ret: (b.price - a.price) / a.price });
    }
    return trades;
  }

  const pct = (r, digits = 1) => `${r >= 0 ? "+" : "−"}${Math.abs(r * 100).toFixed(digits)}%`;

  function renderTrades() {
    const trades = buildTrades();
    if (!trades.length) {
      $("trades").hidden = true;
      return;
    }
    $("trade-count").textContent = trades.length;
    const wins = trades.filter((t) => t.ret > 0);
    const avg = trades.reduce((s, t) => s + t.ret, 0) / trades.length;
    const best = trades.reduce((m, t) => (t.ret > m.ret ? t : m));
    const worst = trades.reduce((m, t) => (t.ret < m.ret ? t : m));
    const avgDays = trades.reduce((s, t) => s + t.days, 0) / trades.length;
    const stat = (label, value, sub) =>
      `<div class="stat"><span class="stat-label">${label}</span><span class="stat-value">${value}</span>${sub ? `<span class="stat-sub">${sub}</span>` : ""}</div>`;
    $("trade-stats").innerHTML = [
      stat("Winning trades", `${wins.length} of ${trades.length}`, `${Math.round((wins.length / trades.length) * 100)}% win rate`),
      stat("Average trade", pct(avg, 2), `held ${avgDays.toFixed(1)} days on average`),
      stat("Best trade", pct(best.ret), `trade ${best.n}, ${actionLabel(best.b.action).toLowerCase()}`),
      stat("Worst trade", pct(worst.ret), `trade ${worst.n}, ${actionLabel(worst.b.action).toLowerCase()}`),
    ].join("");

    $("trade-rows").innerHTML = trades
      .map(
        (t) => `<tr>
          <td>${t.n}</td>
          <td><a href="#d-${t.entry}" data-focus="${t.entry}">${esc(fmtDate(t.a.timestamp))}</a></td>
          <td><a href="#d-${t.exit}" data-focus="${t.exit}">${esc(fmtDate(t.b.timestamp))}</a></td>
          <td class="num">${t.days}</td>
          <td class="num">${usd(t.a.price)}</td>
          <td class="num">${usd(t.b.price)}</td>
          <td>${esc(actionLabel(t.b.action))}</td>
          <td class="num ${t.ret >= 0 ? "good" : "bad"}">${pct(t.ret)}</td>
        </tr>`
      )
      .join("");
    $("trade-rows").addEventListener("click", (e) => {
      const a = e.target.closest("[data-focus]");
      if (!a) return;
      e.preventDefault();
      focusDecision(Number(a.dataset.focus));
    });

    drawTradeChart(trades, best, worst, wins);
    let lastW = $("trade-chart").clientWidth;
    window.addEventListener("resize", () => {
      const w = $("trade-chart").clientWidth;
      if (Math.abs(w - lastW) > 24) {
        lastW = w;
        drawTradeChart(trades, best, worst, wins);
      }
    });
  }

  function drawTradeChart(trades, best, worst, wins) {
    // Per-trade return bars around a zero baseline. Direction carries the sign,
    // so one hue is enough; values are in the table below for every bar.
    // Drawn at the container's own width so text stays at its real size.
    const W = Math.max(320, Math.round($("trade-chart").clientWidth || 960));
    const H = W < 600 ? 200 : 220, M = { t: 22, r: 8, b: 30, l: 48 };
    const PW = W - M.l - M.r, PH = H - M.t - M.b;
    const max = Math.max(...trades.map((t) => Math.abs(t.ret))) * 1.15;
    const y = (v) => M.t + PH / 2 - (v / max) * (PH / 2);
    const slot = PW / trades.length;
    const bw = Math.max(6, slot - 2 - Math.min(14, slot * 0.35));
    const r = Math.min(4, bw / 2);
    const bar = (t, i) => {
      const x0 = M.l + i * slot + (slot - bw) / 2;
      const y0 = y(0), y1 = y(t.ret);
      const h = Math.abs(y1 - y0);
      const rr = Math.min(r, h);
      // Rounded only at the data end, square on the baseline
      const d = t.ret >= 0
        ? `M${x0},${y0}V${y1 + rr}Q${x0},${y1} ${x0 + rr},${y1}H${x0 + bw - rr}Q${x0 + bw},${y1} ${x0 + bw},${y1 + rr}V${y0}Z`
        : `M${x0},${y0}V${y1 - rr}Q${x0},${y1} ${x0 + rr},${y1}H${x0 + bw - rr}Q${x0 + bw},${y1} ${x0 + bw},${y1 - rr}V${y0}Z`;
      const label = t === best || t === worst
        ? `<text class="bar-label" x="${x0 + bw / 2}" y="${t.ret >= 0 ? y1 - 6 : y1 + 14}" text-anchor="middle">${pct(t.ret)}</text>`
        : "";
      return `<g class="bar" data-i="${i}" tabindex="0" role="button" aria-label="Trade ${t.n}: ${pct(t.ret)} over ${t.days} days. Open the entry decision.">
        <rect class="hit" x="${M.l + i * slot}" y="${M.t}" width="${slot}" height="${PH}"/>
        <path class="bar-fill" d="${d}"/>${label}
        <text class="tick" x="${x0 + bw / 2}" y="${H - 10}" text-anchor="middle">${t.n}</text>
      </g>`;
    };
    const ticks = [max / 1.15, 0, -max / 1.15].map((v) => Math.round(v * 100) / 100);
    $("trade-chart").innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Return of each of the ${trades.length} trades. ${wins.length} were gains.">
        ${ticks
          .map(
            (t) => `<line class="${t === 0 ? "axis" : "grid"}" x1="${M.l}" x2="${M.l + PW}" y1="${y(t)}" y2="${y(t)}"/>
                    <text class="tick" x="${M.l - 10}" y="${y(t) + 4}" text-anchor="end">${t === 0 ? "0%" : pct(t, 0)}</text>`
          )
          .join("")}
        ${trades.map(bar).join("")}
        <text class="tick" x="${M.l}" y="${M.t - 8}">Return per trade</text>
      </svg>`;
    bindTips(
      $("trade-chart").querySelector("svg"),
      (i) => {
        const t = trades[i];
        return [pct(t.ret, 2), [`Trade ${t.n} · ${t.days} day${t.days === 1 ? "" : "s"}`, `${usd(t.a.price)} → ${usd(t.b.price)}`, `${fmtDate(t.a.timestamp)} to ${fmtDate(t.b.timestamp)}`, `Exit: ${actionLabel(t.b.action)}`]];
      },
      (i) => focusDecision(trades[i].entry)
    );
  }

  // ---------------------------------------------------------- tamper lab
  const tamper = { index: 0, edited: null };

  function fieldDefs(p) {
    const defs = [
      { key: "price", label: "BTC price", kind: "number", get: (o) => o.price, set: (o, v) => (o.price = v) },
      { key: "action", label: "Decision", kind: "select", options: ACTIONS, get: (o) => o.action, set: (o, v) => (o.action = v) },
      { key: "signal_strength", label: "Signal strength", kind: "number", get: (o) => o.signal_strength, set: (o, v) => (o.signal_strength = v) },
      { key: "overall_signal", label: "Overall signal", kind: "select", options: SIGNALS, get: (o) => o.overall_signal, set: (o, v) => (o.overall_signal = v) },
    ];
    const indLabel = { ind_rsi_signal: "RSI vote", ind_macd_signal: "MACD vote", ind_ma_signal: "SMA 20/50 vote", ind_bb_signal: "Bollinger vote" };
    Object.keys(p.indicators || {}).sort().forEach((k) => {
      defs.push({
        key: k,
        label: indLabel[k] || k,
        kind: typeof p.indicators[k] === "number" ? "number" : "select",
        options: SIGNALS,
        get: (o) => o.indicators[k],
        set: (o, v) => (o.indicators[k] = v),
      });
    });
    [["stop_loss", "Stop-loss"], ["take_profit", "Take-profit"], ["position_size", "Position size"]].forEach(([k, label]) => {
      defs.push({ key: k, label, kind: "number", get: (o) => o.risk_params[k], set: (o, v) => (o.risk_params[k] = v) });
    });
    return defs;
  }

  function setupTamper() {
    $("tamper-pick").innerHTML = DATA.decisions
      .map((d) => `<option value="${d.index}">#${d.index} ${esc(actionLabel(d.payload.action))}, ${esc(fmtDate(d.payload.timestamp))}</option>`)
      .join("");
    $("tamper-pick").addEventListener("change", (e) => loadTamper(Number(e.target.value)));
    $("tamper-reset").addEventListener("click", () => loadTamper(tamper.index));
    $("tamper-fields").addEventListener("input", onTamperInput);
    $("tamper-fields").addEventListener("click", (e) => {
      const b = e.target.closest("[data-revert]");
      if (!b) return;
      const d = DATA.decisions[tamper.index];
      const f = fieldDefs(d.payload).find((x) => x.key === b.dataset.revert);
      setField(f.key, f.get(d.payload));
      $(`t-${f.key}`).focus();
    });
    document.querySelectorAll("[data-exp]").forEach((b) =>
      b.addEventListener("click", () => {
        const p = tamper.edited;
        const flip = (v) => (v === "BUY" ? "SELL" : "BUY");
        if (b.dataset.exp === "price") setField("price", Math.round((p.price + 1) * 1e8) / 1e8);
        if (b.dataset.exp === "cent") setField("price", Math.round((p.price + 0.01) * 1e8) / 1e8);
        if (b.dataset.exp === "vote" && p.indicators && "ind_rsi_signal" in p.indicators) setField("ind_rsi_signal", flip(p.indicators.ind_rsi_signal));
        if (b.dataset.exp === "stop") setField("stop_loss", p.risk_params.stop_loss === 0.04 ? 0.03 : 0.04);
      })
    );
    loadTamper(0);
  }

  function loadTamper(i) {
    tamper.index = i;
    const d = DATA.decisions[i];
    tamper.edited = JSON.parse(JSON.stringify(d.payload));
    const defs = fieldDefs(d.payload);
    $("tamper-fields").innerHTML = defs
      .map((f) => {
        const v = f.get(d.payload);
        const input =
          f.kind === "select"
            ? `<select id="t-${f.key}" data-key="${f.key}">${[...new Set([...(f.options || []), v])]
                .map((o) => `<option ${o === v ? "selected" : ""}>${esc(o)}</option>`)
                .join("")}</select>`
            : `<input id="t-${f.key}" data-key="${f.key}" inputmode="decimal" autocomplete="off" spellcheck="false" value="${esc(v)}" />`;
        return `<div class="field" data-field="${f.key}">
          <label class="field-label" for="t-${f.key}">${esc(f.label)}</label>${input}
          <span class="field-was" hidden></span>
        </div>`;
      })
      .join("");

    // The serializer must reproduce the published bytes before edits mean anything.
    const faithful = pyJson(d.payload) === d.canonical;
    $("tamper-note").textContent = faithful
      ? "Hashes update as you type. Nothing you do here touches the chain."
      : "This decision contains a value the in-browser serializer can't reproduce exactly, so editing is turned off for it.";
    $("tamper-fields").querySelectorAll("input,select").forEach((el) => (el.disabled = !faithful));
    document.querySelectorAll("[data-exp]").forEach((b) => (b.disabled = !faithful));

    $("tamper-onchain").textContent = onchain[i] ? onchain[i].hash : "Reading from Sepolia…";
    if (!onchain[i]) {
      fetchCommitment(i)
        .then(() => tamper.index === i && updateTamper())
        .catch(() => {
          if (tamper.index === i) $("tamper-onchain").textContent = "Couldn't reach Sepolia. Try again in a moment.";
        });
    }
    updateTamper();
  }

  // Put a value into a tamper field as if the visitor had typed it
  function setField(key, value) {
    const el = $(`t-${key}`);
    if (!el || el.disabled) return;
    el.value = String(value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // Show where two hashes differ, character by character
  function diffHash(edited, stored) {
    if (!stored || stored.length !== edited.length) return esc(edited);
    let out = "", same = 0;
    for (let k = 0; k < edited.length; k++) {
      const ch = esc(edited[k]);
      if (k < 2 || edited[k] === stored[k]) {
        out += ch;
        if (k >= 2) same++;
      } else {
        out += `<mark class="hx">${ch}</mark>`;
      }
    }
    return { html: out, differ: edited.length - 2 - same };
  }

  function fmtField(key, v) {
    if (key === "price") return usd(v);
    if (key === "stop_loss" || key === "take_profit" || key === "position_size") return `${+(v * 100).toFixed(4)}%`;
    return String(v);
  }

  function onTamperInput(e) {
    const el = e.target;
    const key = el.dataset.key;
    if (!key) return;
    const d = DATA.decisions[tamper.index];
    const f = fieldDefs(d.payload).find((x) => x.key === key);
    if (f.kind === "number") {
      const n = Number(el.value.trim());
      const valid = el.value.trim() !== "" && Number.isFinite(n);
      el.classList.toggle("invalid", !valid);
      if (!valid) return;
      f.set(tamper.edited, n);
    } else {
      f.set(tamper.edited, el.value);
    }
    updateTamper();
  }

  function updateTamper() {
    if (!DATA || !tamper.edited) return;
    const i = tamper.index;
    const d = DATA.decisions[i];
    const editedHash = hashOf(pyJson(tamper.edited)).toLowerCase();
    const oc = onchain[i];
    if (oc) $("tamper-onchain").textContent = oc.hash;
    const diff = oc ? diffHash(editedHash, oc.hash) : null;
    if (diff && typeof diff === "object") {
      $("tamper-edited").innerHTML = diff.html;
      $("tamper-diff").textContent = diff.differ === 0
        ? "Identical to the stored hash."
        : `${diff.differ} of 64 characters differ.`;
    } else {
      $("tamper-edited").textContent = editedHash;
      $("tamper-diff").textContent = "";
    }

    const changed = fieldDefs(d.payload)
      .filter((f) => f.get(d.payload) !== f.get(tamper.edited))
      .map((f) => f.label);
    $("tamper-fields").querySelectorAll("[data-key]").forEach((el) => {
      const f = fieldDefs(d.payload).find((x) => x.key === el.dataset.key);
      const field = el.closest(".field");
      const isChanged = f.get(d.payload) !== f.get(tamper.edited);
      field.classList.toggle("changed", isChanged);
      const was = field.querySelector(".field-was");
      was.hidden = !isChanged;
      if (isChanged) {
        was.innerHTML = `Recorded: <strong>${esc(fmtField(f.key, f.get(d.payload)))}</strong>
          <button type="button" class="link-button" data-revert="${f.key}">Undo</button>`;
      }
    });
    $("tamper-reset").disabled = changed.length === 0;

    const verdict = $("tamper-verdict");
    if (!oc) {
      verdict.className = "verdict";
      verdict.textContent = "";
      return;
    }
    if (editedHash === oc.hash) {
      verdict.className = "verdict good";
      verdict.textContent = changed.length
        ? "Matches the stored hash again."
        : "Matches the stored hash. This is the decision as it was recorded.";
    } else {
      verdict.className = "verdict bad";
      const list = changed.length > 1 ? `${changed.slice(0, -1).join(", ")} and ${changed[changed.length - 1]}` : changed[0];
      verdict.textContent = `Doesn't match. You changed ${list}, and the stored record can't be changed, so the edit shows up.`;
    }
  }

  // --------------------------------------------------------- performance
  function renderPerformance() {
    $("perf-rows").innerHTML = DATA.performance
      .map(
        (p) => `<tr>
          <td>${esc(p.symbol)}${p.symbol === "BTC-USD" ? ' <span class="muted small">(on-chain)</span>' : ""}</td>
          <td class="num ${p.return_pct >= 0 ? "good" : "bad"}">${p.return_pct >= 0 ? "+" : "−"}${Math.abs(p.return_pct).toFixed(1)}%</td>
          <td class="num">${p.win_rate_pct.toFixed(0)}%</td>
          <td class="num">${p.sharpe.toFixed(2)}</td>
          <td class="num">${Math.round(p.stop_loss * 100)}% / ${Math.round(p.take_profit * 100)}%</td>
        </tr>`
      )
      .join("");
  }

  // -------------------------------------------------------------- ERC-8004
  async function renderErc8004() {
    const e = DATA.erc8004;
    const addr = (a) => `<a href="${EXPLORER}/address/${a}" target="_blank" rel="noreferrer"><code>${short(a)}</code></a>`;
    $("erc-facts").innerHTML = `
      <div><dt>Agent ID</dt><dd><a href="${EXPLORER}/tx/${e.registration_tx}" target="_blank" rel="noreferrer">${e.agent_id}</a></dd></div>
      <div><dt>Identity Registry (official)</dt><dd>${addr(e.identity_registry)}</dd></div>
      <div><dt>Validation Registry (mine)</dt><dd>${addr(e.validation_registry)}</dd></div>
      <div><dt>Validator (mine)</dt><dd>${addr(e.validator)}</dd></div>
      <div><dt>Agent card</dt><dd><a href="${e.agent_card}" target="_blank" rel="noreferrer">agent.json</a></dd></div>`;

    try {
      const provider = await getProvider();
      const reg = new ethers.Contract(e.validation_registry, VALIDATION_ABI, provider);
      const requestHash = hashOf(DATA.decisions[0].canonical);
      const s = await retry(() => reg.getValidationStatus(requestHash));
      const when = new Date(Number(s[5]) * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
      $("erc-live").innerHTML = `
        Decision #0 has a validation record on-chain. Validator ${addr(s[0])} gave it
        <strong>${Number(s[2])} out of 100</strong> with the tag <code>${esc(s[4])}</code>, last updated ${esc(when)}.
        See the <a href="${EXPLORER}/tx/${e.request_tx}" target="_blank" rel="noreferrer">request</a> and
        <a href="${EXPLORER}/tx/${e.verdict_tx}" target="_blank" rel="noreferrer">verdict</a> transactions.
        A score of 100 means re-running the unmodified strategy reproduced the same decision. It says nothing about profit.`;
    } catch (err) {
      console.error(err);
      $("erc-live").textContent = "Couldn't read the validation record from Sepolia right now. Reload to try again.";
    }
  }

  // ----------------------------------------------------------------- init
  async function init() {
    try {
      const res = await fetch("/api/data");
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      DATA = await res.json();
    } catch (err) {
      console.error(err);
      $("decision-rows").innerHTML = `<tr><td colspan="7" class="bad">Couldn't load the published decisions. Reload the page to try again.</td></tr>`;
      return;
    }
    // The published data needs no library: show it even if ethers.js can't load
    renderLedger();
    renderChart();
    let chartW = $("price-chart").clientWidth;
    window.addEventListener("resize", () => {
      const w = $("price-chart").clientWidth;
      if (Math.abs(w - chartW) > 24) {
        chartW = w;
        renderChart();
      }
    });
    renderTable();
    renderTrades();
    renderPerformance();
    $("report-btn").addEventListener("click", downloadReport);
    const deep = /^#d-(\d+)$/.exec(location.hash);
    if (deep) focusDecision(Number(deep[1]), false);
    window.addEventListener("hashchange", () => {
      const m = /^#d-(\d+)$/.exec(location.hash);
      if (m) focusDecision(Number(m[1]), false);
    });
    if (typeof ethers === "undefined") {
      $("verify-result").innerHTML = `<p class="result-line bad">The ethers.js library didn't load, so the browser can't verify. Check your connection or ad blocker and reload. The published decisions are shown below, and <code>python verify.py</code> runs the same check from a terminal.</p>`;
      $("tamper-onchain").textContent = "Needs ethers.js";
      return;
    }
    const n = DATA.decisions.length;
    $("verify-btn").textContent = `Verify all ${n} decisions`;
    $("verify-btn").disabled = false;
    $("verify-btn").addEventListener("click", verifyAll);
    setupTamper();
    setupNavStatus();
    renderErc8004();
  }

  init();
})();
