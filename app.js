/* MuniCapex static data engine — serves the desk's /api/* contract entirely in the browser
   from ./data/obligations.json, and merges live OpenFEMA updates on Sync Feed. */
(function () {
  "use strict";

  const OPENFEMA = "https://www.fema.gov/api/open";
  let DB = null; // { records, applicants, disasters, lastSync }
  let loadPromise = null;

  function todayUtc() {
    return new Date().toISOString().slice(0, 10);
  }
  function addDays(iso, days) {
    const d = new Date(iso.slice(0, 10) + "T00:00:00Z");
    if (isNaN(d.getTime())) return iso;
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
  function daysBetween(a, b) {
    return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
  }
  function round(n, p) {
    const f = Math.pow(10, p);
    return Math.round((n + Number.EPSILON) * f) / f;
  }

  function computeTiming(lastOb, decl, firstOb) {
    const today = todayUtc();
    let ob = (lastOb || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ob)) ob = today;
    const daysSince = Math.max(0, daysBetween(ob, today));
    let key, label, short;
    if (daysSince <= 90) {
      key = "pre_rfp"; label = "Pre-RFP Window (0–90d)"; short = "Pre-RFP (0–90d)";
    } else if (daysSince <= 180) {
      key = "active"; label = "Active Procurement (91–180d)"; short = "Active (91–180d)";
    } else {
      key = "execution"; label = "Execution / Extension (180d+)"; short = "Execution (180d+)";
    }
    let base = (decl || firstOb || lastOb || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) base = ob;
    const deadline = addDays(base, 548);
    const toDeadline = daysBetween(today, deadline);
    return {
      days_since_obligation: daysSince,
      timing_window_key: key,
      timing_window_label: label,
      timing_window_short: short,
      statutory_deadline_18m: deadline,
      days_to_statutory_deadline: toDeadline,
      in_extension_window: toDeadline < 0,
    };
  }

  function fullAddress(a1, a2, city, st, zip) {
    const addr = [a1, a2].filter(Boolean).join(" ");
    const cs = [city, st].filter(Boolean).join(", ");
    let full = [addr, cs].filter(Boolean).join(", ");
    if (zip) full = (full + " " + zip).trim();
    return full;
  }

  function decode(payload) {
    const D = payload.dicts;
    const applicants = {};
    for (const k in payload.applicants) {
      const a = payload.applicants[k];
      applicants[k] = { name: D.names[a[0]] || "", a1: D.addrs[a[1]] || "", a2: D.addrs[a[2]] || "", city: D.addrs[a[3]] || "", zip: D.addrs[a[4]] || "" };
    }
    const disasters = {};
    for (const k in payload.disasters) {
      const d = payload.disasters[k];
      const h = d[6];
      disasters[k] = {
        fema_declaration_string: d[0] || "",
        declaration_title: D.titles[d[1]] || "",
        declaration_date: d[2] || "",
        incident_begin_date: d[3] || "",
        incident_end_date: d[4] || "",
        designated_areas_count: d[5] || 0,
        hmgp: h ? {
          program_name: D.misc[h[0]] || "",
          application_period_status: D.misc[h[1]] || "",
          hmgp_pop_status: D.misc[h[2]] || "",
          lock_in_ceiling_project: h[3] || 0,
          total_project_funds_target: h[4] || 0,
          total_project_funds_obligation: h[5] || 0,
          total_project_funds_remaining: h[6] || 0,
        } : null,
      };
    }
    const records = payload.rows.map(function (r) {
      const cat = (D.cats[r[5]] || "|").split("|");
      return {
        project_uid: r[0], disaster_number: r[1], pw_number: r[2], applicant_id: r[3],
        application_title: D.scopes[r[4]] || "",
        damage_category_code: cat[0], damage_category_descrip: cat.slice(1).join("|"),
        trade: D.trades[r[6]] || "", project_size: D.misc[r[7]] || "", project_status: D.misc[r[8]] || "",
        county: D.counties[r[9]] || "", state_abbr: r[10],
        project_amount: r[11] || 0, federal_share_obligated: r[12] || 0, mitigation_amount: r[13] || 0,
        declaration_date: r[14] || "", first_obligation_date: r[15] || "", last_obligation_date: r[16],
        incident_type: D.misc[r[17]] || "", hash8: r[18] || "", joined: true,
      };
    });
    return { records: records, applicants: applicants, disasters: disasters, lastSync: payload.last_sync || null };
  }

  function load() {
    if (!loadPromise) {
      loadPromise = fetch("./data/obligations.json").then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      }).then(function (p) { DB = decode(p); return DB; });
    }
    return loadPromise;
  }

  function serialize(r) {
    const a = DB.applicants[r.disaster_number + "|" + r.applicant_id] || { name: "", a1: "", a2: "", city: "", zip: "" };
    const d = DB.disasters[r.disaster_number] || {};
    const h = d.hmgp || {};
    const proj = Number(r.project_amount || 0);
    const fed = Number(r.federal_share_obligated || 0);
    return Object.assign({
      project_uid: r.project_uid,
      disaster_number: r.disaster_number,
      fema_declaration_string: d.fema_declaration_string || ("DR-" + r.disaster_number),
      declaration_title: d.declaration_title || r.incident_type || "",
      fema_url: "https://www.fema.gov/disaster/" + r.disaster_number,
      pw_number: r.pw_number,
      applicant_id: r.applicant_id,
      applicant_name: a.name || r.applicant_id,
      address_line1: a.a1 || "",
      city: a.city || "",
      zip_code: a.zip || "",
      full_address: fullAddress(a.a1, a.a2, a.city, r.state_abbr, a.zip),
      county: r.county || "",
      state_abbr: r.state_abbr,
      application_title: r.application_title,
      damage_category_code: r.damage_category_code,
      damage_category_descrip: r.damage_category_descrip,
      trade: r.trade,
      project_size: r.project_size || "",
      project_status: r.project_status || "",
      project_amount: proj,
      federal_share_obligated: fed,
      federal_share_pct: proj > 0 ? round((fed / proj) * 100, 1) : 0,
      mitigation_amount: Number(r.mitigation_amount || 0),
      declaration_date: r.declaration_date || "",
      first_obligation_date: r.first_obligation_date || "",
      last_obligation_date: r.last_obligation_date,
      incident_type: r.incident_type || "",
      hmgp_target: Number(h.total_project_funds_target || 0),
      hmgp_remaining: Number(h.total_project_funds_remaining || 0),
    }, computeTiming(r.last_obligation_date, r.declaration_date, r.first_obligation_date));
  }

  function matches(r, f, opts) {
    opts = opts || {};
    const today = todayUtc();
    if (f.state && f.state.toUpperCase() !== "ALL") {
      const sts = f.state.split(",").map(function (s) { return s.trim().toUpperCase(); }).filter(Boolean);
      if (sts.length && sts.indexOf(r.state_abbr) === -1) return false;
    }
    if (!opts.ignoreTrade && f.trade && f.trade.toLowerCase() !== "all") {
      if (r.trade !== f.trade) return false;
    }
    if (f.category && f.category.toUpperCase() !== "ALL") {
      const cs = f.category.split(",").map(function (s) { return s.trim().toUpperCase(); }).filter(Boolean);
      if (cs.length && cs.indexOf(r.damage_category_code) === -1) return false;
    }
    if (f.window && f.window.toLowerCase() !== "all") {
      const d90 = addDays(today, -90), d180 = addDays(today, -180);
      const ob = r.last_obligation_date;
      if (f.window === "pre_rfp" && !(ob >= d90)) return false;
      if (f.window === "active" && !(ob < d90 && ob >= d180)) return false;
      if (f.window === "execution" && !(ob < d180)) return false;
    }
    if (!opts.ignoreMin && f.min_amount) {
      const m = parseFloat(f.min_amount);
      if (m > 0 && !(r.project_amount >= m)) return false;
    }
    if (f.q && f.q.trim()) {
      const needle = f.q.trim().toLowerCase();
      const a = DB.applicants[r.disaster_number + "|" + r.applicant_id] || {};
      const d = DB.disasters[r.disaster_number] || {};
      const hay = [a.name, a.city, r.county, r.application_title, r.applicant_id, d.declaration_title, String(r.disaster_number), String(r.pw_number)];
      if (!hay.some(function (x) { return String(x || "").toLowerCase().indexOf(needle) !== -1; })) return false;
    }
    return true;
  }

  function cmpStr(a, b) { a = String(a == null ? "" : a); b = String(b == null ? "" : b); return a < b ? -1 : a > b ? 1 : 0; }

  function filtersMeta() {
    const st = {}, tr = {}, cat = {};
    DB.records.forEach(function (r) {
      st[r.state_abbr] = st[r.state_abbr] || { code: r.state_abbr, count: 0, total_amount: 0 };
      st[r.state_abbr].count++; st[r.state_abbr].total_amount += r.project_amount;
      tr[r.trade] = tr[r.trade] || { name: r.trade, count: 0, total_amount: 0 };
      tr[r.trade].count++; tr[r.trade].total_amount += r.project_amount;
      cat[r.damage_category_code] = cat[r.damage_category_code] || { code: r.damage_category_code, label: r.damage_category_descrip, count: 0 };
      if (r.damage_category_descrip < cat[r.damage_category_code].label) cat[r.damage_category_code].label = r.damage_category_descrip;
      cat[r.damage_category_code].count++;
    });
    const byAmt = function (a, b) { return b.total_amount - a.total_amount; };
    return {
      states: Object.values(st).map(function (s) { s.total_amount = round(s.total_amount, 2); return s; }).sort(byAmt),
      trades: Object.values(tr).map(function (s) { s.total_amount = round(s.total_amount, 2); return s; }).sort(byAmt),
      categories: Object.values(cat).sort(function (a, b) { return cmpStr(a.code, b.code); }),
    };
  }

  function stats(f) {
    const d90 = addDays(todayUtc(), -90);
    const rows = DB.records.filter(function (r) { return matches(r, f); });
    let totAmt = 0, totFed = 0, totMit = 0, preN = 0, preAmt = 0, minOb = "", maxOb = "";
    const ents = new Set(), sts = new Set(), dis = new Set();
    rows.forEach(function (r) {
      totAmt += r.project_amount; totFed += r.federal_share_obligated; totMit += r.mitigation_amount;
      if (r.last_obligation_date >= d90) { preN++; preAmt += r.project_amount; }
      ents.add(r.applicant_id); sts.add(r.state_abbr); dis.add(r.disaster_number);
      if (!minOb || r.last_obligation_date < minOb) minOb = r.last_obligation_date;
      if (!maxOb || r.last_obligation_date > maxOb) maxOb = r.last_obligation_date;
    });
    const n = rows.length;
    const tb = {};
    DB.records.forEach(function (r) {
      if (!matches(r, f, { ignoreTrade: true })) return;
      tb[r.trade] = tb[r.trade] || { name: r.trade, count: 0, total_amount: 0 };
      tb[r.trade].count++; tb[r.trade].total_amount += r.project_amount;
    });
    const tbArr = Object.values(tb).sort(function (a, b) { return b.total_amount - a.total_amount; });
    const tbTotal = tbArr.reduce(function (s, x) { return s + x.total_amount; }, 0);
    const gTotal = DB.records.length;
    const gJoined = DB.records.filter(function (r) { return r.joined && DB.applicants[r.disaster_number + "|" + r.applicant_id]; }).length;
    return {
      total_projects: n,
      total_project_amount: round(totAmt, 2),
      total_federal_share: round(totFed, 2),
      total_mitigation_amount: round(totMit, 2),
      avg_project_size: round(n > 0 ? totAmt / n : 0, 2),
      avg_federal_share_pct: totAmt > 0 ? round((totFed / totAmt) * 100, 1) : 0,
      distinct_entities: ents.size,
      states_covered: sts.size,
      disasters_covered: dis.size,
      pre_rfp_count: preN,
      pre_rfp_amount: round(preAmt, 2),
      min_obligation_date: minOb,
      max_obligation_date: maxOb,
      global_total_projects: gTotal,
      applicant_join_rate_pct: gTotal > 0 ? round((gJoined / gTotal) * 100, 1) : 0,
      last_sync: DB.lastSync,
      trade_breakdown: tbArr.map(function (x) {
        return { name: x.name, count: x.count, total_amount: round(x.total_amount, 2), share_pct: tbTotal > 0 ? round((x.total_amount / tbTotal) * 100, 1) : 0 };
      }),
    };
  }

  function pageArgs(f) {
    let page = parseInt(f.page || "1", 10) || 1;
    let size = parseInt(f.page_size || "50", 10) || 50;
    page = Math.max(1, page); size = Math.max(1, size);
    return { page: page, size: size };
  }

  function listProjects(f) {
    const sortBy = f.sort_by || "last_obligation_date";
    const dir = String(f.sort_dir || "desc").toLowerCase() === "asc" ? 1 : -1;
    const rows = DB.records.filter(function (r) { return matches(r, f); });
    const keyOf = function (r) {
      if (sortBy === "project_amount") return r.project_amount;
      if (sortBy === "federal_share_obligated") return r.federal_share_obligated;
      if (sortBy === "applicant_name") { const a = DB.applicants[r.disaster_number + "|" + r.applicant_id]; return (a && a.name) || r.applicant_id; }
      if (sortBy === "state_abbr") return r.state_abbr;
      return r.last_obligation_date;
    };
    rows.sort(function (a, b) {
      const ka = keyOf(a), kb = keyOf(b);
      const c = typeof ka === "number" ? ka - kb : cmpStr(ka, kb);
      if (c) return c * dir;
      return b.project_amount - a.project_amount;
    });
    const pg = pageArgs(f);
    const start = (pg.page - 1) * pg.size;
    return {
      total: rows.length, page: pg.page, page_size: pg.size,
      total_pages: Math.max(1, Math.ceil(rows.length / pg.size)),
      items: rows.slice(start, start + pg.size).map(serialize),
    };
  }

  function projectDetail(uid) {
    const row = DB.records.find(function (r) { return r.project_uid === uid; });
    if (!row) throw new Error("Project obligation not found");
    const item = serialize(row);
    const d = DB.disasters[row.disaster_number] || {};
    const h = d.hmgp;
    const related = DB.records.filter(function (r) { return r.applicant_id === row.applicant_id; })
      .sort(function (a, b) { return b.project_amount - a.project_amount; })
      .slice(0, 50).map(serialize);
    return {
      project: item,
      disaster: {
        disaster_number: row.disaster_number,
        fema_declaration_string: d.fema_declaration_string || ("DR-" + row.disaster_number),
        declaration_title: d.declaration_title || "",
        incident_type: row.incident_type || "",
        declaration_date: row.declaration_date || "",
        incident_begin_date: d.incident_begin_date || "",
        incident_end_date: d.incident_end_date || "",
        designated_areas_count: d.designated_areas_count || 0,
        fema_url: "https://www.fema.gov/disaster/" + row.disaster_number,
      },
      hmgp: {
        available: !!h,
        program_name: (h && h.program_name) || "Hazard Mitigation Grant Program",
        application_period_status: (h && h.application_period_status) || "Not Reported",
        hmgp_pop_status: (h && h.hmgp_pop_status) || "Not Reported",
        lock_in_ceiling_project: (h && h.lock_in_ceiling_project) || 0,
        total_project_funds_target: (h && h.total_project_funds_target) || 0,
        total_project_funds_obligation: (h && h.total_project_funds_obligation) || 0,
        total_project_funds_remaining: (h && h.total_project_funds_remaining) || 0,
      },
      entity_rollup: {
        applicant_id: row.applicant_id,
        applicant_name: item.applicant_name,
        full_address: item.full_address,
        county: item.county,
        state_abbr: item.state_abbr,
        obligation_count: related.length,
        pre_rfp_count: related.filter(function (x) { return x.timing_window_key === "pre_rfp"; }).length,
        total_project_amount: round(related.reduce(function (s, x) { return s + x.project_amount; }, 0), 2),
        total_federal_share: round(related.reduce(function (s, x) { return s + x.federal_share_obligated; }, 0), 2),
      },
      related_obligations: related,
    };
  }

  function listAccounts(f) {
    const d90 = addDays(todayUtc(), -90);
    const groups = {};
    DB.records.forEach(function (r) {
      if (!matches(r, f, { ignoreMin: true })) return;
      const k = r.applicant_id + "|" + r.state_abbr;
      const g = groups[k] || (groups[k] = { applicant_id: r.applicant_id, state_abbr: r.state_abbr, rows: [], names: [], a1: [], cities: [], zips: [], counties: [], trades: new Set(), cats: new Set(), titles: [], incs: [], dns: [] });
      const a = DB.applicants[r.disaster_number + "|" + r.applicant_id];
      const d = DB.disasters[r.disaster_number];
      g.rows.push(r);
      if (a && a.name) g.names.push(a.name);
      g.a1.push(a ? a.a1 : ""); g.cities.push(a ? a.city : ""); g.zips.push(a ? a.zip : "");
      g.counties.push(r.county || "");
      g.trades.add(r.trade); g.cats.add(r.damage_category_code);
      if (d && d.declaration_title) g.titles.push(d.declaration_title);
      if (r.incident_type) g.incs.push(r.incident_type);
      g.dns.push(r.disaster_number);
    });
    const maxStr = function (arr) { return arr.length ? arr.reduce(function (m, x) { return x > m ? x : m; }) : ""; };
    let items = Object.values(groups).map(function (g) {
      const tot = g.rows.reduce(function (s, r) { return s + r.project_amount; }, 0);
      const fed = g.rows.reduce(function (s, r) { return s + r.federal_share_obligated; }, 0);
      const a1 = maxStr(g.a1), city = maxStr(g.cities), zip = maxStr(g.zips);
      const cs = [city, g.state_abbr].filter(Boolean).join(", ");
      let full = [a1, cs].filter(Boolean).join(", ");
      if (zip) full = (full + " " + zip).trim();
      return {
        applicant_id: g.applicant_id,
        applicant_name: maxStr(g.names) || g.applicant_id,
        address_line1: a1, city: city, zip_code: zip,
        full_address: full,
        county: maxStr(g.counties),
        state_abbr: g.state_abbr,
        obligation_count: g.rows.length,
        pre_rfp_count: g.rows.filter(function (r) { return r.last_obligation_date >= d90; }).length,
        total_project_amount: round(tot, 2),
        total_federal_share: round(fed, 2),
        federal_share_pct: tot > 0 ? round((fed / tot) * 100, 1) : 0,
        total_mitigation_amount: round(g.rows.reduce(function (s, r) { return s + r.mitigation_amount; }, 0), 2),
        latest_obligation_date: maxStr(g.rows.map(function (r) { return r.last_obligation_date; })),
        trades: Array.from(g.trades).sort(),
        categories: Array.from(g.cats).sort(),
        top_disaster_number: Math.max.apply(null, g.dns),
        top_disaster_title: maxStr(g.titles) || maxStr(g.incs) || "",
      };
    });
    const min = parseFloat(f.min_amount || "0");
    if (min > 0) items = items.filter(function (x) { return x.total_project_amount >= min; });
    const sortBy = f.sort_by || "total_project_amount";
    const dir = String(f.sort_dir || "desc").toLowerCase() === "asc" ? 1 : -1;
    const allowed = ["total_project_amount", "total_federal_share", "obligation_count", "pre_rfp_count", "latest_obligation_date", "applicant_name"];
    const key = allowed.indexOf(sortBy) >= 0 ? sortBy : "total_project_amount";
    items.sort(function (a, b) {
      const ka = a[key], kb = b[key];
      const c = typeof ka === "number" ? ka - kb : cmpStr(ka, kb);
      if (c) return c * dir;
      return b.total_project_amount - a.total_project_amount;
    });
    const pg = pageArgs(f);
    const start = (pg.page - 1) * pg.size;
    return { total: items.length, page: pg.page, page_size: pg.size, total_pages: Math.max(1, Math.ceil(items.length / pg.size)), items: items.slice(start, start + pg.size) };
  }

  function accountDetail(applicantId) {
    const rows = DB.records.filter(function (r) { return r.applicant_id === applicantId; })
      .sort(function (a, b) { return b.project_amount - a.project_amount; });
    if (!rows.length) throw new Error("Municipal account not found");
    return projectDetail(rows[0].project_uid);
  }

  function csvCell(v) {
    const s = String(v == null ? "" : v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function exportCsv(f) {
    const rows = DB.records.filter(function (r) { return matches(r, f); })
      .sort(function (a, b) {
        const c = cmpStr(b.last_obligation_date, a.last_obligation_date);
        return c || (b.project_amount - a.project_amount);
      }).slice(0, 5000).map(serialize);
    const lines = [[
      "Obligation Date", "Days Elapsed", "Timing Window", "Statutory 18m Deadline (44 CFR 206.204)",
      "State", "County", "Municipal / Utility Entity", "Applicant ID", "Physical Address",
      "Disaster #", "Disaster Title", "FEMA Disaster URL", "PW #", "Category", "Trade Classification",
      "Project Scope Title", "Total Project Amount ($)", "Federal Share Obligated ($)", "Federal Share (%)",
      "Section 406 Mitigation ($)",
    ]];
    rows.forEach(function (it) {
      lines.push([
        it.last_obligation_date, it.days_since_obligation, it.timing_window_label, it.statutory_deadline_18m,
        it.state_abbr, it.county, it.applicant_name, it.applicant_id, it.full_address,
        it.fema_declaration_string, it.declaration_title, it.fema_url, it.pw_number,
        "Cat " + it.damage_category_code + " - " + it.damage_category_descrip, it.trade, it.application_title,
        it.project_amount.toFixed(2), it.federal_share_obligated.toFixed(2), it.federal_share_pct.toFixed(1), it.mitigation_amount.toFixed(2),
      ]);
    });
    return {
      filename: "municapex-obligations-" + todayUtc() + ".csv",
      count: rows.length,
      text: lines.map(function (l) { return l.map(csvCell).join(","); }).join("\r\n") + "\r\n",
    };
  }

  // ---------- Live OpenFEMA sync ----------
  const WATER_RE = /\b(water|wastewater|sewer|sewage|pump|lift\s*station|culvert|dam|levee|drainage|stormwater|well|treatment|hydrant|water\s*main|force\s*main|reservoir|sanitary|wwtp|wtp|manhole|basin|canal|ditch|erosion|retention|tank)\b/i;
  const ELECTRIC_RE = /\b(electr|power|substation|distribution|transmission|generator|grid|transformer|pole|feeder|switchgear|mutual\s*aid|outage|circuit|meter|lighting|conductor|overhead|underground\s*cable|line\s*repair|energy|co-op|coop|ecu)\b/i;
  function classifyTrade(cat, title) {
    cat = String(cat || "").trim().toUpperCase();
    const t = String(title || "").trim();
    if (cat === "C") return "Roads & Bridges";
    if (cat === "D") return "Water, Sewer & Dams";
    if (cat === "E") return "Public Buildings & Facilities";
    if (cat === "G") return "Parks, Coastal & Other";
    if (cat === "F") {
      if (WATER_RE.test(t)) return "Water, Sewer & Dams";
      if (ELECTRIC_RE.test(t)) return "Electrical & Grid";
      return "Gas, Telecom & Other Utilities";
    }
    return "Other Infrastructure";
  }

  async function femaJson(path, params) {
    const qs = new URLSearchParams(params).toString();
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 45000) : null;
    try {
      const res = await fetch(OPENFEMA + path + (qs ? "?" + qs : ""), ctrl ? { signal: ctrl.signal } : undefined);
      if (!res.ok) throw new Error("OpenFEMA HTTP " + res.status);
      return await res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function orFilter(field, values) {
    return values.map(function (v) { return field + " eq " + v; }).join(" or ");
  }

  async function syncLive() {
    await load();
    const filter = "lastObligationDate ge '2025-01-01' and projectAmount ge 100000 and (damageCategoryCode eq 'C' or damageCategoryCode eq 'D' or damageCategoryCode eq 'E' or damageCategoryCode eq 'F' or damageCategoryCode eq 'G')";
    const data = await femaJson("/v2/PublicAssistanceFundedProjectsDetails", {
      "$filter": filter, "$orderby": "lastObligationDate desc", "$top": "1000",
    });
    const raw = data.PublicAssistanceFundedProjectsDetails || [];
    if (!raw.length) throw new Error("OpenFEMA returned no records");

    const byUid = {};
    DB.records.forEach(function (r) { byUid[r.project_uid] = r; });
    let inserted = 0, updated = 0;
    const newRecs = [];
    raw.forEach(function (p) {
      const dn = parseInt(p.disasterNumber, 10);
      const pw = parseInt(p.pwNumber, 10);
      const appId = String(p.applicantId || "").trim();
      const uid = dn + "-" + pw + "-" + appId + "-" + (p.gmProjectId != null ? p.gmProjectId : 0);
      const lastOb = String(p.lastObligationDate || "").slice(0, 10);
      const amt = Number(p.projectAmount || 0);
      if (!lastOb || amt <= 0) return;
      const title = String(p.applicationTitle || "Untitled Project").trim();
      const cat = String(p.damageCategoryCode || "").trim().toUpperCase();
      const rec = {
        project_uid: uid, disaster_number: dn, pw_number: pw, applicant_id: appId,
        application_title: title, damage_category_code: cat,
        damage_category_descrip: String(p.damageCategoryDescrip || "").trim(),
        trade: classifyTrade(cat, title),
        project_size: p.projectSize || "", project_status: p.projectStatus || "",
        county: p.county || "", state_abbr: String(p.stateAbbreviation || "").trim().toUpperCase(),
        project_amount: amt, federal_share_obligated: Number(p.federalShareObligated || 0),
        mitigation_amount: Number(p.mitigationAmount || 0),
        declaration_date: String(p.declarationDate || "").slice(0, 10),
        first_obligation_date: String(p.firstObligationDate || "").slice(0, 10),
        last_obligation_date: lastOb, incident_type: p.incidentType || "",
        hash8: String(p.hash || "").slice(0, 8), joined: false,
      };
      const ex = byUid[uid];
      if (!ex) {
        inserted++; newRecs.push(rec); byUid[uid] = rec;
      } else if (rec.hash8 && ex.hash8 && rec.hash8 !== ex.hash8) {
        updated++;
        rec.joined = ex.joined;
        Object.assign(ex, rec);
      } else if (ex.last_obligation_date !== lastOb || ex.project_amount !== amt) {
        updated++;
        rec.joined = ex.joined;
        Object.assign(ex, rec);
      }
    });

    // Enrich new records: applicant legal name/address, disaster metadata, HMGP pool.
    if (newRecs.length) {
      const dns = Array.from(new Set(newRecs.map(function (r) { return r.disaster_number; })));
      const missingAppDns = dns.filter(function (dn) {
        return newRecs.some(function (r) { return r.disaster_number === dn && !DB.applicants[dn + "|" + r.applicant_id]; });
      });
      const missingDisDns = dns.filter(function (dn) { return !DB.disasters[dn]; });
      try {
        for (let i = 0; i < missingAppDns.length; i += 12) {
          const batch = missingAppDns.slice(i, i + 12);
          let skip = 0;
          for (;;) {
            const ad = await femaJson("/v1/PublicAssistanceApplicants", { "$filter": orFilter("disasterNumber", batch), "$top": "1000", "$skip": String(skip) });
            const rows = ad.PublicAssistanceApplicants || [];
            rows.forEach(function (a) {
              const aid = String(a.applicantId || "").trim();
              const name = String(a.applicantName || "").trim();
              if (!aid || !name) return;
              DB.applicants[parseInt(a.disasterNumber, 10) + "|" + aid] = {
                name: name, a1: a.addressLine1 || "", a2: a.addressLine2 || "",
                city: a.city || "", zip: a.zipCode || "",
              };
            });
            if (rows.length < 1000) break;
            skip += 1000;
          }
        }
      } catch (e) { /* keep going; unresolved applicants fall back below */ }

      // Fall back to the same applicant's record from another disaster if still unresolved.
      newRecs.forEach(function (r) {
        const k = r.disaster_number + "|" + r.applicant_id;
        if (DB.applicants[k]) { r.joined = true; return; }
        const alt = Object.keys(DB.applicants).find(function (kk) { return kk.split("|")[1] === r.applicant_id; });
        if (alt) { DB.applicants[k] = DB.applicants[alt]; r.joined = true; }
      });

      try {
        for (let i = 0; i < missingDisDns.length; i += 15) {
          const batch = missingDisDns.slice(i, i + 15);
          const dd = await femaJson("/v2/DisasterDeclarationsSummaries", { "$filter": orFilter("disasterNumber", batch), "$top": "1000" });
          (dd.DisasterDeclarationsSummaries || []).forEach(function (x) {
            const dn = parseInt(x.disasterNumber, 10);
            if (!DB.disasters[dn]) {
              DB.disasters[dn] = {
                fema_declaration_string: x.femaDeclarationString || ("DR-" + dn),
                declaration_title: x.declarationTitle || "",
                declaration_date: String(x.declarationDate || "").slice(0, 10),
                incident_begin_date: String(x.incidentBeginDate || "").slice(0, 10),
                incident_end_date: String(x.incidentEndDate || "").slice(0, 10),
                designated_areas_count: 1, hmgp: null,
              };
            } else {
              DB.disasters[dn].designated_areas_count++;
            }
          });
        }
        const needH = missingDisDns.filter(function (dn) { return DB.disasters[dn]; });
        for (let i = 0; i < needH.length; i += 20) {
          const batch = needH.slice(i, i + 20);
          const hd = await femaJson("/v3/HazardMitigationGrantProgramDisasterSummaries", { "$filter": orFilter("disasterNumber", batch), "$top": "1000" });
          (hd.HazardMitigationGrantProgramDisasterSummaries || []).forEach(function (x) {
            const dn = parseInt(x.disasterNumber, 10);
            const d = DB.disasters[dn];
            if (!d) return;
            const target = Number(x.totalProjectFundsTarget || 0);
            if (!d.hmgp || target > d.hmgp.total_project_funds_target) {
              d.hmgp = {
                program_name: x.programName || "Hazard Mitigation Grant Program",
                application_period_status: x.applicationPeriodStatus || "Unknown",
                hmgp_pop_status: x.hmgpPopStatus || "Unknown",
                lock_in_ceiling_project: Number(x.lockInCeilingProject || 0),
                total_project_funds_target: target,
                total_project_funds_obligation: Number(x.totalProjectFundsObligation || 0),
                total_project_funds_remaining: Number(x.totalProjectFundsObligationRemaining || 0),
              };
            }
          });
        }
      } catch (e) { /* disaster metadata is optional for rendering */ }
    }

    DB.records = DB.records.concat(newRecs);
    DB.lastSync = { synced_at: new Date().toISOString(), inserted_count: inserted, updated_count: updated, total_projects: DB.records.length };
    return { status: "ok", synced_at: DB.lastSync.synced_at, fetched: raw.length, inserted_count: inserted, updated_count: updated, total_projects: DB.records.length };
  }

  function parseQuery(qs) {
    const out = {};
    new URLSearchParams(qs || "").forEach(function (v, k) { out[k] = v; });
    return out;
  }

  async function handle(url, opts) {
    await load();
    const u = String(url);
    const qi = u.indexOf("?");
    const path = qi >= 0 ? u.slice(0, qi) : u;
    const f = parseQuery(qi >= 0 ? u.slice(qi + 1) : "");
    if (path === "/api/filters") return filtersMeta();
    if (path === "/api/stats") return stats(f);
    if (path === "/api/projects") return listProjects(f);
    if (path.indexOf("/api/projects/") === 0) return projectDetail(decodeURIComponent(path.slice(14)));
    if (path === "/api/accounts") return listAccounts(f);
    if (path.indexOf("/api/accounts/") === 0) return accountDetail(decodeURIComponent(path.slice(14)));
    if (path === "/api/export/csv") return exportCsv(f);
    if (path === "/api/sync") return syncLive();
    throw new Error("Unknown endpoint " + path);
  }

  window.MuniCapexData = { handle: handle, load: load, exportCsv: async function (qs) { await load(); return exportCsv(parseQuery(qs)); } };
})();

(function () {
  "use strict";

  const TRADE_COLORS = {
    "Electrical & Grid": "#14171A",
    "Water, Sewer & Dams": "#2C5282",
    "Public Buildings & Facilities": "#A8441F",
    "Roads & Bridges": "#8C7851",
    "Parks, Coastal & Other": "#1B5E3F",
    "Gas, Telecom & Other Utilities": "#78716C",
  };

  const TRADE_SHORT = {
    "Electrical & Grid": "Electrical & Grid",
    "Water, Sewer & Dams": "Water & Sewer",
    "Public Buildings & Facilities": "Public Buildings",
    "Roads & Bridges": "Roads & Bridges",
    "Parks, Coastal & Other": "Parks & Coastal",
    "Gas, Telecom & Other Utilities": "Gas & Telecom",
  };

  const REGION_PRESETS = new Set(["", "GA,NC,SC,FL", "TX,LA,MS,AL", "VA,KY,TN,WV"]);

  const state = {
    view: "projects",
    stateFilter: "",
    trade: "",
    category: "",
    window: "",
    minAmount: "",
    q: "",
    sortBy: "last_obligation_date",
    sortDir: "desc",
    page: 1,
    pageSize: 50,
    totalPages: 1,
    selectedUid: null,
    filtersMeta: null,
    lastStats: null,
    globalStats: null,
  };

  const $ = (id) => document.getElementById(id);

  const els = {
    brandHome: $("brand-home"),
    syncStatusText: $("sync-status-text"),
    btnExportCsv: $("btn-export-csv"),
    btnSyncLive: $("btn-sync-live"),
    capitalRibbon: $("capital-ribbon"),
    kpiTotalCapital: $("kpi-total-capital"),
    kpiTotalSub: $("kpi-total-sub"),
    kpiPreRfpCapital: $("kpi-prerfp-capital"),
    kpiPreRfpSub: $("kpi-prerfp-sub"),
    kpiEntities: $("kpi-entities"),
    kpiEntitiesSub: $("kpi-entities-sub"),
    tradeBar: $("trade-bar"),
    tradeLegend: $("trade-legend"),
    tradeBarHint: $("trade-bar-hint"),

    workspaceLedger: $("workspace-ledger"),
    workspaceMethodology: $("workspace-methodology"),
    viewProjects: $("view-projects"),
    viewAccounts: $("view-accounts"),
    projectsTbody: $("projects-tbody"),
    accountsTbody: $("accounts-tbody"),

    filterRail: $("filter-rail"),
    btnMobileFilters: $("btn-mobile-filters"),
    mobileFilterLabel: $("mobile-filter-label"),
    mobileResultCount: $("mobile-result-count"),
    btnMobileClear: $("btn-mobile-clear"),

    filterQ: $("filter-q"),
    btnClearQ: $("btn-clear-q"),
    regionList: $("region-list"),
    windowList: $("window-list"),
    minAmountScale: $("min-amount-scale"),
    tradeList: $("trade-list"),
    categoryStrip: $("category-strip"),
    filterState: $("filter-state"),
    railResetWrap: $("rail-reset-wrap"),
    btnResetFilters: $("btn-reset-filters"),

    ledgerCount: $("ledger-count"),
    activeFilters: $("active-filters"),
    ledgerSort: $("ledger-sort"),
    paginationInfo: $("pagination-info"),
    btnPrevPage: $("btn-prev-page"),
    btnNextPage: $("btn-next-page"),

    methTotalProjects: $("meth-total-projects"),
    methJoinRate: $("meth-join-rate"),
    methTotalCapital: $("meth-total-capital"),
    methDateSpan: $("meth-date-span"),

    memoBackdrop: $("memo-backdrop"),
    memoSheet: $("memo-sheet"),
    memoKicker: $("memo-kicker"),
    memoEntityName: $("memo-entity-name"),
    memoAddress: $("memo-address"),
    memoScopeTitle: $("memo-scope-title"),
    memoProjectVal: $("memo-project-val"),
    memoProjectSize: $("memo-project-size"),
    memoFedVal: $("memo-fed-val"),
    memoFedPct: $("memo-fed-pct"),
    memoMitVal: $("memo-mit-val"),
    memoWindowStatus: $("memo-window-status"),
    memoTimelineFill: $("memo-timeline-fill"),
    memoTimelineObMarker: $("memo-timeline-ob-marker"),
    memoDeclDate: $("memo-decl-date"),
    memoObDate: $("memo-ob-date"),
    memoDeadlineDate: $("memo-deadline-date"),
    memoTimelineNote: $("memo-timeline-note"),
    memoMetaLedger: $("memo-meta-ledger"),
    memoWalletSummary: $("memo-wallet-summary"),
    memoWalletList: $("memo-wallet-list"),
    btnPrintMemo: $("btn-print-memo"),
    btnCloseMemo: $("btn-close-memo"),

    toast: $("toast"),
  };

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtCompactMoney(val) {
    const n = Number(val || 0);
    if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return "$" + (n / 1e3).toFixed(0) + "K";
    return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  }

  function fmtExactMoney(val) {
    const n = Number(val || 0);
    return "$" + Math.round(n).toLocaleString("en-US");
  }

  function fmtInt(val) {
    return Number(val || 0).toLocaleString("en-US");
  }

  function fmtCounty(c) {
    const s = String(c || "").trim();
    if (!s) return "";
    if (/county|parish|borough|municipio|statewide|island|district|city/i.test(s)) return s;
    return s + " County";
  }

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.classList.add("hidden"); }, 3400);
  }

  function buildQueryParams(includePaging) {
    const p = new URLSearchParams();
    if (state.stateFilter) p.set("state", state.stateFilter);
    if (state.trade) p.set("trade", state.trade);
    if (state.category) p.set("category", state.category);
    if (state.window) p.set("window", state.window);
    if (state.minAmount) p.set("min_amount", state.minAmount);
    if (state.q.trim()) p.set("q", state.q.trim());
    if (includePaging) {
      p.set("sort_by", state.sortBy);
      p.set("sort_dir", state.sortDir);
      p.set("page", String(state.page));
      p.set("page_size", String(state.pageSize));
    }
    return p.toString();
  }

  function countActiveFilters() {
    let n = 0;
    if (state.stateFilter) n++;
    if (state.trade) n++;
    if (state.category) n++;
    if (state.window) n++;
    if (state.minAmount) n++;
    if (state.q.trim()) n++;
    return n;
  }

  async function apiJson(url, opts) {
    // Static preview: every /api/* call is served client-side by engine.js.
    return window.MuniCapexData.handle(url, opts);
  }

  async function loadFiltersMeta() {
    const data = await apiJson("/api/filters");
    state.filtersMeta = data;

    const opts = ['<option value="">All ' + data.states.length + ' Jurisdictions</option>'];
    for (const s of data.states) {
      opts.push(
        '<option value="' + escapeHtml(s.code) + '">' + escapeHtml(s.code) + ' — ' + fmtCompactMoney(s.total_amount) + ' (' + s.count + ')</option>'
      );
    }
    els.filterState.innerHTML = opts.join("");

    const tradeItems = [
      '<li><button type="button" class="rail-link ' + (!state.trade ? "active" : "") + '" data-trade=""><span class="rail-link-label">All Trades</span></button></li>',
    ];
    for (const t of data.trades) {
      const color = TRADE_COLORS[t.name] || "#78716C";
      const label = TRADE_SHORT[t.name] || t.name;
      tradeItems.push(
        '<li><button type="button" class="rail-link ' + (state.trade === t.name ? "active" : "") + '" data-trade="' + escapeHtml(t.name) + '">' +
          '<span class="rail-link-label"><span class="trade-swatch" style="background:' + color + '"></span><span>' + escapeHtml(label) + '</span></span>' +
          '<span class="rail-count">' + fmtInt(t.count) + '</span>' +
        '</button></li>'
      );
    }
    els.tradeList.innerHTML = tradeItems.join("");
  }

  function syncRailUI() {
    els.btnClearQ.classList.toggle("hidden", !state.q.trim());

    els.regionList.querySelectorAll(".rail-link").forEach(function (btn) {
      btn.classList.toggle("active", btn.dataset.states === state.stateFilter);
    });

    if (REGION_PRESETS.has(state.stateFilter)) {
      els.filterState.value = "";
    } else {
      els.filterState.value = state.stateFilter;
    }

    els.windowList.querySelectorAll(".rail-link").forEach(function (btn) {
      btn.classList.toggle("active", btn.dataset.window === state.window);
    });

    els.minAmountScale.querySelectorAll(".scale-btn").forEach(function (btn) {
      btn.classList.toggle("active", btn.dataset.min === state.minAmount);
    });

    els.tradeList.querySelectorAll(".rail-link").forEach(function (btn) {
      btn.classList.toggle("active", btn.dataset.trade === state.trade);
    });

    els.categoryStrip.querySelectorAll(".cat-btn").forEach(function (btn) {
      btn.classList.toggle("active", btn.dataset.cat === state.category);
    });

    const activeCount = countActiveFilters();
    els.railResetWrap.classList.toggle("hidden", activeCount === 0);
    els.btnMobileClear.classList.toggle("hidden", activeCount === 0);
    els.mobileFilterLabel.textContent = activeCount > 0 ? "Filters (" + activeCount + ")" : "Filters";

    renderActiveFilterTokens();
  }

  function renderActiveFilterTokens() {
    const tokens = [];
    if (state.stateFilter) {
      tokens.push({ label: "Region: " + state.stateFilter, clear: function () { state.stateFilter = ""; } });
    }
    if (state.window) {
      const map = { pre_rfp: "Pre-RFP 0–90d", active: "Active 91–180d", execution: "Execution 180d+" };
      tokens.push({ label: map[state.window] || state.window, clear: function () { state.window = ""; } });
    }
    if (state.minAmount) {
      tokens.push({ label: "Min " + fmtCompactMoney(state.minAmount), clear: function () { state.minAmount = ""; } });
    }
    if (state.trade) {
      tokens.push({ label: TRADE_SHORT[state.trade] || state.trade, clear: function () { state.trade = ""; } });
    }
    if (state.category) {
      tokens.push({ label: "Cat " + state.category, clear: function () { state.category = ""; } });
    }
    if (state.q.trim()) {
      tokens.push({ label: "“" + state.q.trim() + "”", clear: function () { state.q = ""; els.filterQ.value = ""; } });
    }

    els.activeFilters.innerHTML = "";
    for (const tk of tokens) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "filter-token";
      btn.innerHTML = escapeHtml(tk.label) + ' <span aria-hidden="true">×</span>';
      btn.addEventListener("click", function () {
        tk.clear();
        state.page = 1;
        refreshAll();
      });
      els.activeFilters.appendChild(btn);
    }
  }

  function renderSortControls() {
    const options = state.view === "projects"
      ? [
          { key: "last_obligation_date", label: "Newest" },
          { key: "project_amount", label: "Largest Project" },
          { key: "federal_share_obligated", label: "Federal Share" },
        ]
      : [
          { key: "total_project_amount", label: "Total Capital" },
          { key: "pre_rfp_count", label: "Pre-RFP Count" },
          { key: "latest_obligation_date", label: "Most Recent" },
        ];

    const parts = ['<span class="sort-label">Sort:</span>'];
    for (const o of options) {
      parts.push(
        '<button type="button" class="sort-link ' + (state.sortBy === o.key ? "active" : "") + '" data-sort="' + o.key + '">' + o.label + '</button>'
      );
    }
    els.ledgerSort.innerHTML = parts.join("");
  }

  function renderStats(stats) {
    state.lastStats = stats;

    els.kpiTotalCapital.textContent = fmtCompactMoney(stats.total_project_amount);
    els.kpiTotalSub.textContent = fmtCompactMoney(stats.total_federal_share) + " federal share · " + stats.avg_federal_share_pct.toFixed(1) + "%";

    const prePct = stats.total_projects > 0 ? ((stats.pre_rfp_count / stats.total_projects) * 100).toFixed(1) : "0.0";
    els.kpiPreRfpCapital.textContent = fmtCompactMoney(stats.pre_rfp_amount);
    els.kpiPreRfpSub.textContent = fmtInt(stats.pre_rfp_count) + " obligations · " + prePct + "%";

    els.kpiEntities.textContent = fmtInt(stats.distinct_entities);
    els.kpiEntitiesSub.textContent = stats.states_covered + " jurisdictions · " + stats.applicant_join_rate_pct.toFixed(0) + "% address join";

    if (stats.max_obligation_date) {
      els.syncStatusText.textContent = "OpenFEMA · " + stats.max_obligation_date;
    }

    if (countActiveFilters() === 0 || !state.globalStats) {
      state.globalStats = stats;
    }
    const g = state.globalStats || stats;
    els.methTotalProjects.textContent = fmtInt(g.global_total_projects);
    els.methJoinRate.textContent = g.applicant_join_rate_pct.toFixed(1) + "%";
    els.methTotalCapital.textContent = fmtCompactMoney(g.total_project_amount);
    els.methDateSpan.textContent = g.min_obligation_date && g.max_obligation_date
      ? "Obligated " + g.min_obligation_date + " to " + g.max_obligation_date
      : "Live OpenFEMA feed";

    const breakdown = stats.trade_breakdown || [];
    els.tradeBarHint.textContent = state.trade ? "Filtered · click to clear" : "Click to filter";

    if (breakdown.length === 0) {
      els.tradeBar.innerHTML = "";
      els.tradeLegend.innerHTML = '<span class="ribbon-sub">No matching obligations</span>';
      return;
    }

    els.tradeBar.innerHTML = breakdown.map(function (t) {
      const color = TRADE_COLORS[t.name] || "#78716C";
      const dimmed = state.trade && state.trade !== t.name ? " dimmed" : "";
      const width = Math.max(t.share_pct, 1.5);
      return '<button type="button" class="trade-seg' + dimmed + '" data-trade="' + escapeHtml(t.name) + '" style="width:' + width + '%;background:' + color + '" title="' + escapeHtml(t.name) + ": " + fmtCompactMoney(t.total_amount) + " (" + t.share_pct + '%)" aria-label="' + escapeHtml(t.name) + '"></button>';
    }).join("");

    els.tradeLegend.innerHTML = breakdown.map(function (t) {
      const color = TRADE_COLORS[t.name] || "#78716C";
      const shortName = TRADE_SHORT[t.name] || t.name;
      const isActive = state.trade === t.name;
      const dimmed = state.trade && !isActive ? " dimmed" : "";
      return '<button type="button" class="trade-legend-item' + (isActive ? " active" : "") + dimmed + '" data-trade="' + escapeHtml(t.name) + '">' +
        '<span class="trade-swatch" style="background:' + color + '"></span>' +
        '<span>' + escapeHtml(shortName) + '</span>' +
        '<span class="trade-pct">' + t.share_pct.toFixed(1) + '%</span>' +
      '</button>';
    }).join("");
  }

  function renderProjects(data) {
    state.totalPages = data.total_pages || 1;
    const start = data.total === 0 ? 0 : (data.page - 1) * data.page_size + 1;
    const end = Math.min(data.page * data.page_size, data.total);

    els.ledgerCount.textContent = data.total === 0
      ? "0 obligations match current filters"
      : "Showing " + fmtInt(start) + "–" + fmtInt(end) + " of " + fmtInt(data.total) + " obligations";
    els.mobileResultCount.textContent = fmtInt(data.total) + " obligations";
    els.paginationInfo.textContent = "Page " + data.page + " of " + state.totalPages + " · " + fmtInt(data.total) + " records";
    els.btnPrevPage.disabled = data.page <= 1;
    els.btnNextPage.disabled = data.page >= state.totalPages;

    if (!data.items || data.items.length === 0) {
      els.projectsTbody.innerHTML = '<tr class="empty-row"><td colspan="5">No municipal obligations match the active filter criteria. Adjust or reset filters to broaden the ledger.</td></tr>';
      return;
    }

    els.projectsTbody.innerHTML = data.items.map(function (item) {
      const isPre = item.timing_window_key === "pre_rfp";
      const winLabel = isPre
        ? "Pre-RFP · " + item.days_since_obligation + "d"
        : item.timing_window_key === "active"
        ? "Active · " + item.days_since_obligation + "d"
        : "Exec. · " + item.days_since_obligation + "d";

      const citySt = [item.city, item.state_abbr].filter(Boolean).join(", ");
      const locParts = [citySt, fmtCounty(item.county)].filter(Boolean);
      const shortTrade = TRADE_SHORT[item.trade] || item.trade;
      const metaLine = "Cat " + item.damage_category_code + " · " + shortTrade + " · " + item.fema_declaration_string + " · PW #" + item.pw_number;
      const mitNote = item.mitigation_amount > 0
        ? '<div class="cell-sub-copper">+' + fmtCompactMoney(item.mitigation_amount) + ' 406 Mit.</div>'
        : '<div class="cell-sub-mono">' + escapeHtml(item.project_size || "Permanent Work") + '</div>';
      const selectedCls = state.selectedUid === item.project_uid ? " selected" : "";

      return '<tr class="' + selectedCls + '" data-uid="' + escapeHtml(item.project_uid) + '">' +
        '<td><div class="cell-date-main mono">' + escapeHtml(item.last_obligation_date) + '</div>' +
        '<div class="cell-window ' + (isPre ? "cell-window-prerfp" : "cell-window-other") + '">' +
          '<span class="status-dot ' + (isPre ? "dot-forest" : "dot-muted") + '" aria-hidden="true"></span>' +
          '<span>' + escapeHtml(winLabel) + '</span></div></td>' +
        '<td><div class="cell-primary">' + escapeHtml(item.applicant_name) + '</div>' +
        '<div class="cell-sub">' + escapeHtml(locParts.join(" · ")) + '</div></td>' +
        '<td><div class="cell-scope">' + escapeHtml(item.application_title) + '</div>' +
        '<div class="cell-meta-mono">' + escapeHtml(metaLine) + '</div></td>' +
        '<td class="cell-num" data-label="Project Value"><div><div class="cell-money mono">' + fmtExactMoney(item.project_amount) + '</div>' + mitNote + '</div></td>' +
        '<td class="cell-num" data-label="Fed. Share"><div><div class="cell-money-sec mono">' + fmtExactMoney(item.federal_share_obligated) + '</div>' +
        '<div class="cell-sub-mono">' + item.federal_share_pct.toFixed(1) + '%</div></div></td>' +
      '</tr>';
    }).join("");
  }

  function renderAccounts(data) {
    state.totalPages = data.total_pages || 1;
    const start = data.total === 0 ? 0 : (data.page - 1) * data.page_size + 1;
    const end = Math.min(data.page * data.page_size, data.total);

    els.ledgerCount.textContent = data.total === 0
      ? "0 municipal accounts match current filters"
      : "Showing " + fmtInt(start) + "–" + fmtInt(end) + " of " + fmtInt(data.total) + " municipal entities";
    els.mobileResultCount.textContent = fmtInt(data.total) + " accounts";
    els.paginationInfo.textContent = "Page " + data.page + " of " + state.totalPages + " · " + fmtInt(data.total) + " accounts";
    els.btnPrevPage.disabled = data.page <= 1;
    els.btnNextPage.disabled = data.page >= state.totalPages;

    if (!data.items || data.items.length === 0) {
      els.accountsTbody.innerHTML = '<tr class="empty-row"><td colspan="7">No municipal accounts match the active filter criteria.</td></tr>';
      return;
    }

    els.accountsTbody.innerHTML = data.items.map(function (acct) {
      const jurMain = [acct.city, acct.state_abbr].filter(Boolean).join(", ");
      const jurSub = fmtCounty(acct.county) || "—";
      const tradesText = (acct.trades || []).map(function (t) { return TRADE_SHORT[t] || t; }).join(", ");
      const catsText = (acct.categories || []).map(function (c) { return "Cat " + c; }).join(" · ");
      const preNote = acct.pre_rfp_count > 0
        ? '<div class="cell-forest-note">' + fmtInt(acct.pre_rfp_count) + ' Pre-RFP</div>'
        : '<div class="cell-sub-mono">0 Pre-RFP</div>';
      const mitNote = acct.total_mitigation_amount > 0
        ? '<div class="cell-sub-copper">+' + fmtCompactMoney(acct.total_mitigation_amount) + ' 406</div>'
        : '<div class="cell-sub-mono">Account Wallet</div>';

      return '<tr data-applicant-id="' + escapeHtml(acct.applicant_id) + '">' +
        '<td><div class="cell-primary">' + escapeHtml(acct.applicant_name) + '</div>' +
        '<div class="cell-sub">' + escapeHtml(acct.full_address || acct.applicant_id) + '</div></td>' +
        '<td><div class="cell-scope">' + escapeHtml(jurMain || acct.state_abbr) + '</div>' +
        '<div class="cell-sub">' + escapeHtml(jurSub) + '</div></td>' +
        '<td><div class="cell-date-main mono">' + fmtInt(acct.obligation_count) + ' total</div>' + preNote + '</td>' +
        '<td><div class="cell-scope">' + escapeHtml(tradesText || "—") + '</div>' +
        '<div class="cell-meta-mono">' + escapeHtml(catsText) + '</div></td>' +
        '<td><div class="cell-date-main mono">' + escapeHtml(acct.latest_obligation_date) + '</div>' +
        '<div class="cell-sub-mono">DR-' + acct.top_disaster_number + '</div></td>' +
        '<td class="cell-num" data-label="Total Capital"><div><div class="cell-money mono">' + fmtExactMoney(acct.total_project_amount) + '</div>' + mitNote + '</div></td>' +
        '<td class="cell-num" data-label="Fed. Share"><div><div class="cell-money-sec mono">' + fmtExactMoney(acct.total_federal_share) + '</div>' +
        '<div class="cell-sub-mono">' + acct.federal_share_pct.toFixed(1) + '%</div></div></td>' +
      '</tr>';
    }).join("");
  }

  async function openMemoByProject(uid) {
    state.selectedUid = uid;
    highlightSelectedRow();
    try {
      const detail = await apiJson("/api/projects/" + encodeURIComponent(uid));
      renderMemo(detail);
      showMemoSheet();
    } catch (err) {
      showToast("Unable to load pursuit memo.");
    }
  }

  async function openMemoByAccount(applicantId) {
    try {
      const detail = await apiJson("/api/accounts/" + encodeURIComponent(applicantId));
      state.selectedUid = (detail.project ? detail.project.project_uid : detail.project_uid);
      renderMemo(detail);
      showMemoSheet();
    } catch (err) {
      showToast("Unable to load municipal account memo.");
    }
  }

  function highlightSelectedRow() {
    els.projectsTbody.querySelectorAll("tr[data-uid]").forEach(function (tr) {
      tr.classList.toggle("selected", tr.dataset.uid === state.selectedUid);
    });
  }

  function showMemoSheet() {
    els.memoBackdrop.classList.remove("hidden");
    els.memoSheet.classList.remove("hidden");
    document.body.style.overflow = "hidden";
  }

  function closeMemoSheet() {
    els.memoBackdrop.classList.add("hidden");
    els.memoSheet.classList.add("hidden");
    document.body.style.overflow = "";
    state.selectedUid = null;
    highlightSelectedRow();
  }

  function renderMemo(payload) {
    const d = payload.project || payload;
    els.memoKicker.textContent = "MUNICIPAL PURSUIT MEMO · PW #" + d.pw_number + " · " + d.fema_declaration_string;
    els.memoEntityName.textContent = d.applicant_name;
    const addrParts = [d.full_address, fmtCounty(d.county)].filter(Boolean);
    els.memoAddress.textContent = addrParts.join(" · ") || d.state_abbr;
    els.memoScopeTitle.textContent = d.application_title;

    els.memoProjectVal.textContent = fmtExactMoney(d.project_amount);
    els.memoProjectSize.textContent = d.project_size ? d.project_size + " · Cat " + d.damage_category_code : "Cat " + d.damage_category_code;
    els.memoFedVal.textContent = fmtExactMoney(d.federal_share_obligated);
    els.memoFedPct.textContent = d.federal_share_pct.toFixed(1) + "% federal cost share";
    els.memoMitVal.textContent = d.mitigation_amount > 0 ? fmtExactMoney(d.mitigation_amount) : "$0";

    const isPre = d.timing_window_key === "pre_rfp";
    els.memoWindowStatus.innerHTML = '<span class="status-dot ' + (isPre ? "dot-forest" : "dot-muted") + '"></span>' +
      '<span style="color:' + (isPre ? "var(--forest)" : "var(--ink-secondary)") + '">' + escapeHtml(d.timing_window_label) + '</span>';

    const declStr = d.declaration_date || d.first_obligation_date || d.last_obligation_date;
    els.memoDeclDate.textContent = declStr || "—";
    els.memoObDate.textContent = d.last_obligation_date || "—";
    els.memoDeadlineDate.textContent = d.statutory_deadline_18m || "—";

    const totalDays = 548;
    const daysRemaining = Number(d.days_to_statutory_deadline == null ? 0 : d.days_to_statutory_deadline);
    const elapsedDays = totalDays - daysRemaining;
    const pctElapsed = Math.max(0, Math.min(100, (elapsedDays / totalDays) * 100));

    els.memoTimelineFill.style.width = pctElapsed.toFixed(1) + "%";
    els.memoTimelineFill.classList.toggle("is-extension", Boolean(d.in_extension_window));

    if (declStr && d.last_obligation_date) {
      const declMs = Date.parse(declStr);
      const obMs = Date.parse(d.last_obligation_date);
      if (!Number.isNaN(declMs) && !Number.isNaN(obMs)) {
        const obDays = (obMs - declMs) / 86400000;
        const obPct = Math.max(1, Math.min(99, (obDays / totalDays) * 100));
        els.memoTimelineObMarker.style.left = obPct.toFixed(1) + "%";
        els.memoTimelineObMarker.style.display = "block";
      } else {
        els.memoTimelineObMarker.style.display = "none";
      }
    } else {
      els.memoTimelineObMarker.style.display = "none";
    }

    if (d.in_extension_window) {
      els.memoTimelineNote.textContent = "Obligated " + d.days_since_obligation + " days ago. Past initial 18-month statutory window (" + Math.abs(daysRemaining) + "d into extension period under 44 CFR § 206.204).";
    } else {
      els.memoTimelineNote.textContent = "Obligated " + d.days_since_obligation + " days ago · " + daysRemaining + " days remaining before the 18-month statutory completion deadline.";
    }

    const hmgpText = d.hmgp_target > 0
      ? fmtCompactMoney(d.hmgp_remaining) + " remaining of " + fmtCompactMoney(d.hmgp_target) + " statewide target"
      : "Not reported for this declaration";

    const rows = [
      ["FEMA Category", "Cat " + d.damage_category_code + " — " + d.damage_category_descrip, false],
      ["Contracting Trade", d.trade, false],
      ["Disaster Event", d.fema_declaration_string + " · " + (d.declaration_title || d.incident_type), false],
      ["Official FEMA Record", '<a href="' + escapeHtml(d.fema_url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(d.fema_url) + ' ↗</a>', true],
      ["HMGP Mitigation Pool", hmgpText, false],
      ["Applicant ID / Status", d.applicant_id + " · " + (d.project_status || "Obligated"), false],
    ];

    els.memoMetaLedger.innerHTML = rows.map(function (r) {
      return '<div class="meta-row"><dt>' + escapeHtml(r[0]) + '</dt><dd>' + (r[2] ? r[1] : escapeHtml(r[1])) + '</dd></div>';
    }).join("");

    const rollup = payload.entity_rollup || d.entity_rollup || {};
    const related = payload.related_obligations || d.related_obligations || [];
    const wCount = rollup.obligation_count || related.length;
    els.memoWalletSummary.textContent = fmtInt(wCount) + (wCount === 1 ? " obligation · " : " obligations · ") + fmtCompactMoney(rollup.total_project_amount || d.project_amount) + " total";

    els.memoWalletList.innerHTML = related.map(function (rel) {
      const isCur = rel.project_uid === d.project_uid;
      return '<button type="button" class="wallet-item' + (isCur ? " current" : "") + '" data-uid="' + escapeHtml(rel.project_uid) + '">' +
        '<div><div class="wallet-item-title">' + escapeHtml(rel.application_title) + '</div>' +
        '<div class="wallet-item-sub">' + escapeHtml(rel.last_obligation_date) + " · Cat " + escapeHtml(rel.damage_category_code) + " · PW #" + rel.pw_number + " · " + escapeHtml(rel.fema_declaration_string) + '</div></div>' +
        '<div class="wallet-item-amt">' + fmtCompactMoney(rel.project_amount) + '</div>' +
      '</button>';
    }).join("");
  }

  function setView(viewName) {
    state.view = viewName;
    window.scrollTo({ top: 0 });

    document.querySelectorAll(".nav-tab").forEach(function (btn) {
      const active = btn.dataset.view === viewName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });

    const isMeth = viewName === "methodology";
    els.capitalRibbon.classList.toggle("hidden", isMeth);
    els.workspaceLedger.classList.toggle("hidden", isMeth);
    els.workspaceMethodology.classList.toggle("hidden", !isMeth);

    if (!isMeth) {
      els.viewProjects.classList.toggle("hidden", viewName !== "projects");
      els.viewAccounts.classList.toggle("hidden", viewName !== "accounts");

      if (viewName === "accounts" && ["last_obligation_date", "project_amount", "federal_share_obligated"].includes(state.sortBy)) {
        state.sortBy = "total_project_amount";
      } else if (viewName === "projects" && ["total_project_amount", "pre_rfp_count", "latest_obligation_date"].includes(state.sortBy)) {
        state.sortBy = "last_obligation_date";
      }
      state.page = 1;
      renderSortControls();
      refreshAll();
    }
  }

  async function refreshAll() {
    syncRailUI();
    renderSortControls();

    const statsQs = buildQueryParams(false);
    const listQs = buildQueryParams(true);
    const endpoint = state.view === "accounts" ? "/api/accounts" : "/api/projects";

    try {
      const results = await Promise.all([
        apiJson("/api/stats" + (statsQs ? "?" + statsQs : "")),
        apiJson(endpoint + "?" + listQs),
      ]);
      renderStats(results[0]);
      if (state.view === "accounts") {
        renderAccounts(results[1]);
      } else {
        renderProjects(results[1]);
      }
    } catch (err) {
      showToast("Error refreshing ledger data.");
    }
  }

  function resetAllFilters() {
    state.stateFilter = "";
    state.trade = "";
    state.category = "";
    state.window = "";
    state.minAmount = "";
    state.q = "";
    state.page = 1;
    els.filterQ.value = "";
    refreshAll();
  }

  function bindEvents() {
    els.brandHome.addEventListener("click", function (e) {
      e.preventDefault();
      setView("projects");
    });

    document.querySelectorAll(".nav-tab").forEach(function (btn) {
      btn.addEventListener("click", function () { setView(btn.dataset.view); });
    });

    els.btnMobileFilters.addEventListener("click", function () {
      const open = els.filterRail.classList.toggle("mobile-open");
      els.btnMobileFilters.setAttribute("aria-expanded", String(open));
    });

    els.btnMobileClear.addEventListener("click", resetAllFilters);
    els.btnResetFilters.addEventListener("click", resetAllFilters);

    let searchTimer = null;
    els.filterQ.addEventListener("input", function () {
      state.q = els.filterQ.value;
      els.btnClearQ.classList.toggle("hidden", !state.q.trim());
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        state.page = 1;
        refreshAll();
      }, 220);
    });

    els.btnClearQ.addEventListener("click", function () {
      state.q = "";
      els.filterQ.value = "";
      state.page = 1;
      refreshAll();
    });

    els.regionList.addEventListener("click", function (e) {
      const btn = e.target.closest(".rail-link");
      if (!btn) return;
      state.stateFilter = btn.dataset.states || "";
      state.page = 1;
      refreshAll();
    });

    els.filterState.addEventListener("change", function () {
      state.stateFilter = els.filterState.value;
      state.page = 1;
      refreshAll();
    });

    els.windowList.addEventListener("click", function (e) {
      const btn = e.target.closest(".rail-link");
      if (!btn) return;
      state.window = btn.dataset.window || "";
      state.page = 1;
      refreshAll();
    });

    els.minAmountScale.addEventListener("click", function (e) {
      const btn = e.target.closest(".scale-btn");
      if (!btn) return;
      state.minAmount = btn.dataset.min || "";
      state.page = 1;
      refreshAll();
    });

    function toggleTrade(tradeName) {
      state.trade = state.trade === tradeName ? "" : tradeName;
      state.page = 1;
      refreshAll();
    }

    els.tradeList.addEventListener("click", function (e) {
      const btn = e.target.closest(".rail-link");
      if (!btn) return;
      state.trade = btn.dataset.trade || "";
      state.page = 1;
      refreshAll();
    });

    els.tradeBar.addEventListener("click", function (e) {
      const seg = e.target.closest(".trade-seg");
      if (!seg) return;
      toggleTrade(seg.dataset.trade);
    });

    els.tradeLegend.addEventListener("click", function (e) {
      const item = e.target.closest(".trade-legend-item");
      if (!item) return;
      toggleTrade(item.dataset.trade);
    });

    els.categoryStrip.addEventListener("click", function (e) {
      const btn = e.target.closest(".cat-btn");
      if (!btn) return;
      const code = btn.dataset.cat;
      state.category = state.category === code ? "" : code;
      state.page = 1;
      refreshAll();
    });

    els.ledgerSort.addEventListener("click", function (e) {
      const btn = e.target.closest(".sort-link");
      if (!btn) return;
      state.sortBy = btn.dataset.sort;
      state.sortDir = "desc";
      state.page = 1;
      refreshAll();
    });

    els.btnPrevPage.addEventListener("click", function () {
      if (state.page > 1) {
        state.page--;
        refreshAll();
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    });

    els.btnNextPage.addEventListener("click", function () {
      if (state.page < state.totalPages) {
        state.page++;
        refreshAll();
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    });

    els.projectsTbody.addEventListener("click", function (e) {
      const tr = e.target.closest("tr[data-uid]");
      if (!tr) return;
      openMemoByProject(tr.dataset.uid);
    });

    els.accountsTbody.addEventListener("click", function (e) {
      const tr = e.target.closest("tr[data-applicant-id]");
      if (!tr) return;
      openMemoByAccount(tr.dataset.applicantId);
    });

    els.memoWalletList.addEventListener("click", function (e) {
      const btn = e.target.closest(".wallet-item[data-uid]");
      if (!btn) return;
      openMemoByProject(btn.dataset.uid);
    });

    els.btnCloseMemo.addEventListener("click", closeMemoSheet);
    els.memoBackdrop.addEventListener("click", closeMemoSheet);
    els.btnPrintMemo.addEventListener("click", function () { window.print(); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !els.memoSheet.classList.contains("hidden")) {
        closeMemoSheet();
      }
    });

    els.btnExportCsv.addEventListener("click", async function () {
      const qs = buildQueryParams(false);
      try {
        const out = await window.MuniCapexData.exportCsv(qs);
        const blob = new Blob(["\ufeff" + out.text], { type: "text/csv;charset=utf-8" });
        const href = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = href;
        a.download = out.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(href); }, 2000);
        showToast("Exported " + fmtInt(out.count) + " obligations to " + out.filename + ".");
      } catch (err) {
        showToast("CSV export failed. Try again shortly.");
      }
    });

    els.btnSyncLive.addEventListener("click", async function () {
      els.btnSyncLive.disabled = true;
      els.btnSyncLive.textContent = "Syncing…";
      try {
        const res = await apiJson("/api/sync", { method: "POST" });
        state.globalStats = null;
        showToast("Synced live OpenFEMA feed (" + fmtInt(res.total_projects) + " total obligations, +" + (res.inserted_count || 0) + " new, " + (res.updated_count || 0) + " updated).");
        await loadFiltersMeta();
        await refreshAll();
      } catch (err) {
        showToast("OpenFEMA sync unavailable (offline or feed unreachable). Showing the published ledger.");
      } finally {
        els.btnSyncLive.disabled = false;
        els.btnSyncLive.textContent = "Sync Feed";
      }
    });
  }

  async function init() {
    bindEvents();
    await loadFiltersMeta();
    await refreshAll();
  }

  init();
})();
