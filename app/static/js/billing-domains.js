/* ============================================================================
   billing-domains.js — verified email domains, on billing.html
   ----------------------------------------------------------------------------
   Corporate enablement (control.opteryx docs/design/domain-locking.md): a
   billing account proves it owns `acme.com` with a DNS TXT record, and from
   then on people with @acme.com addresses can only be added to that account.
   With auto-join on, they also land in it when they sign up.

   What a billing admin does here, in the order they meet it:
     1. claim a domain, and see the TXT record to publish;
     2. check DNS, which verifies the claim;
     3. decide whether new sign-ups join automatically (asked on the spot,
        because verifying alone never adds anyone: auto-join defaults off);
     4. review the people with addresses in the domain who are already in
        OTHER billing accounts, and leave each where they are or move them;
     5. keep the record published - a claim whose record disappears goes
        "at risk", keeps its lock, pauses auto-join, and lapses when the grace
        period runs out. The banner says so and the same Check DNS recovers it;
     6. release it, which lifts the lock at once.

   Admins only: every route behind this is billing_admin, so the section lives
   inside #billing-admin and is never drawn for a member.

   Plain script, one global (OpteryxDomains), loaded after billing-client.js.
   The pure helpers are exported so tests/billing-domains.test.mjs can pin
   them without a DOM.
   ============================================================================ */
