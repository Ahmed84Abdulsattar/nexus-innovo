/**
 * Focus after a dialog closes: back to what opened it, or, when that can no longer take the focus (a refresh took it
 * away, it is disabled now, or the browser had not focused it), to the page's `<main>`, so the keyboard is never left
 * on `<body>`. The page does not scroll.
 */
export function returnFocus(opener: Element | null): void {
  if (opener instanceof HTMLElement && opener !== document.body) {
    opener.focus({ preventScroll: true });
    if (document.activeElement === opener) return;
  }
  const main = document.querySelector<HTMLElement>('main');
  main?.setAttribute('tabindex', '-1');
  main?.focus({ preventScroll: true });
}
