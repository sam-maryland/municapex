/* MuniCapex — Live FEMA Permanent Work Ledger & Dossier Engine */
(function () {
  "use strict";

  const PAGE_SIZE = 50;
  const CAT_LABELS = {
    C: "Roads & Bridges",
    D: "Water Control",
    E: "Buildings & Equipment",
    F: "Utilities",
    G: "Parks & Coastal",
  };

  let ALL_RECORDS = [];
  let FILTERED = [];
  let CURRENT_PAGE = 1;
  let ACTIVE_UID = null;
  let LAST_TRIGGER_EL = null;

  const $ = (id) => document.getElementById(id);

  function todayUtc() {
    return new Date().toISOString().slice(0, 10);
  }

  function addDays(iso, days) {
    const d = new Date((iso || "").slice(0, 10) + "T00:00:00Z");
    if (isNaN(d.getTime())) return iso || "";
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  function daysBetween(a, b) {
    return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
  }

  function computeTiming(lastOb, decl, firstOb) {
    const today = todayUtc();
    let ob = (lastOb || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ob)) ob = today;
    const daysSince = Math.max(0, daysBetween(ob, today));
    let key, label;
    if (daysSince <= 90) {
      key = "pre_rfp";
      label = "Pre-RFP Window (0–90d)";
    } else if (daysSince <= 180) {
      key = "active";
      label = "Active Procurement (91–180d)";
    } else {
      key = "execution";
      label = "Execution / Extension (180d+)";
    }
    let base = (decl || firstOb || lastOb || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) base = ob;
    const deadline = addDays(base, 548);
    return { key, label, daysSince, deadline };
  }

  function formatMoneyCompact(n) {
    const v = Number(n || 0);
    if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
    if (v >= 1e6) return "$" + (v / 1e6).toFixed(v >= 1e8 ? 0 : 1) + "M";
    if (v >= 1e3) return "$" + Math.round(v / 1e3) + "K";
    return "$" + Math.round(v).toLocaleString("en-US");
  }

  function formatMoneyExact(n) {
    return "$" + Math.round(Number(n || 0)).toLocaleString("en-US");
  }

  function fullAddress(a1, a2, city, st, zip) {
    const street = [a1, a2].filter(Boolean).join(" ");
    const cs = [city, st].filter(Boolean).join(", ");
    const combined = [street, cs].filter(Boolean).join(", ");
    return zip ? (combined + " " + zip).trim() : combined;
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function decodePayload(payload) {
    const D = payload.dicts;
    const applicants = {};
    for (const k in payload.applicants) {
      const a = payload.applicants[k];
      applicants[k] = {
        name: D.names[a[0]] || "",
        a1: D.addrs[a[1]] || "",
        a2: D.addrs[a[2]] || "",
        city: D.addrs[a[3]] || "",
        zip: D.addrs[a[4]] || "",
      };
    }
    const disasters = {};
    for (const k in payload.disasters) {
      const d = payload.disasters[k];
      disasters[k] = {
        dr_str: d[0] || ("DR-" + k),
        title: D.titles[d[1]] || "",
        decl_date: d[2] || "",
      };
    }

    const records = payload.rows.map((r) => {
      const catParts = (D.cats[r[5]] || "|").split("|");
      const a = applicants[r[1] + "|" + r[3]] || { name: r[3], a1: "", a2: "", city: "", zip: "" };
      const d = disasters[r[1]] || { dr_str: "DR-" + r[1], title: "", decl_date: "" };
      const timing = computeTiming(r[16], r[14] || d.decl_date, r[15]);
      const proj = Number(r[11] || 0);
      const fed = Number(r[12] || 0);
      const mit = Number(r[13] || 0);
      const scope = D.scopes[r[4]] || "Permanent Work Project";
      const county = D.counties[r[9]] || "Statewide";
      const state = r[10] || "";
      const applicant = a.name || r[3];
      const searchBlob = (
        applicant + " " + scope + " " + county + " " + state + " " +
        d.dr_str + " " + r[1] + " PW " + r[2] + " " + (D.trades[r[6]] || "")
      ).toLowerCase();

      return {
        uid: r[0],
        dr: r[1],
        dr_str: d.dr_str,
        decl_title: d.title || D.misc[r[17]] || "",
        decl_date: (r[14] || d.decl_date || "").slice(0, 10),
        pw: r[2],
        applicant_id: r[3],
        applicant,
        address: fullAddress(a.a1, a.a2, a.city, state, a.zip),
        scope,
        cat_code: catParts[0] || "",
        cat_name: catParts[1] || CAT_LABELS[catParts[0]] || "",
        trade: D.trades[r[6]] || "",
        size: D.misc[r[7]] || "",
        status: D.misc[r[8]] || "",
        county,
        state,
        proj,
        fed,
        mit,
        local_match: Math.max(0, proj - fed),
        last_ob: (r[16] || "").slice(0, 10),
        timing_key: timing.key,
        timing_label: timing.label,
        days_since: timing.daysSince,
        deadline: timing.deadline,
        fema_url: "https://www.fema.gov/disaster/" + r[1],
        searchBlob,
      };
    });

    return { records, lastSync: payload.last_sync || null };
  }

  function renderHeroSummary(records, lastSync) {
    let totalProj = 0;
    let totalFed = 0;
    const states = new Set();
    const entities = new Set();
    const catTotals = { C: 0, D: 0, E: 0, F: 0, G: 0 };

    for (const r of records) {
      totalProj += r.proj;
      totalFed += r.fed;
      if (r.state) states.add(r.state);
      if (r.applicant_id) entities.add(r.applicant_id);
      if (catTotals[r.cat_code] !== undefined) catTotals[r.cat_code] += r.proj;
    }

    $("stat-total-capital").textContent = formatMoneyCompact(totalProj);
    $("stat-count").textContent = records.length.toLocaleString("en-US");
    $("stat-entities").textContent = entities.size.toLocaleString("en-US");
    $("stat-states").textContent = String(states.size);
    $("stat-fed").textContent = formatMoneyCompact(totalFed);

    if (lastSync && lastSync.synced_at) {
      $("header-sync").textContent = "SYNC " + lastSync.synced_at.slice(0, 10);
    }

    const sortedCats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);
    const maxCat = sortedCats[0] ? sortedCats[0][1] : 1;
    $("breakdown-rows").innerHTML = sortedCats
      .map(([code, amt]) => {
        const pct = Math.max(2, Math.round((amt / maxCat) * 100));
        return (
          '<div class="breakdown-row">' +
            '<span class="breakdown-code">' + code + '</span>' +
            '<div class="breakdown-bar-col">' +
              '<span class="breakdown-name">' + escapeHtml(CAT_LABELS[code] || code) + '</span>' +
              '<div class="breakdown-track"><div class="breakdown-fill" style="width:' + pct + '%"></div></div>' +
            '</div>' +
            '<span class="breakdown-val">' + formatMoneyCompact(amt) + '</span>' +
          '</div>'
        );
      })
      .join("");

    // Populate state dropdown
    const stateList = Array.from(states).sort();
    const stateSel = $("state-select");
    stateSel.innerHTML =
      '<option value="">All (' + stateList.length + ')</option>' +
      stateList.map((s) => '<option value="' + s + '">' + s + '</option>').join("");
  }

  function readFiltersFromUI() {
    return {
      q: $("q-input").value.trim(),
      state: $("state-select").value,
      cat: $("cat-select").value,
      min: Number($("min-select").value || 100000),
      window: $("window-select").value,
      sort: $("sort-select").value || "date_desc",
    };
  }

  function applyFiltersFromUrl() {
    const params = new URLSearchParams(window.location.search);
    if (params.has("q")) $("q-input").value = params.get("q");
    if (params.has("state")) $("state-select").value = params.get("state");
    if (params.has("cat")) $("cat-select").value = params.get("cat");
    if (params.has("min")) $("min-select").value = params.get("min");
    if (params.has("window")) $("window-select").value = params.get("window");
    if (params.has("sort")) $("sort-select").value = params.get("sort");
    return params.get("uid") || null;
  }

  function syncUrl(f, uid) {
    const params = new URLSearchParams();
    if (f.q) params.set("q", f.q);
    if (f.state) params.set("state", f.state);
    if (f.cat) params.set("cat", f.cat);
    if (f.min > 100000) params.set("min", String(f.min));
    if (f.window) params.set("window", f.window);
    if (f.sort && f.sort !== "date_desc") params.set("sort", f.sort);
    if (uid) params.set("uid", uid);
    const qs = params.toString();
    const nextUrl = window.location.pathname + (qs ? "?" + qs : "") + window.location.hash;
    window.history.replaceState(null, "", nextUrl);
  }

  function runFilter(resetPage) {
    const f = readFiltersFromUI();
    const qLower = f.q.toLowerCase();
    const tokens = qLower ? qLower.split(/\s+/).filter(Boolean) : [];

    const hasCustom = Boolean(f.q || f.state || f.cat || f.min > 100000 || f.window || f.sort !== "date_desc");
    $("reset-filters-btn").hidden = !hasCustom;

    FILTERED = ALL_RECORDS.filter((r) => {
      if (f.state && r.state !== f.state) return false;
      if (f.cat && r.cat_code !== f.cat) return false;
      if (r.proj < f.min) return false;
      if (f.window && r.timing_key !== f.window) return false;
      if (tokens.length) {
        for (let i = 0; i < tokens.length; i++) {
          if (r.searchBlob.indexOf(tokens[i]) === -1) return false;
        }
      }
      return true;
    });

    FILTERED.sort((a, b) => {
      if (f.sort === "proj_desc") return b.proj - a.proj;
      if (f.sort === "proj_asc") return a.proj - b.proj;
      if (f.sort === "fed_desc") return b.fed - a.fed;
      if (b.last_ob !== a.last_ob) return b.last_ob < a.last_ob ? -1 : 1;
      return b.proj - a.proj;
    });

    if (resetPage) CURRENT_PAGE = 1;
    syncUrl(f, ACTIVE_UID);
    renderTable();
  }

  function renderTable() {
    const total = FILTERED.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (CURRENT_PAGE > totalPages) CURRENT_PAGE = totalPages;

    let sumProj = 0;
    let sumFed = 0;
    for (const r of FILTERED) {
      sumProj += r.proj;
      sumFed += r.fed;
    }

    $("matched-count").textContent =
      "Showing " + total.toLocaleString("en-US") + " of " + ALL_RECORDS.length.toLocaleString("en-US") + " obligations";
    $("matched-totals").textContent =
      formatMoneyCompact(sumProj) + " capital · " + formatMoneyCompact(sumFed) + " federal";

    const start = (CURRENT_PAGE - 1) * PAGE_SIZE;
    const slice = FILTERED.slice(start, start + PAGE_SIZE);
    const tbody = $("ledger-tbody");

    if (!slice.length) {
      tbody.innerHTML =
        '<tr><td colspan="6" class="table-empty">No Permanent Work obligations match these filters. Try widening the state or minimum capital threshold.</td></tr>';
    } else {
      tbody.innerHTML = slice
        .map((r) => {
          const selected = r.uid === ACTIVE_UID ? ' aria-selected="true"' : "";
          const loc = r.county ? r.county + ", " + r.state : r.state;
          return (
            '<tr tabindex="0" data-uid="' + escapeHtml(r.uid) + '"' + selected + '>' +
              '<td>' +
                '<div class="cell-applicant" title="' + escapeHtml(r.applicant) + '">' + escapeHtml(r.applicant) + '</div>' +
                '<div class="cell-scope" title="' + escapeHtml(r.scope) + '">' + escapeHtml(r.scope) + '</div>' +
                '<div class="cell-meta-mobile">' + escapeHtml(loc) + ' &middot; Cat ' + escapeHtml(r.cat_code) + ' &middot; ' + escapeHtml(r.last_ob) + '</div>' +
              '</td>' +
              '<td class="cell-loc">' +
                '<div class="cell-loc-main" title="' + escapeHtml(loc) + '">' + escapeHtml(loc) + '</div>' +
                '<div class="cell-loc-sub">' + escapeHtml(r.dr_str) + ' &middot; PW ' + escapeHtml(r.pw) + '</div>' +
              '</td>' +
              '<td class="cell-cat"><span class="cat-index" title="Category ' + escapeHtml(r.cat_code + " — " + r.cat_name) + '">' + escapeHtml(r.cat_code) + '</span></td>' +
              '<td class="cell-num cell-num-primary">' + formatMoneyExact(r.proj) + '</td>' +
              '<td class="cell-num cell-num-secondary cell-fed">' + formatMoneyExact(r.fed) + '</td>' +
              '<td class="cell-date">' + escapeHtml(r.last_ob) + '</td>' +
            '</tr>'
          );
        })
        .join("");
    }

    $("page-indicator").textContent = "Page " + CURRENT_PAGE + " of " + totalPages;
    $("prev-page-btn").disabled = CURRENT_PAGE <= 1;
    $("next-page-btn").disabled = CURRENT_PAGE >= totalPages;
  }

  function openDrawer(uid, triggerEl) {
    const rec = ALL_RECORDS.find((r) => r.uid === uid);
    if (!rec) return;

    ACTIVE_UID = uid;
    LAST_TRIGGER_EL = triggerEl || document.activeElement;
    syncUrl(readFiltersFromUI(), ACTIVE_UID);

    // Highlight selected row
    document.querySelectorAll("#ledger-tbody tr[aria-selected='true']").forEach((el) => {
      el.removeAttribute("aria-selected");
    });
    const row = document.querySelector('#ledger-tbody tr[data-uid="' + CSS.escape(uid) + '"]');
    if (row) row.setAttribute("aria-selected", "true");

    $("drawer-kicker").textContent = rec.dr_str + " · PW " + rec.pw;
    $("drawer-title").textContent = rec.applicant;
    $("drawer-scope").textContent = rec.scope;
    $("drawer-proj-amt").textContent = formatMoneyExact(rec.proj);
    $("drawer-fed-amt").textContent = formatMoneyExact(rec.fed);
    $("drawer-mit-amt").textContent = formatMoneyExact(rec.mit);
    $("drawer-local-amt").textContent = formatMoneyExact(rec.local_match);

    const facts = [
      ["Location", (rec.county ? rec.county + ", " : "") + rec.state, false],
      ["Category", "Cat " + rec.cat_code + " — " + rec.cat_name, false],
      ["Trade Focus", rec.trade || "General Infrastructure", false],
      ["Disaster", rec.dr_str + (rec.decl_title ? " — " + rec.decl_title : ""), false],
      ["Latest Obligation", rec.last_ob + " (" + rec.days_since + "d ago)", true],
      ["Timing Window", rec.timing_label, false],
      ["18-Mo. Statutory", rec.deadline, true],
      ["Project Status", [rec.size, rec.status].filter(Boolean).join(" · ") || "Active", false],
    ];
    if (rec.address) {
      facts.push(["Mailing Address", rec.address, false]);
    }

    $("drawer-facts").innerHTML = facts
      .map(
        ([k, v, isMono]) =>
          '<div class="dossier-fact"><dt>' +
          escapeHtml(k) +
          '</dt><dd' +
          (isMono ? ' class="mono"' : "") +
          ">" +
          escapeHtml(v) +
          "</dd></div>"
      )
      .join("");

    const subject =
      "One-page brief request: " + rec.applicant + " (" + rec.dr_str + ", PW " + rec.pw + ")";
    const body =
      "Please send a one-page MuniCapex brief for:\n\n" +
      "Applicant: " + rec.applicant + "\n" +
      "Location: " + (rec.county ? rec.county + ", " : "") + rec.state + "\n" +
      "Scope: " + rec.scope + "\n" +
      "Project Capital: " + formatMoneyExact(rec.proj) + "\n" +
      "FEMA Record: " + rec.dr_str + ", PW " + rec.pw + " (latest obligation " + rec.last_ob + ")\n";

    $("drawer-brief-link").href =
      "mailto:hello@municapex.com?subject=" + encodeURIComponent(subject) + "&body=" + encodeURIComponent(body);
    $("drawer-fema-link").href = rec.fema_url;

    // Reset copy button state
    $("copy-icon-wrap").classList.remove("is-copied");
    $("drawer-copy-label").textContent = "Copy citation";
    $("drawer-copy-btn").dataset.citation =
      rec.applicant + " — " + rec.scope + " | " + formatMoneyExact(rec.proj) +
      " (" + rec.dr_str + ", PW " + rec.pw + ", latest obligation " + rec.last_ob + ") — via municapex.com";

    const backdrop = $("drawer-backdrop");
    const drawer = $("dossier-drawer");
    backdrop.hidden = false;
    drawer.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => {
      backdrop.classList.add("is-open");
      drawer.classList.add("is-open");
    });
    $("drawer-close-btn").focus();
  }

  function closeDrawer() {
    if (!ACTIVE_UID) return;
    ACTIVE_UID = null;
    syncUrl(readFiltersFromUI(), null);

    document.querySelectorAll("#ledger-tbody tr[aria-selected='true']").forEach((el) => {
      el.removeAttribute("aria-selected");
    });

    const backdrop = $("drawer-backdrop");
    const drawer = $("dossier-drawer");
    backdrop.classList.remove("is-open");
    drawer.classList.remove("is-open");
    drawer.setAttribute("aria-hidden", "true");

    window.setTimeout(() => {
      if (!ACTIVE_UID) backdrop.hidden = true;
    }, 220);

    if (LAST_TRIGGER_EL && typeof LAST_TRIGGER_EL.focus === "function") {
      LAST_TRIGGER_EL.focus();
    }
  }

  function exportCsv() {
    const headers = [
      "Applicant",
      "Scope",
      "County",
      "State",
      "Category",
      "Trade",
      "Project Capital",
      "Federal Share",
      "Mitigation",
      "Disaster",
      "PW Number",
      "Latest Obligation Date",
      "Timing Window",
    ];
    const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
    const lines = [headers.map(esc).join(",")];
    for (const r of FILTERED) {
      lines.push(
        [
          r.applicant,
          r.scope,
          r.county,
          r.state,
          r.cat_code + " - " + r.cat_name,
          r.trade,
          r.proj,
          r.fed,
          r.mit,
          r.dr_str,
          r.pw,
          r.last_ob,
          r.timing_label,
        ]
          .map(esc)
          .join(",")
      );
    }
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "municapex-obligations.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function bindEvents() {
    let searchTimer = null;
    $("q-input").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => runFilter(true), 90);
    });

    ["state-select", "cat-select", "min-select", "window-select", "sort-select"].forEach((id) => {
      $(id).addEventListener("change", () => runFilter(true));
    });

    $("reset-filters-btn").addEventListener("click", () => {
      $("q-input").value = "";
      $("state-select").value = "";
      $("cat-select").value = "";
      $("min-select").value = "100000";
      $("window-select").value = "";
      $("sort-select").value = "date_desc";
      runFilter(true);
    });

    $("prev-page-btn").addEventListener("click", () => {
      if (CURRENT_PAGE > 1) {
        CURRENT_PAGE--;
        renderTable();
      }
    });

    $("next-page-btn").addEventListener("click", () => {
      const maxPage = Math.max(1, Math.ceil(FILTERED.length / PAGE_SIZE));
      if (CURRENT_PAGE < maxPage) {
        CURRENT_PAGE++;
        renderTable();
      }
    });

    $("ledger-tbody").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-uid]");
      if (tr) openDrawer(tr.dataset.uid, tr);
    });

    $("ledger-tbody").addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        const tr = e.target.closest("tr[data-uid]");
        if (tr) {
          e.preventDefault();
          openDrawer(tr.dataset.uid, tr);
        }
      }
    });

    $("drawer-close-btn").addEventListener("click", closeDrawer);
    $("drawer-backdrop").addEventListener("click", closeDrawer);

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && ACTIVE_UID) {
        closeDrawer();
      }
    });

    $("drawer-copy-btn").addEventListener("click", () => {
      const text = $("drawer-copy-btn").dataset.citation || "";
      if (!text) return;
      const done = () => {
        $("copy-icon-wrap").classList.add("is-copied");
        $("drawer-copy-label").textContent = "Copied";
        window.setTimeout(() => {
          $("copy-icon-wrap").classList.remove("is-copied");
          $("drawer-copy-label").textContent = "Copy citation";
        }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(done);
      } else {
        done();
      }
    });

    $("export-csv-btn").addEventListener("click", exportCsv);
  }

  async function init() {
    bindEvents();
    try {
      const res = await fetch("./data/obligations.json");
      if (!res.ok) throw new Error("HTTP " + res.status);
      const payload = await res.json();
      const decoded = decodePayload(payload);
      ALL_RECORDS = decoded.records;
      renderHeroSummary(ALL_RECORDS, decoded.lastSync);
      const initialUid = applyFiltersFromUrl();
      runFilter(true);
      if (initialUid) openDrawer(initialUid, null);
    } catch (err) {
      $("matched-count").textContent = "Unable to load obligations dataset.";
      $("ledger-tbody").innerHTML =
        '<tr><td colspan="6" class="table-empty">Dataset failed to load (' +
        escapeHtml(err && err.message ? err.message : "unknown error") +
        ").</td></tr>";
    }
  }

  init();
})();