(function (global) {
  "use strict";

  /* -- pure helpers --------------------------------------------------------- */

  // Badge text and the billing.html pill tone for each claim status. "Lapsed"
  // rather than "Revoked" for the user: the common way there is a record that
  // went missing, not an act of revocation, and the word should not suggest
  // someone took the domain away.
  var STATUS = {
    pending: { label: "Not verified", tone: "" },
    verified: { label: "Verified", tone: "is-paid" },
    at_risk: { label: "At risk", tone: "is-due" },
    revoked: { label: "Lapsed", tone: "is-failed" },
  };

  function statusInfo(claim) {
    var s = (claim && claim.status) || "pending";
    return STATUS[s] || STATUS.pending;
  }

  // `revoked_by` on a claim the scheduled re-check revoked (control.opteryx
  // domain_reverification.ACTOR). Anything else there is the admin who
  // released it.
  var REVERIFY_ACTOR = "system:domain-reverification";

  /** Why a revoked claim stopped locking, in a sentence. */
  function revokedText(claim) {
    var c = claim || {};
    var when = formatDate(c.revoked_at);
    var on = when ? " on " + when : "";
    if (!c.revoked_by || c.revoked_by === REVERIFY_ACTOR) {
      return (
        "This domain's verification lapsed" + on +
        " when its record stayed missing, so it no longer locks anyone. Publish the record again and check to restore it."
      );
    }
    return (
      "Released" + on + " by " + c.revoked_by +
      ", so it no longer locks anyone. Check again to restore it, once the record is published."
    );
  }

  /** The record name without the domain - "opteryx-domain-verification" -
   *  which is what most DNS providers want typed, since they append the
   *  domain themselves. "" if the name doesn't end in the domain. */
  function recordHost(claim) {
    var c = claim || {};
    var name = String(c.record_name || "");
    var suffix = "." + (c.domain || "");
    return c.domain && name.length > suffix.length && name.slice(-suffix.length) === suffix
      ? name.slice(0, -suffix.length)
      : "";
  }

  /** A claim that locks the domain: verified, or at risk (which keeps it). */
  function enforces(claim) {
    var s = claim && claim.status;
    return s === "verified" || s === "at_risk";
  }

  // Why a person cannot be moved, in words an admin can act on. Codes are
  // control.opteryx's domain_affected.BLOCKER_*.
  var BLOCKERS = {
    email_not_confirmed:
      "hasn't confirmed this email address yet, so it isn't proven theirs",
    sole_billing_admin:
      "is the only billing admin of their account; it would be left with nobody to manage or pay it",
    service_account_contact:
      "is the contact for a service account in their account",
  };

  function blockerText(code) {
    return BLOCKERS[code] || String(code || "").replace(/_/g, " ");
  }

  /** "a@x.com, b@x.com\nc@x.com" → ["a@x.com", "b@x.com", "c@x.com"].
   *  Commas, whitespace and newlines all separate; blanks and repeats drop.
   *  Not lowercased or otherwise normalised: the server does that with the
   *  same normaliser the lock compares with, and reports any it refuses. */
  function parseList(text) {
    var seen = {};
    var out = [];
    String(text || "")
      .split(/[\s,;]+/)
      .forEach(function (part) {
        var v = part.trim();
        if (v && !seen[v]) {
          seen[v] = true;
          out.push(v);
        }
      });
    return out;
  }

  function sameList(a, b) {
    var x = (a || []).slice().sort();
    var y = (b || []).slice().sort();
    if (x.length !== y.length) return false;
    for (var i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  }

  /**
   * The PATCH body: only the fields the form changed. Sending the whole form
   * would audit a "change" to every field on every save, and would put back a
   * value someone else changed while this form was open.
   */
  function policyChanges(claim, form) {
    var c = claim || {};
    var out = {};
    if (!!form.auto_join !== !!c.auto_join) out.auto_join = !!form.auto_join;
    if (!!form.allow_subdomains !== !!c.allow_subdomains) {
      out.allow_subdomains = !!form.allow_subdomains;
    }
    if (!sameList(form.default_workspaces, c.default_workspaces)) {
      out.default_workspaces = form.default_workspaces.slice();
    }
    if (!sameList(form.guest_allowlist, c.guest_allowlist)) {
      out.guest_allowlist = form.guest_allowlist.slice();
    }
    var hint = String(form.contact_hint || "").trim();
    if (hint !== String(c.contact_hint || "")) out.contact_hint = hint || null;
    return out;
  }

  /** Epoch seconds → "12 Dec 2026". "" for anything that isn't a time. */
  function formatDate(seconds) {
    if (typeof seconds !== "number" || !isFinite(seconds)) return "";
    return new Date(seconds * 1000).toLocaleDateString(undefined, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  }

  /** What a failed Check DNS means, as the next thing to do. */
  function verifyFailureText(code, claim) {
    var name = (claim && claim.record_name) || "the record name";
    if (code === "record_not_found") {
      return (
        "No record found at " +
        name +
        " yet. Check the value matches exactly; " +
        "new records can take a few minutes to appear, sometimes longer."
      );
    }
    if (code === "dns_lookup_failed") {
      return (
        "Couldn't look up " +
        name +
        ". If you've just published it, DNS may not have caught up yet — " +
        "try again in a few minutes."
      );
    }
    if (code === "domain_held_by_another_account") {
      return "Another billing account has already verified this domain.";
    }
    return "";
  }

  /** The one-line policy summary a verified claim shows when closed. */
  function policySummary(claim) {
    var c = claim || {};
    var domain = c.domain || "this domain";
    var lines = [];
    if (c.status === "at_risk" && c.auto_join) {
      lines.push("Auto-join is paused until the record is back.");
    } else if (c.auto_join) {
      lines.push(
        "New sign-ups with an @" + domain + " address join this account as a member.",
      );
    } else {
      lines.push(
        "People with an @" + domain + " address can only join by your invite.",
      );
    }
    if (c.allow_subdomains) lines.push("Includes subdomains.");
    var ws = c.default_workspaces || [];
    if (c.auto_join && ws.length) {
      lines.push("They get read access to " + ws.join(", ") + ".");
    }
    var guests = (c.guest_allowlist || []).length;
    if (guests) {
      lines.push(
        guests + (guests === 1 ? " address is" : " addresses are") +
          " exempt and free to join other accounts.",
      );
    }
    return lines;
  }

  /* -- the account-less person's side ---------------------------------------- */

  /**
   * What the no-account screen says about the caller's email domain, from
   * `GET /v1/domains/me`. `{show, hideCreate, title, text, action}`:
   * `action` is "join", "confirm" or null. `hideCreate` because creating an
   * account of your own is refused for every managed state - offering it
   * would be a button that only ever fails.
   */
  function joinView(me) {
    var m = me || {};
    var d = m.domain || "your email domain";
    var contact = m.contact ? " You can reach them at " + m.contact + "." : "";
    switch (m.state) {
      case "joinable":
        return {
          show: true,
          hideCreate: true,
          title: "Your organisation uses Opteryx",
          text:
            "Your organisation manages " + d + " on Opteryx. Join its billing account " +
            "as a member — you won't need one of your own.",
          action: "join",
        };
      case "confirm_email":
        return {
          show: true,
          hideCreate: true,
          title: "Your organisation uses Opteryx",
          text:
            "Your organisation manages " + d + " on Opteryx, and people with an @" + d +
            " address join its billing account. Confirm " +
            (m.email || "your @" + d + " address") +
            " first, to prove it's yours.",
          action: "confirm",
        };
      case "invite_only":
        return {
          show: true,
          hideCreate: true,
          title: "Your organisation manages " + d,
          text:
            "Accounts for " + d + " are managed by your organisation, so you can't " +
            "create one of your own. Ask its administrators to invite you." + contact,
          action: null,
        };
      case "conflicting_claims":
        return {
          show: true,
          hideCreate: true,
          title: "More than one organisation",
          text:
            "Your email addresses belong to more than one organisation's managed " +
            "domains, so the account you belong to can't be determined. Contact support " +
            "to sort it out.",
          action: null,
        };
      default:
        // unmanaged, email_unusable, or no answer: the screen as it was.
        return { show: false, hideCreate: false, title: "", text: "", action: null };
    }
  }

  /**
   * What the no-account screen says about a pending invite, from
   * `GET /v1/invitations/me`, or null when there is none. Takes precedence
   * over the join view: while an invite is pending, joining your
   * organisation and creating an account are both refused because of it.
   * `actions` are "accept" and/or "decline".
   */
  function inviteView(invitation, me) {
    var inv = invitation;
    if (!inv) return null;
    var name = inv.account_name || "a billing account";
    var as = inv.role === "billing_admin" ? "an administrator" : "a member";
    var by = inv.invited_by ? inv.invited_by + " invited you" : "You've been invited";
    var canJoin = me && (me.state === "joinable" || me.state === "confirm_email");
    if (inv.expired) {
      return {
        title: "Your invite to " + name + " has expired",
        text:
          "An expired invite still counts as your billing account until you clear it. " +
          "Clear it, then ask them to invite you again" +
          (canJoin ? ", or join your organisation." : "."),
        actions: ["decline"],
        declineLabel: "Clear invite",
      };
    }
    if (inv.blocked) {
      // The lock's own message ends "ask an administrator to invite you",
      // which is wrong advice when auto-join is on - so say it from /me.
      var why =
        me && me.domain
          ? "your organisation manages " + me.domain + ", so you can't accept it."
          : "you can't accept it. " + (inv.blocked.message || "");
      var next = canJoin
        ? ", then join your organisation."
        : me && me.state === "invite_only"
          ? ", then ask your organisation's administrators to invite you."
          : ".";
      return {
        title: "Invite to " + name,
        text: by + " to join " + name + ", but " + why + " Decline it" + next,
        actions: ["decline"],
        declineLabel: "Decline invite",
      };
    }
    return {
      title: "You've been invited to " + name,
      text:
        by + " to join " + name + " as " + as + ". Accept it and your Opteryx " +
        "usage is billed there.",
      actions: ["accept", "decline"],
      declineLabel: "Decline",
    };
  }

  function renderJoin(opts) {
    var B = global.OpteryxBilling;
    var doc = global.document;
    var panel = doc.getElementById("domain-join");
    var createParts = ["create-account-desc", "create-account-row"].map(function (id) {
      return doc.getElementById(id);
    });
    if (!panel) return Promise.resolve();
    var me = null;
    var invitation = null;
    var note = ""; // a line under the text: sent, or an error

    function registerApi() {
      var base =
        (global.OPTERYX_CONFIG && global.OPTERYX_CONFIG.REGISTER_BASE_URL) ||
        "https://register.opteryx.app";
      // A bare global, as billing-client.js uses it: api_adapter.js declares
      // a top-level class, which is not a property of window.
      if (typeof APIAdapter === "undefined") throw new Error("APIAdapter not available");
      return new APIAdapter("register", { baseURL: base, debug: false });
    }

    function paint() {
      var esc = B.escapeText;
      var iv = inviteView(invitation, me);
      if (iv) {
        panel.classList.remove("hidden");
        createParts.forEach(function (el) {
          if (el) el.classList.add("hidden");
        });
        var h =
          '<div class="notice domain-join"><p><strong>' + esc(iv.title) + "</strong></p>" +
          "<p>" + esc(iv.text) + '</p><div class="action-row">';
        if (iv.actions.indexOf("accept") >= 0) {
          h += '<button class="btn btn-primary" data-join="accept">Accept invite</button>';
        }
        h +=
          '<button class="btn ' +
          (iv.actions.length === 1 ? "btn-primary" : "btn-secondary") +
          '" data-join="decline">' + esc(iv.declineLabel) + "</button></div>";
        if (note) h += note;
        panel.innerHTML = h + "</div>";
        return;
      }
      var v = joinView(me);
      panel.classList.toggle("hidden", !v.show);
      createParts.forEach(function (el) {
        if (el) el.classList.toggle("hidden", v.hideCreate);
      });
      if (!v.show) {
        panel.innerHTML = "";
        return;
      }
      var html =
        '<div class="notice domain-join"><p><strong>' + esc(v.title) + "</strong></p>" +
        "<p>" + esc(v.text) + "</p>";
      if (v.action === "join") {
        html +=
          '<div class="action-row"><button class="btn btn-primary" data-join="join">' +
          "Join your organisation</button></div>";
      } else if (v.action === "confirm") {
        html +=
          '<div class="action-row"><button class="btn btn-primary" data-join="confirm">' +
          "Send confirmation email</button>" +
          '<button class="btn btn-secondary" data-join="recheck">I\'ve confirmed it</button></div>';
      }
      if (note) html += note;
      panel.innerHTML = html + "</div>";
    }

    async function refresh() {
      // Neither answer depends on the other; each failing alone falls back
      // to the screen as it was - the service still decides.
      var got = await Promise.allSettled([
        opts.client.myDomain(),
        opts.client.myInvitation ? opts.client.myInvitation() : Promise.resolve(null),
      ]);
      me = got[0].status === "fulfilled" ? got[0].value : null;
      invitation =
        got[1].status === "fulfilled" && got[1].value ? got[1].value.invitation || null : null;
      paint();
    }

    panel.onclick = async function (ev) {
      var btn = ev.target.closest("[data-join]");
      if (!btn || btn.disabled) return;
      ev.preventDefault();
      btn.disabled = true;
      var esc = B.escapeText;
      var act = btn.dataset.join;
      if (act === "accept" || act === "decline") {
        var inv = invitation;
        try {
          if (act === "accept") {
            await opts.client.acceptInvite(inv.account_id, inv.identity);
            note = "";
            if (opts.onJoined) await opts.onJoined();
            return;
          }
          await opts.client.declineInvite(inv.account_id, inv.identity);
          note = "";
        } catch (err) {
          note =
            '<p class="error-bar">' +
            esc(
              B.errorMessage(
                err,
                act === "accept" ? "Couldn't accept the invite." : "Couldn't decline the invite.",
              ),
            ) +
            "</p>";
        }
        await refresh();
        return;
      }
      if (act === "join") {
        try {
          await opts.client.selfJoin();
          note = "";
          if (opts.onJoined) await opts.onJoined();
          return;
        } catch (err) {
          note = '<p class="error-bar">' + esc(B.errorMessage(err, "Couldn't join just now.")) + "</p>";
          await refresh();
        }
      } else if (act === "confirm") {
        try {
          var out = await registerApi().post(
            "/v1/confirm-email/me",
            me && me.email ? { email: me.email } : {},
          );
          note =
            out && out.already_confirmed
              ? ""
              : '<p class="success-bar">Sent' +
                (me && me.email ? " to " + esc(me.email) : "") +
                ". Open the link in it, then come back and choose “I've confirmed it”.</p>";
          if (out && out.already_confirmed) {
            await refresh();
            return;
          }
        } catch (err) {
          note = '<p class="error-bar">' + esc(B.errorMessage(err, "Couldn't send the email.")) + "</p>";
        }
        paint();
      } else if (act === "recheck") {
        note = "";
        await refresh();
        if (joinView(me).action === "confirm") {
          note =
            '<p class="error-bar">Not confirmed yet. Open the link in the email sent to you; it can take a minute to arrive.</p>';
          paint();
        }
      }
    };

    return refresh();
  }

  /* -- rendering ------------------------------------------------------------ */

  var COPY_ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7m0 2.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667z" /><path d="M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1" /></svg>';

  function mount(opts) {
    var B = global.OpteryxBilling;
    var esc = B.escapeText;
    var client = opts.client;
    var accountId = opts.accountId;
    var accountName = opts.accountName || "this billing account";
    var openConfirm = opts.openConfirm;
    var doc = global.document;
    var $ = function (id) {
      return doc.getElementById(id);
    };

    var listEl = $("domains-list");
    var claims = [];
    var workspaces = null; // this account's workspace names, loaded on demand
    // Per-domain UI state that survives a re-render: which panel is open, the
    // last Check DNS answer, and the just-verified prompt.
    var ui = {};

    function uiFor(domain) {
      if (!ui[domain]) ui[domain] = {};
      return ui[domain];
    }

    async function load() {
      try {
        claims = await client.listDomains(accountId);
      } catch (err) {
        listEl.innerHTML =
          '<p class="error-bar">' +
          esc(B.errorMessage(err, "Couldn't load this account's domains.")) +
          "</p>";
        return;
      }
      render();
    }

    function replace(claim) {
      var found = false;
      claims = claims.map(function (c) {
        if (c.domain === claim.domain) {
          found = true;
          return Object.assign({}, c, claim);
        }
        return c;
      });
      if (!found) claims.push(claim);
    }

    function render() {
      if (!claims.length) {
        listEl.innerHTML =
          '<p class="text-sm loading-text">No domains yet. Add one to start.</p>';
        return;
      }
      var sorted = claims.slice().sort(function (a, b) {
        return a.domain.localeCompare(b.domain);
      });
      listEl.innerHTML = sorted.map(renderClaim).join("");
    }

    function recordBox(c) {
      return (
        '<div class="domain-record">' +
        '<div class="domain-record-row"><span class="domain-record-label">Type</span><code>TXT</code></div>' +
        '<div class="domain-record-row"><span class="domain-record-label">Name</span><code>' +
        esc(c.record_name) +
        '</code><button class="domain-copy" data-copy="' +
        esc(c.record_name) +
        '" title="Copy the record name" aria-label="Copy the record name">' +
        COPY_ICON +
        "</button></div>" +
        '<div class="domain-record-row"><span class="domain-record-label">Value</span><code>' +
        esc(c.record_value) +
        '</code><button class="domain-copy" data-copy="' +
        esc(c.record_value) +
        '" title="Copy the record value" aria-label="Copy the record value">' +
        COPY_ICON +
        "</button></div>" +
        hostHint(c) +
        "</div>"
      );
    }

    // The most likely way a first check fails: a provider that appends the
    // domain, given the full name, publishes name.domain.domain.
    function hostHint(c) {
      var host = recordHost(c);
      if (!host) return "";
      return (
        '<p class="field-hint domain-record-hint">Most DNS providers add the domain for you: in their Name or Host field, enter just <code>' +
        esc(host) +
        "</code>. Some (Google Cloud DNS, Route 53) want the full name above.</p>"
      );
    }

    function checkResult(state) {
      if (!state.checkError) return "";
      return '<p class="error-bar">' + esc(state.checkError) + "</p>";
    }

    function renderClaim(c) {
      var info = statusInfo(c);
      var state = uiFor(c.domain);
      var d = esc(c.domain);
      var html =
        '<div class="domain-card" data-domain="' +
        d +
        '"><div class="domain-head"><span class="domain-name">' +
        d +
        '</span><span class="plan-badge ' +
        info.tone +
        '">' +
        esc(info.label) +
        '</span><span class="member-row-spacer"></span><span class="domain-actions">';

      if (enforces(c)) {
        html +=
          '<button class="btn btn-secondary btn-sm" data-act="policy" data-domain="' +
          d +
          '">' +
          (state.open === "policy" ? "Collapse" : "Edit policy") +
          "</button>" +
          '<button class="btn btn-secondary btn-sm" data-act="affected" data-domain="' +
          d +
          '">' +
          (state.open === "affected" ? "Collapse" : "People elsewhere") +
          "</button>";
      }
      html +=
        '<button class="btn btn-danger-outline btn-sm" data-act="release" data-domain="' +
        d +
        '">' +
        "Remove domain" +
        "</button></span></div>";

      if (c.status === "pending" || c.status === "revoked") {
        html +=
          '<p class="section-desc domain-lead">' +
          (c.status === "revoked"
            ? esc(revokedText(c))
            : "Add this record at your DNS provider, then check. Nothing changes for anyone until it verifies.") +
          "</p>" +
          recordBox(c) +
          '<div class="action-row"><button class="btn btn-primary btn-sm" data-act="check" data-domain="' +
          d +
          '">Check DNS</button></div>' +
          checkResult(state);
      } else if (c.status === "at_risk") {
        var since = formatDate(c.at_risk_since);
        var ends = formatDate(c.grace_ends_at);
        html +=
          '<div class="billing-status is-warning domain-banner"><div>' +
          "<strong>Verification record not found for " +
          d +
          "</strong>" +
          (since ? " (missing since " + esc(since) + ")" : "") +
          ". The domain stays locked to this account, but auto-join is paused. " +
          (ends
            ? "If the record is still missing after " +
              esc(ends) +
              ", the claim lapses and the lock lifts."
            : "If it stays missing, the claim lapses and the lock lifts.") +
          "</div></div>" +
          recordBox(c) +
          '<div class="action-row"><button class="btn btn-primary btn-sm" data-act="check" data-domain="' +
          d +
          '">Check DNS</button></div>' +
          checkResult(state);
      }

      if (enforces(c)) {
        if (state.justVerified) html += renderJustVerified(c, state);
        // The prompt above says what the summary would, at that moment.
        if (state.open !== "policy" && !state.justVerified) {
          html +=
            '<ul class="domain-summary">' +
            policySummary(c)
              .map(function (line) {
                return "<li>" + esc(line) + "</li>";
              })
              .join("") +
            "</ul>";
        }
        if (state.open === "policy") html += renderPolicyForm(c, state);
        if (state.open === "affected") html += renderAffected(c, state);
      }
      return html + "</div>";
    }

    // §3 decision 3: auto-join defaults off, and the answer to "a safe
    // default means nobody turns it on" is to ask here, at the moment the
    // admin has just proven the domain.
    function renderJustVerified(c, state) {
      var d = esc(c.domain);
      var affected = state.justVerified.affected;
      var html = '<div class="notice domain-verified-prompt">';
      html +=
        "<p><strong>" +
        d +
        " is verified.</strong> From now on, people with an @" +
        d +
        " address can only be added to " +
        esc(accountName) +
        ".</p>";
      if (!c.auto_join) {
        html +=
          "<p>Should new sign-ups with an @" +
          d +
          " address join this account automatically, as members? Only people who have confirmed their email address are joined.</p>" +
          '<div class="action-row"><button class="btn btn-primary btn-sm" data-act="enable-auto-join" data-domain="' +
          d +
          '">Turn on auto-join</button><button class="btn btn-secondary btn-sm" data-act="dismiss-verified" data-domain="' +
          d +
          '">Not now</button></div>';
      }
      if (affected && affected.count) {
        html +=
          "<p>" +
          affected.count +
          (affected.count === 1 ? " person" : " people") +
          " with an @" +
          d +
          (affected.count === 1 ? " address already belongs" : " address already belong") +
          " to other billing accounts. Nobody has been moved. " +
          '<a href="#" data-act="affected" data-domain="' +
          d +
          '">Review them</a>.</p>';
      }
      if (c.auto_join && !(affected && affected.count)) {
        html +=
          '<div class="action-row"><button class="btn btn-secondary btn-sm" data-act="dismiss-verified" data-domain="' +
          d +
          '">Done</button></div>';
      }
      return html + "</div>";
    }

    function renderPolicyForm(c, state) {
      var d = esc(c.domain);
      var chosen = c.default_workspaces || [];
      var names = (workspaces || []).slice();
      // A name the claim lists but the account no longer has stays visible
      // (and ticked), so saving the form is never a silent removal.
      chosen.forEach(function (n) {
        if (names.indexOf(n) === -1) names.push(n);
      });
      var wsHtml;
      if (workspaces === null) {
        wsHtml = '<p class="field-hint">Loading workspaces…</p>';
      } else if (!names.length) {
        wsHtml =
          '<p class="field-hint">This account has no workspaces yet.</p>';
      } else {
        wsHtml = names
          .map(function (n) {
            var missing = (workspaces || []).indexOf(n) === -1;
            return (
              '<label class="domain-check"><input type="checkbox" name="default_workspaces" value="' +
              esc(n) +
              '"' +
              (chosen.indexOf(n) !== -1 ? " checked" : "") +
              " /> <code>" +
              esc(n) +
              "</code>" +
              (missing
                ? ' <span class="field-hint">not found on this account; nobody will be granted it</span>'
                : "") +
              "</label>"
            );
          })
          .join("");
      }
      return (
        '<form class="token-form-box domain-policy" data-domain="' +
        d +
        '">' +
        '<div class="form-stack">' +
        '<label class="domain-check"><input type="checkbox" name="auto_join"' +
        (c.auto_join ? " checked" : "") +
        " /> <span><strong>Auto-join</strong> — people who sign up with a confirmed @" +
        d +
        " address join this account as members. Off, they can only join by your invite.</span></label>" +
        '<label class="domain-check"><input type="checkbox" name="allow_subdomains"' +
        (c.allow_subdomains ? " checked" : "") +
        " /> <span><strong>Include subdomains</strong> — addresses like name@eu." +
        d +
        " count too.</span></label>" +
        '<div class="field"><label>Default workspaces</label>' +
        '<p class="field-hint">Granted read access when someone auto-joins. Only this account\'s own workspaces can be granted.</p>' +
        wsHtml +
        "</div>" +
        '<div class="field"><label for="guests-' +
        d +
        '">Exempt addresses</label>' +
        '<textarea id="guests-' +
        d +
        '" name="guest_allowlist" rows="3" spellcheck="false" placeholder="e.g. contractor@' +
        d +
        '">' +
        esc((c.guest_allowlist || []).join("\n")) +
        "</textarea>" +
        '<p class="field-hint">One per line. These addresses are not locked to this account and are never auto-joined — for contractors, say, who work for other organisations.</p></div>' +
        '<div class="field"><label for="contact-' +
        d +
        '">Contact for people who are refused</label>' +
        '<input id="contact-' +
        d +
        '" name="contact_hint" type="email" placeholder="e.g. it-help@' +
        d +
        '" value="' +
        esc(c.contact_hint || "") +
        '" />' +
        '<p class="field-hint">Shown to someone told they need an invite. Leave empty to show none.</p></div>' +
        '<p class="field-hint">Everyone joins as a <strong>member</strong>; promote people individually once they have joined.</p>' +
        '<div class="action-row"><button type="submit" class="btn btn-primary btn-sm">Save policy</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-act="policy" data-domain="' +
        d +
        '">Cancel</button></div>' +
        (state.policyError
          ? '<p class="error-bar">' + esc(state.policyError) + "</p>"
          : "") +
        "</div></form>"
      );
    }

    function renderAffected(c, state) {
      var d = esc(c.domain);
      if (state.affectedError) {
        return '<p class="error-bar">' + esc(state.affectedError) + "</p>";
      }
      if (!state.affected) {
        return '<p class="text-sm loading-text">Loading…</p>';
      }
      var users = state.affected.users || [];
      var html =
        '<div class="domain-affected"><p class="section-desc">People with an @' +
        d +
        " address who belong to other billing accounts. Verifying moved nobody: " +
        "leave each where they are, or move them here. Moving someone takes them out of their current account and adds them here as a member; anything they had access to there is left as it is.</p>";
      if (!users.length) {
        return html + '<p class="text-sm loading-text">Nobody — everyone with this domain is already here.</p></div>';
      }
      html += users
        .map(function (u) {
          var who = esc(u.email || u.identity);
          var line =
            '<div class="member-row domain-person"><span class="domain-person-main"><span class="member-identity">' +
            who +
            "</span>" +
            '<span class="domain-person-line">' +
            (u.email && u.identity !== u.email ? esc(u.identity) + " · " : "") +
            (u.status === "pending" ? "Invited to " : "In ") +
            esc(u.account_name || u.account_id) +
            (u.role ? " as " + esc(B.roleLabel(u.role).toLowerCase()) : "") +
            "</span>";
          if (u.grandfathered) {
            line += '<span class="status-badge">Left where they are</span>';
          }
          if (u.blockers && u.blockers.length) {
            line +=
              '<span class="domain-person-line domain-person-blocked">Can\'t be moved: this person ' +
              esc(u.blockers.map(blockerText).join("; and ")) +
              ".</span>";
          }
          line += '</span><span class="member-row-spacer"></span>';
          if (!u.grandfathered) {
            line +=
              '<button class="btn btn-secondary btn-sm" data-act="grandfather" data-domain="' +
              d +
              '" data-identity="' +
              esc(u.identity) +
              '">Leave there</button>';
          }
          line +=
            '<button class="btn btn-primary btn-sm" data-act="migrate" data-domain="' +
            d +
            '" data-identity="' +
            esc(u.identity) +
            '"' +
            (u.migratable ? "" : ' disabled title="' + esc(u.blockers.map(blockerText).join("; ")) + '"') +
            ">Move here</button></div>";
          return line;
        })
        .join("");
      if (state.actionError) {
        html += '<p class="error-bar">' + esc(state.actionError) + "</p>";
      }
      return html + "</div>";
    }

    /* -- actions ----------------------------------------------------------- */

    function claimOf(domain) {
      return claims.find(function (c) {
        return c.domain === domain;
      });
    }

    async function check(domain, btn) {
      var state = uiFor(domain);
      state.checkError = "";
      btn.disabled = true;
      btn.textContent = "Checking…";
      var wasEnforcing = enforces(claimOf(domain));
      try {
        var out = await client.verifyDomain(accountId, domain);
        replace(out);
        if (!wasEnforcing && enforces(out)) {
          state.justVerified = { affected: out.affected_users || null };
        }
      } catch (err) {
        state.checkError =
          verifyFailureText(B.errorCode(err), claimOf(domain)) ||
          B.errorMessage(err, "Couldn't check DNS.");
      }
      render();
    }

    async function savePolicy(form) {
      var domain = form.dataset.domain;
      var state = uiFor(domain);
      var claim = claimOf(domain);
      var values = {
        auto_join: form.elements.auto_join.checked,
        allow_subdomains: form.elements.allow_subdomains.checked,
        default_workspaces: Array.prototype.filter
          .call(form.querySelectorAll('input[name="default_workspaces"]'), function (i) {
            return i.checked;
          })
          .map(function (i) {
            return i.value;
          }),
        guest_allowlist: parseList(form.elements.guest_allowlist.value),
        contact_hint: form.elements.contact_hint.value,
      };
      var changes = policyChanges(claim, values);
      if (!Object.keys(changes).length) {
        state.open = null;
        state.policyError = "";
        render();
        return;
      }
      var submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      submit.textContent = "Saving…";
      try {
        replace(await client.updateDomainPolicy(accountId, domain, changes));
        state.open = null;
        state.policyError = "";
      } catch (err) {
        state.policyError = B.errorMessage(err, "Couldn't save the policy.");
      }
      render();
    }

    async function enableAutoJoin(domain, btn) {
      var state = uiFor(domain);
      btn.disabled = true;
      try {
        replace(await client.updateDomainPolicy(accountId, domain, { auto_join: true }));
        if (!(state.justVerified.affected && state.justVerified.affected.count)) {
          state.justVerified = null;
        }
      } catch (err) {
        state.checkError = B.errorMessage(err, "Couldn't turn on auto-join.");
      }
      render();
    }

    async function loadWorkspaces() {
      if (workspaces !== null) return;
      try {
        workspaces = (await client.listWorkspaces(accountId)).map(B.workspaceName).filter(Boolean);
      } catch (err) {
        workspaces = [];
      }
      render();
    }

    async function loadAffected(domain) {
      var state = uiFor(domain);
      state.affected = null;
      state.affectedError = "";
      render();
      try {
        state.affected = await client.listAffected(accountId, domain);
      } catch (err) {
        state.affectedError = B.errorMessage(err, "Couldn't load the people affected.");
      }
      render();
    }

    function personOf(domain, identity) {
      var a = uiFor(domain).affected;
      return ((a && a.users) || []).find(function (u) {
        return u.identity === identity;
      });
    }

    async function grandfather(domain, identity, btn) {
      var state = uiFor(domain);
      state.actionError = "";
      btn.disabled = true;
      try {
        await client.actOnAffected(accountId, domain, identity, "grandfather");
        await loadAffected(domain);
      } catch (err) {
        state.actionError = B.errorMessage(err, "Couldn't update that person.");
        render();
      }
    }

    function migrate(domain, identity) {
      var u = personOf(domain, identity) || { identity: identity };
      var from = u.account_name || u.account_id || "their current account";
      var message =
        "Move " +
        (u.email || identity) +
        " from " +
        from +
        " to " +
        accountName +
        "? They leave " +
        from +
        " and join this account as a member. Their access to workspaces in " +
        from +
        " is left as it is; that account's admins manage it.";
      if (u.leaves_account_empty) {
        var ws = u.account_workspaces || [];
        message +=
          " They are the last person in " +
          from +
          (ws.length
            ? ", so its workspaces (" + ws.join(", ") + ") will have nobody to manage them."
            : ", which will be left empty.");
      }
      openConfirm({
        title: "Move to " + accountName,
        message: message,
        confirmLabel: "Move",
        onConfirm: async function () {
          await client.actOnAffected(accountId, domain, identity, "migrate");
          await loadAffected(domain);
          if (opts.onMembersChanged) opts.onMembersChanged();
        },
      });
    }

    function release(domain) {
      var c = claimOf(domain);
      if (c && c.status === "revoked") {
        openConfirm({
          title: "Remove domain",
          message:
            "Remove " +
            domain +
            " from the list? It stopped locking anyone " +
            (formatDate(c.revoked_at) ? "on " + formatDate(c.revoked_at) : "already") +
            ", so nothing changes for anybody. Its policy is removed with it: if you add " +
            domain +
            " again you set it up from scratch, with the same DNS record.",
          confirmLabel: "Remove domain",
          onConfirm: async function () {
            await client.releaseDomain(accountId, domain, true);
            claims = claims.filter(function (x) {
              return x.domain !== domain;
            });
            delete ui[domain];
            render();
          },
        });
        return;
      }
      if (!enforces(c)) {
        openConfirm({
          title: "Remove domain",
          message:
            "Remove " +
            domain +
            " from this account? It isn't locking anyone, so nothing changes for anybody. " +
            "If you add it again later, the DNS record to publish will be the same one.",
          confirmLabel: "Remove domain",
          onConfirm: async function () {
            await client.releaseDomain(accountId, domain);
            claims = claims.filter(function (x) {
              return x.domain !== domain;
            });
            delete ui[domain];
            render();
          },
        });
        return;
      }
      openConfirm({
        title: "Remove domain " + domain,
        message:
          "Removing " +
          domain +
          " lifts the lock. People with an @" +
          domain +
          " address will be free to join other billing accounts again, and auto-join stops. " +
          "Nobody already in " +
          accountName +
          " is removed. To lock the domain again you would have to verify it again.",
        confirmLabel: "Remove domain",
        phrase: domain,
        phraseNoun: "domain",
        onConfirm: async function () {
          await client.releaseDomain(accountId, domain);
          delete ui[domain];
          await load();
        },
      });
    }

    async function copy(btn) {
      try {
        await global.navigator.clipboard.writeText(btn.dataset.copy);
        btn.classList.add("copied");
        btn.title = "Copied";
        global.setTimeout(function () {
          btn.classList.remove("copied");
        }, 1500);
      } catch (e) {
        /* the value is on screen to select by hand */
      }
    }

    listEl.addEventListener("click", function (ev) {
      var copyBtn = ev.target.closest(".domain-copy");
      if (copyBtn) {
        ev.preventDefault();
        copy(copyBtn);
        return;
      }
      var el = ev.target.closest("[data-act]");
      if (!el || el.disabled) return;
      ev.preventDefault();
      var domain = el.dataset.domain;
      var state = uiFor(domain);
      switch (el.dataset.act) {
        case "check":
          check(domain, el);
          break;
        case "policy":
          state.open = state.open === "policy" ? null : "policy";
          state.policyError = "";
          render();
          if (state.open === "policy") loadWorkspaces();
          break;
        case "affected":
          if (state.open === "affected" && el.tagName === "BUTTON") {
            state.open = null;
            render();
          } else {
            // From the just-verified prompt's link, the review answers it.
            if (el.tagName === "A") state.justVerified = null;
            state.open = "affected";
            loadAffected(domain);
          }
          break;
        case "enable-auto-join":
          enableAutoJoin(domain, el);
          break;
        case "dismiss-verified":
          state.justVerified = null;
          render();
          break;
        case "grandfather":
          grandfather(domain, el.dataset.identity, el);
          break;
        case "migrate":
          migrate(domain, el.dataset.identity);
          break;
        case "release":
          release(domain);
          break;
      }
    });
    listEl.addEventListener("submit", function (ev) {
      var form = ev.target.closest("form.domain-policy");
      if (!form) return;
      ev.preventDefault();
      savePolicy(form);
    });

    /* -- add a domain ------------------------------------------------------ */

    var addBtn = $("add-domain-btn");
    var addForm = $("add-domain-form");
    var addInput = $("add-domain-input");
    var addError = $("add-domain-error");

    function showAddForm(open) {
      addForm.classList.toggle("hidden", !open);
      var caret = addBtn.querySelector(".btn-caret");
      if (caret) caret.classList.toggle("open", open);
      addError.classList.add("hidden");
      if (open) {
        addInput.value = "";
        addInput.focus();
      }
    }

    async function submitAdd() {
      var raw = addInput.value.trim();
      if (!raw) return;
      var submit = $("add-domain-submit");
      submit.disabled = true;
      try {
        var claim = await client.claimDomain(accountId, raw);
        replace(claim);
        showAddForm(false);
        render();
      } catch (err) {
        // The service's own words: "not a valid domain name", "a public
        // email provider and cannot be claimed", "already verified by
        // another account" each say what to do next.
        addError.textContent = B.errorMessage(err, "Couldn't add that domain.");
        addError.classList.remove("hidden");
      } finally {
        submit.disabled = false;
      }
    }

    addBtn.addEventListener("click", function (ev) {
      ev.preventDefault();
      showAddForm(addForm.classList.contains("hidden"));
    });
    $("add-domain-cancel").addEventListener("click", function (ev) {
      ev.preventDefault();
      showAddForm(false);
    });
    $("add-domain-submit").addEventListener("click", function (ev) {
      ev.preventDefault();
      submitAdd();
    });
    addInput.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        submitAdd();
      }
    });

    return load();
  }

  global.OpteryxDomains = {
    statusInfo: statusInfo,
    enforces: enforces,
    blockerText: blockerText,
    revokedText: revokedText,
    inviteView: inviteView,
    recordHost: recordHost,
    parseList: parseList,
    policyChanges: policyChanges,
    policySummary: policySummary,
    verifyFailureText: verifyFailureText,
    formatDate: formatDate,
    joinView: joinView,
    renderJoin: renderJoin,
    mount: mount,
  };
})(window);
