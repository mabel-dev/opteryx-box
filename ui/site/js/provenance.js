/*
 * Provenance — the standing source list a dataset's $metadata document
 * carries (Custom.Sources / Custom.Sources.Complete), reduced to entries a
 * page can print.
 *
 * ONE module for two pages (manage-dataset.html's "Built from" section, and
 * odata-metadata.js's EDMX reader that feeds it), so the two cannot disagree
 * about what a row means. Two flags, and they answer different questions:
 *
 *   visible    is there a NAME. Always true from the current service, which
 *              names every source (§4.4 as reversed on 2026-09-09: a name is
 *              a citation, not access). False only for a document written in
 *              the window when names were elided, where the row stays to say
 *              something upstream exists and `word` stands in for the name.
 *   readable   may the caller FOLLOW the name — do they hold a read grant on
 *              that dataset. This is the live one: a false here is a real
 *              name the reader cannot open, and a caller should mark it
 *              rather than offer a link into a 403.
 *
 * It also carries the other half of a snapshot's provenance: `produced-by`,
 * WHAT MADE the commit (§2.5), which is a different question from what the
 * commit read and is answered by describeProducer at the foot of the file.
 * Same reason it lives here rather than on the page: the kind decides what
 * the name means, and exactly one module should know that.
 *
 * This used to be a much larger module, covering three more surfaces that
 * read cross-workspace: $lineage's per-commit receipts (manage-dataset.html's
 * former "Lineage" section), $inbound-edges' incoming stub and $consumers'
 * read-by stub (both formerly on the workflows page). All three routes were
 * removed from the service (see WORKFLOWS-DESIGN.md and interface.py's
 * module docstring: cross-workspace reads made under a single workspace's
 * grant leak that a foreign workspace exists and how much of it touches this
 * dataset, which the ACL model does not otherwise disclose), and the code
 * here that shaped their rows went with them.
 *
 * Browser IIFE attaching to `window`, in the run-history.js pattern: nothing
 * here touches `document`, so tests/provenance.test.mjs can hand the source
 * a fake window. Names from the service are DATA — every caller writes them
 * as text nodes, never markup.
 */
