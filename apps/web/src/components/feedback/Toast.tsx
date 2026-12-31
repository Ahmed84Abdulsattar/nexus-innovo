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
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setItems((list) => list.filter((item) => item.id !== id));
  }, []);

  const show = useCallback<ShowToast>(
    (message) => {
      const id = next.current++;
      // At most three at a time; the oldest goes first.
      setItems((list) => [...list.slice(-2), { id, message }]);
      timers.current.set(
        id,
        setTimeout(() => dismiss(id), TOAST_MS),
      );
    },
    [dismiss],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const value = useMemo(() => show, [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* The region is always there, so a toast that appears in it is announced. No role: the pages own `status`. */}
      <div
        aria-live="polite"
        data-toasts=""
        className="pointer-events-none fixed right-4 bottom-4 left-4 z-[80] flex flex-col items-end gap-2 sm:left-auto"
      >
        {items.map((item) => (
          <div
            key={item.id}
            data-toast=""
            className="glass pointer-events-auto flex max-w-sm items-center gap-3 rounded-lg py-1 pr-1 pl-4 text-sm text-fg motion-safe:animate-slide-up"
          >
            <CheckIcon className="text-primary" />
            <span className="min-w-0 flex-1 py-2">{item.message}</span>
            <button
              type="button"
              onClick={() => dismiss(item.id)}
              aria-label={`Close: ${item.message}`}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md hover:bg-surface"
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
