import { type HTMLAttributes, type Ref } from 'react';
import { cn } from './cn';

export type GlassPanelProps = HTMLAttributes<HTMLElement> & {
  /** `section` when the panel has a title (give it `aria-label` or `aria-labelledby`), else `div`. */
  as?: 'div' | 'section' | 'aside';
  /** A live or selected panel gets the soft Aqua glow. Never as decoration. */
  glow?: boolean;
  ref?: Ref<HTMLElement>;
};

/**
 * A panel that floats over the map (docs/11 "Glass and glow"): a Slate tint at 90%, a 14 px backdrop blur and an
 * Aqua hairline. The tint is that strong so text on it passes WCAG AA over the brightest imagery under it (pure
 * white; test/glass-contrast.test.ts). A browser without backdrop-filter gets the opaque surface instead.
 * Use it over the map only; on the page canvas use `Card`.
 */
export function GlassPanel({ as = 'div', glow = false, className, ...props }: GlassPanelProps) {
  const Tag = as;
  return (
    <Tag
      data-glass=""
      data-glow={glow || undefined}
      className={cn('glass rounded-lg text-fg', className)}
      {...(props as HTMLAttributes<HTMLElement>)}
    />
  );
}
