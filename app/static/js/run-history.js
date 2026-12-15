/*
 * Run history for trigger-fired work — ONE component, used under a step on
 * tasks-and-triggers.html and on a view's or task's own page in manage-dataset.html.
 *
 * Where the record lives (settled 2026-09-02): the runs standing work performs
 * are jobs, one document per firing, in jobs.opteryx's `jobs` collection. The
 * trigger and the task keep ONLY their latest state — `last_fired_status`,
 * overwritten every time — so "how has this been doing" is answered from the
 * jobs list and nowhere else. This module reads `GET /api/v1/jobs/fired`, which
 * lists those jobs for one target, and draws them.
 *
 * Three things the table must be honest about, because each has already
 * produced a wrong reading somewhere in Studio:
 *
 *   - A row's status is the JOB's status — whether THAT RUN succeeded. It is
 *     not the trigger's `last_fired_status` (whether the fire happened) and not
 *     the view's `LastRefreshStatus` (whether the latest work succeeded). The
 *     vocabulary here is the job lifecycle: COMPLETED, FAILED, EXECUTING,
 *     SUBMITTED. It is mapped to a word once, in describeRun, and nowhere else.
 *   - A fire that was REFUSED — suspended, egress-blocked, owner-missing — or
 *     folded into another job by the dedup window never became a job, so it is
 *     not here. Throttled is the one exception: jobs.opteryx writes a
 *     bookkeeping row for it anyway (`_submit_throttled_job`, status
 *     THROTTLED) purely so this chart does not go quiet for a trigger that is
 *     firing correctly. For every OTHER refusal, an empty list is not evidence
 *     that nothing happened; the note under the table says so.
 *   - The record is as deep as the job TTL and no deeper. The service returns
 *     `retention_days` with the rows and the heading repeats it, so the page
 *     never promises a fuller history than exists.
 *
 * Browser IIFE attaching to `window`, in the odata-metadata.js pattern, so the
 * pure helpers are testable from node (tests/run-history.test.mjs) by handing
 * the source a fake window. Nothing here touches `document` until render().
 */
