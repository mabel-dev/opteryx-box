/* ============================================================================
   studio-app-shell.js
   ----------------------------------------------------------------------------
   Replaces the giant inline onclick="(function(btn){…})(this)" handlers on
   the four rail buttons + the user/save-results menu toggles in
   /static/studio/index.html.

   Drop-in: load AFTER the body, BEFORE /js/app.js or /js/sql_ide.js — those
   scripts only look up the same DOM ids; this file just wires up shell
   chrome.

       <script src="/js/studio-app-shell.js" defer></script>

   Markup contract (use studio-app-patch.css classes):

     <div class="ide-main" id="ide-main">…</div>

     <button class="rail-btn" data-rail="left"
             data-pane="pane-tables" data-group="left">…</button>
     <button class="rail-btn" data-rail="left"
             data-pane="pane-recent" data-group="left">…</button>

     <button class="rail-btn" data-rail="right"
             data-pane="drawer-help"      data-group="right">…</button>
     <button class="rail-btn" data-rail="right"
             data-pane="drawer-upload"    data-group="right">…</button>
     <button class="rail-btn" data-rail="right"
             data-pane="drawer-assistant" data-group="right">…</button>

     <button data-menu-toggle="user-menu-dropdown">…</button>
     <button data-menu-toggle="save-results-dropdown">…</button>

   The default-active button on each side gets `class="rail-btn active"` and
   its corresponding pane has no `.hidden`. Everything else starts hidden.
   ============================================================================ */
