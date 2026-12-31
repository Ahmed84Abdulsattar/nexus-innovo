import { act, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  enterKeyframes,
  fadeInKeyframes,
  LiveValue,
  playPageEnter,
  slideInKeyframes,
  targetPath,
} from '../src/components/motion';
import { CUE_DELAY_MS, EASE, MOTION_MS, RISE_PX, STAGGER_MS } from '../src/styles/motion';

const tokens = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');
const token = (name: string) => tokens.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1]?.trim();

/** Stubs matchMedia so `(prefers-reduced-motion: reduce)` answers `reduced`. */
function setReducedMotion(reduced: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: reduced && query.includes('reduce'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

const animate = vi.fn(() => ({}) as Animation);
afterEach(() => {
  vi.unstubAllGlobals();
  animate.mockClear();
  delete (Element.prototype as Partial<Element>).animate;
});
function stubAnimate() {
  Element.prototype.animate = animate as unknown as Element['animate'];
}

/** Every CSS property a list of keyframes animates. */
const animated = (frames: Keyframe[]) =>
  new Set(frames.flatMap((f) => Object.keys(f).filter((k) => k !== 'offset' && k !== 'easing')));

describe('motion tokens', () => {
  it('styles/motion.ts mirrors tokens.css', () => {
    expect(token('motion-fast')).toBe(`${MOTION_MS.fast}ms`);
    expect(token('motion-base')).toBe(`${MOTION_MS.base}ms`);
    expect(token('motion-slow')).toBe(`${MOTION_MS.slow}ms`);
    expect(token('motion-slower')).toBe(`${MOTION_MS.slower}ms`);
    expect(token('motion-stagger')).toBe(`${STAGGER_MS}ms`);
    expect(token('motion-rise')).toBe(`${RISE_PX}px`);
    expect(token('ease-out-quart')).toBe(EASE.outQuart);
    expect(token('ease-out-expo')).toBe(EASE.outExpo);
    expect(token('ease-in')).toBe(EASE.in);
    expect(token('ease-move')).toBe(EASE.move);
    expect(token('cue-delay')).toBe(`${CUE_DELAY_MS}ms`);
  });

  it('the easings have no overshoot (no bounce)', () => {
    for (const curve of Object.values(EASE)) {
      const [x1, y1, x2, y2] = curve.match(/[\d.]+/g)!.map(Number) as [
        number,
        number,
        number,
        number,
      ];
      for (const v of [x1, y1, x2, y2]) expect(v).toBeGreaterThanOrEqual(0);
      for (const v of [x1, y1, x2, y2]) expect(v).toBeLessThanOrEqual(1);
    }
  });
});

describe('keyframes animate transform and opacity only', () => {
  it.each([
    ['page enter, forward', enterKeyframes('forward', false)],
    ['page enter, back', enterKeyframes('back', false)],
    ['fade in', fadeInKeyframes(false)],
    ['slide from the right', slideInKeyframes('right', false)],
    ['slide from the bottom', slideInKeyframes('bottom', false)],
  ])('%s', (_name, frames) => {
    for (const property of animated(frames)) expect(['opacity', 'transform']).toContain(property);
  });

  it('Back reverses the direction of the rise', () => {
    expect(enterKeyframes('forward', false)[0]?.transform).toBe(`translateY(${RISE_PX}px)`);
    expect(enterKeyframes('back', false)[0]?.transform).toBe(`translateY(-${RISE_PX}px)`);
  });
});

describe('reduced motion', () => {
  it('has no keyframes at all, so nothing moves', () => {
    expect(enterKeyframes('forward', true)).toEqual([]);
    expect(enterKeyframes('back', true)).toEqual([]);
    expect(fadeInKeyframes(true)).toEqual([]);
    expect(slideInKeyframes('right', true)).toEqual([]);
  });

  function page() {
    const root = document.createElement('div');
    root.innerHTML = '<main><header>Title</header><section>A</section><section>B</section></main>';
    document.body.append(root);
    return root;
  }

  it('a page enter runs no animation with reduced motion', () => {
    stubAnimate();
    setReducedMotion(true);
    playPageEnter(page(), 'forward');
    expect(animate).not.toHaveBeenCalled();
  });

  it('without it, the sections rise in 40 ms apart, transform and opacity only', () => {
    stubAnimate();
    setReducedMotion(false);
    playPageEnter(page(), 'forward');
    expect(animate).toHaveBeenCalledTimes(3);
    const calls = animate.mock.calls as unknown as [Keyframe[], KeyframeAnimationOptions][];
    expect(calls.map(([, options]) => options.delay)).toEqual([0, STAGGER_MS, 2 * STAGGER_MS]);
    for (const [frames] of calls) {
      for (const property of animated(frames)) expect(['opacity', 'transform']).toContain(property);
    }
  });

  it('the stagger stops at 6 steps', () => {
    stubAnimate();
    setReducedMotion(false);
    const root = document.createElement('div');
    root.innerHTML = `<main>${'<section>x</section>'.repeat(9)}</main>`;
    playPageEnter(root, 'forward');
    const delays = (animate.mock.calls as unknown as [Keyframe[], KeyframeAnimationOptions][]).map(
      ([, o]) => o.delay,
    );
    expect(Math.max(...(delays as number[]))).toBe(5 * STAGGER_MS);
  });

  it('a LiveValue change moves nothing with reduced motion (only the highlight fades)', () => {
    stubAnimate();
    setReducedMotion(true);
    const { rerender } = render(<LiveValue>12 kW</LiveValue>);
    rerender(<LiveValue>15 kW</LiveValue>);
    const calls = animate.mock.calls as unknown as [Keyframe[], KeyframeAnimationOptions][];
    for (const [frames] of calls) expect(animated(frames).has('transform')).toBe(false);
  });

  it('CSS: every moving utility is switched off under prefers-reduced-motion', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/tailwind.css'), 'utf8');
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const selector of [
      '::view-transition-group(*)',
      '.skeleton::after',
      '.spin',
      '.progress-indeterminate',
    ]) {
      expect(reduced).toContain(selector);
    }
    // Enter animations are only ever applied behind `motion-safe:`.
    const sources = ['src/components/ui/SidePanel.tsx', 'src/components/ui/ConfirmDialog.tsx'];
    for (const file of sources) {
      const text = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(text.match(/(?<!motion-safe:)\banimate-(?:slide|fade)/g) ?? [], file).toEqual([]);
    }
  });
});

