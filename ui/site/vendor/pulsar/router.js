
/* ****************************************************************************
 *
 *   SPA router
 *   =====================
 * 
 *   The router allows for the URL in the address bar to be updated as
 *   users navigate around different functionality on the system. This 
 *   means that users can link back to specific pages, can share links
 *   and things like help pages can link to other places in help pages.
 * 
 *   This implementation is a hash-based SPA, this means that the URL
 *   is split in two by a hash (#), the part before the hash is the
 *   page retrieved from the server, the part after the hash is the
 *   part served by the router.
 *
 **************************************************************************** */

// Load the content of the page
/*
 * render_route
 * - url: URL to fetch if route is not present on the page
 * - old_route: the previous route identifier
 * - new_route: the route identifier to show
 * - opts: optional overrides {containerId, setInnerHtml, fetchOptions}
 */
async function render_route(url, old_route, new_route, opts = {}) {
    if (old_route === new_route) return;

    const containerId = opts.containerId || 'page-container';
    const setInnerHtmlFn = opts.setInnerHtml || setInnerHtml;

    const escapeRouteSelector = (r) => {
        if (window.CSS && typeof window.CSS.escape === 'function') return CSS.escape(r);
        // fallback: replace quotes and square brackets
        return r.replace(/"|']/g, '');
    }

    try {
        const escapedOldRoute = escapeRouteSelector(old_route);
        const old_module = document.querySelector(`[route="${escapedOldRoute}"]`);
        if (old_module && typeof setVisibility === 'function') setVisibility(old_module, false);

        const escapedNewRoute = escapeRouteSelector(new_route);
        const new_module = document.querySelector(`[route="${escapedNewRoute}"]`);
        if (new_module) {
            if (typeof setVisibility === 'function') setVisibility(new_module, true);
            window.dispatchEvent(new CustomEvent('pageTransition', { detail: { oldRoute: old_route, newRoute: new_route } }));
            return;
        }

        // Fetch and insert page fragment if not already present
        const response = await fetch(url, opts.fetchOptions || {});
        if (!response.ok) throw new Error(`HTTP error: ${response.status}`);
        const body = await response.text();
        const pageContainer = document.getElementById(containerId);
        if (!pageContainer) throw new Error(`Missing container element #${containerId}`);
        setInnerHtmlFn(pageContainer, body, new_route);
        window.dispatchEvent(new CustomEvent('pageTransition', { detail: { oldRoute: old_route, newRoute: new_route } }));
    } catch (err) {
        console.error('render_route failed:', err);
        // Signal an error for consumers to react to
        try { window.dispatchEvent(new CustomEvent('pageError', { detail: { error: err, url, oldRoute: old_route, newRoute: new_route } })); } catch (e) { /* ignore */ }
    }
}