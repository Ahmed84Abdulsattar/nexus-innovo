import type { Page } from '@playwright/test';

/**
 * Waits until every animation that ends has ended (UI-01 motion): page enters, panel slides, crossfades, view
 * transitions and loading cues. Loops (a spinner, a skeleton sheen) never end, so they are left out. Run it before
 * axe when motion is on, so contrast is never measured halfway through a fade. Animations that start while it
 * waits are waited for too.
 */
export async function settle(page: Page, timeout = 10_000): Promise<void> {
  await page.waitForFunction(
    () =>
      document
        .getAnimations()
        .every(
          (a) =>
            a.playState === 'finished' ||
            a.playState === 'idle' ||
            a.effect?.getComputedTiming().iterations === Infinity,
        ),
    undefined,
    { timeout, polling: 'raf' },
  );
}

/**
 * Text that is still invisible because of opacity (its own or an ancestor's) after the motion settled: it must be
 * none. Hidden-from-everyone parts (aria-hidden, the LiveText wash) are left out.
 */
export async function textLeftAtZeroOpacity(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.trim();
      const parent = node.parentElement;
      if (!text || !parent || parent.closest('[aria-hidden="true"], [hidden], script, style'))
        continue;
      const box = parent.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      let opacity = 1;
      for (let el: Element | null = parent; el; el = el.parentElement) {
        opacity *= Number(getComputedStyle(el).opacity);
      }
      if (opacity < 0.05) out.push(text.slice(0, 60));
    }
    return out;
  });
}
