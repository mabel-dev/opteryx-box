/*
 * Query replay — the execution trace drawn as a transit map and played back.
 *
 * The map follows one rule set, taken from what each operator does to the
 * relations flowing through it:
 *
 *   - Every scan starts a LINE. The line from the main source to the sink is
 *     the spine; a join's other input is a branch off it.
 *   - Inner / outer / cross joins: the branch's line runs INTO the join and
 *     carries on past it, alongside the spine, in a shared corridor.
 *   - Anti / semi joins (and unions): the branch's line TERMINATES at the
 *     join. Its rows only filter or feed the spine; none of its columns
 *     travel on.
 *   - Aggregates (and DISTINCT): every line terminates. A fresh line leaves —
 *     the grouped relation is a new thing.
 *
 * Trains are morsels. A train leaves a station when one of that operator's
 * spans finishes, carries that span's `rows_out` as its passengers, rides the
 * line to the consumer, and waits on the platform if the consumer is busy.
 *
 * What the trace does NOT record is which morsel is which: spans carry a node,
 * a worker, a time range and a row count, but no morsel id. Train-to-span
 * pairing is therefore reconstructed by first-in-first-out matching (the Nth
 * morsel an operator emitted is the Nth one its consumer picked up). Row
 * counts and timings are real; the pairing is a reconstruction, and the UI
 * says so.
 *
 * Everything above the `// ---- DOM` line is pure (no document, no canvas) so
 * it can be unit-tested under node; see tests/query-replay.test.mjs.
 */