describe('LiveValue', () => {
  it('shows the new value at once and never an in-between number (no counting)', () => {
    vi.useFakeTimers();
    stubAnimate();
    setReducedMotion(false);
    const seen = new Set<string>();
    const { container, rerender } = render(<LiveValue>12</LiveValue>);
    const observer = new MutationObserver(() => seen.add(container.textContent ?? ''));
    observer.observe(container, { subtree: true, childList: true, characterData: true });
    rerender(<LiveValue>15</LiveValue>);
    expect(container).toHaveTextContent(/^15$/);
    act(() => vi.advanceTimersByTime(2000));
    observer.disconnect();
    vi.useRealTimers();
    expect(container).toHaveTextContent(/^15$/);
    expect([...seen].filter((text) => text !== '15')).toEqual([]);
  });

  it('highlights only when the value changed, not on the first render or a same-value refresh', () => {
    stubAnimate();
    setReducedMotion(false);
    const { rerender } = render(<LiveValue>12</LiveValue>);
    expect(animate).not.toHaveBeenCalled();
    rerender(<LiveValue>12</LiveValue>);
    expect(animate).not.toHaveBeenCalled();
    rerender(<LiveValue>13</LiveValue>);
    const calls = animate.mock.calls as unknown as [Keyframe[], KeyframeAnimationOptions][];
    expect(calls.length).toBeGreaterThan(0);
    for (const [frames] of calls) {
      for (const property of animated(frames)) expect(['opacity', 'transform']).toContain(property);
    }
  });

  it('keeps the value readable: no live region, the highlight hidden from screen readers', () => {
    render(<LiveValue>412.5 kW</LiveValue>);
    const value = screen.getByText('412.5 kW');
    expect(value.closest('[aria-live]')).toBeNull();
    expect(
      value.closest('[data-live-value]')?.querySelector('[aria-hidden="true"]'),
    ).not.toBeNull();
  });
});

describe('view transitions: only a change of page runs one', () => {
  const base = 'http://localhost/projects/1?asset=2';
  it.each([
    ['?asset=3', null],
    ['#top', null],
    ['', null],
    ['/explorer', '/explorer'],
    ['/projects/1/energy?range=week', '/projects/1/energy'],
  ])('%s', (to, path) => {
    expect(targetPath(to, base)).toBe(path);
  });
  it('an object without a pathname keeps the page', () => {
    expect(targetPath({ search: '?q=a' }, base)).toBeNull();
    expect(targetPath({ pathname: '/admin' }, base)).toBe('/admin');
  });
});
