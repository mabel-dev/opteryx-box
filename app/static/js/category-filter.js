/*
 * category-filter.js — the funnel-button menu that turns categories of a
 * list on and off. One implementation for every list that has one (the
 * recent-queries rail and the catalog tree today), so the two menus can't
 * drift into two different controls that look alike.
 *
 * The page supplies the markup — a button carrying data-menu-toggle and an
 * empty .menu with data-menu-float — and studio-app-shell.js owns opening,
 * closing, click-outside and Escape for it like any other menu. This file
 * builds the menu's contents (a Default | All | Custom preset bar over one
 * switch row per category), persists the selection per browser, and keeps
 * the button's accent and tooltip honest.
 *
 * What a category MEANS — which rows belong to it — stays with the caller:
 * this file only knows ids, labels and defaults.
 *
 *   const filter = OpteryxCategoryFilter.create({
 *     button, menu,               // the elements above
 *     noun: "catalog",            // "Filter catalog (showing …)"
 *     categories: [{ id, label, hint, on, added }],  // `on` = in Default
 *                                 // `added`: arrived after selections were
 *                                 // already being stored (see below)
 *     storageKey,                 // localStorage key for the selection
 *     initial,                    // optional: ids to start from when nothing is stored
 *     onChange(filter),           // re-render whatever the filter touches
 *   });
 *   filter.has(id)  // is this category shown?
 */
(function () {
  "use strict";

  function readList(key, ids) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key));
      if (Array.isArray(parsed)) return parsed.filter((id) => ids.includes(id));
    } catch (e) {}
    return null;
  }
  function writeList(key, list) {
    try {
      localStorage.setItem(key, JSON.stringify(list));
    } catch (e) {}
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function create(options) {
    const { button, menu, categories, storageKey, noun, onChange } = options;
    const ids = categories.map((c) => c.id);
    const defaults = categories.filter((c) => c.on).map((c) => c.id);
    // The last hand-picked selection, so Custom can bring it back after a
    // detour through Default or All.
    const customKey = storageKey + "_custom";

    // A category the stored selection has never seen takes its default,
    // rather than reading as "switched off": otherwise adding a row to the
    // menu hides that kind of thing from everyone who ever touched the
    // filter. The ids the selection was made against are stored beside it;
    // a selection from before that was tracked knew every category except
    // the ones marked `added`.
    const knownKey = storageKey + "_known";
    let known = readList(knownKey, ids);
    if (!known) known = categories.filter((c) => !c.added).map((c) => c.id);
    const unseen = categories.filter((c) => !known.includes(c.id));
    const withUnseen = (list) =>
      list &&
      ids.filter(
        (id) =>
          list.includes(id) ||
          unseen.some((c) => c.id === id && c.on),
      );

    const stored = withUnseen(readList(storageKey, ids));
    let enabled = new Set(stored || options.initial || defaults);
    let custom = withUnseen(readList(customKey, ids));
    if (stored) writeList(storageKey, stored);
    if (custom) writeList(customKey, custom);
    writeList(knownKey, ids);

    const same = (list) =>
      list.length === enabled.size && list.every((id) => enabled.has(id));
    const preset = () =>
      same(defaults) ? "default" : same(ids) ? "all" : "custom";

    // ---- Build ----------------------------------------------------------
    const presetBtns = {};
    const switches = {};
    if (menu) {
      menu.innerHTML = "";
      const head = el("div", "category-filter-menu__head");
      const bar = el("div", "segmented-toggle category-filter-presets");
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", "Filter preset");
      [
        ["default", "Default"],
        ["all", "All"],
        ["custom", "Custom"],
      ].forEach(([key, label]) => {
        const b = el("button", "segmented-toggle-btn", label);
        b.type = "button";
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          if (key === "default") set(defaults);
          else if (key === "all") set(ids);
          else if (custom) set(custom);
        });
        presetBtns[key] = b;
        bar.appendChild(b);
      });
      head.appendChild(bar);
      menu.appendChild(head);

      const rows = el("div", "category-filter-menu__rows");
      categories.forEach((cat) => {
        // The whole row is the switch, so it's one big target rather than
        // a 28px one.
        const sw = el("button", "category-filter-row");
        sw.type = "button";
        sw.setAttribute("role", "switch");
        const text = el("span", "category-filter-row__text");
        text.appendChild(el("span", "category-filter-row__label", cat.label));
        if (cat.hint)
          text.appendChild(el("span", "category-filter-row__hint", cat.hint));
        sw.appendChild(text);
        const track = el("span", "category-filter-row__track");
        track.setAttribute("aria-hidden", "true");
        sw.appendChild(track);
        sw.addEventListener("click", (e) => {
          e.stopPropagation();
          const next = new Set(enabled);
          if (next.has(cat.id)) next.delete(cat.id);
          else next.add(cat.id);
          // Kept in table order so the stored list is stable.
          set(
            ids.filter((id) => next.has(id)),
            true,
          );
        });
        switches[cat.id] = sw;
        rows.appendChild(sw);
      });
      menu.appendChild(rows);
    }

    // ---- State ----------------------------------------------------------
    function sync() {
      const p = preset();
      if (button) {
        // Teal while the selection isn't Default: "you changed what this
        // list shows" is the thing worth noticing from the closed button.
        button.classList.toggle("category-filter-btn--active", p !== "default");
        const shown = categories
          .filter((c) => enabled.has(c.id))
          .map((c) => c.label.toLowerCase());
        button.title =
          p === "all"
            ? `Filter ${noun} (showing everything)`
            : `Filter ${noun} (showing ${shown.length ? shown.join(", ") : "nothing"})`;
      }
      Object.entries(presetBtns).forEach(([key, b]) => {
        b.classList.toggle("active", key === p);
        b.setAttribute("aria-pressed", key === p ? "true" : "false");
      });
      // Custom with nothing to come back to would be a button that does
      // nothing — it only lights up once you've picked something yourself.
      if (presetBtns.custom) presetBtns.custom.disabled = p !== "custom" && !custom;
      Object.entries(switches).forEach(([id, sw]) =>
        sw.setAttribute("aria-checked", enabled.has(id) ? "true" : "false"),
      );
    }

    function set(list, rememberCustom) {
      enabled = new Set(list);
      writeList(storageKey, Array.from(list));
      if (rememberCustom && preset() === "custom") {
        custom = Array.from(list);
        writeList(customKey, custom);
      }
      sync();
      if (onChange) onChange(api);
    }

    const api = {
      has: (id) => enabled.has(id),
      isDefault: () => preset() === "default",
      set: (list) => set(list),
    };
    sync();
    return api;
  }

  window.OpteryxCategoryFilter = { create };
})();
