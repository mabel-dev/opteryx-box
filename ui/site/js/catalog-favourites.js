/* ============================================================================
   catalog-favourites.js — which workspaces float to the top of the tree
   ----------------------------------------------------------------------------
   A starred workspace sorts above the unstarred ones in the Studio's Catalog
   pane. That is the whole feature: no grouping header, no second list, no cap
   on how many you can star. Within each group the tree's existing order is
   untouched — alphabetical, with personal / user / public still sunk to the
   bottom — so starring changes which rows are near the top and nothing else.

   ── Why a module and not ten lines in app.js ────────────────────────────────
   Two functions in app.js need this and they are in different closures:
   renderWorkspacePlaceholders() paints workspace rows from the JWT claim
   before the OData listing lands, and renderTree() paints the real thing. If
   they disagreed about the order, every row would visibly jump the moment the
   listing arrived — which is exactly what the placeholders exist to prevent.
   One shared answer is the only way both can be right.

   ── Local is the paint-time cache; the server is the truth ──────────────────
   The list lives in localStorage, per signed-in user, and the tree sorts
   from it synchronously on first paint — no request, no await, no re-sort a
   beat after paint, on a pane that deliberately avoids talking to
   control.opteryx while it renders (see catalog-marks.js).

   It is a CACHE. The truth is `{workspace}/$favourites/starred/{principal}`
   in the catalog store, written through control.opteryx (`push`) and read
   back on every OData service document as `Custom.Favourites` (`hydrate`).
   So favourites roam, and clearing site data costs nothing but the next
   service document. See FAVOURITES-DESIGN.md §7.

   The order is deliberate: `toggle` writes locally and re-renders first,
   then pushes. The star never waits for the network. A failed push leaves
   the two disagreeing until the next service document, which then wins —
   acceptable for a shortcut, and self-healing. Nothing here may ever hold
   anything whose loss costs more than a re-click.

   ── Keyed by user, on a shared browser ──────────────────────────────────────
   One key holds a map of username → workspace names rather than a bare list,
   so two people signing into the same browser don't inherit each other's
   favourites. A signed-out page (no window.opteryx_username) reads and writes
   nothing at all rather than filing under a shared "anonymous" bucket.

   No bundler in this repo: plain script, one global. No dependencies, and
   every entry point is safe to call before the DOM exists.
   ============================================================================ */