(function (global) {
    "use strict";

    /* No `limit` is sent. The bars want the WHOLE retention window, and the
       service's own answer to "how many" is the right one: omitted, it lists
       up to its ceiling, which inside a ten-day retention is the whole history
       for anything but the busiest triggers. (It used to cap at 100 and this
       asked for exactly that, which is why a busy step's older bars were drawn
       as unknown when they were not.)

       The ceiling is repeated here for ONE purpose: recognising a listing that
       hit it. A full page back means there may be older runs the page never
       saw, and the bars mark those days unknown rather than quiet. If the
       service's ceiling moves, this only over- or under-states that warning —
       it does not change what is asked for. */
    var SERVICE_LIMIT = 1000;
    var DETAIL_ROWS_VISIBLE = 8;

    /* Job status → the state drawn and the word printed beside it.

       ONE mapping, so a lifecycle word the service adds later shows up
       verbatim (lower-cased) rather than being silently bucketed as a
       success or a failure. `denied` is not distinguished here: the worker
       records a permission failure as FAILED with the refusal in `error`,
       and the error column carries that. */
    function describeRun(run) {
        var status = String((run && run.status) || "")
            .trim()
            .toUpperCase();
        if (status === "COMPLETED") return { health: "ok", word: "succeeded" };
        if (status === "FAILED") return { health: "failed", word: "failed" };
        // The fire reached the trigger and was suppressed by its own minimum
        // interval - never a job in the ordinary sense, but jobs.opteryx writes
        // one anyway (see _submit_throttled_job) so this chart has a bar for it.
        if (status === "THROTTLED") return { health: "throttled", word: "throttled" };
        if (status === "EXECUTING" || status === "RUNNING")
            return { health: "running", word: "running" };
        if (status === "SUBMITTED" || status === "QUEUED" || status === "PENDING")
            return { health: "running", word: "queued" };
        if (!status) return { health: "unknown", word: "unknown" };
        return { health: "unknown", word: status.toLowerCase() };
    }

    function isFailure(run) {
        return describeRun(run).health === "failed";
    }

    /* "all" or "failed". Anything else is treated as "all" rather than
       hiding every row behind a typo. */
    function filterRuns(runs, mode) {
        var list = Array.isArray(runs) ? runs : [];
        if (mode === "failed") return list.filter(isFailure);
        return list.slice();
    }

    /* Seconds → "0.4s", "12s", "2m 05s", "1h 04m". null when there is no
       number: a run still executing has no duration yet, and printing
       "0s" would say it was instant. */
    function formatDuration(seconds) {
        var s = Number(seconds);
        if (!isFinite(s) || s < 0) return null;
        if (s < 10) return (Math.round(s * 10) / 10).toFixed(1).replace(/\.0$/, "") + "s";
        if (s < 60) return Math.round(s) + "s";
        var mins = Math.floor(s / 60);
        var rem = Math.round(s - mins * 60);
        if (mins < 60) return mins + "m " + (rem < 10 ? "0" : "") + rem + "s";
        var hours = Math.floor(mins / 60);
        var mrem = mins - hours * 60;
        return hours + "h " + (mrem < 10 ? "0" : "") + mrem + "m";
    }

    /* Who caused the run, as a phrase. `fired_by` is the author of the
       commit that fired the trigger; the read catch-up writes a sentinel
       instead of a person, and a missing value is an unattributed commit,
       which is stated rather than filled in. */
    function describeFiredBy(run) {
        var by = run && run.fired_by;
        if (!by) return { text: "not recorded", quiet: true };
        if (String(by) === "read-catchup")
            return { text: "a read of the view (catch-up)", quiet: true };
        return { text: String(by), quiet: false };
    }

    /* The service's envelope → what render() consumes. Tolerates a bare
       list (an older service) and rows missing fields. Rows are kept in the
       order the service returns them, which is newest first. */
    function normalise(body) {
        var runs = Array.isArray(body) ? body : (body && body.runs) || [];
        var days =
            body && !Array.isArray(body) && body.retention_days != null
                ? Number(body.retention_days)
                : null;
        return {
            retentionDays: isFinite(days) && days > 0 ? days : null,
            runs: runs.filter(function (r) {
                return r && typeof r === "object";
            }),
        };
    }

    /* One request: the runs for one target (a view or a task, fully
       qualified). Filtering to one STEP on that target is done in render(),
       client-side, by runsForStep(): one read then serves the step panel and
       the target's own page alike, and a target with two source triggers —
       the case a per-trigger view exists for — costs one request rather than
       one per trigger.

       `api` is a pulsar APIAdapter pointed at jobs.opteryx; its get() throws
       on a non-2xx, and the caller stores that Error as the model. */
    async function fetchRunHistory(api, target, opts) {
        var query = { target: target };
        // Only when the caller wants a SHORT listing. Otherwise the parameter
        // is left off and the service decides, which is the whole point of it
        // being optional.
        var limit = opts && opts.limit;
        if (limit) query.limit = String(limit);
        var body = await api.get("/api/v1/jobs/fired", null, query);
        return normalise(body);
    }

    /* THE SOURCE HALF OF A STEP'S IDENTITY.

       A refresh trigger's name is derived from its TARGET VIEW alone
       (`_mv_trigger_name` in opteryx-catalog: `refresh__<collection>__<view>__<digest>`,
       the digest over the view's identifier), so a view fed by two sources
       has two trigger documents carrying the SAME name on different holders.
       That is deliberate there — the name is what lets a re-registration
       reconcile the edge across sources without knowing them — and it means
       a name alone does not name a step. A trigger is addressed everywhere
       else as `<name> ON <table>`; this is that `ON <table>`.

       Matching is tolerant on both sides because the record is:
       `trigger.source_dataset` is written fully qualified now but documents
       predating that carry `collection.dataset` (see `_fired_runs_scan` in
       jobs.opteryx, which reads both spellings for the same reason). So a
       suffix on a dot boundary counts, in either direction. */
    function sameSource(rowSource, wanted) {
        var a = String(rowSource || "").trim().toLowerCase();
        var b = String(wanted || "").trim().toLowerCase();
        if (!a || !b) return false;
        if (a === b) return true;
        return a.endsWith("." + b) || b.endsWith("." + a);
    }

    /* The runs belonging to ONE step of the workflow — one trigger on one
       source — out of the target's whole history.

       `opts.trigger` alone is not enough and drawing it as if it were put one
       source's runs under another source's step, with the second step
       suspended: the panel said "Suspended" over a table of successful runs,
       which reads as a suspension being ignored. Both halves are matched when
       both are known.

       Tolerant of a row missing either field, in the direction that under-
       filters rather than over-filters: an older document that never recorded
       a trigger name or a source is shown, because the alternative is a step
       whose history silently loses its oldest runs. */
    function runsForStep(runs, opts) {
        var list = Array.isArray(runs) ? runs : [];
        opts = opts || {};
        if (!opts.trigger) return list.slice();
        return list.filter(function (r) {
            if (!r) return false;
            if (r.trigger_name && r.trigger_name !== opts.trigger) return false;
            if (opts.source && r.source_dataset && !sameSource(r.source_dataset, opts.source))
                return false;
            return true;
        });
    }

    /* "2026-09-02" for a run, in the viewer's local calendar - the bars are
       read by a person against their own day, not UTC's. */
    function dayKey(value) {
        var d = value instanceof Date ? value : new Date(value);
        if (isNaN(d.getTime())) return null;
        return (
            d.getFullYear() +
            "-" +
            String(d.getMonth() + 1).padStart(2, "0") +
            "-" +
            String(d.getDate()).padStart(2, "0")
        );
    }

    function dayLabel(d) {
        return d.getDate() + " " + d.toLocaleString("en-US", { month: "short" });
    }

    /* One bucket per calendar day, oldest first, today last: `days` back
       plus today, so a 10-day retention is eleven columns. Every day in the
       window is present whether or not anything ran on it - an absent column
       would make "nothing fired" look like "outside the window".

       `truncated` marks days OLDER than the earliest run loaded, when the
       listing hit its cap: those days may have had runs the page never saw,
       and are drawn as unknown rather than as quiet. */
    function bucketByDay(runs, opts) {
        opts = opts || {};
        var days = opts.days || 10;
        var now = opts.now ? new Date(opts.now) : new Date();
        var list = Array.isArray(runs) ? runs : [];
        var byKey = {};
        var earliest = null;
        list.forEach(function (run) {
            var when = run.started_at || run.created_at;
            var key = dayKey(when);
            if (!key) return;
            var t = new Date(when).getTime();
            if (earliest === null || t < earliest) earliest = t;
            var b =
                byKey[key] ||
                (byKey[key] = { ok: 0, failed: 0, running: 0, throttled: 0, runs: [] });
            var health = describeRun(run).health;
            if (health === "ok") b.ok += 1;
            else if (health === "failed") b.failed += 1;
            else if (health === "throttled") b.throttled += 1;
            else b.running += 1;
            b.runs.push(run);
        });
        var out = [];
        for (var i = days; i >= 0; i--) {
            var d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
            var key = dayKey(d);
            var b = byKey[key] || { ok: 0, failed: 0, running: 0, throttled: 0, runs: [] };
            out.push({
                key: key,
                label: i === 0 ? "Today" : dayLabel(d),
                ok: b.ok,
                failed: b.failed,
                running: b.running,
                throttled: b.throttled,
                total: b.ok + b.failed + b.running + b.throttled,
                runs: b.runs,
                // The whole day lies before the earliest run loaded, and the
                // load was capped: nothing can be said about it.
                unknown: !!(
                    opts.truncated &&
                    earliest !== null &&
                    new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() <= earliest
                ),
            });
        }
        return out;
    }

    // ── rendering ───────────────────────────────────────────────────────

    /* Per-host view state, keyed by opts.key: which day is selected (an
       index into the buckets, or null for all) and whether the details are
       open. Module state, deliberately: a page that rebuilds its DOM on every
       render (workflows.js does) gets the same view back, and the state is
       about the reader's current question, not about the run data. */
    var views = {};

    function viewFor(key) {
        if (!key) return { day: null, open: false };
        return views[key] || (views[key] = { day: null, open: false });
    }

    /* Kept for callers and tests that speak the older vocabulary. */
    function filterFor(key) {
        return viewFor(key).day === null ? "all" : "day";
    }

    function make(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }

    function defaultAgo(value) {
        if (!value) return null;
        var d = new Date(value);
        if (isNaN(d.getTime())) return null;
        var secs = Math.round((Date.now() - d.getTime()) / 1000);
        if (secs < 45) return "just now";
        var mins = Math.round(secs / 60);
        if (mins < 60) return mins + "m ago";
        var hours = Math.round(mins / 60);
        if (hours < 24) return hours + "h ago";
        var days = Math.round(hours / 24);
        return days + "d ago";
    }

    function defaultStamp(value) {
        if (!value) return null;
        var d = new Date(value);
        if (isNaN(d.getTime())) return null;
        return d.toLocaleString();
    }

    /* "2 Sep 14:32" - the column's spelling for a run old enough that nobody
       counts the hours any more. Shorter than the page's own fmtStamp, which
       is a full sentence built for a title=; the year appears only when it is
       not this one, because a year printed on every row of a ten-day window is
       ten days of noise. */
    function shortStamp(value) {
        var d = value instanceof Date ? value : new Date(value);
        if (isNaN(d.getTime())) return null;
        var time = d.toLocaleTimeString("en-GB", {
            hour: "2-digit",
            minute: "2-digit",
        });
        var stamp = dayLabel(d) + " " + time;
        var now = new Date();
        if (d.getFullYear() !== now.getFullYear())
            stamp = dayLabel(d) + " " + d.getFullYear() + " " + time;
        return stamp;
    }

    /* WHEN a run started, spelled for the question being asked. Inside three
       hours the reader is asking "is this current", and elapsed time answers
       that directly. Past that they are asking WHICH run - lining a fire up
       against a deploy, a commit, a page someone was looking at - and "7h ago"
       makes them do the subtraction. Three hours because it is about as far
       back as people still hold the clock in their head.

       The exact moment stays on the title= either way. */
    var AGO_LIMIT_MS = 3 * 60 * 60 * 1000;

    function startedLabel(value, fmtAgo) {
        if (!value) return null;
        var d = new Date(value);
        if (isNaN(d.getTime())) return null;
        var age = Date.now() - d.getTime();
        if (age < AGO_LIMIT_MS) return fmtAgo(value) || shortStamp(d);
        return shortStamp(d);
    }

    function dot(health) {
        var el = make("span", "rh-dot rh-dot--" + health);
        el.setAttribute("aria-hidden", "true");
        return el;
    }

    function describeDay(b) {
        if (b.unknown) return "older than the runs loaded";
        if (!b.total) return "nothing fired";
        var parts = [b.total + (b.total === 1 ? " run" : " runs")];
        if (b.failed) parts.push(b.failed + " failed");
        if (b.running) parts.push(b.running + " still running");
        if (b.throttled) parts.push(b.throttled + " throttled");
        if (!b.failed && !b.running && !b.throttled) parts.push("all succeeded");
        return parts.join(" · ");
    }

    /* Draw the history into `host`, replacing whatever it held.

       model: "pending" | undefined  → loading
              Error                  → could not load
              { retentionDays, runs }→ the bars, and the details under them
       opts:  key         — identity for the view state (required to keep the
                            selected day and open/shut across re-renders)
              noun        — what a row is, for the heading: "Runs" (the
                            default) or "Refreshes" on a view's own page
              trigger     — narrow to one step: rows whose trigger_name matches
              source      — the dataset that step's trigger sits on, fully
                            qualified. Needed WITH `trigger` to name a step:
                            a view's refresh triggers share one name across
                            its sources (see sameSource)
              fmtAgo      — (value) → "2m ago"; the page's own if it has one
              fmtStamp    — (value) → absolute, for title=
              unavailable — a sentence to print INSTEAD of loading anything,
                            for a target the reader cannot see (the service
                            would answer 403; asking is pointless and the
                            reason is known here) */
    function render(host, model, opts) {
        opts = opts || {};
        var fmtAgo = opts.fmtAgo || defaultAgo;
        var fmtStamp = opts.fmtStamp || defaultStamp;
        var view = viewFor(opts.key);
        host.innerHTML = "";
        host.classList.add("rh");

        /* No heading over the bars. "RUNS · LAST 10 DAYS" restated what the
           axis under the bars already says (25 Aug … Today) and what the note
           at the foot says again, and it cost a line of the panel to do it.
           The window is on the axis; the counts are under the key. */
        var head = make("div", "rh-head");
        var days = model && !(model instanceof Error) && model.retentionDays;
        var noun = opts.noun || "Runs";
        host.appendChild(head);

        if (opts.unavailable) {
            host.appendChild(make("p", "rh-note", opts.unavailable));
            return;
        }
        if (model === undefined || model === "pending") {
            host.appendChild(make("p", "rh-empty", "Loading…"));
            return;
        }
        if (model instanceof Error) {
            host.appendChild(
                make("p", "rh-empty", "We couldn't load the run history just now."),
            );
            return;
        }

        var all = runsForStep(model.runs || [], opts);
        var truncated = (model.runs || []).length >= SERVICE_LIMIT;
        var buckets = bucketByDay(all, { days: days || 10, truncated: truncated });
        var max = buckets.reduce(function (m, b) {
            return Math.max(m, b.total);
        }, 0);
        var totals = buckets.reduce(
            function (a, b) {
                a.total += b.total;
                a.failed += b.failed;
                a.throttled += b.throttled;
                return a;
            },
            { total: 0, failed: 0, throttled: 0 },
        );
        if (view.day !== null && (view.day < 0 || view.day >= buckets.length)) view.day = null;

        // ── the bars ──
        var chart = make("div", "rh-chart");
        var bars = make("div", "rh-bars");
        bars.setAttribute("role", "img");
        bars.setAttribute(
            "aria-label",
            noun +
                " per day: " +
                totals.total +
                " in the window, " +
                totals.failed +
                " failed, " +
                totals.throttled +
                " throttled",
        );
        var tip = make("div", "rh-tip");
        function idleTip() {
            tip.innerHTML = "";
            if (view.day !== null) {
                tip.appendChild(document.createTextNode("Showing "));
                tip.appendChild(make("b", null, buckets[view.day].label));
                tip.appendChild(document.createTextNode(" · click the bar again for every day"));
            } else if (totals.total) {
                tip.textContent = "Hover a day for its counts · click one to narrow the list";
            } else {
                tip.textContent = "No " + noun.toLowerCase() + " in this window.";
            }
        }
        buckets.forEach(function (b, i) {
            var col = make(
                "button",
                "rh-col" +
                    (b.total ? "" : " rh-col--empty") +
                    (b.unknown ? " rh-col--unknown" : "") +
                    (view.day === i ? " is-sel" : ""),
            );
            col.type = "button";
            col.title = b.label + " · " + describeDay(b);
            col.setAttribute("aria-label", col.title);
            col.setAttribute("aria-pressed", view.day === i ? "true" : "false");
            if (b.failed) {
                var f = make("span", "rh-seg rh-seg--failed");
                f.style.height = (b.failed / max) * 100 + "%";
                col.appendChild(f);
            }
            if (b.running) {
                var r = make("span", "rh-seg rh-seg--running");
                r.style.height = (b.running / max) * 100 + "%";
                col.appendChild(r);
            }
            if (b.throttled) {
                var t = make("span", "rh-seg rh-seg--throttled");
                t.style.height = (b.throttled / max) * 100 + "%";
                col.appendChild(t);
            }
            var o = make("span", "rh-seg rh-seg--ok");
            o.style.height = b.ok && max ? (b.ok / max) * 100 + "%" : "2px";
            col.appendChild(o);
            col.addEventListener("mouseenter", function () {
                tip.innerHTML = "";
                tip.appendChild(make("b", null, b.label));
                tip.appendChild(document.createTextNode(" · " + describeDay(b)));
            });
            col.addEventListener("mouseleave", idleTip);
            col.addEventListener("click", function (ev) {
                ev.stopPropagation();
                if (!b.total) return;
                view.day = view.day === i ? null : i;
                view.open = true;
                render(host, model, opts);
            });
            bars.appendChild(col);
        });
        chart.appendChild(bars);
        var axis = make("div", "rh-axis");
        axis.appendChild(make("span", null, buckets[0].label));
        axis.appendChild(make("span", null, buckets[buckets.length - 1].label));
        chart.appendChild(axis);
        head.appendChild(chart);

        /* The counts sit UNDER the key, in the column the key already opened
           beside the bars, rather than taking a width of their own: the two
           read as one block - what the colours mean, and how many of each. */
        var legend = make("span", "rh-legend");
        [["ok", "succeeded"], ["failed", "failed"], ["throttled", "throttled"]].forEach(function (
            pair,
        ) {
            var item = make("span", "rh-legend-item");
            var swatch = make("i", "rh-swatch rh-swatch--" + pair[0]);
            swatch.setAttribute("aria-hidden", "true");
            item.appendChild(swatch);
            item.appendChild(document.createTextNode(pair[1]));
            legend.appendChild(item);
        });
        var summary = make("span", "rh-summary");
        summary.textContent = totals.total
            ? totals.total +
              " " +
              (totals.total === 1 ? noun.toLowerCase().replace(/e?s$/, "") : noun.toLowerCase()) +
              " · " +
              totals.failed +
              " failed · " +
              totals.throttled +
              " throttled"
            : "none";
        legend.appendChild(summary);
        head.appendChild(legend);

        idleTip();
        host.appendChild(tip);

        // ── the details ──
        var rows = view.day === null
            ? all.slice()
            : buckets[view.day].runs.slice();
        var toggle = make("button", "rh-toggle");
        toggle.type = "button";
        toggle.textContent = (view.open ? "Details ▾" : "Details ▸");
        toggle.setAttribute("aria-expanded", view.open ? "true" : "false");
        toggle.addEventListener("click", function (ev) {
            ev.stopPropagation();
            view.open = !view.open;
            render(host, model, opts);
        });
        host.appendChild(toggle);

        if (view.open) {
            var detail = make("div", "rh-detail");
            if (!rows.length) {
                detail.appendChild(
                    make(
                        "p",
                        "rh-empty",
                        view.day === null
                            ? "No " + noun.toLowerCase() + (days ? " in the last " + days + " days." : " recorded.")
                            : "Nothing fired on " + buckets[view.day].label + ".",
                    ),
                );
            } else {
                var scroll = make("div", "rh-scroll");
                scroll.style.maxHeight = "calc(" + DETAIL_ROWS_VISIBLE + " * var(--rh-row, 29px) + 28px)";
                var table = make("table", "rh-table");
                var thead = make("thead");
                var hr = make("tr");
                ["Started", "Outcome", "Took", "Fired by"].forEach(function (label) {
                    hr.appendChild(make("th", null, label));
                });
                thead.appendChild(hr);
                table.appendChild(thead);
                var tbody = make("tbody");
                rows.forEach(function (run) {
                    var state = describeRun(run);
                    var tr = make("tr", "rh-row rh-row--" + state.health);
                    if (run.execution_id) tr.title = "Job " + run.execution_id;

                    var started = make("td", "rh-when");
                    var when = run.started_at || run.created_at;
                    started.textContent = startedLabel(when, fmtAgo) || "—";
                    var exact = fmtStamp(when);
                    if (exact) started.title = exact;
                    tr.appendChild(started);

                    var outcome = make("td", "rh-outcome");
                    var line = make("span", "rh-word rh-word--" + state.health);
                    line.appendChild(dot(state.health));
                    line.appendChild(document.createTextNode(state.word));
                    outcome.appendChild(line);
                    if (run.error) {
                        // One line until clicked, then the whole message: a
                        // stack of SQL errors is the reason the reader opened
                        // the details, and a title= is no way to read one.
                        var err = make("div", "rh-error", String(run.error));
                        err.title = "Click to show the whole error";
                        err.tabIndex = 0;
                        err.setAttribute("role", "button");
                        err.setAttribute("aria-expanded", "false");
                        var flip = function (ev) {
                            ev.stopPropagation();
                            var open = err.classList.toggle("is-open");
                            err.setAttribute("aria-expanded", open ? "true" : "false");
                        };
                        err.addEventListener("click", flip);
                        err.addEventListener("keydown", function (ev) {
                            if (ev.key === "Enter" || ev.key === " ") {
                                ev.preventDefault();
                                flip(ev);
                            }
                        });
                        outcome.appendChild(err);
                    } else if (state.health === "failed") {
                        // Said rather than left blank: a failed row with
                        // nothing under it looks like an error that was lost
                        // on the way to this page.
                        outcome.appendChild(make("div", "rh-error rh-quiet", "no error was recorded"));
                    }
                    tr.appendChild(outcome);

                    var took = make("td", "rh-took");
                    var dur = formatDuration(run.time_taken_s);
                    if (dur) took.textContent = dur;
                    else
                        took.appendChild(
                            make("span", "rh-quiet", state.health === "running" ? "still running" : "—"),
                        );
                    tr.appendChild(took);

                    var by = describeFiredBy(run);
                    var who = make("td", "rh-who");
                    who.title = by.text;
                    who.appendChild(make("span", by.quiet ? "rh-quiet" : null, by.text));
                    tr.appendChild(who);

                    tbody.appendChild(tr);
                });
                table.appendChild(tbody);
                scroll.appendChild(table);
                detail.appendChild(scroll);
                var foot = make("div", "rh-foot");
                foot.appendChild(
                    make(
                        "span",
                        null,
                        (view.day === null ? rows.length + " newest first" : buckets[view.day].label + " · " + rows.length) +
                            (truncated ? " · only the latest " + SERVICE_LIMIT + " were loaded" : ""),
                    ),
                );
                if (rows.length > DETAIL_ROWS_VISIBLE)
                    foot.appendChild(make("span", "rh-quiet", DETAIL_ROWS_VISIBLE + " shown · scroll for the rest"));
                detail.appendChild(foot);
            }
            host.appendChild(detail);
        }

        host.appendChild(
            make(
                "p",
                "rh-note",
                "Each run is one job and whether it finished. A fire that was refused — paused, blocked, or without an owner — never became a run and isn't counted; throttled is the exception, counted without becoming a run.",
            ),
        );
    }

    global.RunHistory = {
        describeRun: describeRun,
        isFailure: isFailure,
        filterRuns: filterRuns,
        sameSource: sameSource,
        runsForStep: runsForStep,
        formatDuration: formatDuration,
        describeFiredBy: describeFiredBy,
        normalise: normalise,
        fetch: fetchRunHistory,
        dayKey: dayKey,
        bucketByDay: bucketByDay,
        filterFor: filterFor,
        shortStamp: shortStamp,
        startedLabel: startedLabel,
        render: render,
    };
})(window);
