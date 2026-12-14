/**
 * photographerCombo.js — the companion's ONE photographer combobox (type to search, keyboard and mouse),
 * shared by Event Dump and Divide Photos Between Events so both behave identically. Search ranking is
 * photographerMatch.js; the list is the app's photographer list (registry-backed names) from main.
 *
 * Only a highlighted EXISTING name is ever selected (Enter or click). Typed text alone never selects or
 * creates a photographer; Escape closes the list; leaving the field without choosing restores the
 * confirmed name (the caller re-renders it from main's snapshot).
 *
 * @param {object} o
 * @param {HTMLInputElement} o.input   role="combobox" text input
 * @param {HTMLUListElement} o.list    role="listbox" list (hidden until typing)
 * @param {string} o.idPrefix          option id prefix (unique per combobox in the page)
 * @param {() => string[]} o.getNames  the current photographer list
 * @param {(name: string) => void} o.onChoose  the operator chose an existing name
 * @returns {{ close: () => void, isOpen: () => boolean }}
 */
'use strict';

(function (root) {
  const LIMIT = 50;
  const BLUR_CLOSE_MS = 120;

  function attachPhotographerCombo({ input, list, idPrefix, getNames, onChoose }) {
    const match = root.PhotographerMatch.matchPhotographers;
    let active = -1;
    let matches = [];

    function close() {
      list.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      active = -1;
    }

    function render() {
      matches = match(getNames() || [], input.value, LIMIT);
      if (active >= matches.length) active = matches.length ? 0 : -1;
      const items = matches.map((name, i) => {
        const li = document.createElement('li');
        li.id = `${idPrefix}-${i}`;
        li.className = 'combo-item';
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', i === active ? 'true' : 'false');
        li.textContent = name;
        li.title = name;
        li.addEventListener('mousedown', (e) => { e.preventDefault(); choose(name); });
        return li;
      });
      if (!items.length) {
        const li = document.createElement('li');
        li.className = 'combo-empty';
        li.textContent = input.value.trim() ? 'No photographer matches — check the spelling.' : 'Type part of a name.';
        items.push(li);
      }
      list.replaceChildren(...items);
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      if (active >= 0) {
        input.setAttribute('aria-activedescendant', `${idPrefix}-${active}`);
        const cur = list.querySelector(`#${idPrefix}-${active}`);
        if (cur) cur.scrollIntoView({ block: 'nearest' });
      }
    }

    function choose(name) {
      close();
      input.value = name;
      onChoose(name);
    }

    input.addEventListener('input', () => { active = 0; render(); });
    input.addEventListener('focus', () => { if (input.value.trim()) render(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (list.hidden) render();
        const n = matches.length;
        if (!n) return;
        active = e.key === 'ArrowDown' ? (active + 1) % n : (active - 1 + n) % n;
        render();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        // Only a highlighted EXISTING name is ever selected — typed text alone is not a photographer.
        if (!list.hidden && active >= 0 && matches[active]) choose(matches[active]);
      } else if (e.key === 'Escape') {
        if (!list.hidden) { e.preventDefault(); e.stopPropagation(); close(); }
      }
    });
    input.addEventListener('blur', () => { setTimeout(close, BLUR_CLOSE_MS); });
    return { close, isOpen: () => !list.hidden };
  }

  /**
   * Builds a new combobox (input + list) — for views that render their fields dynamically.
   * @returns {{ wrap: HTMLElement, input: HTMLInputElement, combo: object }}
   */
  function createPhotographerCombo({ value, label, idPrefix, getNames, onChoose, disabled = false }) {
    const wrap = document.createElement('div');
    wrap.className = 'combo';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'text-input';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', `${idPrefix}-list`);
    input.setAttribute('aria-label', label);
    input.placeholder = 'Type to search photographers';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = value || '';
    input.disabled = !!disabled;
    if (value) input.title = value;
    const list = document.createElement('ul');
    list.className = 'combo-list scroll-area';
    list.id = `${idPrefix}-list`;
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    wrap.append(input, list);
    const combo = attachPhotographerCombo({ input, list, idPrefix, getNames, onChoose });
    return { wrap, input, combo };
  }

  const api = { attachPhotographerCombo, createPhotographerCombo };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PhotographerCombo = api;
}(typeof window !== 'undefined' ? window : globalThis));
