// Accessibility helpers for the Seeker app (docs/ACCESSIBILITY.md, WCAG 2.2 AA).
//
// Everything here is a thin, defensive wrapper over window.CluckUtil (public/cluck-util.js, loaded
// by seeker.html before the app mounts) so a pane never hand-rolls a live region or a focus trap.
// Every call is a safe no-op when CluckUtil is missing — the pinned store bundles carry their own
// copy of cluck-util.js, and an older one must never crash a pane.
import React from "react";
import { t } from "./i18n.js";

function CU() { return typeof window !== "undefined" ? window.CluckUtil : null; }

// Say a result / error / progress change that happens without focus moving (WCAG 4.1.3).
// The message goes through t() first so a translated string is read in the user's language.
export function announce(message, opts) {
  try { const U = CU(); if (U && U.announce) U.announce(t(message), opts || {}); } catch (_) {}
}

// Modal sheets (Confirm, PassGate, the reclaim sheet): focus moves in, Tab is kept inside, Escape
// cancels, everything behind is inert, and focus returns to the opener on close or unmount.
//   const ref = useDialog({ onClose, initialFocus, describedBy, alert });
//   <div ref={ref} ...>
// onClose runs for Escape only; return false from it (via the caller) to keep the sheet open.
// A close caused by the sheet unmounting ("api") never calls it, so there is no double cancel.
export function useDialog(opts) {
  const ref = React.useRef(null);
  const optsRef = React.useRef(opts);
  optsRef.current = opts;
  React.useEffect(() => {
    const el = ref.current;
    const U = CU();
    if (!el || !U || !U.dialog) return undefined;
    const o = optsRef.current || {};
    U.dialog.open(el, {
      alert: !!o.alert,
      initialFocus: o.initialFocus,
      returnFocus: o.returnFocus,
      describedBy: o.describedBy,
      labelledBy: o.labelledBy,
      label: o.label,
      onClose: (reason) => {
        if (reason === "api") return undefined;
        const cur = optsRef.current || {};
        if (cur.onClose) cur.onClose(reason);
        // React unmounts the sheet; the effect cleanup below then closes the helper's record and
        // returns focus. Returning false keeps the helper from closing it a frame early.
        return false;
      },
    });
    return () => { try { U.dialog.close(el); } catch (_) {} };
  }, []);
  return ref;
}

// Focus an element after a render without scrolling it under the sticky chrome. A non-focusable
// target gets tabindex=-1 (kept out of the Tab order).
export function focusEl(el) {
  if (!el) return false;
  try {
    if (!el.hasAttribute("tabindex") && !/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
    return document.activeElement === el;
  } catch (_) { return false; }
}

// Move focus to the first heading under `root` once it has rendered (retried for ~10 frames).
export function focusHeadingSoon(root, selector, done, quiet) {
  let tries = 0;
  (function attempt() {
    const el = (root || document).querySelector(selector || "h1");
    if (el && (quiet || focusEl(el))) { if (done) done(el); return; }
    if (++tries < 12) requestAnimationFrame(attempt); else if (done) done(null);
  })();
}