(function (global) {
    "use strict";

    var ELIDED_WORD = "a dataset you can't see";

    /* One entry of the standing list (`sources` on the metadata document): a
       name, with a flag saying whether the caller can open it — or, from a
       document written while elision was on, a nameless slot. A null name is
       read as the latter rather than printed as "null", because there is no
       third reading of a nameless entry.

       `readable: false` is NOT that case: the name is real and printed in
       full, and the flag only says the reader holds no grant on it. */
    function describeSourceEntry(entry) {
        if (!entry || entry.dataset == null) {
            return {
                name: null,
                visible: false,
                readable: false,
                word: ELIDED_WORD,
                version: null,
            };
        }
        // No version: the standing list is names only (§2.2). A caller that
        // wants versions wants the receipt — describeReadSources below.
        return {
            name: String(entry.dataset),
            visible: true,
            // Absent flag: an older service that names sources without saying
            // which are readable. Reported readable — a dead end is a claim,
            // and nothing here supports making it.
            readable: entry.readable !== false,
            word: null,
            version: null,
        };
    }

    /* `sources` off the metadata document, as rendered entries, most recent
       first (the order the service sends — position 0 is the most recent,
       and this does not re-sort). Returns null for an ABSENT field so the
       caller can tell "older service, no field" from "empty list": the first
       renders nothing, the second is a real answer (§2.2: a truncate clears
       it). */
    function describeSources(list) {
        if (!Array.isArray(list)) return null;
        return list.map(describeSourceEntry);
    }

    /* The receipt for one snapshot (`read-sources`, §2.1): what the commit
       that wrote it read, and at which version. Same entry shape the standing
       list produces, so one renderer draws either — plus the version, which
       is the whole reason a caller reaches for this one.

       Returns null for "no receipt field at all" and for "the writer said
       nothing" (`reported: false`): neither is a list, and a page that drew
       them as an empty one would be claiming the commit read nothing. */
    function describeReadSources(receipt) {
        if (!receipt || !receipt.reported || !Array.isArray(receipt.entries)) {
            return null;
        }
        return receipt.entries.map(function (entry) {
            return {
                name: String(entry.dataset),
                visible: true,
                readable: entry.readable !== false,
                word: null,
                version:
                    entry.snapshotId == null ? null : String(entry.snapshotId),
                // How that version was chosen: current, version, previous,
                // tag or date. Carried through for a caller that wants to say
                // it; nothing renders it today.
                resolvedBy: entry.resolvedBy == null ? null : String(entry.resolvedBy),
            };
        });
    }

    /* What a commit with no registered producer is called. A STATE, not a
       blank: somebody ran a statement themselves, which is the true answer
       and the one thing this field's absence is designed to say (§2.5). */
    var HAND_WORD = "Run by hand";

    /* Absent has two readings and the wire cannot separate them, so this is
       said wherever the short phrase above is shown — see describeProducer's
       `certain`, and readODataProducedBy in odata-metadata.js for why there
       is no flag to consult. */
    var HAND_DETAIL =
        "Nothing registered produced this version, which is what a statement " +
        "somebody ran by hand looks like. A service older than this field " +
        "looks the same from here, and the two cannot be told apart.";

    var UNKNOWN_DETAIL =
        "The service reported a producer in a form this page does not know — " +
        "the vocabulary is task, view and upload — so it is shown exactly as " +
        "it was recorded.";

    /* WHO READ the version on screen (`Custom.Consumers`), reduced to the
       same entry shape the two upstream records produce — so one renderer
       draws all three columns of the drawing and cannot disagree with itself
       about what a row means.

       `version` here is the CONSUMER's own version: the most recent of its
       commits that read this one. Both directions therefore label a node with
       the OTHER dataset's version, which is the fact the edge is about in
       each direction.

       Returns null for "no record" — the service could not look, or the kind
       cannot have consumers — which a caller must not draw as "nothing read
       this". An empty array IS that answer, and is worth saying: it is what
       somebody about to drop a table wants to know. */
    function describeConsumers(record) {
        if (!record || !Array.isArray(record.entries)) return null;
        return record.entries.map(function (entry) {
            return {
                name: String(entry.dataset),
                visible: true,
                readable: entry.readable !== false,
                word: null,
                version:
                    entry.snapshotId == null ? null : String(entry.snapshotId),
                // How many of its commits read this version, and what makes
                // it. Carried for a caller that wants to say them; the graph
                // does not today.
                commits: entry.commits == null ? null : entry.commits,
                producedBy: entry.producedBy == null ? null : String(entry.producedBy),
            };
        });
    }

    /* WHAT MADE this snapshot: `produced-by` (PROVENANCE_DESIGN.md §2.5), as
       `kind:name` over a closed vocabulary of three kinds, written once with
       the commit and never rewritten.

       The KIND decides what the name means, which is why this branches
       rather than splitting on the colon and printing both halves:

         task:<workspace.collection.name>   a registered task ran its statement
         view:<workspace.collection.name>   a materialized view was refreshed
         upload:<channel>                   data arrived from outside the catalog

       For the first two the segment is a catalog object, so a caller may
       make it a link — `linkable`. For `upload` it is the CHANNEL the data
       came in through (`api`, `web`, `gcs-logs`) and there is no object
       behind it: linking it would offer a page that cannot exist, and
       looking it up would be a lookup of a dataset nobody named.

       ABSENT is an answer, not missing data — no registered thing made the
       commit. It is also, on the wire, indistinguishable from a service that
       predates the field, since the annotation is simply omitted either way
       (readODataProducedBy). So `text` is the phrase to print, `detail` is
       the whole truth for a title or a footnote, and `certain` says which of
       the two a caller is holding: a `false` there is this module declining
       to assert something it cannot know.

       Names are NEVER elided (decision 2026-09-09): a name is a citation and
       not access, so it is printed in full whatever the viewer's grants —
       unlike the standing list above, this field carries no `visible` and
       nothing here should invent one.

       @param {string|null|undefined} value  The raw annotation, verbatim.
       @returns {{kind: string, name: string|null, label: string|null,
                  text: string, linkable: boolean, certain: boolean,
                  detail: string}} */
    function describeProducer(value) {
        var raw = value == null ? "" : String(value).trim();
        if (!raw) {
            return {
                kind: "hand",
                name: null,
                label: null,
                text: HAND_WORD,
                linkable: false,
                certain: false,
                detail: HAND_DETAIL,
            };
        }
        var colon = raw.indexOf(":");
        var kind = colon === -1 ? "" : raw.slice(0, colon).trim().toLowerCase();
        var name = colon === -1 ? "" : raw.slice(colon + 1).trim();
        if (name) {
            if (kind === "task") {
                return {
                    kind: "task",
                    name: name,
                    label: "Task",
                    text: "Task " + name,
                    linkable: true,
                    certain: true,
                    detail: "A registered task ran its statement and wrote this version.",
                };
            }
            if (kind === "view") {
                return {
                    kind: "view",
                    name: name,
                    label: "Materialized view",
                    text: "Materialized view " + name,
                    linkable: true,
                    certain: true,
                    detail:
                        "A materialized view was populated or refreshed, and that refresh wrote this version.",
                };
            }
            if (kind === "upload") {
                // The channel, printed as one. Not linkable and not a name to
                // resolve: `api` is how the data got here, not something the
                // catalog holds.
                return {
                    kind: "upload",
                    name: name,
                    label: "Uploaded via",
                    text: "Uploaded via " + name,
                    linkable: false,
                    certain: true,
                    detail:
                        "Data arrived from outside the catalog. The name is the channel it came through, not a dataset.",
                };
            }
        }
        // A fourth kind, or a value with no colon in it at all. The catalog
        // refuses both before a commit persists, so seeing one means this
        // page is older than the vocabulary rather than the value being
        // wrong — printed verbatim, linked to nothing, because the one thing
        // that would be false is guessing which kind was meant.
        return {
            kind: "unknown",
            name: null,
            label: null,
            text: raw,
            linkable: false,
            certain: false,
            detail: UNKNOWN_DETAIL,
        };
    }

    global.OpteryxProvenance = {
        ELIDED_WORD: ELIDED_WORD,
        HAND_WORD: HAND_WORD,
        describeSourceEntry: describeSourceEntry,
        describeSources: describeSources,
        describeReadSources: describeReadSources,
        describeConsumers: describeConsumers,
        describeProducer: describeProducer,
    };
})(typeof window !== "undefined" ? window : this);
