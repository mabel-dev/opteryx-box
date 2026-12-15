/**
 * Autocomplete functionality for an HTML element.
 *
 * @param {Element} editableElement - HTML element with contenteditable attribute.
 * @param {Array} suggestionValues - List of objects with "Display" properties for autocomplete.
 * @param {Function} onSelectCallback - Function to execute when a value is selected from the dropdown.
 */
function autocomplete(editableElement, suggestionValues, onSelectCallback) {
  let currentFocusIndex = -1;
  let userInput = '';

  /**
   * Adds the "active" class to the current item in the dropdown.
   *
   * @param {NodeList} dropdownItems - All available dropdown items.
   */
  function addActive(dropdownItems) {
    if (!dropdownItems) return false;
    removeActive(dropdownItems);
    if (currentFocusIndex >= dropdownItems.length) currentFocusIndex = 0;
    if (currentFocusIndex < 0) currentFocusIndex = dropdownItems.length - 1;
    dropdownItems[currentFocusIndex].classList.add("autocomplete-active");
    editableElement.innerText = userInput;
  }

  /**
   * Removes the "active" class from all items in the dropdown.
   *
   * @param {NodeList} dropdownItems - All available dropdown items.
   */
  function removeActive(dropdownItems) {
    for (let i = 0; i < dropdownItems.length; i++) {
      dropdownItems[i].classList.remove("autocomplete-active");
    }
  }

  /**
   * Closes all autocomplete dropdowns, except the one for the passed element.
   *
   * @param {Element} targetElement - Element to keep dropdown open for.
   */
  function closeAllLists(targetElement) {
    const openDropdowns = document.getElementsByClassName("autocomplete-items");
    for (let i = 0; i < openDropdowns.length; i++) {
      if (targetElement !== openDropdowns[i] && targetElement !== editableElement) {
        openDropdowns[i].parentNode.removeChild(openDropdowns[i]);
      }
    }
  }

  // Safely replace HTML with a node containing the highlighted match
  function buildHighlightedNode(text, pattern) {
    const container = document.createElement('span');
    if (!pattern) { container.textContent = text; return container; }
    const re = new RegExp(pattern, 'i');
    const match = text.match(re);
    if (!match) { container.textContent = text; return container; }
    const idx = match.index;
    const before = text.substring(0, idx);
    const matched = text.substring(idx, idx + match[0].length);
    const after = text.substring(idx + match[0].length);
    if (before) container.appendChild(document.createTextNode(before));
    const strong = document.createElement('strong');
    strong.textContent = matched;
    container.appendChild(strong);
    if (after) container.appendChild(document.createTextNode(after));
    return container;
  }

  // Event listener to listen for user input and populate dropdown (debounced)
  let debounceTimer = null;
  const handleInput = function (event) {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => showDropdown(), 150);
  };
  const handleFocus = function (event) { showDropdown(); };
  editableElement.addEventListener('input', handleInput);
  editableElement.addEventListener('focus', handleFocus);

  // Function to show and populate dropdown based on input
  function showDropdown() {
    userInput = editableElement.innerText.trim();
    closeAllLists();
    currentFocusIndex = -1;
    const autocompleteContainer = document.createElement("div");
    autocompleteContainer.setAttribute("id", editableElement.id + "autocomplete-list");
    autocompleteContainer.setAttribute("class", "autocomplete-items");
    autocompleteContainer.setAttribute('role', 'listbox');
    editableElement.parentNode.appendChild(autocompleteContainer);

    const itemLimit = 5;
    let itemCount = 0;
    const pattern = userInput ? "\\b(" + userInput.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ")" : null;

    // Populate the dropdown with matching items.
    for (let i = 0; i < suggestionValues.length; i++) {
      if (suggestionValues[i].Display.search(pattern) >= 0) {
        itemCount++;
        if (itemCount <= itemLimit) {
          const suggestionDiv = document.createElement("div");
          suggestionDiv.classList.add("item");
          suggestionDiv.setAttribute('role', 'option');
          const frag = buildHighlightedNode(suggestionValues[i].Display, pattern);
          suggestionDiv.appendChild(frag);
          suggestionDiv.addEventListener("click", function (event) {
            userInput = this.innerText;
            editableElement.innerText = userInput;
            closeAllLists();
            onSelectCallback(userInput);
          });
          autocompleteContainer.appendChild(suggestionDiv);
        }
      }
    }

    // Add footer with additional information and help link.
    const footer = document.createElement('div');
    const moreItems = itemCount - itemLimit;
    let moreItemsPrompt = '';
    if (itemCount === 0) {
      moreItemsPrompt = 'No matching items';
    } else if (moreItems === 1) {
      moreItemsPrompt = '1 more item';
    } else if (moreItems > 1) {
      moreItemsPrompt = `${moreItems} more items`;
    }
    const left = document.createElement('span');
    left.textContent = moreItemsPrompt;
    const right = document.createElement('span');
    const help = document.createElement('a');
    help.href = '';
    help.textContent = 'Filtering Help';
    right.appendChild(help);
    footer.className = 'd-flex justify-content-between autocomplete-footer';
    footer.appendChild(left);
    footer.appendChild(right);
    autocompleteContainer.appendChild(footer);
  }

  // Event listener for keyboard interactions.
  const handleKeydown = function (event) {
    let dropdownItems = document.getElementById(editableElement.id + "autocomplete-list");
    if (dropdownItems) dropdownItems = dropdownItems.getElementsByClassName("item");
    // On KEY DOWN
    if (event.key === 'ArrowDown') {
      currentFocusIndex++;
      addActive(dropdownItems);
    // On KEY UP
    } else if (event.key === 'ArrowUp') {
      currentFocusIndex--;
      addActive(dropdownItems);
    // On ENTER (13), ESCAPE (27) or TAB (9)
    } else if (event.key === 'Enter' || event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      // On ENTER when an item is selected, use the selected item
      if (currentFocusIndex > -1 && event.key === 'Enter') {
        if (dropdownItems) {
          userInput = dropdownItems[currentFocusIndex].innerText;
          onSelectCallback(userInput);
          userInput = "";
          editableElement.innerText = userInput;
        }
      }
      // On ENTER when there's only one item on the dropdown
      else if (event.key === 'Enter' && dropdownItems.length === 1) {
        userInput = dropdownItems[0].innerText;
        onSelectCallback(userInput);
        userInput = "";
        editableElement.innerText = userInput;
      }
      closeAllLists();
    }
  };
  editableElement.addEventListener('keydown', handleKeydown);

  // Close any open dropdown when clicking outside.
  const _onDocClick = function (event) { closeAllLists(event.target); };
  document.addEventListener("click", _onDocClick);

  // Return a minimal API for cleanup
  return {
    destroy() {
      document.removeEventListener("click", _onDocClick);
      closeAllLists();
      // Remove event listeners from the element
      editableElement.removeEventListener('input', handleInput);
      editableElement.removeEventListener('focus', handleFocus);
      editableElement.removeEventListener('keydown', handleKeydown);
    }
  };
}