(function () {
    'use strict';

    // ── 1. Rail buttons ───────────────────────────────────────────────────
    var main = document.getElementById('ide-main');
    if (!main) return;

    function paneShow(id)   { var el = document.getElementById(id); if (el) el.classList.remove('hidden'); }
    function paneHide(id)   { var el = document.getElementById(id); if (el) el.classList.add('hidden');    }
    function setCollapsed(side, collapsed) {
        main.classList.toggle(side + '-collapsed', !!collapsed);
    }

    // ── Layout persistence (which rail pane is open on each side) ────────
    // Local to this browser only — deliberately not synced anywhere.
    var LAYOUT_KEY = 'opteryx_layout';

    function loadLayout() {
        try {
            return JSON.parse(localStorage.getItem(LAYOUT_KEY)) || {};
        } catch (e) {
            return {};
        }
    }

    function saveLayoutSide(side, state) {
        try {
            var layout = loadLayout();
            layout[side] = state;
            localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
        } catch (e) {}
    }

    // Below this width the rails render as full-bleed overlays (see
    // studio-app-patch.css section 15) rather than grid columns, so only
    // one side can sensibly be open at a time — otherwise a second overlay
    // would stack on top of the first, invisible underneath it.
    var MOBILE_QUERY = '(max-width: 900px)';
    function isMobile() {
        return window.matchMedia && window.matchMedia(MOBILE_QUERY).matches;
    }

    function collapseRail(rail) {
        var groupBtns = document.querySelectorAll('.rail-btn[data-group="' + rail + '"]');
        groupBtns.forEach(function (sib) {
            sib.classList.remove('active');
            if (sib.dataset.pane) paneHide(sib.dataset.pane);
        });
        setCollapsed(rail, true);
    }

    function handleRailClick(btn) {
        var rail  = btn.dataset.rail;       // 'left' | 'right'
        var pane  = btn.dataset.pane;       // id of the pane it controls
        var group = btn.dataset.group;      // 'left' | 'right'
        if (!rail || !pane || !group) return;

        var siblings = document.querySelectorAll('.rail-btn[data-group="' + group + '"]');
        var isActive = btn.classList.contains('active');

        if (isActive) {
            // Toggle off → collapse the rail
            btn.classList.remove('active');
            paneHide(pane);
            setCollapsed(rail, true);
            saveLayoutSide(rail, { pane: null, collapsed: true });
            return;
        }

        // Activate this button, deactivate its group, swap visible pane
        siblings.forEach(function (sib) {
            sib.classList.remove('active');
            if (sib.dataset.pane) paneHide(sib.dataset.pane);
        });
        btn.classList.add('active');
        paneShow(pane);
        setCollapsed(rail, false);
        saveLayoutSide(rail, { pane: pane, collapsed: false });

        // On mobile, opening one rail closes the other so their overlays
        // never stack. Not persisted — this is a transient screen-size
        // accommodation, not a layout preference.
        if (isMobile()) {
            var otherRail = rail === 'left' ? 'right' : 'left';
            collapseRail(otherRail);
        }
    }

    // Apply any previously-saved layout before wiring up click handlers, so
    // the panels the user had open last time are the ones shown on return.
    (function restoreLayout() {
        // On a phone-sized viewport, start with both rails collapsed
        // regardless of any saved desktop layout: the markup default has
        // datasets + help open simultaneously, which is the 3-column desktop
        // layout, not something a narrow overlay screen should show before
        // the user has asked for either. Deliberately not persisted — this
        // only decides what's shown on THIS load, so returning on a desktop
        // still restores whatever was open there.
        if (isMobile()) {
            collapseRail('left');
            collapseRail('right');
            return;
        }

        var layout = loadLayout();
        ['left', 'right'].forEach(function (rail) {
            var state = layout[rail];
            if (!state) return; // nothing saved for this side — keep markup default

            var groupBtns = document.querySelectorAll('.rail-btn[data-group="' + rail + '"]');
            if (state.collapsed) {
                groupBtns.forEach(function (sib) {
                    sib.classList.remove('active');
                    if (sib.dataset.pane) paneHide(sib.dataset.pane);
                });
                setCollapsed(rail, true);
                return;
            }

            if (!state.pane) return;
            var target = document.querySelector(
                '.rail-btn[data-group="' + rail + '"][data-pane="' + state.pane + '"]'
            );
            if (!target) return; // stale/unknown pane id — ignore

            groupBtns.forEach(function (sib) {
                sib.classList.remove('active');
                if (sib.dataset.pane) paneHide(sib.dataset.pane);
            });
            target.classList.add('active');
            paneShow(state.pane);
            setCollapsed(rail, false);
        });
    })();

    // Delegate from the status bar rather than binding each button directly —
    // one listener that survives any future re-render of the rail buttons,
    // and closest() finds the button even if the click lands on its icon.
    var statusBar = document.querySelector('.status-bar');
    if (statusBar) {
        statusBar.addEventListener('click', function (e) {
            var btn = e.target.closest('.rail-btn[data-rail]');
            if (btn) handleRailClick(btn);
        });
    }


    // ── 1b. Assistant drawer shortcut ────────────────────────────────────
    // ⇧⌘/ (i.e. ⇧⌘?) opens the assistant with the caret already in its
    // composer, and closes it again. It goes through handleRailClick above
    // rather than poking the pane's classes directly, so the rail button,
    // the layout persistence and the mobile one-rail-at-a-time rule all
    // behave exactly as they do for a click. The editor-focused half lives
    // beside Monaco's other keybindings in sql_ide.js — Monaco owns keydown
    // while it has focus.
    function assistantRailBtn() {
        var btn = document.querySelector('.rail-btn[data-pane="drawer-assistant"]');
        // Hidden when no AI provider is configured for this identity — the
        // shortcuts are no-ops in that case, same as the button.
        if (!btn || btn.classList.contains('hidden')) return null;
        return btn;
    }

    function assistantIsOpen() {
        var btn = assistantRailBtn();
        return !!(btn && btn.classList.contains('active'));
    }

    function toggleAssistant() {
        var btn = assistantRailBtn();
        if (btn) handleRailClick(btn);
    }

    function openAssistant() {
        if (!assistantIsOpen()) toggleAssistant();
    }

    // One key does both jobs: shut -> open and put the caret in the composer,
    // open -> close. Nothing to type into once it's closed, so no focus half.
    function toggleAssistantFocused() {
        if (assistantIsOpen()) {
            toggleAssistant();
            return;
        }
        focusAssistantInput();
    }

    function focusAssistantInput() {
        openAssistant();
        var input = document.getElementById('assistant-input');
        if (!input) return;
        // The pane is un-hidden synchronously above, so focusing right away
        // works; the repeat on the next frame is for the case where the
        // drawer was still laying out and the caret got dropped. That second
        // pass only ever picks up a dropped caret — if focus has moved on by
        // then (⇧⌘E to the SQL editor, a click elsewhere) it leaves it alone
        // rather than yanking it back a frame later.
        function put(force) {
            var active = document.activeElement;
            if (!force && active && active !== document.body && active !== input) return;
            input.focus();
            var end = input.value.length;
            try { input.setSelectionRange(end, end); } catch (e) {}
        }
        put(true);
        requestAnimationFrame(function () { put(false); });
    }

    // ⇧⌘? / Ctrl+Shift+? — Shift is required: plain ⌘/ is Monaco's
    // toggle-line-comment, which we're not taking. Three ways to recognise
    // the same chord, because they don't all arrive: the physical key
    // (e.code, for layouts that put "?" elsewhere), the produced character
    // ("?"), and a shifted "/" — a Command-modified keydown does NOT always
    // carry the shifted character or a populated e.code, and requiring
    // either of the first two alone let real ⇧⌘? presses fall through.
    document.addEventListener('keydown', function (e) {
        if (!(e.metaKey || e.ctrlKey) || e.altKey || !e.shiftKey) return;
        if (e.code !== 'Slash' && e.key !== '?' && e.key !== '/') return;
        if (!assistantRailBtn()) return;
        e.preventDefault();
        toggleAssistantFocused();
    });

    // Below the mobile breakpoint the rails are full-bleed overlays, so
    // anything that hands focus to something behind them (⇧⌘E -> the SQL
    // editor, in sql_ide.js) has to get them out of the way first —
    // otherwise the caret lands on an editor the user can't see. Not
    // persisted, and a no-op on a desktop-width viewport where the rails are
    // grid columns and nothing is covered.
    window.OpteryxRails = {
        isOverlay: isMobile,
        collapseOverlays: function () {
            if (!isMobile()) return false;
            collapseRail('left');
            collapseRail('right');
            return true;
        },
    };

    // Same handles for the Monaco action in sql_ide.js.
    window.OpteryxAssistantPanel = {
        isOpen: assistantIsOpen,
        toggle: toggleAssistantFocused,
        open: openAssistant,
        focusInput: focusAssistantInput,
    };


    // ── 2. Menu toggles (user menu, save-results) ────────────────────────
    // This block is the ONLY owner of open/close state for `.menu` elements.
    // It previously competed with a second toggle in app.js and a third
    // click-outside closer inlined in index.html; because the closers hid the
    // menu without clearing aria-expanded, the two toggles fell out of phase
    // and a click could fail to reopen the menu. Anything that needs to react
    // to a menu opening should listen for the `opteryx:menu-open` event below
    // rather than binding its own toggle.
    function menuOwner(menu) {
        var byAttr = document.querySelector('[data-menu-toggle="' + menu.id + '"]');
        if (byAttr) return byAttr;
        // Menus whose toggle is wired up elsewhere (sql_ide.js owns the
        // save-results button, which does more on open than
        // flip a class) still sit inside the .user-menu-host that holds
        // their trigger, so the host's own button is the anchor.
        var host = menu.parentElement;
        if (host && host.classList.contains('user-menu-host')) {
            return host.querySelector('button');
        }
        return null;
    }

    // ── Floating menus ────────────────────────────────────────────────────
    // A menu marked data-menu-float is positioned in viewport coordinates
    // from its trigger instead of hanging off the host with position:absolute.
    // The editor toolbar is a horizontal scroller below 900px, and per the CSS
    // overflow spec setting overflow-x:auto forces overflow-y to auto too — so
    // the ~40px-tall toolbar clipped every menu in it away entirely. This is
    // the same escape the dataset tree's row menu makes in openRowMenu()
    // (app.js), generalised: position:fixed already escapes an ancestor's
    // overflow clip, so the menu stays exactly where it is in the DOM and
    // every script that looks it up by id — or hides it directly — keeps
    // working.
    function isFloating(menu) {
        return menu.hasAttribute('data-menu-float');
    }

    function positionFloatingMenu(menu) {
        var anchor = menuOwner(menu);
        if (!anchor) return;
        var r = anchor.getBoundingClientRect();
        // Read the box after .menu--floating is applied and .hidden removed,
        // or offsetWidth/Height are the hidden element's zeroes.
        var h = menu.offsetHeight;
        var w = menu.offsetWidth;
        // Right-aligned under the trigger, flipped above it when there isn't
        // room below — the toolbar sits at the top of the pane, so the flip
        // only ever matters for the results-strip menu on a short viewport.
        var top =
            r.bottom + 4 + h > window.innerHeight && r.top - 4 - h > 0
                ? r.top - 4 - h
                : r.bottom + 4;
        menu.style.top = Math.max(4, top) + 'px';
        menu.style.left =
            Math.max(4, Math.min(r.right - w, window.innerWidth - w - 4)) + 'px';
    }

    function closeFloatingMenus() {
        document.querySelectorAll('.menu--floating').forEach(function (m) {
            setMenuOpen(m, false);
        });
    }

    // A fixed menu doesn't travel with the thing it points at, so anything
    // that moves the trigger dismisses it. Capture, to catch the scroll of an
    // inner container (the toolbar's own horizontal swipe, the results grid).
    window.addEventListener('scroll', closeFloatingMenus, true);
    window.addEventListener('resize', closeFloatingMenus);

    function setMenuOpen(menu, open) {
        if (!menu) return;
        menu.classList.toggle('hidden', !open);
        var owner = menuOwner(menu);
        if (owner) owner.setAttribute('aria-expanded', String(!!open));
        if (isFloating(menu)) {
            menu.classList.toggle('menu--floating', !!open);
            if (open) {
                positionFloatingMenu(menu);
            } else {
                menu.style.top = '';
                menu.style.left = '';
            }
        }
        if (open) {
            menu.dispatchEvent(new CustomEvent('opteryx:menu-open', { bubbles: true }));
        }
    }

    function closeAllMenus(except) {
        document.querySelectorAll('.menu:not(.hidden)').forEach(function (m) {
            if (m !== except) setMenuOpen(m, false);
        });
    }

    document.querySelectorAll('[data-menu-toggle]').forEach(function (btn) {
        var menu = document.getElementById(btn.dataset.menuToggle);
        if (!menu) return;
        // Seed aria-expanded from the markup's initial state.
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', String(!menu.classList.contains('hidden')));

        btn.addEventListener('click', function (e) {
            e.stopPropagation();
            var willOpen = menu.classList.contains('hidden');
            // Close all OTHER menus first so only one is open at a time.
            closeAllMenus(menu);
            setMenuOpen(menu, willOpen);
        });
    });

    // Handles for the scripts that own a menu's trigger themselves (sql_ide.js
    // does more on open than flip a class). Routing their open/close through
    // here keeps this block the single owner of menu state — and is what lets
    // those menus float, since positioning happens in setMenuOpen.
    window.OpteryxMenus = {
        setOpen: function (menu, open) { setMenuOpen(menu, open); },
        toggle: function (menu) {
            if (!menu) return;
            var willOpen = menu.classList.contains('hidden');
            closeAllMenus(menu);
            setMenuOpen(menu, willOpen);
        },
        close: function (menu) { setMenuOpen(menu, false); },
        closeAll: function () { closeAllMenus(null); },
    };

    // A non-.menu popover announcing itself (system-status.js's platform
    // popover, which sits beside the notifications bell and opens into the
    // same corner) closes every menu. Its own button stops propagation, so
    // the click-outside handler below never sees that click.
    document.addEventListener('opteryx:popover-open', function () {
        closeAllMenus(null);
    });

    // Click-outside closes any open menu.
    document.addEventListener('click', function (e) {
        document.querySelectorAll('.menu:not(.hidden)').forEach(function (menu) {
            // Don't close if the click was on the toggle that owns this menu
            // or anywhere inside the menu itself.
            var owner = menuOwner(menu);
            if (owner && owner.contains(e.target)) return;
            if (menu.contains(e.target)) return;
            setMenuOpen(menu, false);
        });
    });

    // Esc closes menus.
    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        closeAllMenus(null);
    });

    // A menu item that goes somewhere says so in its markup: data-href on the
    // button, navigated here. The alternative is a getElementById + listener
    // per destination, in whichever script happens to own that page - which is
    // how the three items above this one ended up with no handler anywhere in
    // the tree.
    document.addEventListener('click', function (e) {
        var item = e.target.closest && e.target.closest('.menu__item[data-href]');
        if (!item) return;
        e.preventDefault();
        closeAllMenus(null);

        // Carry ?dev / ?debug across, or a click under ?dev=1 lands on the
        // real backend - the same forwarding manage-dataset.html does for its
        // "Manage workspace" link. (Its comment credits an app.js appUrl()
        // helper, which no longer exists in the tree.)
        var target = new URL(item.dataset.href, window.location.origin);
        // Another site (a fieldnote) opens beside Studio, in a new tab, with
        // nothing carried across: ?dev means nothing there.
        if (target.origin !== window.location.origin) {
            window.open(target.href, '_blank', 'noopener');
            return;
        }
        var here = new URLSearchParams(window.location.search);
        ['dev', 'debug'].forEach(function (flag) {
            var value = here.get(flag);
            if (value) target.searchParams.set(flag, value);
        });

        window.location.href = target.pathname + target.search;
    });

    // Service accounts are a billed feature: the page behind this item cannot
    // create an account without a billing account to bill it to, so an
    // identity that has none is not offered it - the same reasoning as the
    // Billing item below it in the menu, which is likewise hidden from users
    // it can do nothing for.
    //
    // Re-checked on every open rather than decided once at load. The token
    // this reads is refreshed mid-session by session-boot.js, and on a cold
    // load it may not be in place yet when this script runs; a menu that
    // decided once would keep showing that first answer until a reload.
    //
    // Only a definite false hides it - see hasBillingAccount(), which returns
    // null for a token it cannot read rather than guessing "no". On unknown,
    // and with billing-client.js absent entirely, the item stays and
    // service-accounts.html explains the block itself. Better to offer
    // something that turns out to be gated than to silently remove a feature
    // from someone entitled to it, who then has no way to find it.
    function syncBilledMenuItems() {
        var item = document.getElementById('service-accounts-btn');
        if (!item) return;
        var billing = window.OpteryxBilling;
        if (!billing || typeof billing.hasBillingAccount !== 'function') return;
        item.classList.toggle('hidden', billing.hasBillingAccount() === false);
    }

    // Platform Health, the operator's view of every account. Gated on the
    // data_admin entitlement, and gated FAILING CLOSED - the opposite of
    // syncBilledMenuItems above, deliberately.
    //
    // The billing item errs towards showing, because the worst case there is
    // offering a page that explains it is gated. The worst case here is
    // different in kind: odata.opteryx exempts data_admin from the billing
    // row filter and narrows everyone else to their own account, so the page
    // renders for a non-admin - correctly, quickly, and describing one
    // account under the heading "Platform health". An item that is missing
    // when it should be there is a nuisance; a dashboard that quietly
    // answers a different question than its title is a wrong decision waiting
    // to happen.
    //
    // Re-checked on every open for the same reason as the item above:
    // `window.opteryx_entitlements` is written by app.js once /me resolves,
    // which may be after this script runs.
    function syncAdminMenuItems() {
        var item = document.getElementById('platform-health-btn');
        if (!item) return;
        var entitlements = window.opteryx_entitlements;
        item.classList.toggle(
            'hidden',
            !Array.isArray(entitlements) || entitlements.indexOf('data_admin') === -1
        );
    }

    document.addEventListener('opteryx:menu-open', syncBilledMenuItems);
    document.addEventListener('opteryx:menu-open', syncAdminMenuItems);
    syncBilledMenuItems();
    syncAdminMenuItems();

    // Called by app.js the moment /me resolves, because the on-open re-check
    // above is not sufficient for the admin item on its own: entitlements are
    // unknown at load and the item fails closed, so without this it stays
    // hidden until the user happens to close and reopen the menu. The billing
    // item does not need it (its claim is in the token, readable before /me),
    // which is why this hook exists rather than app.js toggling the class
    // itself - the decision stays in one place.
    window.__opteryxSyncMenuItems = function () {
        syncBilledMenuItems();
        syncAdminMenuItems();
    };

    // Let other scripts close a menu without reaching into its class list.
    window.__opteryxCloseMenus = closeAllMenus;


    // ── 3. Theme toggle (replaces the inline IIFE in the header) ─────────
    var themeBtn = document.querySelector('[data-action="toggle-theme"]');
    if (themeBtn) {
        themeBtn.addEventListener('click', function () {
            var html    = document.documentElement;
            var current = html.getAttribute('data-theme');
            var next    = current === 'dark' ? 'light' : 'dark';
            html.setAttribute('data-theme', next);
            try { localStorage.setItem('opteryx-theme', next); } catch (e) {}
            var track = document.querySelector('.theme-track');
            if (track) track.classList.toggle('dark', next === 'dark');
        });
    }
})();