(function (global) {
  "use strict";

  /* v1: {user: [workspace, ...]}. If the shape ever has to change, move the
     key rather than patching in place — a half-read old shape would silently
     drop someone's list, and a dropped list looks like a bug in the tree
     rather than in storage. */
  var KEY = "opteryx-favourites-v1";

  /* Storage can be absent (private windows, blocked site data, embedded
     previews) and every accessor can throw rather than return null. A tree
     that renders unsorted is a fine outcome; a tree that throws is not, so
     every read and write below is wrapped and every failure is silent. */
  function readAll() {
    try {
      var raw = global.localStorage.getItem(KEY);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch (e) {
      return {};
    }
  }

  /* Whether this user's pre-server stars have been pushed once. Its own key
     rather than a field inside KEY's {user: [...]} shape, so the v1 shape
     stays exactly a map of lists and nothing reading it has to skip a
     sentinel. */
  var MIGRATED_KEY = "opteryx-favourites-migrated-v1";

  function migrated(user) {
    try {
      var raw = global.localStorage.getItem(MIGRATED_KEY);
      var parsed = raw ? JSON.parse(raw) : {};
      return !!(parsed && parsed[user]);
    } catch (e) {
      // Unreadable is treated as "already migrated": the failure mode of
      // guessing the other way is pushing the same stars on every load.
      return true;
    }
  }

  function markMigrated(user) {
    try {
      var raw = global.localStorage.getItem(MIGRATED_KEY);
      var parsed = raw ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== "object") parsed = {};
      parsed[user] = true;
      global.localStorage.setItem(MIGRATED_KEY, JSON.stringify(parsed));
    } catch (e) {
      /* see migrated() */
    }
  }

  function writeMine(user, mine) {
    var all = readAll();
    all[user] = mine;
    return writeAll(all);
  }

  function writeAll(all) {
    try {
      global.localStorage.setItem(KEY, JSON.stringify(all));
      return true;
    } catch (e) {
      /* Quota, a private window, a blocked origin. The star has already
         flipped in the DOM by the time this runs; letting it flip back would
         be the more confusing of the two wrong answers, and the list simply
         doesn't survive the reload. */
      return false;
    }
  }

  /* Who we are filing under. Deliberately NOT falling back to a constant the
     way renderTree()'s `currentUser || "you"` does: that fallback exists to
     put a label on a row, and a wrong label is cosmetic. Filing one person's
     favourites under another person's name is not. */
  function currentUser() {
    var name = global.opteryx_username;
    return name ? String(name).toLowerCase() : "";
  }

  /* Workspace names are lowercased everywhere in the tree (renderTree
     normalises them on the way in from OData), so they are lowercased here
     too — otherwise a star set from one surface would not be seen by another
     that spelled the same workspace differently. */
  function normalise(workspace) {
    return String(workspace || "")
      .trim()
      .toLowerCase();
  }

  function list() {
    var user = currentUser();
    if (!user) return [];
    var mine = readAll()[user];
    return Array.isArray(mine) ? mine : [];
  }

  function has(workspace) {
    var ws = normalise(workspace);
    return !!ws && list().indexOf(ws) !== -1;
  }

  /* Record `workspace` as starred or not, locally and then on the server.

     Takes the state rather than flipping it, because not every caller works
     from this module's copy. The catalog tree does (it renders from
     `list()`), but the workspace management page does not: it reads `starred`
     off the properties response, which is the SERVER's answer and the one
     that must win. A toggle there would flip whatever localStorage happened
     to hold on a page that has never seen a service document.

     Local first, network second, never awaited - the caller re-renders on the
     return value and the server catches up, or the next service document
     corrects us. See push().

     Returns the state, so a caller can update its own button without
     re-reading storage. Recording is skipped with no signed-in user, but the
     push still goes: the server keys the star on the token either way, and a
     page that knows the workspace but not the username must still be able to
     star it. */
  function set(workspace, starred) {
    var ws = normalise(workspace);
    if (!ws) return false;
    starred = !!starred;

    var user = currentUser();
    if (user) {
      var all = readAll();
      var mine = Array.isArray(all[user]) ? all[user].slice() : [];
      var at = mine.indexOf(ws);
      if (starred && at === -1) mine.push(ws);
      else if (!starred && at !== -1) mine.splice(at, 1);
      all[user] = mine;
      writeAll(all);
    }

    push(ws, starred);
    return starred;
  }

  /* Flip `workspace`, from THIS module's copy. The tree's star uses it
     because the tree renders from that copy; a surface that reads its state
     from the server calls set() with what the server said instead.

     A workspace we have no user for is never starred here and toggling it is
     a no-op that reports false - the tree has nothing to flip. */
  function toggle(workspace) {
    var ws = normalise(workspace);
    if (!ws || !currentUser()) return false;
    return set(ws, !has(ws));
  }

  /* -- the server ------------------------------------------------------- */

  /* Where the write goes. control.opteryx absorbed policy.opteryx and
     billing.opteryx; an injected config wins if there is one, exactly as
     catalog-marks.js resolves the same host. */
  var DEFAULT_BASE_URL = "https://control.opteryx.app";

  function baseUrl() {
    var config = global.OPTERYX_CONFIG;
    if (config && typeof config === "object") {
      return config.BILLING_BASE_URL || config.POLICY_BASE_URL || DEFAULT_BASE_URL;
    }
    return DEFAULT_BASE_URL;
  }

  /* The APIAdapter constructor, or null.

     Both spellings, and the ORDER is the bare one's to lose: on the real
     page `vendor/pulsar/api_adapter.js` declares `class APIAdapter` at the
     top level of a CLASSIC script, which creates a lexical global binding -
     reachable as a bare identifier, and NOT a property of `window`. So
     `global.APIAdapter` is undefined there however loaded the adapter is,
     and checking only that made every push a silent no-op: the star landed
     locally, the server never heard, and the only symptom was a favourite
     that did not roam. catalog-marks.js uses the bare identifier alone for
     this reason; this also honours a window property so the module can be
     driven by a test that has no script tags to declare one.

     `typeof` on a possibly-undeclared identifier is safe - a bare reference
     would be a ReferenceError under Node, which is where the tests run. */
  function adapterCtor() {
    if (global.APIAdapter) return global.APIAdapter;
    if (typeof APIAdapter !== "undefined") return APIAdapter;
    return null;
  }

  function api() {
    var Ctor = adapterCtor();
    if (!Ctor) return null;
    return new Ctor("favourites", {
      baseURL: baseUrl(),
      debug: false,
      // A 401 here must not bounce anyone anywhere: this is a shortcut, and
      // the page's own session handling owns that decision.
      unauthorizedHandler: function () {},
    });
  }

  /* Tell the server. `PUT` to star, `DELETE` to unstar — both idempotent on
     the server, both 204, both keyed there by the token's own identity (the
     request carries no user; see control's routes/v1/favourites.py).

     Resolves true when the server confirmed and false otherwise, and NEVER
     rejects: this is fire-and-forget from toggle(), and a rejection there
     would be an unhandled promise for a write whose failure the next
     service document already corrects. The local star is not reverted on
     failure — flipping it back would be the more confusing of the two wrong
     answers, and it may well have succeeded server-side anyway. */
  function push(workspace, starred) {
    var ws = normalise(workspace);
    var client = ws ? api() : null;
    if (!client) return Promise.resolve(false);
    var path = "/v1/workspaces/" + encodeURIComponent(ws) + "/favourite";
    var request;
    try {
      request = starred ? client.put(path, {}) : client.delete(path);
    } catch (e) {
      return Promise.resolve(false);
    }
    return Promise.resolve(request).then(
      function () {
        return true;
      },
      function () {
        return false;
      },
    );
  }

  function sameSet(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (b.indexOf(a[i]) === -1) return false;
    return true;
  }

  /* Take the server's answer — the service document's `Custom.Favourites`.
     Returns true when the local list changed, so the caller knows to
     re-render; false when it did not, or when there was nothing to take.

     The server wins. The one exception is the first hydrate for a user who
     starred things before there was a server to tell: those local-only
     entries are pushed once, kept locally so the tree does not flicker them
     away and back, and from the next hydrate on the server's answer stands
     alone. Nobody is asked to re-star anything.

     A missing or malformed annotation is NOT an empty one: an old server
     (or an anonymous document) says nothing, and nothing changes what we
     knew. An empty array is believed — it is how a star removed on another
     device disappears here. */
  function hydrate(serverList) {
    if (!Array.isArray(serverList)) return false;
    var user = currentUser();
    if (!user) return false;

    var server = [];
    serverList.forEach(function (name) {
      var ws = normalise(name);
      if (ws && ws !== "*" && server.indexOf(ws) === -1) server.push(ws);
    });

    var mine = list();
    var next;
    if (!migrated(user)) {
      var localOnly = mine.filter(function (ws) {
        return server.indexOf(ws) === -1;
      });
      localOnly.forEach(function (ws) {
        push(ws, true);
      });
      next = server.concat(localOnly);
      markMigrated(user);
    } else {
      next = server;
    }

    if (sameSet(next, mine)) return false;
    writeMine(user, next);
    return true;
  }

  /* Lift the starred workspace rows to the top of a rendered tree, in place.

     A stable partition rather than a sort, and applied to the DOM rather than
     folded into each caller's comparator, for one reason: the tree's root
     rows come from two different places. renderTree() emits the workspaces
     the OData listing returned, and renderEmptyExternalWorkspaces() appends
     the externally-backed ones that listed nothing, AFTER them. A comparator
     inside the first of those could never move a row the second one had yet
     to create — a starred empty workspace would stay stranded at the bottom,
     which is the one outcome a favourites feature may not produce.

     Stable, so within the starred group and within the rest, whatever order
     the callers established survives untouched: alphabetical, with
     personal / user / public sunk, and the external-empty rows still last
     among the unstarred.

     Only direct children with a data-workspace are touched. The
     "No datasets match your filter" row has none and stays where it is. */
  function applyOrder(listEl) {
    if (!listEl) return;
    var starred = list();
    if (!starred.length) return;

    var rows = [];
    for (var i = 0; i < listEl.children.length; i++) {
      var child = listEl.children[i];
      if (child.dataset && child.dataset.workspace) rows.push(child);
    }
    if (rows.length < 2) return;

    var top = [];
    for (var j = 0; j < rows.length; j++) {
      if (starred.indexOf(normalise(rows[j].dataset.workspace)) !== -1)
        top.push(rows[j]);
    }
    if (!top.length || top.length === rows.length) return;

    /* insertBefore MOVES an existing node, so this reorders without
       re-rendering anything — the expanded/collapsed state restored moments
       earlier in renderTree() rides along with each row untouched. Inserted
       before the first workspace row rather than at the list's head, in
       reverse so the group keeps its own order. */
    var first = rows[0];
    for (var k = top.length - 1; k >= 0; k--) {
      if (top[k] !== first) listEl.insertBefore(top[k], first);
      first = top[k];
    }
  }

  global.OpteryxFavourites = {
    list: list,
    has: has,
    toggle: toggle,
    set: set,
    applyOrder: applyOrder,
    hydrate: hydrate,
    push: push,
  };
})(window);
