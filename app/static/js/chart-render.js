/* ============================================================================
   chart-render.js — how an Opteryx result set becomes a chart
   ----------------------------------------------------------------------------
   Everything about PLOTTING lives here; nothing about the Chart tab does. The
   panel (pills, selects, the notice line, localStorage) stays in js/sql_ide.js
   and talks to this module through prepare() -> render().

   That split exists because the Chart tab is not the only surface that will
   ever draw one of these. A chart is a property of a query, and a persisted
   chart anchors to a view or a job — so a dashboard tile has to render the
   identical option object from the identical config. Leaving the renderer
   inline in sql_ide.js would have meant duplicating it or refactoring under
   deadline; there is no third option.

   -- The rule this file obeys ------------------------------------------------
   buildChartData RESHAPES and never aggregates. Rows are plotted exactly as
   returned, because aggregation is GROUP BY's job, server-side, over the whole
   dataset rather than over the truncated window this panel can see. Every
   guardrail below (point cap, series cap, pie slice cap) therefore reports
   what it dropped instead of quietly folding a tail into "Other" — a chart
   that silently aggregates is a chart that lies about the data.

   -- ECharts is fetched on first use ----------------------------------------
   The library is ~1MB, which is five times Chart.js, and most Studio sessions
   never open the Chart tab. So it is NOT a script tag: ensure() injects it the
   first time something renders. Net effect is that the Studio's load path got
   faster by dropping the old eager Chart.js tag, despite the bigger library.

   No bundler in this repo: plain script, one global. Load it before
   js/sql_ide.js — the trace waterfall reads PALETTE_LIGHT/DARK from here too.
   ============================================================================ */
