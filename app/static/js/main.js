/* Main JS bundle for Opteryx landing page
 * Contains minimal event handlers and DOM ready initializers.
 */

function ml_webform_success_33797735() {
  try {
    window.top.location.href = '/subscribed.html';
  } catch (e) {
    window.location.href = '/subscribed.html';
  }
}

document.addEventListener('DOMContentLoaded', function () {
  // Placeholder: if we ever host vendor icons locally, initialize here.
  if (typeof feather !== 'undefined') {
    feather.replace();
  }
});

/* TODO: add any further site-specific JavaScript or event handlers here */