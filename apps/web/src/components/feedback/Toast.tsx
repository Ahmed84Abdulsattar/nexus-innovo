import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { IconClose } from '../icons/MaterialIcon';
import { CheckIcon } from '../ui/Spinner';

/** How long a toast stays. Long enough to read; a person can close it sooner. */
export const TOAST_MS = 5000;

type ToastItem = { id: number; message: string };
type ShowToast = (message: string) => void;

const ToastContext = createContext<ShowToast>(() => undefined);

/**
 * A short note that slow work finished away from where the person is looking ("CSV ready"). One polite live
 * region in the app shell (`ToastProvider`), so a toast is read once. Never for errors: those stay inline, next to
 * what failed, until they are understood.
 */
export function useToast(): ShowToast {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const timers = useRef(
    new Map<number, { timer?: ReturnType<typeof setTimeout>; left: number; since: number }>(),
  );
  // Where the keyboard was before it came into a toast, to go back there when the toast closes.
  const returnTo = useRef<HTMLElement | null>(null);
  const region = useRef<HTMLDivElement>(null);

  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current.get(id)?.timer);
    timers.current.delete(id);
    setItems((list) => list.filter((item) => item.id !== id));
  }, []);

  const start = useCallback(
    (id: number) => {
      const entry = timers.current.get(id);
      if (!entry || entry.timer !== undefined) return;
      entry.since = Date.now();
      entry.timer = setTimeout(() => dismiss(id), entry.left);
    },
    [dismiss],
  );

  /** Hover or focus on a toast stops its clock; it goes on from where it was when they leave. */
  const pause = useCallback((id: number) => {
    const entry = timers.current.get(id);
    if (!entry || entry.timer === undefined) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.left = Math.max(1000, entry.left - (Date.now() - entry.since));
  }, []);

  const show = useCallback<ShowToast>(
    (message) => {
      const id = next.current++;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        !region.current?.contains(active)
      ) {
        returnTo.current = active;
      }
      // At most three at a time; the oldest goes first.
      setItems((list) => {
        for (const old of list.slice(0, -2)) {
          clearTimeout(timers.current.get(old.id)?.timer);
          timers.current.delete(old.id);
        }
        return [...list.slice(-2), { id, message }];
      });
      timers.current.set(id, { left: TOAST_MS, since: Date.now() });
      start(id);
    },
    [start],
  );

  const close = useCallback(
    (id: number) => {
      // The close button had the focus: give it back to where the person was, else to the page's main area.
      const inside = region.current?.contains(document.activeElement) ?? false;
      dismiss(id);
      if (!inside) return;
      const target =
        returnTo.current?.isConnected === true
          ? returnTo.current
          : document.querySelector<HTMLElement>('main');
      if (target && !target.hasAttribute('tabindex') && target.tagName === 'MAIN') {
        target.setAttribute('tabindex', '-1');
      }
      target?.focus();
    },
    [dismiss],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
    };
  }, []);

  const value = useMemo(() => show, [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* The region is always there, so a toast that appears in it is announced, once: only the message is read
          (the check is decorative and the close button's name does not repeat the message). No role: the pages
          own `status`. */}
      <div
        ref={region}
        aria-live="polite"
        data-toasts=""
        onFocus={(event) => {
          const from = event.relatedTarget;
          if (from instanceof HTMLElement && !region.current?.contains(from))
            returnTo.current = from;
        }}
        className="pointer-events-none fixed right-4 bottom-4 left-4 z-[80] flex flex-col items-end gap-2 sm:left-auto"
      >
        {items.map((item) => (
          <div
            key={item.id}
            data-toast=""
            onMouseEnter={() => pause(item.id)}
            onMouseLeave={() => start(item.id)}
            onFocus={() => pause(item.id)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) start(item.id);
            }}
            className="glass pointer-events-auto flex max-w-sm items-center gap-3 rounded-lg py-1 pr-1 pl-4 text-sm text-fg motion-safe:animate-slide-up"
          >
            <CheckIcon className="text-fg-secondary" />
            <span className="min-w-0 flex-1 py-2">{item.message}</span>
            <button
              type="button"
              onClick={() => close(item.id)}
              aria-label="Close"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md hover:bg-wash"
            >
              <IconClose className="size-5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