(function (global) {
  "use strict";

  // Past this many points a chart is unreadable and slow to draw; we plot
  // the first N and say so rather than rendering a solid smear of bars.
  const MAX_CHART_POINTS = 500;
  // Aggregated charts come off the server already grouped, so the limit is
  // what a chart can still draw legibly, not how many rows the grid loaded.
  const MAX_AGGREGATE_POINTS = 5000;
  // One series per palette slot; hues are assigned by slot order and never
  // cycled or generated — an invented 9th hue is indistinguishable from an
  // existing one under colour-vision deficiency.
  const MAX_CHART_SERIES = 8;

  // Anchored on the site's actual brand palette (teal + orange primary,
  // plus navy/gold/danger-red), not an invented gradient. Slot order:
  // purple, teal, orange, magenta, gold, azure, red, green — slots
  // 2/3/5/7 are hue angles lifted straight from --opteryx-teal/
  // --opteryx-orange/--gold/--danger. Slot 1 is the one exception to
  // "anchored on the brand palette": a single-series chart's default
  // color was teal, which read as teal-on-teal-chrome green — swapped
  // for #7c3aed/#8b5cf6, the same purple already validated for the
  // READER role badge (see [[reader-badge-purple]] / permissions.html),
  // rather than deriving yet another one-off hue. (An interim fix
  // rotated the brand's own navy hue (#557afd/#6488ff) into this slot
  // instead — kept the set brand-pure but still read as "blue", not the
  // purple actually wanted, so navy was dropped from the set rather than
  // kept as a 9th hue.) Re-validated clean on adjacent-pairs via
  // scripts/validate_palette.js in both modes at this app's real
  // surfaces after the swap. (--text's
  // slate wasn't usable — its OKLCH chroma is ~0.02, ten times below the
  // 0.10 floor, so it reads as gray, not an identity. --warning-amber
  // was tried too but dropped: its hue sits only 10° from --gold —
  // "too close on sight" no matter the lightness fit, since a 10°
  // wedge is a few ΔE at any chroma — and it's a reserved status color
  // besides.) Slots 4/6/8 (magenta, azure, green) are filler hues
  // chosen to plug the gaps in the brand's hue wheel, each scanned in
  // ~2° steps for the angle maximizing separation from *both*
  // neighbors under CVD simulation, landing at H 345°/239°/158°
  // respectively (a naive gap-midpoint pick, e.g. plain green ~140°,
  // collapses onto orange under deuteranopia — ΔE ~3 — because
  // yellow-green and orange project to nearly the same point on that
  // confusion line). Each hue was then pushed to the most saturated
  // step sRGB gamut allows (chroma target 0.20 — the "vibrant" option,
  // picked over three more muted alternatives after a direct
  // side-by-side comparison), lightness-fit per mode (OKLCH band light
  // 0.46–0.73 / dark 0.52–0.66, chroma floor 0.10) against this app's
  // real surfaces (#ffffff light, #131d2a dark). TWO hues are pinned to
  // a "must look like its own name" range rather than left free for the
  // optimizer, because both drifted into a wrong-looking color the
  // first time this palette shipped: orange pinned to the top of each
  // mode's L band (0.73 light / 0.67 dark) — low L at this hue (49.5°)
  // reads as brown, not orange, no matter the chroma; red pinned to
  // 0.43–0.62 light / 0.52–0.64 dark — high L at this hue (29.2°) reads
  // as coral/pink, not red. Every other hue was searched freely, with
  // pairwise CVD checks run not just adjacent-in-array but on every
  // brand-hue pair sitting within ~50° of another (orange↔gold,
  // azure↔navy, teal↔azure, gold↔red, gold↔green) since this app
  // assigns operator colors by first-seen order — any two slots can end
  // up visually next to each other in the trace waterfall, not just
  // neighboring array indices. Exhaustive search over 8 fully-saturated
  // hues confirms ALL 28 pairs can't be made simultaneously distinct at
  // this chroma (best possible worst-pair is 4.4 ΔE dark, under the 6.0
  // floor — a hard limit of packing 8 saturated categorical colors into
  // OKLab space, not a fitting bug); gold↔red is the one pair that
  // stays marginal after fixing the rest (ΔE 5.2 dark, just under
  // floor) — relies on the legend + tooltip labels like any other
  // WARN-band pair. Validated clean on the required adjacent-pairs
  // check: worst adjacent ΔE 16.6 light / 14.3 dark (target 8), worst
  // normal-vision ΔE 23.7 light / 22.0 dark (floor 15); 3 slots (teal,
  // orange, green) sit under 3:1 in light, 1 slot (magenta) in dark.
  // Don't reorder or re-tint without re-running
  // scripts/validate_palette.js from the dataviz skill — the ordering
  // IS the colourblind-safety mechanism, and the orange/red pins are
  // load-bearing for the brand read.
  const CHART_PALETTE_LIGHT = [
    "#7c3aed",
    "#00acb0",
    "#ff7e23",
    "#9b0070",
    "#966b00",
    "#005e8b",
    "#9a0000",
    "#00b370",
  ];
  const CHART_PALETTE_DARK = [
    "#8b5cf6",
    "#00a7ab",
    "#e86c00",
    "#b12083",
    "#886100",
    "#0070a4",
    "#ed4c3c",
    "#009a60",
  ];

  const chartCompactFmt = new Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 1,
  });

  function chartHexToRgba(hex, alpha) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }

  function isNumericColumn(col) {
    if (!col) return false;
    const type = (col.type || "").toUpperCase();
    if (/INT|FLOAT|DOUBLE|DECIMAL|NUMERIC|REAL/.test(type)) return true;
    const sample = Array.isArray(col.values)
      ? col.values.find((v) => v !== null && v !== undefined)
      : undefined;
    return typeof sample === "number";
  }

  // Names that label a row rather than measure it: a year, a bucket, an id.
  // Plotting one as the Y series gives bars of ~2,000 for "disc_year", so they
  // are a last-choice default Y and a first-choice default X.
  const DIMENSION_NAME =
    /(^|_)(year|yr|month|week|quarter|day|hour|date|id|key|code|rank|index|idx)(_|$)/i;

  // Default X: the first non-numeric column, else (an all-numeric result) the
  // first dimension-looking column, else the first column.
  function defaultChartX(columns) {
    const cols = columns || [];
    const label = cols.find((c) => !isNumericColumn(c));
    if (label) return label.name;
    const dim = cols.find((c) => DIMENSION_NAME.test(c.name || ""));
    if (dim) return dim.name;
    return cols.length ? cols[0].name : "";
  }

  // Default Y: one numeric column that is not the X axis, preferring a measure
  // over a dimension-looking column. Only when X is the sole numeric column
  // does it fall back to plotting X against itself.
  function defaultChartYs(columns, x) {
    const numeric = (columns || []).filter(isNumericColumn);
    const others = numeric.filter((c) => c.name !== x);
    const pool = others.length ? others : numeric;
    const measure = pool.find((c) => !DIMENSION_NAME.test(c.name || ""));
    const pick = measure || pool[0];
    return pick ? [pick.name] : [];
  }

  // Order the plotted rows. "As returned" preserves the result set's own
  // ORDER BY; the rest are display-only sorts that never change the values.
  // Multi-series sorts by the FIRST series so all datasets stay row-aligned.
  function sortChartRows(labels, datasets, mode) {
    if (mode === "none" || !labels.length) return { labels, datasets };
    const [axis, dir] = mode.split("-");
    const sign = dir === "desc" ? -1 : 1;
    const first = datasets.length ? datasets[0].values : [];
    const order = labels.map((_, i) => i).sort((a, b) => {
      const av = axis === "y" ? first[a] : labels[a];
      const bv = axis === "y" ? first[b] : labels[b];
      if (typeof av === "number" && typeof bv === "number")
        return (av - bv) * sign;
      return String(av).localeCompare(String(bv)) * sign;
    });
    return {
      labels: order.map((i) => labels[i]),
      datasets: datasets.map((d) => ({
        ...d,
        values: order.map((i) => d.values[i]),
      })),
    };
  }

  // Shapes the result set for plotting — and ONLY shapes it. The chart is
  // a renderer, not a query engine: rows are plotted exactly as returned;
  // aggregation is GROUP BY's job, server-side over the whole dataset.
  // Returns {labels, datasets: [{label, values}], notices}.
  function buildChartData(columns, cfg) {
    const notices = [];
    const xCol = columns.find((c) => c.name === cfg.x);
    if (!xCol) return { labels: [], datasets: [], notices };
    const xValAt = (i) => {
      const v = xCol.values && i < xCol.values.length ? xCol.values[i] : null;
      return v === null || v === undefined ? "null" : String(v);
    };
    const numAt = (col, i) => {
      const v = col.values && i < col.values.length ? col.values[i] : null;
      if (v === null || v === undefined) return null;
      return typeof v === "number" ? v : Number(v) || 0;
    };

    const rowCount = Math.max(
      xCol.values ? xCol.values.length : 0,
      ...cfg.ys.map((name) => {
        const c = columns.find((col) => col.name === name);
        return c && c.values ? c.values.length : 0;
      }),
    );
    const pointLimit = cfg.aggregate ? MAX_AGGREGATE_POINTS : MAX_CHART_POINTS;
    const plotCount = Math.min(rowCount, pointLimit);
    // Never truncate silently — a chart that quietly drops rows reads as a
    // complete picture of the data when it isn't.
    if (rowCount > pointLimit && cfg.aggregate) {
      notices.push(
        `Showing the first ${pointLimit.toLocaleString()} groups — choose a coarser X axis, or filter the query.`,
      );
    } else if (rowCount > pointLimit) {
      notices.push(
        `Showing the first ${MAX_CHART_POINTS.toLocaleString()} of ${rowCount.toLocaleString()} rows — add an ORDER BY / LIMIT or GROUP BY to control what is plotted.`,
      );
    }

    if (cfg.split) {
      // Long-format pivot: one dataset per distinct split value, X shared.
      // Reshaping, not aggregating — duplicate (x, split) pairs keep the
      // last value seen.
      const splitCol = columns.find((c) => c.name === cfg.split);
      const yCol = columns.find((c) => c.name === cfg.ys[0]);
      if (!splitCol || !yCol) return { labels: [], datasets: [], notices };
      const labelIndex = new Map();
      const labels = [];
      for (let i = 0; i < plotCount; i += 1) {
        const lab = xValAt(i);
        if (!labelIndex.has(lab)) {
          labelIndex.set(lab, labels.length);
          labels.push(lab);
        }
      }
      const seriesMap = new Map();
      const allSeries = new Set();
      for (let i = 0; i < plotCount; i += 1) {
        const sv =
          splitCol.values && i < splitCol.values.length
            ? splitCol.values[i]
            : null;
        const sKey = sv === null || sv === undefined ? "null" : String(sv);
        allSeries.add(sKey);
        if (!seriesMap.has(sKey)) {
          // Hues are fixed slots, never generated — past 8 series the
          // tail is dropped loudly rather than coloured ambiguously.
          if (seriesMap.size >= MAX_CHART_SERIES) continue;
          seriesMap.set(sKey, new Array(labels.length).fill(null));
        }
        seriesMap.get(sKey)[labelIndex.get(xValAt(i))] = numAt(yCol, i);
      }
      if (allSeries.size > MAX_CHART_SERIES) {
        notices.push(
          `Showing the first ${MAX_CHART_SERIES} of ${allSeries.size} "${cfg.split}" series — fold the tail with SQL or filter the query.`,
        );
      }
      return {
        labels,
        datasets: Array.from(seriesMap, ([label, values]) => ({
          label,
          values,
        })),
        notices,
      };
    }

    // One dataset per checked measure.
    const ys = cfg.ys.slice(0, MAX_CHART_SERIES);
    if (cfg.ys.length > MAX_CHART_SERIES) {
      notices.push(`Plotting the first ${MAX_CHART_SERIES} measures.`);
    }
    const labels = [];
    for (let i = 0; i < plotCount; i += 1) labels.push(xValAt(i));
    const datasets = ys
      .map((name) => {
        const col = columns.find((c) => c.name === name);
        if (!col) return null;
        const values = [];
        for (let i = 0; i < plotCount; i += 1) values.push(numAt(col, i));
        return { label: name, values };
      })
      .filter(Boolean);
    return { labels, datasets, notices };
  }

  /* -- aggregating on the server --------------------------------------------
     The rows a chart gets are the ones the grid has loaded, a page at a time.
     A finished job's whole result is readable through odata, which aggregates
     ($apply) over every row, so the chart can GROUP BY the X axis instead of
     plotting a prefix. This only PLANS that read and reshapes its answer; the
     fetch belongs to the panel. */
  const AGGREGATES = {
    sum: { odata: "sum", label: "sum" },
    avg: { odata: "average", label: "avg" },
    min: { odata: "min", label: "min" },
    max: { odata: "max", label: "max" },
    count: { odata: "", label: "count" },
  };
  // Names odata's $apply takes as they are; anything else is not offered.
  const ODATA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

  const isTemporalColumn = (col) =>
    Boolean(col) && /DATE|TIMESTAMP/i.test(String(col.type || ""));

  // The widest unit that keeps a [lo, hi] range (ms) to `maxPoints` buckets or
  // fewer: hour, day, month or year. "" when there is no range to go on.
  const BUCKET_MS = { hour: 3600e3, day: 86400e3, month: 30.44 * 86400e3, year: 365.25 * 86400e3 };
  function pickBucket(lo, hi, maxPoints) {
    if (!isFinite(lo) || !isFinite(hi) || hi < lo) return "";
    const span = hi - lo;
    const limit = maxPoints || 400;
    for (const unit of ["hour", "day", "month"]) {
      if (span / BUCKET_MS[unit] <= limit) return unit;
    }
    return "year";
  }

  // {apply, orderby, top, groups, measures, bucket} for `req` ({fn, x, split,
  // ys, unit}) over `columns`, or {message} when it cannot be asked of odata,
  // or null for "no aggregation". `measures` lists {alias, name} - the column
  // the answer holds each aggregate in, and what the chart calls it. `unit`
  // (hour, day, month, year) buckets a date or timestamp X: odata can group
  // only by named columns, so the buckets are computed first
  // (compute(year(x) as a)/groupby((a), ...)) and `bucket` says how to turn
  // them back into one label per row.
  function aggregatePlan(columns, req) {
    const fn = AGGREGATES[req.fn] ? req.fn : "";
    if (!fn) return null;
    const known = (name) => columns.some((c) => c.name === name);
    if (!req.x || !known(req.x)) return { message: "Choose an X axis to group by." };
    const split = req.split && req.split !== req.x && known(req.split) ? req.split : "";
    const ys = fn === "count" ? [] : (req.ys || []).filter(known);
    if (fn !== "count" && !ys.length)
      return { message: "Tick at least one Y axis measure to build a chart." };
    const bad = [req.x, split].concat(ys).filter(Boolean).find((n) => !ODATA_NAME.test(n));
    if (bad)
      return {
        message: `"${bad}" can't be aggregated here (spaces and punctuation in a name); showing the rows as returned.`,
      };
    const taken = new Set(columns.map((c) => c.name));
    let n = 0;
    const alias = (prefix) => {
      let a = `${prefix}_${n++}`;
      while (taken.has(a)) a = `${prefix}_${n++}`;
      return a;
    };

    const xCol = columns.find((c) => c.name === req.x);
    const unit = BUCKET_MS[req.unit] && isTemporalColumn(xCol) ? req.unit : "";
    let compute = "";
    let bucket = null;
    let groups = [req.x];
    if (unit) {
      const parts = [];
      const fields = [];
      const add = (fnName) => {
        const a = alias("bkt");
        parts.push(`${fnName}(${req.x}) as ${a}`);
        fields.push(a);
      };
      if (unit === "year" || unit === "month") add("year");
      if (unit === "month") add("month");
      if (unit === "day" || unit === "hour") add("date");
      if (unit === "hour") add("hour");
      compute = `compute(${parts.join(",")})/`;
      groups = fields;
      bucket = { unit, fields };
    }
    if (split) groups.push(split);

    const measures =
      fn === "count"
        ? [{ alias: alias("agg"), name: "count", source: "" }]
        : ys.map((y) => ({ alias: alias("agg"), name: `${y} (${AGGREGATES[fn].label})`, source: y }));
    const aggregate = measures
      .map((m) => (fn === "count" ? `$count as ${m.alias}` : `${m.source} with ${AGGREGATES[fn].odata} as ${m.alias}`))
      .join(",");
    return {
      apply: `${compute}groupby((${groups.join(",")}),aggregate(${aggregate}))`,
      orderby: groups.join(","),
      // One more than is plotted, so a longer answer is noticed and said.
      top: MAX_AGGREGATE_POINTS + 1,
      x: req.x,
      split,
      groups,
      measures,
      bucket,
    };
  }

  // The odata read for a column's extent, to choose a bucket from.
  function rangePlan(x) {
    return ODATA_NAME.test(x || "")
      ? `aggregate(${x} with min as lo,${x} with max as hi)`
      : "";
  }

  const pad2 = (v) => String(v).padStart(2, "0");
  const dayOf = (v) => String(v).slice(0, 10);
  function bucketLabel(row, bucket) {
    const f = bucket.fields.map((k) => row[k]);
    if (f.some((v) => v === null || v === undefined)) return null;
    if (bucket.unit === "year") return String(f[0]);
    if (bucket.unit === "month") return `${f[0]}-${pad2(f[1])}`;
    if (bucket.unit === "day") return dayOf(f[0]);
    return `${dayOf(f[0])} ${pad2(f[1])}:00`;
  }

  // The odata answer as result columns, in the shape prepare() reads: the
  // grouping columns keep their types, the measures are numbers, and a bucketed
  // X is one label per bucket.
  function aggregateColumns(rows, plan, columns) {
    const list = Array.isArray(rows) ? rows : [];
    const typeOf = (name) => (columns.find((c) => c.name === name) || {}).type;
    const out = [];
    if (plan.bucket) {
      out.push({
        name: plan.x,
        type: "VARCHAR",
        values: list.map((r) => bucketLabel(r, plan.bucket)),
      });
      if (plan.split)
        out.push({
          name: plan.split,
          type: typeOf(plan.split),
          values: list.map((r) => (r[plan.split] === undefined ? null : r[plan.split])),
        });
    } else {
      plan.groups.forEach((name) =>
        out.push({
          name,
          type: typeOf(name),
          values: list.map((r) => (r[name] === undefined ? null : r[name])),
        }),
      );
    }
    plan.measures.forEach((m) =>
      out.push({
        name: m.name,
        type: "DOUBLE",
        values: list.map((r) => (r[m.alias] === undefined ? null : r[m.alias])),
      }),
    );
    return out;
  }

  /* -- theme ---------------------------------------------------------------
     Colours are read from the live CSS custom properties rather than baked in,
     so the palette and the chrome can never drift apart. Re-read on every
     render: a theme flip has to repaint an already-drawn chart. */
  function themeFromDocument() {
    var style = getComputedStyle(document.documentElement);
    var isDark =
      document.documentElement.getAttribute("data-theme") === "dark";
    function v(name, fallback) {
      return style.getPropertyValue(name).trim() || fallback;
    }
    return {
      isDark: isDark,
      palette: isDark ? CHART_PALETTE_DARK : CHART_PALETTE_LIGHT,
      surface: v("--ide-surface", isDark ? "#131d2a" : "#ffffff"),
      panel: v("--ide-panel-bg", isDark ? "#131d2a" : "#ffffff"),
      grid: v("--ide-border", "#d9e2e8"),
      text: v("--ide-text-muted", "#5f6b78"),
      heading: v("--ide-text", "#3d4a4e"),
      success: v("--success", "#00875a"),
      danger: v("--danger", "#c9372c"),
    };
  }

  /* -- loading the library --------------------------------------------------
     Monaco's AMD loader is already on the page by the time anyone opens the
     Chart tab, and ECharts ships a UMD wrapper: it checks for `define.amd`
     FIRST and registers as an anonymous AMD module, leaving window.echarts
     undefined. The old eager Chart.js tag dodged this by loading before
     Monaco (see the comment on its script tag); a lazily-loaded library
     cannot, so `define` is hidden for the duration of the fetch and restored
     the moment the script has run. onload fires after execution, so the
     restore is never observed by ECharts itself.

     This is safe here only because the Chart tab is opened by a human, long
     after Monaco has finished loading. Do not reuse this trick for anything
     that can race a real AMD load. */
  var loading = null;

  function loaded() {
    return typeof global.echarts !== "undefined";
  }

  function ensure() {
    if (loaded()) return Promise.resolve(global.echarts);
    if (loading) return loading;
    loading = new Promise(function (resolve, reject) {
      var prevDefine = global.define;
      var hid = Boolean(prevDefine && prevDefine.amd);
      if (hid) global.define = undefined;
      var restore = function () {
        if (hid) global.define = prevDefine;
      };
      var s = document.createElement("script");
      var version = global.__APP_VERSION;
      s.src = "/vendor/echarts/echarts.min.js" + (version ? "?v=" + version : "");
      s.onload = function () {
        restore();
        if (loaded()) resolve(global.echarts);
        else reject(new Error("echarts loaded but did not register"));
      };
      s.onerror = function () {
        restore();
        loading = null; // a dropped connection must not poison later attempts
        reject(new Error("failed to load echarts"));
      };
      document.head.appendChild(s);
    });
    return loading;
  }

  /* -- instance lifetime ----------------------------------------------------
     ECharts, unlike Chart.js, does not resize itself: without this observer a
     chart is correct when drawn and wrong after every split-pane drag. One
     instance per container, kept in a WeakMap so a detached panel is
     collectable. */
  var instances = new WeakMap();
  var observers = new WeakMap();

  function mount(container) {
    var existing = instances.get(container);
    if (existing && !existing.isDisposed()) return existing;
    var chart = global.echarts.init(container, null, { renderer: "canvas" });
    instances.set(container, chart);
    if (!observers.has(container) && typeof ResizeObserver !== "undefined") {
      var ro = new ResizeObserver(function () {
        var live = instances.get(container);
        if (live && !live.isDisposed()) live.resize();
      });
      ro.observe(container);
      observers.set(container, ro);
    }
    return chart;
  }

  function dispose(container) {
    var chart = container && instances.get(container);
    if (chart && !chart.isDisposed()) chart.dispose();
    instances.delete(container);
  }

  /* -- plotting semantics ---------------------------------------------------
     Everything the panel used to decide inline: which fallbacks apply, what
     gets capped, how rows are ordered, what the chart is called if nobody
     typed a title. Returns either {message} — the empty state to show — or a
     fully resolved plot. The cfg it returns is the EFFECTIVE one, which is not
     always the one asked for (see the scatter fallback). */
  function prepare(columns, requested) {
    if (!columns || !columns.length || !columns.some(isNumericColumn)) {
      return {
        message: "Run a query with at least one numeric column to build a chart.",
      };
    }

    var cfg = {
      type: requested.type,
      x: requested.x,
      ys: (requested.ys || []).slice(),
      split: requested.split || "",
      stacked: Boolean(requested.stacked),
      sort: requested.sort || "none",
      dualAxis: Boolean(requested.dualAxis),
      log: Boolean(requested.log),
      aggregate: requested.aggregate || "",
    };
    // A split-by locks Y to a single measure (the checkboxes are greyed to
    // match — see updateChartControlStates in sql_ide.js).
    if (cfg.split) cfg.ys = cfg.ys.slice(0, 1);
    // A big number is one number. It keeps cfg.x, because the rows still need
    // an order for the sparkline and for "which row is last", but it has no
    // split, no stack and no sort of its own.
    if (cfg.type === "bignumber") {
      cfg.ys = cfg.ys.slice(0, 1);
      cfg.split = "";
      cfg.stacked = false;
      cfg.dualAxis = false;
      cfg.sort = "none";
    }
    if (!cfg.ys.length) {
      return { message: "Tick at least one Y axis measure to build a chart." };
    }

    var notices = [];
    // A restored config can ask for scatter against a non-numeric X the pill
    // would have blocked interactively — fall back rather than plot
    // Number("United States") = NaN.
    var xCol = columns.find(function (c) {
      return c.name === cfg.x;
    });
    if (cfg.type === "scatter" && !isNumericColumn(xCol)) {
      cfg.type = "column";
      notices.push("Scatter needs a numeric X axis — showing columns instead.");
    }

    var built = buildChartData(columns, cfg);
    notices.push.apply(notices, built.notices);
    var labels = built.labels;
    var datasets = built.datasets;
    if (!datasets.length) {
      return { message: "Nothing to plot for this combination of fields." };
    }

    if (cfg.type === "pie") {
      // Fixed palette slots, never cycled; folding the tail into "Other"
      // would be client-side aggregation, which this renderer refuses to do.
      if (labels.length > MAX_CHART_SERIES) {
        notices.push(
          "Pie shows the first " +
            MAX_CHART_SERIES +
            " of " +
            labels.length +
            " slices — fold the tail with SQL or use a bar.",
        );
        labels = labels.slice(0, MAX_CHART_SERIES);
        datasets = datasets.map(function (d) {
          return { label: d.label, values: d.values.slice(0, MAX_CHART_SERIES) };
        });
      }
      datasets = datasets.slice(0, 1);
    }

    if (cfg.type !== "scatter") {
      var sorted = sortChartRows(labels, datasets, cfg.sort);
      labels = sorted.labels;
      datasets = sorted.datasets;
    }

    // A second Y axis needs two things to separate; with one measure there is
    // nothing to put on the right.
    if (cfg.dualAxis && datasets.length < 2) cfg.dualAxis = false;

    // A log axis cannot draw zero or negative values — ECharts drops those
    // points silently, which is the "chart quietly lies" failure every notice
    // in this file exists to prevent. Fall back rather than mislead.
    if (cfg.log) {
      var nonPositive = datasets.some(function (d) {
        return d.values.some(function (v) {
          return typeof v === "number" && v <= 0;
        });
      });
      if (nonPositive) {
        cfg.log = false;
        notices.push(
          "Log scale needs every value above zero — showing a linear axis instead.",
        );
      }
    }

    // An empty title box means "use the obvious one" rather than "no title",
    // so an exported PNG is never an anonymous rectangle of bars. The panel
    // shows this as placeholder text so it's clear what you'd get.
    var defaultTitle =
      cfg.type === "bignumber"
        ? cfg.ys[0]
        : cfg.ys.join(", ") +
          " by " +
          cfg.x +
          (cfg.split ? " split by " + cfg.split : "");

    return {
      cfg: cfg,
      labels: labels,
      datasets: datasets,
      notices: notices,
      defaultTitle: defaultTitle,
    };
  }

  /* -- the option object ----------------------------------------------------
     Mark specs (dataviz skill): bars <=24px with a rounded data-end; 2px lines
     with ringed markers; area fills are a wash, not a block; touching fills
     (stacked segments, pie slices) separate with a 2px surface-coloured gap,
     never a drawn border. */
  var fullFmt = new Intl.NumberFormat("en");

  function formatFull(v) {
    return typeof v === "number" && isFinite(v) ? fullFmt.format(v) : String(v);
  }

  // ECharts renders tooltips as HTML, so every data-derived string crossing
  // into one is escaped. Chart.js drew to canvas and could not be injected
  // into; this renderer can, and column values are arbitrary user data.
  function esc(s) {
    return String(s === null || s === undefined ? "" : s).replace(
      /[&<>"']/g,
      function (c) {
        return {
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        }[c];
      },
    );
  }

  /* A single headline figure with the series behind it as a sparkline.

     Reads the LAST row, not the first: on a time series the newest point is
     the headline, and every other reading of "the number" is a footnote. The
     delta against the previous row is stated with an arrow AND a sign as well
     as a colour, because colour alone is not a channel everyone has.

     No axes, no legend, no grid — a big number that needs a scale to be read
     is a line chart. */
  function bigNumberOption(prepared, theme, titleText) {
    var values = prepared.datasets[0].values;
    var labels = prepared.labels;
    var lastIdx = -1;
    for (var i = values.length - 1; i >= 0; i -= 1) {
      if (typeof values[i] === "number" && isFinite(values[i])) {
        lastIdx = i;
        break;
      }
    }
    var latest = lastIdx >= 0 ? values[lastIdx] : null;
    // The previous NON-NULL row, not simply lastIdx - 1: a gap in the series
    // is not a reading of zero, and comparing against one invents a change
    // that never happened.
    var prev = null;
    for (var j = lastIdx - 1; j >= 0; j -= 1) {
      if (typeof values[j] === "number" && isFinite(values[j])) {
        prev = values[j];
        break;
      }
    }

    var hue = theme.palette[0];
    var graphics = [];

    // What the number IS is the TITLE's job, exactly as on every other type —
    // and defaultTitle for a big number is the measure name, so an untitled
    // one is already labelled. Drawing the measure name again above the figure
    // put the same word on screen twice, 60px apart.
    graphics.push({
      type: "text",
      left: "center",
      top: "34%",
      style: {
        text: latest === null ? "—" : formatFull(latest),
        fill: theme.heading,
        font: "600 44px sans-serif",
        textAlign: "center",
      },
    });
    if (lastIdx >= 0 && labels[lastIdx] !== undefined) {
      graphics.push({
        type: "text",
        left: "center",
        top: "60%",
        style: {
          text: String(labels[lastIdx]),
          fill: theme.text,
          font: "12px sans-serif",
          textAlign: "center",
        },
      });
    }
    if (latest !== null && prev !== null) {
      var diff = latest - prev;
      var pct = prev === 0 ? null : (diff / Math.abs(prev)) * 100;
      var arrow = diff > 0 ? "▲" : diff < 0 ? "▼" : "■";
      var sign = diff > 0 ? "+" : "";
      var deltaColor =
        diff > 0 ? theme.success : diff < 0 ? theme.danger : theme.text;
      graphics.push({
        type: "text",
        left: "center",
        top: "50%",
        style: {
          text:
            arrow +
            " " +
            sign +
            formatFull(diff) +
            (pct === null ? "" : " (" + sign + pct.toFixed(1) + "%)"),
          fill: deltaColor,
          font: "600 13px sans-serif",
          textAlign: "center",
        },
      });
    }

    return {
      color: theme.palette,
      animationDuration: 300,
      title: titleText
        ? {
            text: titleText,
            left: "center",
            top: 4,
            textStyle: {
              color: theme.heading,
              fontSize: 14,
              fontWeight: 600,
            },
          }
        : undefined,
      // The sparkline is context, not the subject: it sits in the bottom third
      // with no axes, so it reads as a shape rather than as a chart the number
      // is annotating.
      grid: { left: 0, right: 0, top: "72%", bottom: 0 },
      xAxis: { type: "category", data: labels, show: false, boundaryGap: false },
      yAxis: { type: "value", show: false },
      tooltip: { show: false },
      graphic: graphics,
      series: [
        {
          type: "line",
          data: values,
          showSymbol: false,
          smooth: 0.25,
          silent: true,
          lineStyle: { width: 2, color: hue },
          areaStyle: { color: chartHexToRgba(hue, 0.12) },
        },
      ],
    };
  }

  function optionFor(prepared, theme, titleText) {
    if (prepared.cfg.type === "bignumber")
      return bigNumberOption(prepared, theme, titleText);
    var cfg = prepared.cfg;
    var labels = prepared.labels;
    var datasets = prepared.datasets;
    var palette = theme.palette;
    var horizontal = cfg.type === "bar";
    var stackable = ["column", "bar", "area"].indexOf(cfg.type) > -1;
    var stacked = cfg.stacked && stackable;
    var isLineLike = cfg.type === "line" || cfg.type === "area";
    // A legend is the identity channel for >=2 series; a single series needs
    // no legend box — the title already names it. Pie always keeps one
    // (slices need naming).
    var showLegend = datasets.length >= 2 || cfg.type === "pie";

    var series = datasets.map(function (d, i) {
      var hue = palette[i % palette.length];
      if (cfg.type === "pie") {
        return {
          name: d.label,
          type: "pie",
          radius: ["0%", "68%"],
          center: ["50%", "50%"],
          label: { show: false },
          itemStyle: { borderColor: theme.surface, borderWidth: 2 },
          data: labels.map(function (lab, s) {
            return { name: lab, value: d.values[s] };
          }),
        };
      }
      if (isLineLike) {
        return {
          name: d.label,
          type: "line",
          data: d.values,
          smooth: 0.25,
          showSymbol: true,
          symbol: "circle",
          symbolSize: 8,
          stack: stacked ? "total" : undefined,
          lineStyle: { width: 2, cap: "round", join: "round", color: hue },
          itemStyle: {
            color: hue,
            borderColor: theme.surface,
            borderWidth: 2,
          },
          areaStyle:
            cfg.type === "area" ? { color: chartHexToRgba(hue, 0.12) } : undefined,
        };
      }
      if (cfg.type === "scatter") {
        return {
          name: d.label,
          type: "scatter",
          symbolSize: 9,
          itemStyle: {
            color: hue,
            borderColor: theme.surface,
            borderWidth: 2,
          },
          data: d.values
            .map(function (v, r) {
              return [Number(labels[r]), v];
            })
            .filter(function (p) {
              return p[1] !== null && !isNaN(p[0]);
            }),
        };
      }
      // column / horizontal bar. Stacked segments trade the rounded end for
      // the 2px gap that separates them; an unstacked bar keeps the radius on
      // the end away from the axis.
      return {
        name: d.label,
        type: "bar",
        data: d.values,
        barMaxWidth: 24,
        stack: stacked ? "total" : undefined,
        itemStyle: {
          color: hue,
          borderRadius: stacked ? 0 : horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0],
          borderColor: stacked ? theme.surface : "transparent",
          borderWidth: stacked ? 2 : 0,
        },
      };
    });

    // Measure 1 keeps the left axis, 2..n move to the right. A per-measure
    // assignment UI would be the flexible answer, but the case this exists for
    // is "one big series and one small one", and a single checkbox answers it
    // without a second column of controls in a 220px rail.
    if (cfg.dualAxis && cfg.type !== "pie") {
      series.forEach(function (sr, i) {
        sr.yAxisIndex = i === 0 ? 0 : 1;
      });
    }

    // Named only when the axis means exactly one thing. Several measures
    // sharing one axis have no single name, and the legend is what identifies
    // them — but a dual axis puts measure 1 alone on the left, so it gets its
    // name back.
    var valueAxisTitle = cfg.split
      ? cfg.ys[0]
      : cfg.ys.length === 1 || cfg.dualAxis
        ? datasets[0].label
        : "";
    var axisLabel = { color: theme.text };
    var nameStyle = { color: theme.text };
    var categoryAxis = {
      type: "category",
      data: labels,
      name: cfg.x,
      nameLocation: "middle",
      nameGap: 30,
      nameTextStyle: nameStyle,
      axisLabel: axisLabel,
      axisTick: { show: false },
      axisLine: { lineStyle: { color: theme.grid } },
      splitLine: { show: false },
      // A horizontal bar's first row belongs at the TOP; ECharts counts a
      // category y-axis from the bottom by default, which silently reverses
      // the reading order the result set arrived in.
      inverse: horizontal,
    };
    var valueAxis = {
      // prepare() has already downgraded this to linear (with a notice) if any
      // value is <= 0, so reaching here means a log axis can actually draw.
      type: cfg.log ? "log" : "value",
      name: valueAxisTitle,
      nameLocation: "middle",
      nameGap: 52,
      nameTextStyle: nameStyle,
      axisLabel: {
        color: theme.text,
        formatter: function (v) {
          return chartCompactFmt.format(v);
        },
      },
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: theme.grid } },
    };

    var xAxis;
    var yAxis;
    if (cfg.type === "scatter") {
      xAxis = {
        type: "value",
        name: cfg.x,
        nameLocation: "middle",
        nameGap: 30,
        nameTextStyle: nameStyle,
        axisLabel: {
          color: theme.text,
          formatter: function (v) {
            return chartCompactFmt.format(v);
          },
        },
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: theme.grid } },
      };
      yAxis = valueAxis;
    } else if (cfg.type !== "pie") {
      xAxis = horizontal ? valueAxis : categoryAxis;
      yAxis = horizontal ? categoryAxis : valueAxis;
    }

    // The right-hand axis, when there is one. Its gridlines are deliberately
    // NOT drawn: two overlaid grids at different scales read as noise, and the
    // left axis already says where the horizontal lines are.
    var rightAxis = null;
    if (cfg.dualAxis && cfg.type !== "pie" && cfg.type !== "scatter") {
      rightAxis = {
        type: cfg.log ? "log" : "value",
        name: datasets
          .slice(1)
          .map(function (d) {
            return d.label;
          })
          .join(", "),
        nameLocation: "middle",
        nameGap: 46,
        nameTextStyle: nameStyle,
        position: "right",
        axisLabel: {
          color: theme.text,
          formatter: function (v) {
            return chartCompactFmt.format(v);
          },
        },
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
      };
      // Only the vertical arrangement has a second value axis to add: a
      // horizontal bar's left axis is the categories.
      if (horizontal) rightAxis = null;
    }

    // A rotated axis name sits nameGap px from the AXIS LINE, not from the
    // labels, and containLabel reserves room for the LABELS only — so the gap
    // has to be derived from how wide those labels actually are. Too small
    // and the name is drawn through them; too large and it is drawn off the
    // left edge of the canvas and silently half-disappears (which is what a
    // fixed 52px did to a "COUNT(*)" beside ticks as narrow as "60K": the
    // axis line landed at x=51, so the name's centre went to x=-0.8).
    //
    // Both axis types measure the same way; only the source of the widest
    // label differs. Capped, because one very long category would otherwise
    // push the name off-canvas and trade one unreadable label for another.
    if (yAxis && yAxis.name) {
      var widestPx;
      if (yAxis.type === "category") {
        widestPx =
          labels.reduce(function (w, l) {
            return Math.max(w, String(l).length);
          }, 0) * 6.2;
      } else {
        // Value ticks are whatever compact formatting makes of the range, so
        // measure the formatted extremes rather than the raw numbers —
        // 2500000 is 7 characters as a number and 4 as "2.5M".
        var lo = 0;
        var hi = 0;
        datasets.forEach(function (d) {
          d.values.forEach(function (v) {
            if (typeof v !== "number" || !isFinite(v)) return;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          });
        });
        widestPx =
          Math.max(
            chartCompactFmt.format(lo).length,
            chartCompactFmt.format(hi).length,
          ) * 6.2;
      }
      // +16 clears the labels; grid.left's 28 then covers this gap and the
      // rotated text's own height, so the name always lands on-canvas.
      yAxis.nameGap = Math.min(140, Math.round(widestPx) + 16);
    }

    var tooltip = {
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.heading },
      confine: true,
    };
    if (cfg.type === "pie" || cfg.type === "scatter") {
      tooltip.trigger = "item";
      tooltip.formatter = function (p) {
        if (cfg.type === "scatter") {
          return (
            p.marker +
            esc(p.seriesName) +
            "<br/>(" +
            formatFull(p.value[0]) +
            ", " +
            formatFull(p.value[1]) +
            ")"
          );
        }
        return p.marker + esc(p.name) + ": " + formatFull(p.value);
      };
    } else {
      tooltip.trigger = "axis";
      tooltip.axisPointer = { type: "shadow" };
      tooltip.formatter = function (params) {
        var arr = Array.isArray(params) ? params : [params];
        if (!arr.length) return "";
        var head = esc(arr[0].axisValueLabel || arr[0].name || "");
        var rows = arr.map(function (p) {
          return (
            p.marker + esc(p.seriesName) + ": " + formatFull(p.value)
          );
        });
        return [head].concat(rows).join("<br/>");
      };
    }

    return {
      color: palette,
      animationDuration: 300,
      textStyle: { color: theme.text },
      title: titleText
        ? {
            text: titleText,
            left: "center",
            top: 4,
            textStyle: {
              color: theme.heading,
              fontSize: 14,
              fontWeight: 600,
            },
          }
        : undefined,
      legend: showLegend
        ? {
            show: true,
            bottom: 0,
            icon: "circle",
            itemWidth: 8,
            itemHeight: 8,
            textStyle: { color: theme.text },
          }
        : { show: false },
      grid:
        cfg.type === "pie"
          ? undefined
          : {
              // containLabel reserves room for the tick LABELS only. An axis
              // name sits further out still (nameGap is measured from the
              // axis line, not from the labels), so without this extra
              // padding the rotated y-axis name is drawn off-canvas and
              // silently disappears.
              left: yAxis && yAxis.name ? 28 : 12,
              // Same reasoning as `left`: the right-hand axis name needs room
              // outside its own tick labels.
              right: rightAxis && rightAxis.name ? 28 : 24,
              top: titleText ? 44 : 16,
              bottom: (showLegend ? 40 : 12) + (xAxis && xAxis.name ? 22 : 0),
              containLabel: true,
            },
      tooltip: tooltip,
      xAxis: xAxis,
      yAxis: rightAxis ? [yAxis, rightAxis] : yAxis,
      series: series,
    };
  }

  /* Draws `prepared` into `container`. notMerge, because a re-render can drop
     series or swap axis types and a merged option would keep the old ones. */
  function render(container, prepared, titleText) {
    var theme = themeFromDocument();
    var chart = mount(container);
    chart.setOption(
      optionFor(prepared, theme, titleText || prepared.defaultTitle),
      true,
    );
    chart.resize();
    return chart;
  }

  /* The panel background is flattened in, because a transparent PNG is
     unreadable in an image viewer. */
  function toPNG(container) {
    var chart = instances.get(container);
    if (!chart || chart.isDisposed()) return "";
    // getDataURL throws outright on a zero-sized canvas — which is what a
    // chart drawn into a collapsed pane, or one whose tab was never shown,
    // actually has. Nothing to save is a legitimate answer here, not an
    // exception for the caller to handle. (toSVG has no such case: it renders
    // offscreen at a fixed size regardless of what the panel is doing.)
    if (!chart.getWidth() || !chart.getHeight()) return "";
    try {
      return chart.getDataURL({
        type: "png",
        pixelRatio: 2,
        backgroundColor: themeFromDocument().panel,
      });
    } catch (e) {
      return "";
    }
  }

  /* Vector export. renderToSVGString() only exists on an instance created
     with the SVG renderer, and the live one is canvas because that is what
     getDataURL needs for PNG — so this renders a throwaway instance offscreen
     from the same option object. Cheap precisely because optionFor() is
     independent of any instance.

     Exported at a fixed presentation size rather than at whatever size the
     panel happens to be: an export is for a slide or a document, and letting
     a dragged pane decide its aspect ratio is not a useful default. The panel
     background is painted in for the same reason the PNG is flattened — a
     transparent chart is unreadable dropped onto white or black. */
  function toSVG(prepared, titleText, width, height) {
    // Only a prepare() result can be drawn — anything else (a null, or the
    // {message} shape prepare() returns for an empty state) has nothing to
    // render and must not reach optionFor.
    if (!loaded() || !prepared || !prepared.cfg || !prepared.labels || !prepared.datasets)
      return "";
    var host = document.createElement("div");
    host.style.cssText =
      "position:absolute;left:-9999px;top:0;width:" +
      (width || 960) +
      "px;height:" +
      (height || 540) +
      "px";
    document.body.appendChild(host);
    var off = global.echarts.init(host, null, { renderer: "svg" });
    try {
      var theme = themeFromDocument();
      var option = optionFor(prepared, theme, titleText || prepared.defaultTitle);
      option.backgroundColor = theme.panel;
      // No animation on an instance that is measured once and thrown away —
      // renderToSVGString would otherwise capture a half-drawn first frame.
      option.animation = false;
      off.setOption(option, true);
      return off.renderToSVGString();
    } finally {
      off.dispose();
      host.remove();
    }
  }

  /* The same PNG as toPNG, as a Blob, for the clipboard.

     Decoded by hand rather than through fetch(dataUrl): a data: URL is not
     in connect-src under any sane CSP, and this is a pure string→bytes
     transform that has no business going near the network layer. */
  function toPNGBlob(container) {
    var dataUrl = toPNG(container);
    if (!dataUrl) return null;
    var base64 = dataUrl.split(",")[1];
    if (!base64) return null;
    try {
      var bin = atob(base64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: "image/png" });
    } catch (e) {
      return null;
    }
  }

  /* Whether the clipboard can take an image at all. Not every engine can:
     the caller hides the affordance where it can't, rather than offering a
     button that fails on click. */
  function canCopyImage() {
    return Boolean(
      global.ClipboardItem &&
        global.navigator &&
        global.navigator.clipboard &&
        global.navigator.clipboard.write,
    );
  }

  global.OpteryxChart = {
    MAX_POINTS: MAX_CHART_POINTS,
    MAX_SERIES: MAX_CHART_SERIES,
    PALETTE_LIGHT: CHART_PALETTE_LIGHT,
    PALETTE_DARK: CHART_PALETTE_DARK,
    isNumericColumn: isNumericColumn,
    defaultChartX: defaultChartX,
    defaultChartYs: defaultChartYs,
    hexToRgba: chartHexToRgba,
    formatCompact: function (v) {
      return chartCompactFmt.format(v);
    },
    formatFull: formatFull,
    buildChartData: buildChartData,
    aggregatePlan: aggregatePlan,
    rangePlan: rangePlan,
    pickBucket: pickBucket,
    isTemporalColumn: isTemporalColumn,
    aggregateColumns: aggregateColumns,
    AGGREGATES: AGGREGATES,
    sortRows: sortChartRows,
    themeFromDocument: themeFromDocument,
    ensure: ensure,
    loaded: loaded,
    mount: mount,
    prepare: prepare,
    optionFor: optionFor,
    render: render,
    dispose: dispose,
    toPNG: toPNG,
    toSVG: toSVG,
    toPNGBlob: toPNGBlob,
    canCopyImage: canCopyImage,
  };
})(window);
