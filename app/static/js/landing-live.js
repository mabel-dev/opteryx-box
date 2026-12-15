/* landing-live.js — the hero card runs real queries, signed out.
 *
 * Each entry is one query in two forms (see explore.js for why): `sql` is
 * what the card shows and what "Edit in Studio" opens, and `path`/`params`
 * is the OData request that fetches the same rows here. Keep them in step.
 * All read `public`, which is readable without signing in.
 *
 * Without JavaScript, or if the first live run fails, the card keeps its
 * static markup: the same first query's result, baked into index.html.
 */
(function () {
  "use strict";
  var X = window.OpteryxExplore;
  var card = document.querySelector("[data-live-card]");
  if (!X || !card) return;

  var QUERIES = [
    {
      key: "ransomware",
      label: "Ransomware CVEs",
      dataset: "public.security.cisa_kev",
      sql:
        "SELECT vendor_project, COUNT(*) AS cves\n" +
        "  FROM public.security.cisa_kev\n" +
        " WHERE known_ransomware_campaign_use = 'Known'\n" +
        " GROUP BY vendor_project\n" +
        " ORDER BY cves DESC, vendor_project\n" +
        " LIMIT 10",
      path: "public/security/cisa_kev",
      params: {
        $apply: "filter(known_ransomware_campaign_use eq 'Known')/groupby((vendor_project),aggregate($count as cves))",
        $orderby: "cves desc,vendor_project",
        $top: "10",
      },
      render: "bars",
      labelColumn: "vendor_project",
      value: "cves",
      ariaLabel: "Known exploited vulnerabilities used in ransomware campaigns, by vendor, top ten",
    },
    {
      key: "exploits",
      label: "Exploits by platform",
      dataset: "public.security.exploit_db",
      sql:
        "SELECT platform, COUNT(*) AS exploits\n" +
        "  FROM public.security.exploit_db\n" +
        " GROUP BY platform\n" +
        " ORDER BY exploits DESC, platform\n" +
        " LIMIT 10",
      path: "public/security/exploit_db",
      params: {
        $apply: "groupby((platform),aggregate($count as exploits))",
        $orderby: "exploits desc,platform",
        $top: "10",
      },
      render: "bars",
      labelColumn: "platform",
      value: "exploits",
      ariaLabel: "Public exploits in Exploit-DB by platform, top ten",
    },
    {
      key: "epss",
      label: "Most likely exploited",
      dataset: "public.security.epss",
      sql:
        "SELECT cve_id, epss_score, percentile\n" +
        "  FROM public.security.epss\n" +
        " ORDER BY epss_score DESC, cve_id\n" +
        " LIMIT 10",
      path: "public/security/epss",
      params: {
        $select: "cve_id,epss_score,percentile",
        $orderby: "epss_score desc,cve_id",
        $top: "10",
      },
      render: "table",
      columns: ["cve_id", "epss_score", "percentile"],
    },
    {
      key: "kev-latest",
      label: "Newest in KEV",
      dataset: "public.security.cisa_kev",
      sql:
        "SELECT cve_id, vendor_project, product, date_added\n" +
        "  FROM public.security.cisa_kev\n" +
        " ORDER BY date_added DESC, cve_id\n" +
        " LIMIT 10",
      path: "public/security/cisa_kev",
      params: {
        $select: "cve_id,vendor_project,product,date_added",
        $orderby: "date_added desc,cve_id",
        $top: "10",
      },
      render: "table",
      columns: ["cve_id", "vendor_project", "product", "date_added"],
    },
    {
      key: "landlocked",
      label: "Landlocked countries",
      dataset: "public.geopolitics.countries",
      sql:
        "SELECT flag_emoji, country_name_common, capital, area_km2\n" +
        "  FROM public.geopolitics.countries\n" +
        " WHERE landlocked = TRUE\n" +
        " ORDER BY area_km2 DESC\n" +
        " LIMIT 10",
      path: "public/geopolitics/countries",
      params: {
        $select: "flag_emoji,country_name_common,capital,area_km2",
        $filter: "landlocked eq true",
        $orderby: "area_km2 desc",
        $top: "10",
      },
      render: "table",
      columns: ["flag_emoji", "country_name_common", "capital", "area_km2"],
    },
  ];

  var nameEl = card.querySelector("[data-lq-name]");
  var liveEl = card.querySelector("[data-lq-live]");
  var picksEl = card.querySelector("[data-lq-picks]");
  var sqlEl = card.querySelector("[data-lq-sql]");
  var resultEl = card.querySelector("[data-lq-result]");
  var footEl = card.querySelector("[data-lq-foot]");
  var buttons = [];
  var generation = 0;

  function chartFor(q) {
    return q.render === "bars" ? { type: "bar", x: q.labelColumn, ys: [q.value], title: "" } : null;
  }

  // The readable ?query= link, usable at once; upgraded to the compact ?q=
  // form (share-link.js) as soon as the browser has compressed it.
  function studioHref(q) {
    return X.studioLink(q.sql, chartFor(q));
  }

  var currentQuery = null;
  function setFoot(html) {
    footEl.innerHTML = html;
    var q = currentQuery;
    var S = window.OpteryxShareLink;
    if (!q || !S || !S.supported()) return;
    S.studioLink(q.sql, chartFor(q), location.origin).then(
      function (url) {
        if (q !== currentQuery) return;
        footEl.querySelectorAll(".hq-open").forEach(function (a) {
          a.setAttribute("href", url.slice(location.origin.length));
        });
      },
      function () {
        /* keep the ?query= link */
      },
    );
  }

  function select(q, isFirst) {
    var mine = ++generation;
    currentQuery = q;
    buttons.forEach(function (b) {
      b.setAttribute("aria-pressed", b.dataset.key === q.key ? "true" : "false");
    });
    nameEl.textContent = q.dataset;
    sqlEl.innerHTML = X.highlightSql(q.sql);
    var open =
      '<a class="hq-open" href="' + X.esc(studioHref(q)) + '">Edit in Studio' +
      '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3L11 8L6 13"/></svg></a>';
    // The first run replaces markup that already shows this result, so keep
    // it on screen until the live rows arrive rather than flashing "running".
    if (!isFirst) {
      resultEl.classList.add("is-running");
      setFoot('<span class="hq-running">running&hellip;</span>' + open);
    }
    var def = {
      path: q.path,
      params: q.params,
      render: q.render,
      label: q.labelColumn,
      value: q.value,
      columns: q.columns,
      ariaLabel: q.ariaLabel,
      newTab: true, // CVE links leave the landing page in a new tab
    };
    var target = document.createElement("div");
    X.run(def, target)
      .then(function (res) {
        if (mine !== generation) return;
        resultEl.innerHTML = "";
        resultEl.appendChild(target);
        resultEl.classList.remove("is-running");
        liveEl.hidden = false;
        setFoot(
          '<span class="hq-ok">query.ok</span>' +
            "<span>" + res.rows.length + " rows &middot; " + res.ms + " ms</span>" +
            '<span class="hq-updated" hidden></span>' +
            open,
        );
        // Asked after the rows, never waited on: usually the row response
        // already said (see explore.js), else $metadata answers in a second.
        X.fetchLastModified(q.path).then(function (ms) {
          if (!ms || mine !== generation) return;
          var slot = footEl.querySelector(".hq-updated");
          if (!slot) return;
          slot.textContent = "data updated " + X.relativeTime(ms);
          slot.title = new Date(ms).toUTCString();
          slot.hidden = false;
        });
      })
      .catch(function () {
        if (mine !== generation) return;
        resultEl.classList.remove("is-running");
        if (isFirst) return; // the baked result stays; nothing to apologise for
        resultEl.innerHTML = "";
        resultEl.appendChild(target);
        setFoot(open);
      });
  }

  QUERIES.forEach(function (q, i) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "hq-pick";
    b.dataset.key = q.key;
    b.textContent = q.label;
    b.setAttribute("aria-pressed", i === 0 ? "true" : "false");
    b.addEventListener("click", function () {
      select(q, false);
    });
    picksEl.appendChild(b);
    buttons.push(b);
  });
  picksEl.hidden = false;

  select(QUERIES[0], true);
})();
