"use client";

import { useEffect, type RefObject } from "react";

const controls = 'a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])';

export function useMobileNavigation(
  open: boolean,
  width: string,
  panel: RefObject<HTMLElement | null>,
  trigger: RefObject<HTMLButtonElement | null>,
  close: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const dialog = panel.current;
    if (!dialog) return;
    const media = window.matchMedia(width);
    if (!media.matches) {
      close();
      return;
    }

    // Keep focus and assistive navigation in the open drawer, without affecting
    // the desktop sidebar or disturbing pre-existing inert regions.
    const background: HTMLElement[] = [];
    for (let node: HTMLElement = dialog; node !== document.body && node.parentElement; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling instanceof HTMLElement && sibling !== node && !sibling.inert &&
            !sibling.hasAttribute("data-mobile-navigation-backdrop")) {
          sibling.inert = true;
          background.push(sibling);
        }
      }
    }
    const restore = trigger.current;
    const available = () => Array.from(dialog.querySelectorAll<HTMLElement>(controls))
      .filter(element => element.tabIndex >= 0 && !element.matches(":disabled") &&
        !element.closest("[inert]") && element.getClientRects().length > 0);
    const first = () => dialog.querySelector<HTMLElement>("[data-mobile-navigation-close]") ?? available()[0] ?? dialog;
    first().focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === "Tab") {
        const items = available();
        const focused = items.findIndex(item => item === document.activeElement);
        if (!items.length || focused === -1 || (event.shiftKey ? focused === 0 : focused === items.length - 1)) {
          event.preventDefault();
          (items[event.shiftKey ? items.length - 1 : 0] ?? dialog)?.focus();
        }
      }
    }
    const onViewportChange = () => { if (!media.matches) close(); };
    document.addEventListener("keydown", onKeyDown, true);
    media.addEventListener("change", onViewportChange);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      media.removeEventListener("change", onViewportChange);
      for (const node of background) node.inert = false;
      if (restore?.isConnected && restore.getClientRects().length) restore.focus({ preventScroll: true });
    };
  }, [open, width, panel, trigger, close]);
}
