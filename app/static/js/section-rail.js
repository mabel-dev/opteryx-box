/* Section rail — the "on this page" nav for long management pages.

   Built from the page itself: every element under `root` carrying
   data-rail-label becomes one entry, in document order. Clicking an entry
   scrolls its block into view; scrolling highlights the block you're in.
   An entry whose block isn't rendered (it, or an ancestor, is .hidden) is
   hidden too, so a page can gate a block (billing's admin sections) and
   call rebuild() rather than managing the rail separately.

   Styling is the shared .settings-nav / .section-btn rail in manage.css.

   Usage:
     const rail = OpteryxSectionRail.create(navEl, rootEl);
     rail.rebuild();          // after blocks appear, disappear or change
     rail.setRoot(otherRoot); // a page that swaps which section is shown
     rail.count();            // visible entries, to hide an empty rail */
(function () {
    "use strict";

    // The active block is the last one whose top has passed this line
    // (px below the viewport top).
    var ACTIVE_LINE = 120;

    function create(navEl, rootEl) {
        var root = rootEl;
        var list = document.createElement("ul");
        navEl.innerHTML = "";
        navEl.appendChild(list);

        var entries = [];
        // Set by a click: that entry stays active through the smooth scroll
        // it starts, even when the page runs out before its block reaches
        // the line. Cleared once scrolling settles, so your own next scroll
        // syncs again.
        var pinned = null;
        var pinTimer = 0;
        var frame = 0;

        function visible() {
            return entries.filter(function (e) {
                return !e.li.classList.contains("hidden");
            });
        }

        function setActive(entry) {
            entries.forEach(function (e) {
                var on = e === entry;
                e.btn.classList.toggle("active", on);
                if (on) e.btn.setAttribute("aria-current", "true");
                else e.btn.removeAttribute("aria-current");
            });
        }

        function sync() {
            if (pinned) return;
            var shown = visible();
            if (!shown.length) return;
            var active = shown[0];
            shown.forEach(function (e) {
                if (e.target.getBoundingClientRect().top <= ACTIVE_LINE) {
                    active = e;
                }
            });
            // A short last block may never reach the line; at the bottom of
            // the page it is the one you're looking at.
            var atEnd =
                window.innerHeight + window.scrollY >=
                document.documentElement.scrollHeight - 2;
            if (atEnd) active = shown[shown.length - 1];
            setActive(active);
        }

        function pin(entry, ms) {
            pinned = entry;
            clearTimeout(pinTimer);
            pinTimer = setTimeout(function () {
                pinned = null;
            }, ms);
        }

        function rebuild() {
            list.innerHTML = "";
            entries = [];
            if (!root) return;
            Array.prototype.forEach.call(
                root.querySelectorAll("[data-rail-label]"),
                function (target) {
                    var li = document.createElement("li");
                    var btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "section-btn";
                    btn.textContent = target.getAttribute("data-rail-label");
                    li.appendChild(btn);
                    // offsetParent is null for anything display:none,
                    // including inside a hidden ancestor.
                    li.classList.toggle("hidden", target.offsetParent === null);
                    list.appendChild(li);
                    var entry = { li: li, btn: btn, target: target };
                    entries.push(entry);
                    btn.addEventListener("click", function (ev) {
                        ev.preventDefault();
                        pin(entry, 800);
                        setActive(entry);
                        target.scrollIntoView({
                            behavior: "smooth",
                            block: "start",
                        });
                    });
                },
            );
            sync();
        }

        window.addEventListener(
            "scroll",
            function () {
                if (pinned) {
                    pin(pinned, 150);
                    return;
                }
                if (frame) return;
                frame = requestAnimationFrame(function () {
                    frame = 0;
                    sync();
                });
            },
            { passive: true },
        );

        return {
            rebuild: rebuild,
            setRoot: function (next) {
                root = next;
                rebuild();
            },
            count: function () {
                return visible().length;
            },
            // Scroll straight to a block by its element id, for deep links.
            jumpTo: function (id) {
                var entry = entries.find(function (e) {
                    return e.target.id === id;
                });
                if (!entry) return;
                pin(entry, 800);
                setActive(entry);
                entry.target.scrollIntoView({ block: "start" });
            },
        };
    }

    window.OpteryxSectionRail = { create: create };
})();
