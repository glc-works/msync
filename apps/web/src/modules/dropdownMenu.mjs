/**
 * Wires a button to a `role="menu"` popup: closes on outside press, item choice, Tab and Escape,
 * moves focus with the arrow keys, and keeps `aria-expanded` in step with what is on screen.
 * `onBeforeOpen` runs first, for menus whose items depend on current state.
 */
export function createDropdownMenu(button, menu, { onBeforeOpen } = {}) {
  const isOpen = () => Boolean(menu && !menu.hidden);
  const visibleItems = () =>
    [...menu.querySelectorAll('[role^="menuitem"]')].filter((item) => !item.hidden && !item.disabled);

  function setOpen(open) {
    if (!button || !menu) return;
    if (open) onBeforeOpen?.();
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  }

  function close({ returnFocus = false } = {}) {
    if (!isOpen()) return;
    setOpen(false);
    if (returnFocus) button.focus();
  }

  if (button && menu) {
    button.setAttribute("aria-haspopup", "menu");
    button.addEventListener("click", (ev) => {
      setOpen(!isOpen());
      // detail is 0 when the click came from the keyboard.
      if (isOpen() && ev.detail === 0) visibleItems()[0]?.focus();
    });
    menu.addEventListener("click", (ev) => {
      if (ev.target.closest('[role^="menuitem"]')) close();
    });
    document.addEventListener(
      "pointerdown",
      (ev) => {
        if (!menu.contains(ev.target) && !button.contains(ev.target)) close();
      },
      true,
    );
    // Capture phase, so Escape closes only the menu and not the sheet underneath it.
    document.addEventListener(
      "keydown",
      (ev) => {
        if (!isOpen()) return;
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          close({ returnFocus: true });
          return;
        }
        if (ev.key === "Tab") {
          close({ returnFocus: true });
          return;
        }
        const items = visibleItems();
        const current = items.indexOf(document.activeElement);
        const next = {
          ArrowDown: (current + 1) % items.length,
          ArrowUp: (current <= 0 ? items.length : current) - 1,
          Home: 0,
          End: items.length - 1,
        }[ev.key];
        if (next === undefined) return;
        ev.preventDefault();
        items[next]?.focus();
      },
      true,
    );
  }

  return { close, isOpen };
}
