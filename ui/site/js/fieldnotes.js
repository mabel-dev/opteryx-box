/* ============================================================================
   fieldnotes.js — the fieldnotes a reader can see, for the catalog tree
   ----------------------------------------------------------------------------
   A fieldnote (formerly a "notebook", renamed by mabel-dev/opteryx.app#573)
   is a live, read-only page over data: inputs, queries, charts and prose,
   run in the reader's browser against the data THEY can read. It belongs to
   a workspace but sits beside its collections, not inside one, so it is not
   an EntitySet. odata.opteryx lists the ones the caller may see as
   `Custom.Fieldnotes` beside `value` on the service document — the tree
   already reads that document, so listing them costs no extra request.

   Who may see one is decided by the server, never here. This module only
   shapes the annotation for the tree, matches the tree's search box, and
   knows where a fieldnote opens.

   Each entry also carries, from the server:
     reads      its lineage: the datasets its query cells read, fully
                qualified. usedBy() answers "which fieldnotes read this
                dataset?" for manage-dataset.html, off the service document
                that page already fetches.
     can_edit   whether the caller may save it, so the tree offers the
                designer (control.opteryx decides again on save).

   No bundler in this repo: plain script, one global.
   ============================================================================ */
(function (global) {
  "use strict";

  // Where a fieldnote opens: `/{workspace}/{name}` on the site that runs
  // them. (notebooks.opteryx.app until #573; it 301s here now.)
  var SITE = "https://fieldnotes.opteryx.app";

  /** `Custom.Fieldnotes` as {workspace: [{name, title, description, reads,
      canEdit}]}, each list in title order (the
      tree shows titles). An absent annotation (a server from before it
      existed) is no fieldnotes; a present one that isn't a list is a broken
      server and throws rather than drawing a tree that silently lacks them. */
  function byWorkspace(serviceDocument) {
    var listed = serviceDocument && serviceDocument["Custom.Fieldnotes"];
    var out = {};
    if (listed === undefined) return out;
    if (!Array.isArray(listed))
      throw new TypeError("Custom.Fieldnotes is not a list");
    listed.forEach(function (note) {
      var workspace = String(note.workspace).toLowerCase();
      var name = String(note.name).toLowerCase();
      (out[workspace] = out[workspace] || []).push({
        workspace: workspace,
        name: name,
        title: note.title ? String(note.title) : name,
        description: note.description ? String(note.description) : "",
        reads: Array.isArray(note.reads)
          ? note.reads.map(function (r) {
              return String(r).toLowerCase();
            })
          : [],
        canEdit: note.can_edit === true,
      });
    });
    Object.keys(out).forEach(function (ws) {
      out[ws].sort(function (a, b) {
        return (
          a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) ||
          a.name.localeCompare(b.name)
        );
      });
    });
    return out;
  }

  /** Where the fieldnote opens. */
  function href(workspace, name) {
    return (
      SITE + "/" + encodeURIComponent(workspace) + "/" + encodeURIComponent(name)
    );
  }

  /** Where the fieldnote opens in the designer (writers only). */
  function editHref(workspace, name) {
    return href(workspace, name) + "/edit";
  }

  /** The fieldnotes in `serviceDocument` whose query cells read `dataset`
      (`workspace.collection.table`), in title order. */
  function usedBy(serviceDocument, dataset) {
    var wanted = String(dataset).toLowerCase();
    var grouped = byWorkspace(serviceDocument);
    var out = [];
    Object.keys(grouped).forEach(function (ws) {
      grouped[ws].forEach(function (note) {
        if (note.reads.indexOf(wanted) !== -1) out.push(note);
      });
    });
    return out.sort(function (a, b) {
      return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    });
  }

  /** Whether the tree's search text (already lower-cased) finds `note`: by
      its `workspace.name`, like a dataset's full name, or by its title. */
  function matches(note, filterText) {
    if (!filterText) return true;
    return (
      (note.workspace + "." + note.name).indexOf(filterText) !== -1 ||
      note.title.toLowerCase().indexOf(filterText) !== -1
    );
  }

  /* What the tree draws: the last service document's answer. Replaced
     wholesale by every hydrate(), so a fieldnote
     deleted elsewhere leaves the tree on the next refresh. */
  var current = {};

  /** Take a service document's fieldnotes; true when they changed, so the
      periodic refresh can redraw for them alone (its dataset hash can't
      see them). */
  function hydrate(serviceDocument) {
    var next = byWorkspace(serviceDocument);
    var changed = JSON.stringify(next) !== JSON.stringify(current);
    current = next;
    return changed;
  }

  /** The fieldnotes the tree should show for `workspace` ([] for none). */
  function inWorkspace(workspace) {
    return current[String(workspace).toLowerCase()] || [];
  }

  /** Every workspace that has a fieldnote to show. */
  function workspaces() {
    return Object.keys(current);
  }

  global.OpteryxFieldnotes = {
    SITE: SITE,
    byWorkspace: byWorkspace,
    hydrate: hydrate,
    inWorkspace: inWorkspace,
    workspaces: workspaces,
    href: href,
    editHref: editHref,
    usedBy: usedBy,
    matches: matches,
  };
})(typeof window !== "undefined" ? window : globalThis);
