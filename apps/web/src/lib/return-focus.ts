/**
 * Focus after a dialog closes: back to the button that opened it, or, when a refresh took that button away, to the
 * page's `<main>`, so the keyboard is never left on `<body>`.
 */
export function returnFocus(opener: HTMLElement | null): void {
  if (opener?.isConnected) {
    opener.focus();
    return;
  }
  const main = document.querySelector<HTMLElement>('main');
  main?.setAttribute('tabindex', '-1');
  main?.focus({ preventScroll: true });
}