(function (global) {
  "use strict";

  const RESULT_ID = "__result__";

  // ---- classification ------------------------------------------------------

  function sensorLabel(s) {
    return String((s && (s.operator || s.type)) || "");
  }

  function isScan(s) {
    if (!s) return false;
    if (s.type === "ReadRel") return true;
    const op = sensorLabel(s);
    return /(^|\s)SCAN$/.test(op) || /ReadNode$/.test(op);
  }

  function isJoin(s) {
    if (!s) return false;
    if (s.type === "JoinRel") return true;
    const op = sensorLabel(s);
    return /(^|\s)JOIN(\s|$)/.test(op) || /JoinNode$/.test(op);
  }

  // Anti and semi joins can be named in several places depending on the
  // engine version and rewrite that produced them ("LEFT ANTI", "SEMI JOIN",
  // a join_type field), so all of them are searched.
  function isAntiOrSemi(s) {
    if (!isJoin(s)) return false;
    // The engine's physical names for the existence-style joins.
    if (/(FilterJoin|ExistenceJoin)Node$/.test(sensorLabel(s))) return true;
    const haystack = [s.operator, s.join_type, s.kind, s.config, s.type]
      .filter(Boolean)
      .join(" ");
    return /\b(ANTI|SEMI)\b/i.test(haystack);
  }

  function isAggregate(s) {
    if (!s) return false;
    const op = sensorLabel(s);
    return (
      /AGGREGATE$/.test(op) ||
      /(^|\s)DISTINCT($|\s)/.test(op) ||
      /Aggregate\w*Node$/.test(op) ||
      /DistinctNode$/.test(op)
    );
  }

  function isUnion(s) {
    if (!s) return false;
    if (s.type === "UnionRel" || s.type === "SetRel") return true;
    const op = sensorLabel(s);
    return op === "UNION" || op === "SET OPERATION" || /UnionNode$/.test(op);
  }

  // "scan" | "join-through" | "join-ends" | "aggregate" | "union" | "other"
  function classify(s) {
    if (isScan(s)) return "scan";
    if (isJoin(s)) return isAntiOrSemi(s) ? "join-ends" : "join-through";
    if (isAggregate(s)) return "aggregate";
    if (isUnion(s)) return "union";
    return "other";
  }

  // ---- topology ------------------------------------------------------------

  // Builds the line/station structure from the plan DAG.
  //   sensorData: { "<id>": {operator, type, config, dataset, build_leg, probe_leg, ...} }
  //   edges:      [{from, to, leg}]   from = producer, to = consumer
  // Returns null when there is no plan to draw.
  function buildTopology(sensorData, edges) {
    sensorData = sensorData || {};
    edges = edges || [];
    const ids = Object.keys(sensorData);
    if (!ids.length) return null;

    const producers = new Map(); // consumer -> [{id, leg}]
    const consumerOf = new Map(); // producer -> consumer
    for (const e of edges) {
      const from = String(e.from);
      const to = String(e.to);
      if (!sensorData[from] || !sensorData[to]) continue;
      if (!producers.has(to)) producers.set(to, []);
      producers.get(to).push({ id: from, leg: e.leg ? String(e.leg) : "" });
      consumerOf.set(from, to);
    }

    // The sink is the node nothing consumes. With several, the one with the
    // largest subtree is the query; the rest are left off the map.
    const sizeOf = (id, seen = new Set()) => {
      if (seen.has(id)) return 0;
      seen.add(id);
      let n = 1;
      for (const p of producers.get(id) || []) n += sizeOf(p.id, seen);
      return n;
    };
    const roots = ids.filter((id) => !consumerOf.has(id));
    const rootId = (roots.length ? roots : ids).slice().sort((a, b) => sizeOf(b) - sizeOf(a))[0];

    const stations = new Map();
    const order = []; // stations in producers-first order
    const lines = []; // [{id, source}]
    let trackCount = 0;
    const visiting = new Set();

    const newLine = (source) => {
      const line = { id: lines.length, source };
      lines.push(line);
      return line.id;
    };

    // Which producer continues the spine. Anti/semi keep the preserved (left)
    // side; an inner/outer/cross join follows the probe side — the larger
    // flow, and the one whose rows the join actually emits.
    const pickMain = (kind, sensor, ps) => {
      const byLeg = (leg) => ps.find((p) => p.leg === leg);
      if (kind === "join-through" && sensor.probe_leg && byLeg(String(sensor.probe_leg))) {
        return byLeg(String(sensor.probe_leg));
      }
      return byLeg("left") || ps[0];
    };

    // Returns { lines: [lineId...] leaving this node, mainLine }.
    function walk(id, track) {
      // A node reached twice (a CTE read by two consumers) is drawn once.
      if (stations.has(id)) return { lines: stations.get(id).leaving, mainLine: stations.get(id).mainLine };
      if (visiting.has(id)) return { lines: [], mainLine: null };
      visiting.add(id);
      const sensor = sensorData[id];
      const kind = classify(sensor);
      const ps = producers.get(id) || [];
      const st = {
        id,
        kind,
        sensor,
        track,
        lines: [],
        ends: [],
        starts: [],
        mainLine: null,
        producers: ps,
        consumer: consumerOf.get(id) || (id === rootId ? RESULT_ID : null),
        col: 0,
      };
      let mainLines = [];
      let sideLines = [];
      let mainLine = null;

      if (!ps.length) {
        mainLine = newLine(id);
        st.starts.push(mainLine);
      } else {
        const main = pickMain(kind, sensor, ps);
        const mainRes = walk(main.id, track);
        mainLines = mainRes.lines.slice();
        mainLine = mainRes.mainLine;
        st.mainProducer = main.id;
        st.sideProducers = [];
        for (const p of ps) {
          if (p === main) continue;
          const sideTrack = ++trackCount;
          const res = walk(p.id, sideTrack);
          st.sideProducers.push({ id: p.id, track: sideTrack, lines: res.lines });
          sideLines.push(...res.lines);
        }
      }
      const arriving = [...mainLines, ...sideLines];

      let leaving;
      if (kind === "join-through") {
        // the branch's line carries on past the join, beside the spine
        leaving = arriving.slice();
      } else if (kind === "join-ends" || kind === "union") {
        // the branch's line stops here; only the spine continues
        leaving = mainLines.slice();
        st.ends = sideLines.slice();
      } else if (kind === "aggregate") {
        // every line stops; the grouped relation is a new line
        st.ends = arriving.slice();
        mainLine = newLine(id);
        st.starts.push(mainLine);
        leaving = [mainLine];
      } else {
        leaving = arriving.slice();
      }
      if (!ps.length) leaving = [mainLine];

      st.lines = Array.from(new Set([...arriving, ...st.starts, ...leaving])).sort((a, b) => a - b);
      st.leaving = leaving;
      st.mainLine = mainLine;
      stations.set(id, st);
      order.push(id);
      visiting.delete(id);
      return { lines: leaving, mainLine };
    }

    const top = walk(rootId, 0);

    // Result terminus: everything still running ends here.
    const root = stations.get(rootId);
    const result = {
      id: RESULT_ID,
      kind: "result",
      sensor: null,
      track: 0,
      lines: top.lines.slice(),
      ends: top.lines.slice(),
      starts: [],
      mainLine: top.mainLine,
      producers: [{ id: rootId, leg: "" }],
      consumer: null,
      col: 0,
      leaving: [],
    };
    stations.set(RESULT_ID, result);
    order.push(RESULT_ID);

    // Columns. A branch needs enough horizontal room to bend into the spine
    // at 45 degrees, which grows with how many tracks away it is.
    const COLW = 132;
    const TRACK_GAP = 84;
    for (const id of order) {
      const st = stations.get(id);
      let col = 0;
      for (const p of st.producers) {
        const ps = stations.get(p.id);
        if (!ps) continue;
        const dTracks = Math.abs(ps.track - st.track);
        const need = Math.max(1, Math.ceil((dTracks * TRACK_GAP) / COLW));
        col = Math.max(col, ps.col + need);
      }
      st.col = col;
    }

    return {
      stations,
      order,
      lines,
      rootId,
      tracks: trackCount + 1,
      cols: Math.max(...order.map((id) => stations.get(id).col)) + 1,
      COLW,
      TRACK_GAP,
      root,
    };
  }

// ---- physical plan, reconstructed from the trace ---------------------------

  // The plan's sensor_data and edges are keyed by LOGICAL plan node ids; the
  // trace's operator_ids are the engine's PHYSICAL nodes, numbered separately,
  // and the trace carries only their display names. When the two don't line up
  // (they usually don't) there is no way to say which span belongs to which
  // plan node — so the map is rebuilt from the physical nodes themselves.
  //
  // Edges come from how the engine runs a pipeline: one worker carries a morsel
  // through consecutive operators back to back, so span B starting a few
  // microseconds after span A ends, on the same worker, with B not a source and
  // A not a sink, means A's node feeds B's node. Voting over every morsel makes
  // that robust to the odd coincidence.
  //
  // A pipeline breaker is two physical nodes: the sink that absorbs
  // (join build, aggregate input, sort input) and the node that later emits
  // (join probe, aggregate output, sort output). They are one thing to a
  // reader, so they merge into one station. A scan's chain of read stages
  // (decode, pushed-down filter, pruning) merges into the scan.
  const PHYSICAL_GAP_S = 50e-6;

  function physicalOverlap(execOps, sensorData) {
    const ids = new Set();
    for (const op of execOps || []) {
      if ((op.operator_name || "").startsWith("ExitNode")) continue;
      ids.add(String(op.operator_id));
    }
    if (!ids.size) return 0;
    let hit = 0;
    for (const id of ids) if (sensorData && sensorData[id]) hit++;
    return hit / ids.size;
  }

  function inferPhysicalPlan(execOps, logicalSensor) {
    const nameOf = (op) => String(op.operator_name || "").replace(/\s*\[\w+\]$/, "");
    const spans = [];
    for (const op of execOps || []) {
      const role = roleOf(op);
      if (!["source", "operator", "sink"].includes(role)) continue;
      if ((op.operator_name || "").startsWith("ExitNode")) continue;
      spans.push({
        node: String(op.operator_id),
        name: nameOf(op),
        role,
        worker: op.worker_id,
        start: +op.wall_start || 0,
        end: Math.max(+op.wall_end || 0, +op.wall_start || 0),
        rows: +op.rows_out || 0,
        raw: op,
      });
    }
    if (!spans.length) return null;

    // 1. who feeds whom
    const byWorker = new Map();
    for (const sp of spans) {
      if (!byWorker.has(sp.worker)) byWorker.set(sp.worker, []);
      byWorker.get(sp.worker).push(sp);
    }
    const votes = new Map(); // node -> Map(pred -> n)
    for (const list of byWorker.values()) {
      list.sort((a, b) => a.start - b.start || a.end - b.end);
      for (let i = 1; i < list.length; i++) {
        const a = list[i - 1];
        const b = list[i];
        if (b.role === "source" || a.role === "sink") continue;
        if (a.node === b.node || !(a.rows > 0)) continue;
        if (b.start - a.end > PHYSICAL_GAP_S) continue;
        if (!votes.has(b.node)) votes.set(b.node, new Map());
        const m = votes.get(b.node);
        m.set(a.node, (m.get(a.node) || 0) + 1);
      }
    }
    const predOf = new Map();
    for (const [node, m] of votes) {
      predOf.set(node, [...m.entries()].sort((x, y) => y[1] - x[1])[0][0]);
    }

    const nodes = new Map();
    for (const sp of spans) {
      if (!nodes.has(sp.node)) nodes.set(sp.node, { id: sp.node, name: sp.name, roles: new Set(), spans: [] });
      const n = nodes.get(sp.node);
      n.roles.add(sp.role);
      n.spans.push(sp);
    }
    const idNum = (id) => Number(id);
    const sortedIds = [...nodes.keys()].sort((a, b) => idNum(a) - idNum(b));

    // 2. breaker pairs: a sink-only node and the next same-named node that emits
    const station = new Map(); // sink-half id -> emitting-half id
    const taken = new Set();
    const buildPreds = new Map(); // emitting-half id -> pred that fed the sink half
    for (const id of sortedIds) {
      const n = nodes.get(id);
      if (n.roles.size !== 1 || !n.roles.has("sink")) continue;
      const partner = sortedIds.find((other) => {
        if (idNum(other) <= idNum(id) || taken.has(other)) return false;
        const o = nodes.get(other);
        return o.name === n.name && !o.roles.has("sink");
      });
      if (!partner) continue;
      taken.add(partner);
      station.set(id, partner);
      buildPreds.set(partner, predOf.get(id));
    }

    // 3. read chains: Y merges into X when both are the same *ReadNode and X feeds Y
    const readHead = new Map(); // physical id -> head id
    for (const id of sortedIds) {
      const n = nodes.get(id);
      if (!/ReadNode$/.test(n.name)) continue;
      const pred = predOf.get(id);
      const pn = pred && nodes.get(pred);
      if (pn && pn.name === n.name) readHead.set(id, readHead.get(pred) || pred);
    }
    const stationOf = (id) => readHead.get(id) || station.get(id) || id;
    const chainTail = new Map(); // head id -> tail id (the last stage emits)
    for (const id of sortedIds) {
      const head = readHead.get(id);
      if (head) chainTail.set(head, id);
    }

    // 4. stations, their producers, and spans rewritten to station ids
    const stationIds = sortedIds.filter((id) => stationOf(id) === id);
    const sensor = {};
    for (const sid of stationIds) {
      sensor[sid] = { operator: nodes.get(sid).name, physical: true, type: "" };
    }

    // dataset names: a scan's final stage emits as many rows as the logical
    // plan's scan did, which is unique enough to say which table it read.
    const logicalScans = Object.values(logicalSensor || {}).filter(
      (s) => s && s.dataset && Number.isFinite(+s.records_out),
    );
    for (const sid of stationIds) {
      if (!/ReadNode$/.test(nodes.get(sid).name)) continue;
      const tail = chainTail.get(sid) || sid;
      const total = nodes
        .get(tail)
        .spans.filter((sp) => sp.role !== "sink")
        .reduce((a, sp) => a + sp.rows, 0);
      const hits = logicalScans.filter((s) => +s.records_out === total);
      if (hits.length === 1) sensor[sid].dataset = hits[0].dataset;
    }

    // Producers. A merged breaker has two: what fed the sink half (build) and
    // what feeds the emitting half (probe).
    const edges = [];
    for (const sid of stationIds) {
      const own = predOf.get(sid);
      const build = buildPreds.get(sid);
      const toStation = (p) => (p == null ? null : stationOf(p));
      if (build != null && own != null) {
        sensor[sid].build_leg = "build";
        sensor[sid].probe_leg = "probe";
        edges.push({ from: toStation(build), to: sid, leg: "build" });
        edges.push({ from: toStation(own), to: sid, leg: "probe" });
      } else if (build != null || own != null) {
        edges.push({ from: toStation(build != null ? build : own), to: sid, leg: "" });
      }
    }

    const outOps = [];
    for (const sp of spans) {
      const sid = stationOf(sp.node);
      let role = sp.role;
      // inner read stages show as work inside the scan but emit nothing of
      // their own: only the chain's last stage hands rows on
      if (chainTail.has(sid) && sp.node !== chainTail.get(sid)) role = "inner";
      outOps.push({
        operator_id: sid,
        operator_name: `${sp.name} [${role}]`,
        wall_start: sp.start,
        wall_end: sp.end,
        rows_out: sp.rows,
        worker_id: sp.worker,
      });
    }
    return {
      sensor_data: sensor,
      edges: edges.filter((e) => e.from != null && e.from !== e.to),
      execOps: outOps,
    };
  }

  // ---- trains --------------------------------------------------------------

  function roleOf(op) {
    const m = /\[(\w+)\]$/.exec(op.operator_name || "");
    return m ? m[1] : "";
  }

  // Turns the trace's execution spans into trains and station dwells.
  //   execOps: trace.exec_timelines.ops
  //   total:   total duration in seconds
  // Returns { trains, dwells, perStation, total }.
  //   train: {from, to, dep, arr, travel, rows, line}
  //   dwell: {node, start, end, rowsIn, rowsOut, line}
  function buildTrains(topo, execOps, total) {
    const spansByNode = new Map();
    for (const op of execOps || []) {
      const role = roleOf(op);
      if (role === "io_wait") continue;
      if ((op.operator_name || "").startsWith("ExitNode")) continue;
      const id = String(op.operator_id);
      if (!topo.stations.has(id)) continue;
      if (!spansByNode.has(id)) spansByNode.set(id, []);
      spansByNode.get(id).push({
        role,
        start: +op.wall_start || 0,
        end: Math.max(+op.wall_end || 0, +op.wall_start || 0),
        rows: +op.rows_out || 0,
        worker: op.worker_id,
      });
    }
    for (const spans of spansByNode.values()) spans.sort((a, b) => a.start - b.start);

    total = total > 0 ? total : Math.max(1e-9, ...[...spansByNode.values()].flat().map((s) => s.end));
    // How long a train takes to ride one hop, for display. Inside a pipeline a
    // morsel moves between operators in microseconds, which would make every
    // hop invisible, so each hop gets a floor of a couple of percent of the
    // run. Waiting on a platform is still the real gap beyond that.
    const TRAVEL = Math.max(total * 0.03, 1e-6);
    const ADJACENT_S = 200e-6;

    const trains = [];
    const dwells = [];

    // Emitters: spans that hand a morsel on. Source spans emit (scan, or a
    // blocking operator giving up its result); operator spans receive and emit.
    const emittersOf = (id) =>
      (spansByNode.get(id) || [])
        .filter((s) => (s.role === "source" || s.role === "operator") && s.rows > 0)
        .sort((a, b) => a.end - b.end);

    for (const id of topo.order) {
      const st = topo.stations.get(id);
      if (id === RESULT_ID) continue;
      const spans = spansByNode.get(id) || [];

      // Consumers of this station's input: sink spans absorb a morsel, operator
      // spans transform one. Scans consume nothing.
      const sinkSpans = spans.filter((s) => s.role === "sink");
      const opSpans = spans.filter((s) => s.role === "operator");
      const hasInputs = st.producers.length > 0;

      // dwell: every span is time a morsel spent at the station
      const claim = new Map(); // span -> rows in

      if (hasInputs) {
        // Which consumer spans each producer's trains may claim. A join's two
        // legs split sink/operator when both exist (build absorbs, probe
        // streams); otherwise the legs share one pool.
        const pool = (sinkSpans.length ? sinkSpans : opSpans).slice();
        const both = sinkSpans.length && opSpans.length && st.producers.length > 1;
        const buildLeg = st.sensor && st.sensor.build_leg ? String(st.sensor.build_leg) : "";
        const claimFor = new Map(); // producer id -> pool
        if (both && buildLeg) {
          for (const p of st.producers) {
            claimFor.set(p.id, p.leg === buildLeg ? sinkSpans : opSpans);
          }
        }

        const pools = new Map(); // pool array -> departures routed to it
        for (const p of st.producers) {
          const target = claimFor.get(p.id) || pool;
          if (!pools.has(target)) pools.set(target, []);
          for (const d of emittersOf(p.id)) pools.get(target).push({ ...d, producer: p.id });
        }

        for (const [target, departures] of pools) {
          departures.sort((a, b) => a.end - b.end);
          const consumers = target.slice().sort((a, b) => a.start - b.start);
          const claimed = new Set();
          let ci = 0;
          for (const d of departures) {
            // Inside a pipeline one worker carries the morsel straight on, so
            // the consumer is the same worker's next span, microseconds later.
            let c = null;
            if (d.worker != null && d.worker !== -1) {
              c =
                consumers.find(
                  (x) =>
                    !claimed.has(x) &&
                    x.worker === d.worker &&
                    x.start >= d.end - 1e-9 &&
                    x.start - d.end <= ADJACENT_S,
                ) || null;
            }
            // Otherwise the Nth morsel out is the Nth one taken in.
            if (!c) {
              while (ci < consumers.length && (claimed.has(consumers[ci]) || consumers[ci].start < d.end - 1e-9)) ci++;
              c = ci < consumers.length ? consumers[ci] : null;
            }
            if (c) claimed.add(c);
            const arr = c ? Math.max(c.start, d.end + TRAVEL) : d.end + TRAVEL;
            const travel = Math.min(TRAVEL, Math.max(arr - d.end, 0));
            const prod = topo.stations.get(d.producer);
            trains.push({
              from: d.producer,
              to: id,
              dep: d.end,
              arr,
              travel,
              rows: d.rows,
              line: prod ? prod.mainLine : null,
            });
            if (c) claim.set(c, d.rows);
          }
        }
      }

      for (const s of spans) {
        // io_wait is excluded upstream; every remaining span is the station
        // working, whether it absorbs, transforms or produces.
        dwells.push({
          node: id,
          start: s.start,
          end: s.end,
          rowsIn: claim.has(s) ? claim.get(s) : null,
          rowsOut: s.role === "sink" ? 0 : s.rows,
          line: st.mainLine,
        });
      }
    }

    // Final leg: the root station's output reaches the result.
    for (const d of emittersOf(topo.rootId)) {
      const root = topo.stations.get(topo.rootId);
      trains.push({
        from: topo.rootId,
        to: RESULT_ID,
        dep: d.end,
        arr: d.end + TRAVEL,
        travel: TRAVEL,
        rows: d.rows,
        line: root.mainLine,
      });
    }

    trains.sort((a, b) => a.dep - b.dep);
    dwells.sort((a, b) => a.start - b.start);

    // Cumulative rows out per station, for the live counters.
    const perStation = new Map();
    for (const id of topo.order) perStation.set(id, { times: [], cum: [], busyS: 0, spans: 0 });
    for (const id of topo.order) {
      if (id === RESULT_ID) continue;
      const rec = perStation.get(id);
      let sum = 0;
      for (const d of emittersOf(id)) {
        sum += d.rows;
        rec.times.push(d.end);
        rec.cum.push(sum);
      }
    }
    const resultRec = perStation.get(RESULT_ID);
    {
      let sum = 0;
      for (const t of trains.filter((x) => x.to === RESULT_ID).sort((a, b) => a.arr - b.arr)) {
        sum += t.rows;
        resultRec.times.push(t.arr);
        resultRec.cum.push(sum);
      }
    }
    for (const d of dwells) {
      const rec = perStation.get(d.node);
      rec.busyS += d.end - d.start;
      rec.spans += 1;
    }

    return { trains, dwells, perStation, total };
  }

  // Rows a station had emitted by time t (binary search over the cumulative).
  function cumulativeAt(rec, t) {
    if (!rec || !rec.times.length) return 0;
    let lo = 0;
    let hi = rec.times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rec.times[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo ? rec.cum[lo - 1] : 0;
  }

  // ---- geometry ------------------------------------------------------------

  const LANE_GAP = 6;
  const DWELL_SHOWN = 3;
  const MARGIN_X = 70;
  const MARGIN_TOP = 92;
  const MARGIN_BOTTOM = 56;

  function stationX(topo, st) {
    return MARGIN_X + st.col * topo.COLW;
  }
  function stationY(topo, st) {
    return MARGIN_TOP + st.track * topo.TRACK_GAP;
  }
  // Where a given line sits within a station's bundle.
  function lanePoint(topo, st, lineId) {
    const idx = Math.max(0, st.lines.indexOf(lineId));
    const n = st.lines.length;
    return {
      x: stationX(topo, st),
      y: stationY(topo, st) + (idx - (n - 1) / 2) * LANE_GAP,
    };
  }

  // Octilinear connector: run level, then take the 45 degree bend into the
  // destination. When there isn't room for a clean bend it falls back to one
  // straight diagonal rather than overshooting.
  function connector(a, b) {
    const dy = b.y - a.y;
    const dx = b.x - a.x;
    if (Math.abs(dy) < 0.5) return [a, b];
    if (dx >= Math.abs(dy)) {
      return [a, { x: b.x - Math.abs(dy), y: a.y }, b];
    }
    return [a, b];
  }

  function pathLength(pts) {
    let L = 0;
    for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    return L;
  }

  function pointAt(pts, frac) {
    const L = pathLength(pts);
    if (L === 0) return { x: pts[0].x, y: pts[0].y };
    let want = Math.max(0, Math.min(1, frac)) * L;
    for (let i = 1; i < pts.length; i++) {
      const seg = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      if (want <= seg || i === pts.length - 1) {
        const f = seg ? want / seg : 0;
        return {
          x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * f,
          y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * f,
        };
      }
      want -= seg;
    }
    return pts[pts.length - 1];
  }

  // Everything the player needs that depends only on the plan: where each line
  // runs, and the path a train takes along each edge.
  function buildGeometry(topo) {
    const linePaths = new Map(); // lineId -> points
    for (const l of topo.lines) linePaths.set(l.id, []);

    for (const id of topo.order) {
      const st = topo.stations.get(id);
      for (const lineId of st.lines) {
        const pts = linePaths.get(lineId);
        if (!pts) continue;
        const here = lanePoint(topo, st, lineId);
        // Only join a line to its previous point if this station is on its
        // route: it either arrived here, started here, or leaves from here.
        const prev = pts.length ? pts[pts.length - 1] : null;
        if (prev) {
          for (const p of connector(prev, here).slice(1)) pts.push(p);
        } else {
          pts.push(here);
        }
      }
    }

    const edgePaths = new Map(); // "from>to" -> points
    for (const id of topo.order) {
      const st = topo.stations.get(id);
      for (const p of st.producers) {
        const ps = topo.stations.get(p.id);
        if (!ps) continue;
        const line = ps.mainLine;
        const a = lanePoint(topo, ps, line);
        const b = lanePoint(topo, st, st.lines.includes(line) ? line : st.lines[0]);
        edgePaths.set(`${p.id}>${id}`, connector(a, b));
      }
    }

    const width = MARGIN_X * 2 + (topo.cols - 1) * topo.COLW + 40;
    const height = MARGIN_TOP + (topo.tracks - 1) * topo.TRACK_GAP + MARGIN_BOTTOM;
    return { linePaths, edgePaths, width, height };
  }

  // ---- labels --------------------------------------------------------------

  function compactCount(n) {
    n = Math.round(+n || 0);
    if (n < 1000) return String(n);
    if (n < 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
    if (n < 1e6) return Math.round(n / 1e3) + "k";
    if (n < 1e7) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n < 1e9) return Math.round(n / 1e6) + "M";
    return (n / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
  }

  function stationTitle(st) {
    if (st.kind === "result") return "Result";
    const s = st.sensor || {};
    if (s.physical) {
      // "GroupedAggregateHashedNode" -> "GROUPED AGGREGATE"
      return String(s.operator)
        .replace(/Node$/, "")
        .replace(/Hashed$/, "")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .toUpperCase();
    }
    return String(s.operator || s.type || st.id);
  }

  function stationSubtitle(st) {
    if (st.kind === "result") return "";
    const s = st.sensor || {};
    const strip = (v) => String(v == null ? "" : v).replace(/\s+AS\s+\$[^\s,)]+/gi, "").trim();
    if (st.kind === "scan" && s.dataset) return strip(s.dataset).split(".").pop();
    return "";
  }

  // Playback rates as [label, fraction of real time]. Queries finish in
  // milliseconds, so every step is a slow-motion one; 1/10 is the fastest.
  const SPEED_STEPS = [
    ["1/10", 1 / 10],
    ["1/50", 1 / 50],
    ["1/100", 1 / 100],
    ["1/250", 1 / 250],
    ["1/500", 1 / 500],
    ["1/1000", 1 / 1000],
  ];
  const SPEEDS = SPEED_STEPS.map((x) => x[1]);

  // The speed whose replay lands closest to ten seconds.
  function defaultSpeed(totalSeconds) {
    let best = SPEEDS[0];
    let bestGap = Infinity;
    for (const s of SPEEDS) {
      const gap = Math.abs(Math.log((totalSeconds / s) / 10));
      if (gap < bestGap) {
        best = s;
        bestGap = gap;
      }
    }
    return best;
  }

  // ---- DOM -----------------------------------------------------------------

  function cssVar(el, name, fallback) {
    const v = getComputedStyle(el).getPropertyValue(name).trim();
    return v || fallback;
  }

  function formatSeconds(s) {
    if (s < 1) return (s * 1000).toFixed(s < 0.01 ? 2 : 1) + "ms";
    if (s < 60) return s.toFixed(2) + "s";
    return Math.floor(s / 60) + "m " + (s % 60).toFixed(0) + "s";
  }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  let activePlayer = null;

  // Draws the replay into `host`. opts:
  //   payload: the /results payload ({sensor_data, edges, trace})
  //   palette: array of line colours
  function render(host, opts) {
    if (activePlayer) activePlayer.destroy();
    activePlayer = null;

    const payload = (opts && opts.payload) || {};
    const trace = payload.trace || {};
    const execOps = (trace.exec_timelines && trace.exec_timelines.ops) || [];
    // The trace's ids are the engine's physical nodes; the plan's are logical.
    // When they line up, use the plan as given. When they don't, rebuild the
    // map from the trace itself (see inferPhysicalPlan).
    let planSensor = payload.sensor_data;
    let planEdges = payload.edges;
    let ops = execOps;
    if (execOps.length && physicalOverlap(execOps, payload.sensor_data) < 0.5) {
      const inferred = inferPhysicalPlan(execOps, payload.sensor_data);
      if (inferred) {
        planSensor = inferred.sensor_data;
        planEdges = inferred.edges;
        ops = inferred.execOps;
      }
    }
    const topo = buildTopology(planSensor, planEdges);

    if (!topo) {
      host.innerHTML = `<div class="qplan-empty">No execution plan is available for this job, so there is no map to draw.</div>`;
      return;
    }
    if (!execOps.length) {
      host.innerHTML = `<div class="qplan-empty">The trace holds no operator activity to replay.</div>`;
      return;
    }

    const totalFromTrace = trace.exec_timelines && trace.exec_timelines.total_duration;
    const built = buildTrains(topo, ops, totalFromTrace);
    const total = built.total;
    const geom = buildGeometry(topo);
    const palette = (opts && opts.palette && opts.palette.length ? opts.palette : ["#07797c", "#e07000", "#4438a8", "#2a3e8f"]);
    const lineColor = (id) => palette[(id == null ? 0 : id) % palette.length];

    host.innerHTML = `
      <div class="replay">
        <div class="replay-bar">
          <button type="button" class="replay-btn" data-role="play" title="Play / pause (space)" aria-label="Play">▶</button>
          <button type="button" class="replay-btn replay-btn--ghost" data-role="restart" title="Back to start" aria-label="Restart">⏮</button>
          <input type="range" class="replay-scrub" min="0" max="1000" value="0" step="1" aria-label="Replay position" />
          <span class="replay-time" data-role="time"></span>
          <label class="replay-speed">Speed
            <select data-role="speed">${SPEED_STEPS.map(([label], i) => `<option value="${i}">${label}</option>`).join("")}</select>
          </label>
        </div>
        ${trace.truncated ? `<div class="trace-truncated-banner">Trace truncated — a worker's span arena filled up, so some trains never ran on this map.</div>` : ""}
        <div class="replay-stage"><canvas class="replay-canvas"></canvas><div class="replay-tip hidden"></div></div>
        <div class="replay-legend" data-role="legend"></div>
        <p class="replay-note">Row counts and timings are read from the trace. The trace doesn't record which morsel is which, so each train is paired to the next unclaimed span of the operator that received it — an approximation of the route, not a record of it.</p>
      </div>`;

    const $ = (sel) => host.querySelector(sel);
    const canvas = $(".replay-canvas");
    const stage = $(".replay-stage");
    const tip = $(".replay-tip");
    const playBtn = $('[data-role="play"]');
    const restartBtn = $('[data-role="restart"]');
    const scrub = $(".replay-scrub");
    const timeEl = $('[data-role="time"]');
    const speedSel = $('[data-role="speed"]');

    // legend: one entry per line, named for where it began
    const legendHtml = topo.lines
      .map((l) => {
        const src = topo.stations.get(l.source);
        const name = src ? stationSubtitle(src) || stationTitle(src) : "line";
        const origin = src && src.kind === "aggregate" ? `${name} (grouped)` : name;
        return `<span class="trace-legend-item"><span class="trace-legend-swatch" style="background:${lineColor(l.id)}"></span>${esc(origin)}</span>`;
      })
      .join("");
    $('[data-role="legend"]').innerHTML = legendHtml;

    let speed = defaultSpeed(total);
    speedSel.value = String(SPEEDS.indexOf(speed));
    let t = 0;
    let playing = false;
    let raf = 0;
    let lastTs = 0;
    let colors = null;

    function readColors() {
      colors = {
        text: cssVar(host, "--ide-text", "#1b2733"),
        muted: cssVar(host, "--ide-text-muted", "#5f6b78"),
        faint: cssVar(host, "--ide-text-faint", "#a9b4c0"),
        surface: cssVar(host, "--ide-surface", "#ffffff"),
        border: cssVar(host, "--ide-border", "#d8dee6"),
      };
    }

    function fit() {
      readColors();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(geom.width, stage.clientWidth || 0);
      const h = geom.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = w + "px";
      canvas.style.height = h + "px";
      draw();
    }

    function setTime(next) {
      t = Math.max(0, Math.min(total, next));
      scrub.value = String(Math.round((t / total) * 1000));
      timeEl.textContent = `${formatSeconds(t)} / ${formatSeconds(total)}`;
      draw();
    }

    // -- drawing --

    function roundRect(ctx, x, y, w, h, r) {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    }

    function drawPill(ctx, cx, cy, rows, color, ring) {
      const label = compactCount(rows);
      ctx.font = "600 10px system-ui, sans-serif";
      const w = Math.max(20, ctx.measureText(label).width + 12);
      const h = 15;
      roundRect(ctx, cx - w / 2, cy - h / 2, w, h, h / 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = ring;
      ctx.stroke();
      ctx.fillStyle = "#fff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, cx, cy + 0.5);
      return w;
    }

    function draw() {
      if (!colors) return;
      const ctx = canvas.getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
      ctx.lineJoin = "round";
      ctx.lineCap = "round";

      // lines
      for (const [id, pts] of geom.linePaths) {
        if (pts.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.strokeStyle = lineColor(id);
        ctx.lineWidth = 4;
        ctx.stroke();
      }

      // busy stations at t
      const busy = new Map();
      for (const d of built.dwells) {
        if (d.start > t) break;
        if (d.end >= t) busy.set(d.node, (busy.get(d.node) || 0) + 1);
      }

      // stations
      for (const id of topo.order) {
        const st = topo.stations.get(id);
        const x = stationX(topo, st);
        const y = stationY(topo, st);
        const n = st.lines.length;
        const top = y - ((n - 1) / 2) * LANE_GAP - 7;
        const hgt = (n - 1) * LANE_GAP + 14;

        // a terminating line runs out past the station and stops at a bar
        for (const l of st.ends) {
          const p = lanePoint(topo, st, l);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x + 12, p.y);
          ctx.strokeStyle = lineColor(l);
          ctx.lineWidth = 4;
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(p.x + 12, p.y - 8);
          ctx.lineTo(p.x + 12, p.y + 8);
          ctx.lineWidth = 4;
          ctx.stroke();
        }

        const active = busy.get(id) || 0;
        roundRect(ctx, x - 7, top, 14, hgt, 7);
        ctx.fillStyle = active ? lineColor(st.mainLine) : colors.surface;
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = colors.text;
        ctx.stroke();
        if (active > 1) {
          ctx.fillStyle = "#fff";
          ctx.font = "700 9px system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(String(active), x, y + 0.5);
        }

        // label above the corridor: the branch lines run below it, and the
        // trains dwelling in the station sit under it. The rows slot is always
        // reserved so the label doesn't jump as the count appears.
        const sub = stationSubtitle(st);
        const rec = built.perStation.get(id);
        const rows = cumulativeAt(rec, t);
        const slots = sub ? 3 : 2;
        let baseline = top - 8 - (slots - 1) * 13;
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.fillStyle = colors.text;
        ctx.font = "600 11px system-ui, sans-serif";
        ctx.fillText(stationTitle(st), x, baseline);
        baseline += 13;
        if (sub) {
          ctx.fillStyle = colors.muted;
          ctx.font = "11px system-ui, sans-serif";
          ctx.fillText(sub, x, baseline);
          baseline += 13;
        }
        if (rows > 0) {
          ctx.fillStyle = colors.muted;
          ctx.font = "10.5px ui-monospace, monospace";
          ctx.fillText(`${compactCount(rows)} rows ${st.kind === "result" ? "in" : "out"}`, x, baseline);
        }
      }

      // trains in motion or waiting on a platform
      const waiting = new Map(); // station -> [train]
      const moving = [];
      for (const tr of built.trains) {
        if (tr.dep > t) break;
        if (tr.arr < t) continue;
        if (t <= tr.dep + tr.travel) moving.push(tr);
        else {
          if (!waiting.has(tr.to)) waiting.set(tr.to, []);
          waiting.get(tr.to).push(tr);
        }
      }
      for (const tr of moving) {
        const path = geom.edgePaths.get(`${tr.from}>${tr.to}`);
        if (!path) continue;
        const f = tr.travel > 0 ? (t - tr.dep) / tr.travel : 1;
        // keep clear of the two stations the train is between
        const p = pointAt(path, 0.1 + 0.8 * f);
        drawPill(ctx, p.x, p.y, tr.rows, lineColor(tr.line), colors.surface);
      }
      for (const list of waiting.values()) {
        list.sort((a, b) => a.dep - b.dep);
        list.forEach((tr, i) => {
          const path = geom.edgePaths.get(`${tr.from}>${tr.to}`);
          if (!path) return;
          const L = pathLength(path);
          const back = 16 + i * 26; // earliest-arrived waits nearest the platform
          const p = pointAt(path, Math.max(0.12, 1 - back / (L || 1)));
          drawPill(ctx, p.x, p.y, tr.rows, lineColor(tr.line), colors.surface);
        });
      }

      // trains dwelling in a station sit on the line just beyond it, side by
      // side, showing rows in -> out
      const stack = new Map();
      const cursor = new Map(); // station -> next free x
      for (const d of built.dwells) {
        if (d.start > t) break;
        if (d.end < t) continue;
        const st = topo.stations.get(d.node);
        const k = stack.get(d.node) || 0;
        stack.set(d.node, k + 1);
        // concurrent workers can pile up; show a few and count the rest
        if (k >= DWELL_SHOWN) continue;
        // an operator that filters shows the drop as soon as it has run half its span
        const half = d.start + (d.end - d.start) / 2;
        const rows = d.rowsIn != null && t < half ? d.rowsIn : d.rowsOut || d.rowsIn || 0;
        if (!(rows > 0)) continue;
        const lane = lanePoint(topo, st, st.mainLine);
        const x = cursor.has(d.node) ? cursor.get(d.node) : lane.x + 20;
        const w = drawPill(ctx, x + 16, lane.y, rows, lineColor(d.line), colors.surface);
        cursor.set(d.node, x + w + 3);
      }
      for (const [node, count] of stack) {
        if (count <= DWELL_SHOWN) continue;
        const st = topo.stations.get(node);
        ctx.fillStyle = colors.muted;
        ctx.font = "10.5px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`+${count - DWELL_SHOWN}`, (cursor.get(node) || stationX(topo, st) + 20) + 10, lanePoint(topo, st, st.mainLine).y);
      }
    }

    // -- playback --

    function frame(ts) {
      if (!playing) return;
      const dt = lastTs ? (ts - lastTs) / 1000 : 0;
      lastTs = ts;
      const next = t + dt * speed;
      if (next >= total) {
        setTime(total);
        pause();
        return;
      }
      setTime(next);
      raf = requestAnimationFrame(frame);
    }
    function play() {
      if (t >= total) t = 0;
      playing = true;
      lastTs = 0;
      playBtn.textContent = "⏸";
      playBtn.setAttribute("aria-label", "Pause");
      raf = requestAnimationFrame(frame);
    }
    function pause() {
      playing = false;
      cancelAnimationFrame(raf);
      playBtn.textContent = "▶";
      playBtn.setAttribute("aria-label", "Play");
    }

    playBtn.addEventListener("click", () => (playing ? pause() : play()));
    restartBtn.addEventListener("click", () => setTime(0));
    scrub.addEventListener("input", () => setTime((scrub.value / 1000) * total));
    speedSel.addEventListener("change", () => (speed = SPEEDS[+speedSel.value]));

    // hover: describe the station under the cursor
    canvas.addEventListener("mousemove", (ev) => {
      const r = canvas.getBoundingClientRect();
      const mx = ev.clientX - r.left;
      const my = ev.clientY - r.top;
      let hit = null;
      for (const id of topo.order) {
        const st = topo.stations.get(id);
        const dx = mx - stationX(topo, st);
        const dy = my - stationY(topo, st);
        if (Math.abs(dx) < 14 && Math.abs(dy) < 14 + (st.lines.length * LANE_GAP) / 2) hit = st;
      }
      if (!hit) {
        tip.classList.add("hidden");
        return;
      }
      const rec = built.perStation.get(hit.id);
      const s = hit.sensor || {};
      const lines = [stationTitle(hit)];
      const sub = s.config || s.dataset;
      if (sub) lines.push(String(sub).replace(/\s+AS\s+\$[^\s,)]+/gi, "").slice(0, 120));
      if (hit.kind !== "result") {
        lines.push(`${rec.spans.toLocaleString()} morsels · ${formatSeconds(rec.busyS)} busy (thread time)`);
        lines.push(`${(rec.cum[rec.cum.length - 1] || 0).toLocaleString()} rows out in total`);
      } else {
        lines.push(`${(rec.cum[rec.cum.length - 1] || 0).toLocaleString()} rows delivered`);
      }
      if (hit.ends.length) {
        lines.push(hit.kind === "aggregate" ? "Every line ends here; a new line begins." : "A line ends here.");
      }
      tip.textContent = lines.join("\n");
      tip.style.left = Math.min(mx + 14, stage.scrollWidth - 260) + "px";
      tip.style.top = my + 14 + "px";
      tip.classList.remove("hidden");
    });
    canvas.addEventListener("mouseleave", () => tip.classList.add("hidden"));

    host.setAttribute("tabindex", "0");
    const onKey = (ev) => {
      if (ev.code === "Space" && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(ev.target.tagName)) {
        ev.preventDefault();
        playing ? pause() : play();
      }
    };
    host.addEventListener("keydown", onKey);

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => fit()) : null;
    if (ro) ro.observe(stage);

    fit();
    setTime(0);

    activePlayer = {
      destroy() {
        pause();
        if (ro) ro.disconnect();
        host.removeEventListener("keydown", onKey);
      },
    };
  }

  const api = {
    classify,
    buildTopology,
    buildTrains,
    buildGeometry,
    inferPhysicalPlan,
    physicalOverlap,
    cumulativeAt,
    compactCount,
    defaultSpeed,
    SPEEDS,
    render,
    RESULT_ID,
  };
  global.QueryReplay = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
