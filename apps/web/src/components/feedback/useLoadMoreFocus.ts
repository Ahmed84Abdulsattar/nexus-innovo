import { useLayoutEffect, useRef } from 'react';

/** Put this on each item of the list (a row or card), with `tabIndex={-1}`, so focus can land on it. */
export const LOAD_MORE_ITEM = { 'data-load-more-item': '', tabIndex: -1 } as const;

/**
 * Keyboard focus around a "Load more" button (DI-05 QA B5). The button must use `aria-disabled`, not `disabled`, while
 * it loads, so it keeps the focus between pages. After the last page the button is gone: focus then goes to the first
 * item that page brought, or to the list itself, never to `<body>`. Focus the user moved elsewhere is left alone.
 */
export function useLoadMoreFocus<T extends HTMLElement>(count: number, hasMore: boolean) {
  const list = useRef<T>(null);
  /** The number of items when the focused button was pressed; null when there is nothing to do. */
  const pressedAt = useRef<number | null>(null);

  useLayoutEffect(() => {
    const first = pressedAt.current;
    if (first === null) return;
    if (hasMore) {
      if (count > first) pressedAt.current = null;
      return;
    }
    pressedAt.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const items = list.current?.querySelectorAll<HTMLElement>('[data-load-more-item]');
    (items?.[first] ?? list.current)?.focus({ preventScroll: true });
  }, [count, hasMore]);

  return {
    /** The list (`tabIndex={-1}`), where focus goes when the last page brought nothing. */
    list,
    /** Call from the button's click, before asking for the page. */
    pressed: (button: HTMLElement) => {
      pressedAt.current = document.activeElement === button ? count : null;
    },
  };
}
