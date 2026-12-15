/* account-storage.js — keep one account's browser-held work from another's.
 *
 * Studio keeps some of what a person does in localStorage, which belongs to
 * the BROWSER, not to whoever is signed in to it: the editor's last query and
 * the assistant's conversations. Nothing tied them to an account, and nothing
 * removed them on sign-out, so the next account signed in on the same browser
 * opened Studio on the previous one's query and could read their chats.
 *
 * Fixed by recording, beside that data, which identity it belongs to:
 *
 *   claim(identity)  app.js calls it once /me names the caller. If the data
 *                    was written by a different identity it is removed first,
 *                    and the `opteryx:account-storage-cleared` event tells a
 *                    page that has already loaded it (the editor, the
 *                    assistant) to let it go.
 *   clear()          Sign out calls it: nothing of the account outlives it.
 *
 * Data with no recorded owner was written before this existed. It is adopted
 * by the first identity to claim it rather than removed, so nobody loses
 * their draft to this change; from then on it is owned.
 *
 * Settings that are about the browser rather than the work (chart setup,
 * panel sizes, the editor's maximised state) are deliberately NOT here: they
 * describe the screen, not anyone's data.
 */
(function () {
  "use strict";
  var OWNER_KEY = "opteryx_storage_owner";
  // Every localStorage key that holds an account's own work. A new one goes
  // here, or it outlives the account that wrote it.
  var ACCOUNT_KEYS = [
    "opteryx_last_query",
    "opteryx_ai_chat_v2",
    "opteryx_ai_recent_v1",
    "opteryx_ai_history", // the assistant's pre-chat format
  ];
  var CLEARED_EVENT = "opteryx:account-storage-cleared";

  function clear() {
    try {
      ACCOUNT_KEYS.forEach(function (k) {
        localStorage.removeItem(k);
      });
      localStorage.removeItem(OWNER_KEY);
    } catch (e) {
      /* storage disabled: there is nothing in it to leak */
    }
  }

  // Returns true when another identity's data was removed.
  function claim(identity) {
    if (!identity) return false;
    identity = String(identity);
    var cleared = false;
    try {
      var owner = localStorage.getItem(OWNER_KEY);
      if (owner !== null && owner !== identity) {
        clear();
        cleared = true;
      }
      localStorage.setItem(OWNER_KEY, identity);
    } catch (e) {
      return false;
    }
    if (cleared) {
      try {
        document.dispatchEvent(new CustomEvent(CLEARED_EVENT));
      } catch (e) {
        /* no DOM (tests): the storage is clean either way */
      }
    }
    return cleared;
  }

  window.OpteryxAccountStorage = {
    claim: claim,
    clear: clear,
    ACCOUNT_KEYS: ACCOUNT_KEYS.slice(),
    OWNER_KEY: OWNER_KEY,
    CLEARED_EVENT: CLEARED_EVENT,
  };
})();
