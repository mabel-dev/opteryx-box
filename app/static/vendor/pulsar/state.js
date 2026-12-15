
/* ****************************************************************************
 *
 *   State Manager
 *   =====================
 * 
 *   The State Manager is the Controller in a MVC pattern. The state that 
 *   is being managed is the Model and the UI is the View.
 * 
 *   The State Manager listens for changes to the Model and fires a function
 *   to redrawn the UI.
 * 
 *   One reason to use this mechanism, is to separate out any functionality
 *   relating to updating the UI from the data, and to allow each component
 *   to be maintained individually, is smaller, simpler bits of code. For
 *   example, a mailbox app can update both the table of messages and the
 *   counter of messages in separate, unrelated pieces of code by adding
 *   two event listeners to the state. 
 *
 **************************************************************************** */


// https://dev.to/logeekal/building-state-management-system-like-react-from-scratch-with-vanillajs-3eon


// Lightweight, explicit state manager.
// - setState accepts an object or a function: setState({a:1}) or setState(prev=>({...prev, a:2}))
// - merges state shallowly (like React setState)
// - dispatches a CustomEvent on window with detail {prevState, nextState}
// - supports callback subscriptions via `subscribe(callback)`
class StateManager {
    /**
     * @param {Object} initialState
     * @param {String} [event='stateChange'] - The event name to dispatch on `window`
     * @param {Object} [opts] - Options, e.g. debug: true to enable logging
     */
    constructor(initialState = {}, event = 'stateChange', opts = {}) {
        this._state = { ...(initialState || {}) };
        this.event = event || 'stateChange';
        this.debug = Boolean(opts.debug);
        this._listeners = new Set();
    }

    get state() {
        return { ...this._state };
    }

    /**
     * setState accepts either a partial object or an updater function (prevState => newPartial)
     * It merges new values shallowly into the existing state.
     * @param {Object|Function} payload
     */
    setState(payload) {
        const prev = { ...this._state };
        let nextPartial;
        if (typeof payload === 'function') {
            try {
                nextPartial = payload({ ...prev });
            } catch (e) {
                // Don't allow subscriber errors to break the app
                if (this.debug) console.warn('State updater function threw', e);
                return;
            }
        } else if (payload && typeof payload === 'object') {
            nextPartial = payload;
        } else {
            if (this.debug) console.warn('setState expected object or function');
            return;
        }

        this._state = { ...this._state, ...nextPartial };

        if (this.debug) {
            console.info(`StateManager: ${this.event} fired`, { prev, next: this._state });
        }

        // Notify local subscribers
        this._listeners.forEach((fn) => {
            try {
                fn(this.state, prev);
            } catch (e) {
                if (this.debug) console.warn('State subscriber threw', e);
            }
        });

        // Also dispatch a CustomEvent on the window for legacy code that listens for events
        try {
            const event = new CustomEvent(this.event, { detail: { prevState: prev, nextState: this.state } });
            window.dispatchEvent(event);
        } catch (e) {
            if (this.debug) console.warn('Failed to dispatch state event', e);
        }
    }

    /**
     * Subscribe a callback to state changes
     * @param {Function} fn - callback(nextState, prevState)
     * @returns {Function} - unsubscribe function
     */
    subscribe(fn) {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    /**
     * Completely replace the state (not merged)
     * @param {Object} newState
     */
    replaceState(newState) {
        const prev = { ...this._state };
        this._state = { ...(newState || {}) };
        this._listeners.forEach((fn) => {
            try { fn(this.state, prev); } catch (e) { if (this.debug) console.warn(e); }
        });
        try { window.dispatchEvent(new CustomEvent(this.event, { detail: { prevState: prev, nextState: this.state } })); } catch (e) { if (this.debug) console.warn(e); }
    }
}

/** convenience factory to keep existing code interface */
function createState(initialState, event, opts) {
    return new StateManager(initialState, event, opts);
}

// Backwards compatible export for global usage in legacy apps.
window.PulsarState = { StateManager, createState };