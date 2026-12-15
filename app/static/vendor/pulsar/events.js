
/* ****************************************************************************
 *
 *   Event Hooks
 *   =====================
 * 
 *   This is adapted from: https://code-boxx.com/create-javascript-hooks/
 * 
 *   Hooks allow some separation of concerns for functionality by allowing 
 *   pre and post functions, which would generally be UI-related, away from
 *   the actual doing, which would generally not be UI-related. For example
 *   you may have a pre function to a download that disabled the download
 *   button, and a post function that enabled the download button. Neither
 *   of these activities are actually part of the download. 
 * 
 *   See example:  
  
function download() {
    // call any hooked functions for this event
    Hooks.call("before_download");

    // do the download

    // call any hooked functions for this event
    Hooks.call("after_download");
}

// hook a function to this event
Hooks.add("before_download", function() {
    document.getElementById("download_button").enabled = false;
});
Hooks.add("after_download", function() {
    document.getElementById("download_button").enabled = true;
});

 **************************************************************************** */

/**
 * Hooks - lightweight hook/event system.
 * API: Hooks.add(name, fn), Hooks.remove(name, fn), Hooks.call(name, ...args), Hooks.once(name, fn), Hooks.clear(name?)
 */
const Hooks = (function () {
    const events = new Map();

    function add(name, fn) {
        if (!events.has(name)) events.set(name, []);
        events.get(name).push(fn);
        return fn; // convenient return for unregistering
    }

    function call(name, ...params) {
        const handlers = events.get(name);
        if (!handlers) return;
        handlers.forEach((fn) => {
            try {
                fn(...params);
            } catch (e) {
                console.warn(`Hook event ${name} failed - ${e}`);
            }
        });
    }

    function remove(name, fn) {
        if (!events.has(name)) return false;
        const handlers = events.get(name).filter((h) => h !== fn);
        if (handlers.length) events.set(name, handlers); else events.delete(name);
        return true;
    }

    function once(name, fn) {
        const wrapper = (...args) => {
            try { fn(...args); } finally { remove(name, wrapper); }
        };
        return add(name, wrapper);
    }

    function clear(name) {
        if (name) events.delete(name); else events.clear();
    }

    return { add, call, remove, once, clear };
})();

// Backwards-compatible global exposure
window.Hooks = Hooks;