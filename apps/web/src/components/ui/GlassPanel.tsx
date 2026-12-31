import { type HTMLAttributes, type Ref } from 'react';
import { cn } from './cn';

export type GlassPanelProps = HTMLAttributes<HTMLElement> & {
  /** `section` when the panel has a title (give it `aria-label` or `aria-labelledby`), else `div`. */
  as?: 'div' | 'section' | 'aside';
  /** A live or selected panel gets the soft Aqua glow. Never as decoration. */
  glow?: boolean;
  /** What the panel floats over: the dark basemap (default) or satellite imagery, which needs the denser tint. */
  over?: 'basemap' | 'satellite';
  ref?: Ref<HTMLElement>;
};

/**
 * A panel that floats over the map (docs/11 "Glass and glow"): a Slate tint at 78% over the dark basemap, or at 88%
 * over satellite imagery (`over="satellite"`), a 20 px backdrop blur and a faint white hairline. Each tint keeps
 * text at WCAG AA over the brightest thing under it: the basemap's labels, or white imagery
 * (test/glass-contrast.test.ts). A browser without backdrop-filter gets the opaque surface instead.
 * Use it over the map only; on the page canvas use `Card`.
 */
export function GlassPanel({
  as = 'div',
  glow = false,
  over = 'basemap',
  className,
  ...props
}: GlassPanelProps) {
  const Tag = as;
  return (
    <Tag
      data-glass=""
      data-glow={glow || undefined}
      data-over={over}
      className={cn('glass rounded-lg text-fg', className)}
      {...(props as HTMLAttributes<HTMLElement>)}
    />
  );
}
