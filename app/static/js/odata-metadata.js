/**
 * Readers for OData $metadata documents, and the fetch that gets one.
 *
 * NO CLIENT CACHE, and no conditional request. The per-dataset $metadata
 * document stopped carrying an ETag (odata.opteryx, decision 2026-09-09): it is
 * opened a handful of times a session -- a dataset details panel, a SQL
 * reference popover, a manage-dataset page load -- rather than polled, so
 * revalidation bought little, and a validator over the document's bytes
 * constrains what may go into it. A downstream consumer list, for one, changes
 * when a DIFFERENT dataset commits, and would churn a hash that is supposed to
 * identify this version.
 *
 * What that removed here: a per-viewer Map keyed on (token `sub`, url), the
 * If-None-Match request header, the 304 branch, and `clearODataMetadataCache`
 * for callers that had just changed a dataset. The cache had to be partitioned
 * by viewer because the document is viewer-dependent -- it lists only what the
 * caller can see, and names datasets on the far side of navigation properties --
 * which is a class of leak that simply cannot happen now that nothing is kept.
 *
 * The service-wide $metadata document still carries an ETag; nothing here
 * fetches that one.
 */
(function (global) {
    "use strict";

    /**
     * Fetch an OData $metadata document.
     *
     * @param {string} url        The $metadata URL.
     * @param {function} doFetch  (url, init) => Promise<Response>. Pass the caller's
     *                            own authenticated fetch wrapper; this helper never
     *                            handles credentials itself.
     * @returns {Promise<string>} The EDMX document as text.
     * @throws  On any non-2xx response.
     */
    async function fetchODataMetadata(url, doFetch) {
        var response = await doFetch(url, { headers: {} });

        if (!response.ok) {
            // The status is carried on the error, not just baked into its
            // message, so callers can turn it into something a customer can act
            // on -- see describeODataMetadataError below. The message itself
            // stays technical: it is what lands in the console and in the
            // title= of the friendly text, for support.
            var failure = new Error("$metadata returned " + response.status);
            failure.status = response.status;
            throw failure;
        }

        return await response.text();
    }

    /**
     * Turn a failed metadata fetch into a sentence for the person looking at the
     * panel. "$metadata returned 404" is a fact about a protocol they did not
     * ask about; what they need is what it means for them and whether to retry.
     *
     * A 404 here is genuinely ambiguous from the client's side -- the dataset
     * may be gone, the caller's grant on it may have been revoked (the service
     * does not distinguish "no such dataset" from "not yours" for datasets you
     * cannot see), or the catalog may be briefly unavailable -- so the message
     * names all three rather than asserting one.
     *
     * @param {Error} err  The error thrown by fetchODataMetadata.
     * @returns {string}   A complete sentence, safe to show as-is.
     */
    function describeODataMetadataError(err) {
        var status = err && err.status;
        if (status === 404) {
            return (
                "We couldn't find the details for this dataset. It may have been " +
                "deleted, your access to it may have changed, or this may be a " +
                "temporary problem retrieving it."
            );
        }
        if (status === 403) {
            return "You don't have permission to view this dataset's details.";
        }
        if (status === 401) {
            return "Your session has expired. Sign in again to see this dataset's details.";
        }
        return (
            "We couldn't load the details for this dataset just now. This is " +
            "usually temporary — try again in a moment."
        );
    }

    /**
     * Read a Custom.Tags annotation into a plain array of tag objects.
     *
     * The service sends snapshot tags as an EDM Collection of Records rather
     * than the comma-joined String that Custom.MaterializedView.SourceTables
     * uses, because both readers of this document -- the Studio details panel
     * and the Manage Dataset page -- need more than a name, and only one of
     * them draws the rest. Parsing lives here so those two agree on the shape;
     * they had already drifted once over what "no tags" means.
     *
     * A Record with no Name is skipped: it can't be shown and can't be the
     * target of a DROP TAG, so it isn't a tag any caller can act on.
     *
     * @param {Element} annotation  The <Annotation Term="Custom.Tags"> element.
     * @returns {Array<{name: string, snapshotId: number|null, createdBy: string|null}>}
     */
    function readODataTagRecords(annotation) {
        var EDM = "http://docs.oasis-open.org/odata/ns/edm";
        var tags = [];
        if (!annotation) return tags;

        var records = annotation.getElementsByTagNameNS(EDM, "Record");
        for (var i = 0; i < records.length; i++) {
            var values = records[i].getElementsByTagNameNS(EDM, "PropertyValue");
            var tag = { name: null, snapshotId: null, createdBy: null };
            for (var j = 0; j < values.length; j++) {
                var property = values[j].getAttribute("Property");
                if (property === "Name") {
                    tag.name = values[j].getAttribute("String");
                } else if (property === "SnapshotId") {
                    // A snapshot id IS its millisecond timestamp, which is how
                    // a tag gets a date without a second lookup. ~1.8e12 sits
                    // well inside Number.MAX_SAFE_INTEGER, so parseInt is exact.
                    var raw = values[j].getAttribute("Int");
                    var parsed = raw ? parseInt(raw, 10) : NaN;
                    tag.snapshotId = isNaN(parsed) ? null : parsed;
                } else if (property === "CreatedBy") {
                    tag.createdBy = values[j].getAttribute("String");
                }
            }
            if (tag.name) tags.push(tag);
        }
        return tags;
    }

    /**
     * The columns of this dataset that carry a declared relationship.
     *
     * The service emits one `NavigationProperty` per relationship on the
     * dataset's `EntityType`, each with a `ReferentialConstraint` naming the
     * column here (`Property`) and the column it corresponds to
     * (`ReferencedProperty`). Only asserted, active `maps` relationships are
     * emitted, so anything present here is something a person wrote down.
     *
     * Nothing about it is enforced. A value with no match on the other side is
     * perfectly legal and the engine never checks — so the mark this drives says
     * "someone declared this relates to something", never "this is valid".
     *
     * Parsed here rather than in each panel for the same reason
     * `readODataTagRecords` is: the details panel and the reference popover
     * both need it, and they have drifted before over what a shape means.
     *
     * @param {Document} xmlDoc  The parsed EDMX document for ONE dataset.
     * @returns {Map<string, {constraint: string, target: string, targetColumn: string}>}
     *          Keyed by lower-cased column name — column names are not
     *          case-sensitive, and the two sides of this comparison come from
     *          different places.
     */
    function readODataForeignKeyColumns(xmlDoc) {
        var EDM = "http://docs.oasis-open.org/odata/ns/edm";
        var found = new Map();
        if (!xmlDoc) return found;

        // TWO documents carry this, in two shapes, and the panels read the
        // PER-DATASET one.
        //
        // Service-wide $metadata holds every dataset, so a relationship can be
        // a NavigationProperty: both EntityTypes are in the document. A
        // per-dataset document contains exactly one EntityType, so a
        // NavigationProperty there would name a type that is not present --
        // an invalid document rather than a missing link. It carries
        // Custom.Relationships instead, a Collection of Records like
        // Custom.Tags.
        //
        // Both are read here so one reader serves both documents, and so the
        // first version of this -- which read only navigation properties and
        // therefore found nothing in the document the panels actually fetch --
        // cannot come back.
        var annotations = xmlDoc.getElementsByTagNameNS(EDM, "Annotation");
        for (var a = 0; a < annotations.length; a++) {
            if (annotations[a].getAttribute("Term") !== "Custom.Relationships") continue;
            var records = annotations[a].getElementsByTagNameNS(EDM, "Record");
            for (var r = 0; r < records.length; r++) {
                var values = records[r].getElementsByTagNameNS(EDM, "PropertyValue");
                var edge = {
                    constraint: "",
                    target: "",
                    targetColumn: "",
                    column: "",
                    // Carried because the MARK is chosen from it: a relation
                    // glyph states the cardinality, so a reader that dropped it
                    // could not pick one.
                    cardinality: "",
                };
                for (var v = 0; v < values.length; v++) {
                    var property = values[v].getAttribute("Property");
                    var text = values[v].getAttribute("String");
                    if (property === "Name") edge.constraint = text || "";
                    else if (property === "Column") edge.column = text || "";
                    else if (property === "ReferencedTable") edge.target = text || "";
                    else if (property === "ReferencedColumn") edge.targetColumn = text || "";
                    else if (property === "Cardinality") edge.cardinality = text || "";
                }
                if (edge.column) found.set(String(edge.column).toLowerCase(), edge);
            }
        }

        var entityType = xmlDoc.getElementsByTagNameNS(EDM, "EntityType")[0];
        if (!entityType) return found;

        var navigations = entityType.getElementsByTagNameNS(EDM, "NavigationProperty");
        for (var i = 0; i < navigations.length; i++) {
            var navigation = navigations[i];
            var constraint = navigation.getElementsByTagNameNS(EDM, "ReferentialConstraint")[0];
            if (!constraint) continue;
            var column = constraint.getAttribute("Property");
            if (!column) continue;
            found.set(String(column).toLowerCase(), {
                constraint: navigation.getAttribute("Name") || "",
                // The EntityType identifier, which is the dotted resource name
                // with its dots flattened to underscores. Shown only as a
                // fallback: a caller with the real name should prefer it.
                target: String(navigation.getAttribute("Type") || "").replace(/^OData\./, ""),
                targetColumn: constraint.getAttribute("ReferencedProperty") || "",
            });
        }
        return found;
    }

    /**
     * The columns of this dataset that something ELSE declares a relationship to.
     *
     * The reverse of `readODataForeignKeyColumns`, and a separate term
     * (`Custom.ReferencedBy`) rather than more of the same records, because the
     * two are not the same fact: one column points somewhere, the other is
     * pointed at. A reader that could not tell them apart would mark both the
     * same way and say something false about one of them.
     *
     * Present only where the service could run the reverse search — it needs a
     * collection-group index, and an absent one means "no inbound
     * relationships" rather than an error, so an empty map is not proof that
     * nothing points here.
     *
     * @param {Document} xmlDoc  The parsed EDMX document for ONE dataset.
     * @returns {Map<string, {constraint: string, source: string, sourceColumn: string}>}
     *          Keyed by lower-cased column name on THIS dataset.
     */
    function readODataReferencedByColumns(xmlDoc) {
        var EDM = "http://docs.oasis-open.org/odata/ns/edm";
        var found = new Map();
        if (!xmlDoc) return found;

        var annotations = xmlDoc.getElementsByTagNameNS(EDM, "Annotation");
        for (var a = 0; a < annotations.length; a++) {
            if (annotations[a].getAttribute("Term") !== "Custom.ReferencedBy") continue;
            var records = annotations[a].getElementsByTagNameNS(EDM, "Record");
            for (var r = 0; r < records.length; r++) {
                var values = records[r].getElementsByTagNameNS(EDM, "PropertyValue");
                var edge = {
                    constraint: "",
                    source: "",
                    sourceColumn: "",
                    column: "",
                    cardinality: "",
                };
                for (var v = 0; v < values.length; v++) {
                    var property = values[v].getAttribute("Property");
                    var text = values[v].getAttribute("String");
                    if (property === "Name") edge.constraint = text || "";
                    else if (property === "Column") edge.column = text || "";
                    else if (property === "ReferencingTable") edge.source = text || "";
                    else if (property === "ReferencingColumn") edge.sourceColumn = text || "";
                    else if (property === "Cardinality") edge.cardinality = text || "";
                }
                if (!edge.column) continue;
                // A column can be pointed at by more than one table, so entries
                // accumulate rather than overwrite - showing only the last one
                // would quietly under-report how connected a column is.
                var key = String(edge.column).toLowerCase();
                var existing = found.get(key);
                if (existing) existing.push(edge);
                else found.set(key, [edge]);
            }
        }
        return found;
    }

    /**
     * The icon name for one relationship, from its cardinality and which end
     * you are standing on.
     *
     * A `many_to_one` seen from the column that declares it is many-to-one;
     * seen from the column being pointed at, the same relationship is
     * one-to-many. That is what distinguishes the two directions here, rather
     * than a separate "reverse" glyph.
     *
     * A `one_to_one` is symmetric and therefore looks the same from both ends.
     * Deliberate: the cardinality genuinely is the same either way, and which
     * side DECLARED it is in the tooltip, which is where a fact about
     * provenance rather than shape belongs.
     *
     * An unrecognised or absent cardinality falls back to many-to-one, the
     * meaning of a plain foreign key.
     *
     * @param {string} cardinality  As stored: many_to_one, one_to_one, many_to_many.
     * @param {boolean} inbound     True when standing on the referenced column.
     */
    function odataRelationIcon(cardinality, inbound) {
        var value = String(cardinality || "").toLowerCase();
        if (value === "one_to_one") return "relation-one-to-one";
        if (value === "many_to_many") return "relation-many-to-many";
        return inbound ? "relation-one-to-many" : "relation-many-to-one";
    }

    /**
     * What a dataset's current content was built from — the standing source
     * list (PROVENANCE_DESIGN.md §2.2), as the per-dataset $metadata document
     * carries it: `Custom.Sources`, a Collection of Records with `Dataset` and
     * `Visible`, in the shape `Custom.Tags` uses and for the same reason (an
     * entry is more than one value), with `Custom.Sources.Complete` beside it.
     *
     * The JSON contract for the same field is
     *   "sources": [{"dataset": "…", "visible": true}, {"dataset": null, "visible": false}],
     *   "sources_complete": true
     * and that is exactly what this returns, so a caller can hand either
     * carrier to the same renderer. THE TERM NAMES ARE THIS FILE'S CLAIM
     * about how odata spells that contract onto EDMX; the two constants are
     * the only place to change if the service spells them otherwise.
     *
     * Three answers, kept apart (§2.4):
     *   null              the document carries NO list — an older service, or
     *                     a kind that has none (a view holds no snapshots).
     *                     Render nothing, not "none".
     *   { sources: [] }   a real, empty list — the dataset was truncated, or
     *                     built from nothing catalogued. The service emits
     *                     the Complete flag ALONE for this (no Collection to
     *                     go with it), so the flag's presence, not the
     *                     list's, is what says the field exists.
     *   an elided entry   `dataset: null, visible: false` — there is a source
     *                     and the caller may not read its name. Kept in its
     *                     position, never dropped: the list's LENGTH is not
     *                     the secret, the name is (§4.4).
     *
     * @param {Document} xmlDoc  The parsed EDMX document for ONE dataset.
     * @returns {{sources: Array<{dataset: string|null, visible: boolean}>, sources_complete: boolean}|null}
     */
    var SOURCES_TERM = "Custom.Sources";
    var SOURCES_COMPLETE_TERM = "Custom.Sources.Complete";
    var READ_SOURCES_TERM = "Custom.ReadSources";
    var READ_SOURCES_REPORTED_TERM = "Custom.ReadSources.Reported";
    var READ_SOURCES_TRUNCATED_TERM = "Custom.ReadSources.Truncated";
    var PRODUCED_BY_TERM = "Custom.Snapshot.ProducedBy";
    var FORK_TERM = "Custom.Fork";
    var CONSUMERS_TERM = "Custom.Consumers";
    var CONSUMERS_TRUNCATED_TERM = "Custom.Consumers.Truncated";

    function readODataSourceRecords(xmlDoc) {
        var EDM = "http://docs.oasis-open.org/odata/ns/edm";
        if (!xmlDoc) return null;
        var annotations = xmlDoc.getElementsByTagNameNS(EDM, "Annotation");
        var listAnnotation = null;
        var complete = true;
        var flagged = false;
        for (var a = 0; a < annotations.length; a++) {
            var term = annotations[a].getAttribute("Term");
            if (term === SOURCES_TERM) {
                listAnnotation = annotations[a];
            } else if (term === SOURCES_COMPLETE_TERM) {
                // Anything but a literal "true" is incomplete. An absent
                // flag beside a present list is read as complete — the flag
                // exists to say when the list may be SHORT, and a service
                // that sends the list without it has nothing to warn about.
                flagged = true;
                complete =
                    String(annotations[a].getAttribute("Bool") || "").toLowerCase() ===
                    "true";
            }
        }
        // Neither term: the document predates the field. The flag alone is
        // an empty list, which is the state every pre-feature dataset is in
        // until its next rewrite (§4.5) — and the commonest answer today.
        if (!listAnnotation && !flagged) return null;
        if (!listAnnotation) return { sources: [], sources_complete: complete };

        var sources = [];
        var records = listAnnotation.getElementsByTagNameNS(EDM, "Record");
        for (var i = 0; i < records.length; i++) {
            var values = records[i].getElementsByTagNameNS(EDM, "PropertyValue");
            var dataset = null;
            var visible = null;
            for (var j = 0; j < values.length; j++) {
                var property = String(values[j].getAttribute("Property") || "").toLowerCase();
                if (property === "dataset") {
                    dataset = values[j].getAttribute("String") || null;
                } else if (property === "visible") {
                    visible =
                        String(values[j].getAttribute("Bool") || "").toLowerCase() === "true";
                }
            }
            // `Visible` is a flag BESIDE the name, not a substitute for it:
            // false means the caller holds no read grant on the dataset, and
            // the name is there either way. Elision was reversed
            // (PROVENANCE_DESIGN.md §4.4 — every name is reported, a name is
            // a citation and not access) and the flag came back afterwards
            // with this narrower meaning.
            //
            // Three shapes to keep apart, which is what the expression below
            // does: a nameless record is an ELIDED one, written by the
            // service in the window when elision was on; a named record with
            // no flag is from a service that names sources and does not say
            // which are readable, and is reported readable rather than
            // marked a dead end on no evidence; a named record with the flag
            // is the current shape.
            //
            // No version here, deliberately: the standing list is names only
            // (§2.2). Versions are on the RECEIPT — Custom.ReadSources, read
            // below — because they are a fact about one commit, and this list
            // is a union across the commits along the current chain.
            sources.push({
                dataset: dataset,
                // Whether there is a name at all.
                visible: dataset != null,
                // Whether the caller may follow it. Never true for a nameless
                // entry: there is nothing to follow.
                readable: dataset != null && visible !== false,
            });
        }
        return { sources: sources, sources_complete: complete };
    }

    /* The RECEIPT for the snapshot this document describes (§2.1): the exact
       (dataset, version) pairs the commit that produced it read, and how each
       version was chosen. Three answers, kept apart the way the standing
       list's three are:

         no Reported flag   a service that predates the field — null, and the
                            caller says nothing;
         Reported false     the writer said nothing. Not "read nothing".
         Reported true      a real answer, possibly an empty one.  */
    function readODataReadSourceRecords(xmlDoc) {
        var EDM = "http://docs.oasis-open.org/odata/ns/edm";
        if (!xmlDoc) return null;
        var annotations = xmlDoc.getElementsByTagNameNS(EDM, "Annotation");
        var listAnnotation = null;
        var reported = null;
        var truncated = false;
        for (var a = 0; a < annotations.length; a++) {
            var term = annotations[a].getAttribute("Term");
            if (term === READ_SOURCES_TERM) {
                listAnnotation = annotations[a];
            } else if (term === READ_SOURCES_REPORTED_TERM) {
                reported =
                    String(annotations[a].getAttribute("Bool") || "").toLowerCase() === "true";
            } else if (term === READ_SOURCES_TRUNCATED_TERM) {
                truncated =
                    String(annotations[a].getAttribute("Bool") || "").toLowerCase() === "true";
            }
        }
        if (reported === null) return null;
        if (!reported) return { reported: false, truncated: false, entries: [] };

        var entries = [];
        var records = listAnnotation
            ? listAnnotation.getElementsByTagNameNS(EDM, "Record")
            : [];
        for (var i = 0; i < records.length; i++) {
            var values = records[i].getElementsByTagNameNS(EDM, "PropertyValue");
            var entry = {
                dataset: null,
                snapshotId: null,
                resolvedBy: null,
                // As on the standing list above: absent means a service that
                // does not publish the flag, and is read as readable rather
                // than as a dead end nobody asserted.
                readable: true,
            };
            for (var j = 0; j < values.length; j++) {
                var property = String(values[j].getAttribute("Property") || "").toLowerCase();
                if (property === "dataset") {
                    entry.dataset = values[j].getAttribute("String") || null;
                } else if (property === "snapshotid") {
                    // Sent as a String (interface.py says why: a snapshot id
                    // is a millisecond timestamp and this document is read by
                    // browsers); the Int is accepted for a service that sends
                    // one, and either way it is kept as text — an identifier
                    // to show and compare, never arithmetic.
                    var id =
                        values[j].getAttribute("String") ||
                        values[j].getAttribute("Int") ||
                        null;
                    entry.snapshotId = id == null ? null : String(id);
                } else if (property === "resolvedby") {
                    entry.resolvedBy = values[j].getAttribute("String") || null;
                } else if (property === "visible") {
                    entry.readable =
                        String(values[j].getAttribute("Bool") || "").toLowerCase() === "true";
                }
            }
            if (entry.dataset) entries.push(entry);
        }
        return { reported: true, truncated: truncated, entries: entries };
    }

    /* WHO READ the version this document describes — `Custom.Consumers`, the
       one record here that does not look upwards. The other two answer "what
       fed this"; this answers "what fed OFF this", which is the question
       asked before a schema change, a backfill or a delete.

       Two answers kept apart by the Truncated flag's PRESENCE, the same
       device Custom.Sources.Complete uses:

         no flag        the service could not look, or the kind cannot have
                        consumers — null, and the caller says nothing;
         flag, no list  nothing read this version. A real answer.

       Named in full whatever the caller's grants, `visible` marking the ones
       they cannot open — and named ACROSS workspaces, deliberately: an impact
       answer that will not say who is affected does not answer the question.

       @returns {{truncated: boolean, entries: Array}|null} */
    function readODataConsumerRecords(xmlDoc) {
        var EDM = "http://docs.oasis-open.org/odata/ns/edm";
        if (!xmlDoc) return null;
        var annotations = xmlDoc.getElementsByTagNameNS(EDM, "Annotation");
        var listAnnotation = null;
        var truncated = null;
        for (var a = 0; a < annotations.length; a++) {
            var term = annotations[a].getAttribute("Term");
            if (term === CONSUMERS_TERM) {
                listAnnotation = annotations[a];
            } else if (term === CONSUMERS_TRUNCATED_TERM) {
                truncated =
                    String(annotations[a].getAttribute("Bool") || "").toLowerCase() === "true";
            }
        }
        if (truncated === null) return null;
        var entries = [];
        var records = listAnnotation
            ? listAnnotation.getElementsByTagNameNS(EDM, "Record")
            : [];
        for (var i = 0; i < records.length; i++) {
            var values = records[i].getElementsByTagNameNS(EDM, "PropertyValue");
            var entry = {
                dataset: null,
                snapshotId: null,
                commits: null,
                producedBy: null,
                readable: true,
            };
            for (var j = 0; j < values.length; j++) {
                var property = String(values[j].getAttribute("Property") || "").toLowerCase();
                if (property === "dataset") {
                    entry.dataset = values[j].getAttribute("String") || null;
                } else if (property === "snapshotid") {
                    // Text, like every other snapshot id here: an identifier
                    // to show and compare, never arithmetic.
                    var id =
                        values[j].getAttribute("String") ||
                        values[j].getAttribute("Int") ||
                        null;
                    entry.snapshotId = id == null ? null : String(id);
                } else if (property === "commits") {
                    var n = parseInt(values[j].getAttribute("Int"), 10);
                    entry.commits = isNaN(n) ? null : n;
                } else if (property === "producedby") {
                    entry.producedBy = values[j].getAttribute("String") || null;
                } else if (property === "visible") {
                    entry.readable =
                        String(values[j].getAttribute("Bool") || "").toLowerCase() === "true";
                }
            }
            if (entry.dataset) entries.push(entry);
        }
        return { truncated: !!truncated, entries: entries };
    }

    /**
     * WHAT MADE the snapshot this document describes — `produced-by`
     * (PROVENANCE_DESIGN.md §2.5), published as `Custom.Snapshot.ProducedBy`
     * beside the other Custom.Snapshot.* terms and carrying `kind:name`
     * verbatim: `task:<workspace.collection.name>`, `view:…`, or
     * `upload:<channel>`.
     *
     * ONE term, and no companion flag — unlike the standing list above, whose
     * Complete flag is what separates "an empty record" from "an older
     * service". That changes what a null out of here may be claimed to mean.
     * The service OMITS the annotation when there is no producer, so an
     * absent term is TWO states at once:
     *
     *   a hand-run commit  nothing registered made it, which is the one place
     *                      in this design where absent is an answer;
     *   an older service   the field is simply not published yet.
     *
     * Nothing else on the document separates them — the other
     * Custom.Snapshot.* terms predate this one, so their presence proves
     * nothing about it — so this reports the absence and stops there rather
     * than inventing a distinction it cannot support. provenance.js's
     * describeProducer turns that into words, and it says both readings
     * instead of picking one.
     *
     * Returned unparsed, deliberately: the kind decides what the name means —
     * a catalog object for task and view, a delivery channel for upload — and
     * one module should own that branch (provenance.js), not two.
     *
     * @param {Document} xmlDoc  The parsed EDMX document for ONE dataset.
     * @returns {string|null}  The raw `kind:name`, or null when the document
     *                          carries no such term.
     */
    function readODataProducedBy(xmlDoc) {
        var EDM = "http://docs.oasis-open.org/odata/ns/edm";
        if (!xmlDoc) return null;
        var annotations = xmlDoc.getElementsByTagNameNS(EDM, "Annotation");
        for (var a = 0; a < annotations.length; a++) {
            if (annotations[a].getAttribute("Term") !== PRODUCED_BY_TERM) continue;
            // An empty String attribute is a term with nothing in it, which
            // is not a producer. Read as the absent term, so there is one
            // branch downstream rather than two that have to agree.
            var value = annotations[a].getAttribute("String");
            return value ? value : null;
        }
        return null;
    }

    /**
     * What this dataset was FORKED from, or null if it was not.
     *
     * `Custom.Fork` is a single Record, and the service OMITS it entirely for a
     * dataset nobody cloned — which is nearly all of them. So an absent term
     * means "not a fork", not "older service": there is no companion flag here
     * because there is nothing to separate. A dataset either records an
     * upstream or it does not.
     *
     * BOTH REVISION FIGURES ARE UPPER BOUNDS. A sequence number advances on
     * every commit, maintenance included, so a difference of 3 may be three
     * inserts or two compactions and a statistics refresh. Anything rendering
     * them must say "at most N"; zero is exact, and is the answer that
     * matters — it means nothing whatsoever has happened on that side.
     *
     * @returns {{upstream: string, revisionsBehind: number, revisionsAhead: number,
     *            baseSnapshot: string|null, lastSyncMs: number|null,
     *            forkedBy: string|null}|null}
     */
    function readODataFork(xmlDoc) {
        var EDM = "http://docs.oasis-open.org/odata/ns/edm";
        if (!xmlDoc) return null;
        var annotations = xmlDoc.getElementsByTagNameNS(EDM, "Annotation");
        var record = null;
        for (var a = 0; a < annotations.length; a++) {
            if (annotations[a].getAttribute("Term") !== FORK_TERM) continue;
            var records = annotations[a].getElementsByTagNameNS(EDM, "Record");
            if (records.length) record = records[0];
            break;
        }
        if (!record) return null;

        var fork = {
            upstream: null,
            revisionsBehind: 0,
            revisionsAhead: 0,
            baseSnapshot: null,
            lastSyncMs: null,
            forkedBy: null,
        };
        var values = record.getElementsByTagNameNS(EDM, "PropertyValue");
        for (var i = 0; i < values.length; i++) {
            var property = String(values[i].getAttribute("Property") || "").toLowerCase();
            if (property === "upstream") {
                fork.upstream = values[i].getAttribute("String") || null;
            } else if (property === "revisionsbehind") {
                fork.revisionsBehind = parseInt(values[i].getAttribute("Int"), 10) || 0;
            } else if (property === "revisionsahead") {
                fork.revisionsAhead = parseInt(values[i].getAttribute("Int"), 10) || 0;
            } else if (property === "basesnapshot") {
                fork.baseSnapshot = values[i].getAttribute("String") || null;
            } else if (property === "lastsyncms") {
                fork.lastSyncMs = parseInt(values[i].getAttribute("String"), 10) || null;
            } else if (property === "forkedby") {
                fork.forkedBy = values[i].getAttribute("String") || null;
            }
        }
        // The upstream's NAME is the whole point of the record: without it
        // there is nothing to say, and a chip reading "forked from nothing"
        // is worse than no chip.
        return fork.upstream ? fork : null;
    }

    /**
     * A snapshot's commit message, ready to show as its description.
     *
     * Index builds committed before opteryx-catalog named the index wrote
     * `vector index <32-hex id>: N file(s) indexed`. The id means nothing to a
     * reader and, unbreakable, wraps the message into fragments in a narrow
     * panel. Those are rewritten to the current wording, without the name the
     * old message never carried. Anything else passes through.
     */
    function tidyODataCommitMessage(message) {
        if (!message) return message;
        var legacy = /^vector index [0-9a-f]{32}: (\d+) file\(s\) indexed$/.exec(message);
        if (!legacy) return message;
        var count = parseInt(legacy[1], 10);
        return "Indexed " + count + " file" + (count === 1 ? "" : "s") + " for a vector index";
    }

    global.tidyODataCommitMessage = tidyODataCommitMessage;
    global.odataRelationIcon = odataRelationIcon;
    global.readODataFork = readODataFork;
    global.readODataTagRecords = readODataTagRecords;
    global.readODataSourceRecords = readODataSourceRecords;
    global.readODataReadSourceRecords = readODataReadSourceRecords;
    global.readODataConsumerRecords = readODataConsumerRecords;
    global.readODataProducedBy = readODataProducedBy;
    global.readODataForeignKeyColumns = readODataForeignKeyColumns;
    global.readODataReferencedByColumns = readODataReferencedByColumns;
    global.fetchODataMetadata = fetchODataMetadata;
    global.describeODataMetadataError = describeODataMetadataError;
})(window);
