/**
 * The topmost modal dialog or drawer that is still open, if any. Radix appends each portal to `<body>`, so the last one
 * opened is the last in the document; one that is closing says `data-state="closed"`.
 */
function topmostOpenDialog(): HTMLElement | undefined {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
    ),
  ].at(-1);
}

/**
 * Focus after a dialog closes: back to what opened it. When that can no longer take the focus (a refresh took it away,
 * it is disabled now, or the browser had not focused it): to the topmost dialog or drawer that is still open, because
 * the page behind a modal is out of reach, and only with none open to the page's `<main>`. So the keyboard is never
 * left on `<body>`. The page does not scroll.
 */
export function returnFocus(opener: Element | null): void {
  if (opener instanceof HTMLElement && opener !== document.body) {
    opener.focus({ preventScroll: true });
    if (document.activeElement === opener) return;
  }
  const target = topmostOpenDialog() ?? document.querySelector<HTMLElement>('main');
  target?.setAttribute('tabindex', '-1');
  target?.focus({ preventScroll: true });
}
