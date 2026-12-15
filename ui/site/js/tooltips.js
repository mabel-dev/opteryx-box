/* Styled tooltips, Bootstrap-shaped, no dependency.
 *
 * There is no markup to opt in to: the engine watches for hover/focus on
 * anything carrying a `title`, borrows the attribute (which is what suppresses
 * the browser's own bubble), draws its own, and puts the attribute back on the
 * way out. That is the whole reason it works retroactively — roughly sixty
 * static `title=` attributes plus the three dozen places sql_ide.js assigns
 * `.title` at runtime are all covered without touching a single call site, and
 * anything added later is covered for free.
 *
 * Borrowing rather than reading matters: a `title` left in place would give
 * you both bubbles, the native one arriving a second later, in a different
 * style, in a different position.
 *
 * NOT applied to <td>/<th>. In the results grid `title` isn't a hint, it's the
 * escape hatch for a truncated value (see `td.title = displayVal` in
 * sql_ide.js) — often long, and hovered constantly while reading rows. The
 * native bubble handles that job better than a styled box does, and leaving it
 * alone keeps the grid quiet. `data-tooltip="native"` opts any other element
 * out the same way.
 */
(function () {
    "use strict";

    var SHOW_DELAY = 300; // matches the unhurried feel of the native bubble
    var HIDE_DELAY = 60; // swallows the gap when travelling between buttons
    var OFFSET = 8; // gap between target and bubble, arrow included
    var EDGE = 8; // keep-out margin at the viewport edges

    var tip = null; // the bubble element, created on first use
    var arrow = null;
    var current = null; // element whose title we are currently holding
    var heldTitle = null;
    var showTimer = null;
    var hideTimer = null;
    var observer = null; // watches `current` for a title reassignment
    var seq = 0;

    function build() {
        if (tip) return;
        tip = document.createElement("div");
        tip.className = "tooltip";
        tip.setAttribute("role", "tooltip");
        arrow = document.createElement("div");
        arrow.className = "tooltip__arrow";
        var inner = document.createElement("div");
        inner.className = "tooltip__inner";
        tip.appendChild(arrow);
        tip.appendChild(inner);
        document.body.appendChild(tip);
    }

    function eligible(el) {
        if (!el || el.nodeType !== 1) return null;
        var host = el.closest("[title]");
        if (!host) return null;
        if (!host.getAttribute("title")) return null;
        // See the header note: table cells keep the native bubble.
        if (host.tagName === "TD" || host.tagName === "TH") return null;
        if (host.getAttribute("data-tooltip") === "native") return null;
        return host;
    }

    /* Title reassignment while the bubble is open is a real case, not a
       theoretical one: the execution-plan trace lane rewrites `canvas.title`
       on every mousemove, and the editor's height toggle rewrites its own
       title as it flips. Since we hold the attribute, any such write lands on
       an element with no `title` — so watch for it and fold the new text in
       rather than showing something stale. */
    function watch(el) {
        if (!window.MutationObserver) return;
        observer = new MutationObserver(function () {
            var fresh = el.getAttribute("title");
            if (fresh === null) return;
            el.removeAttribute("title");
            heldTitle = fresh;
            if (!fresh) {
                hide();
                return;
            }
            if (tip && tip.classList.contains("tooltip--shown")) {
                tip.querySelector(".tooltip__inner").textContent = fresh;
                place(el);
            }
        });
        observer.observe(el, { attributes: true, attributeFilter: ["title"] });
    }

    function place(el) {
        var r = el.getBoundingClientRect();
        // Measure unpositioned so the width is the natural one; .tooltip is
        // position:fixed, so these are viewport coordinates throughout.
        tip.style.left = "0px";
        tip.style.top = "0px";
        var w = tip.offsetWidth;
        var h = tip.offsetHeight;

        // Above by default, below when there isn't room — the same flip
        // Bootstrap does, minus the general-purpose placement engine.
        var below = r.top - h - OFFSET < EDGE;
        var top = below ? r.bottom + OFFSET : r.top - h - OFFSET;
        tip.classList.toggle("tooltip--below", below);

        var wantLeft = r.left + r.width / 2 - w / 2;
        var maxLeft = Math.max(EDGE, window.innerWidth - w - EDGE);
        var left = Math.min(Math.max(wantLeft, EDGE), maxLeft);

        tip.style.left = Math.round(left) + "px";
        tip.style.top = Math.round(top) + "px";

        // The arrow tracks the target's centre, so a bubble pushed sideways by
        // the viewport edge still points at the thing it describes. Kept a few
        // px inside the corners, where an arrow reads as a rendering fault.
        var centre = r.left + r.width / 2 - left;
        var limit = 10;
        arrow.style.left =
            Math.round(Math.min(Math.max(centre, limit), Math.max(limit, w - limit))) +
            "px";
    }

    function show(el) {
        var text = el.getAttribute("title");
        if (!text) return;
        build();
        // Borrow the attribute — this is what stops the native bubble.
        heldTitle = text;
        current = el;
        el.removeAttribute("title");
        watch(el);

        tip.querySelector(".tooltip__inner").textContent = text;
        tip.id = tip.id || "tooltip-" + ++seq;
        // The description the stripped `title` would have carried.
        el.setAttribute("aria-describedby", tip.id);

        tip.classList.add("tooltip--shown");
        place(el);
    }

    function hide() {
        clearTimeout(showTimer);
        showTimer = null;
        if (observer) {
            observer.disconnect();
            observer = null;
        }
        if (current) {
            // Put it back exactly as found, unless something reassigned it
            // while we were holding it (the observer keeps heldTitle current).
            if (heldTitle) current.setAttribute("title", heldTitle);
            current.removeAttribute("aria-describedby");
        }
        current = null;
        heldTitle = null;
        if (tip) tip.classList.remove("tooltip--shown");
    }

    function schedule(el) {
        clearTimeout(hideTimer);
        if (current === el) return;
        if (current) hide();
        clearTimeout(showTimer);
        showTimer = setTimeout(function () {
            show(el);
        }, SHOW_DELAY);
    }

    function scheduleHide() {
        clearTimeout(showTimer);
        showTimer = null;
        clearTimeout(hideTimer);
        hideTimer = setTimeout(hide, HIDE_DELAY);
    }

    document.addEventListener(
        "pointerover",
        function (e) {
            // Touch fires pointerover on tap, which would leave a bubble
            // stranded over whatever was just pressed.
            if (e.pointerType === "touch") return;
            var el = eligible(e.target);
            if (el) schedule(el);
            else if (current && !current.contains(e.target)) scheduleHide();
        },
        true,
    );

    document.addEventListener(
        "pointerout",
        function (e) {
            if (e.pointerType === "touch") return;
            if (!current) return;
            // relatedTarget null = left the window entirely.
            if (!e.relatedTarget || !current.contains(e.relatedTarget)) scheduleHide();
        },
        true,
    );

    // Keyboard parity: a focused control describes itself the same way.
    document.addEventListener("focusin", function (e) {
        var el = eligible(e.target);
        if (el && el.matches(":focus-visible")) schedule(el);
    });
    document.addEventListener("focusout", function () {
        if (current) scheduleHide();
    });

    // A press means the user is acting, not reading — and whatever the press
    // opens (menu, dropdown, dialog) shouldn't have to fight a bubble.
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener(
        "keydown",
        function (e) {
            if (e.key === "Escape") hide();
        },
        true,
    );
    // Capture phase: scrolling inside any pane, not just the page, moves the
    // target out from under a fixed-position bubble.
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);

    // Restore the borrowed attribute if the page is torn down mid-hover, so a
    // bfcache restore doesn't come back missing a title.
    window.addEventListener("pagehide", hide);
})();
