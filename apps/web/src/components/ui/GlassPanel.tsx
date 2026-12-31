import { createContext, useContext, type HTMLAttributes, type Ref } from 'react';
import { cn } from './cn';

/** What a glass panel floats over: the dark 2D basemap, or imagery (satellite and 3D), which needs the denser tint. */
export type GlassBackdrop = 'basemap' | 'imagery';

/** Set by `MapView` from its mode, so every glass panel over a map gets the right tint without a prop. */
export const GlassBackdropContext = createContext<GlassBackdrop | null>(null);

export type GlassPanelProps = HTMLAttributes<HTMLElement> & {
  /** `section` when the panel has a title (give it `aria-label` or `aria-labelledby`), else `div`. */
  as?: 'div' | 'section' | 'aside';
  /** Overrides the backdrop the map says it is drawing (`GlassBackdropContext`); `basemap` outside a map. */
  over?: GlassBackdrop;
  ref?: Ref<HTMLElement>;
};

/**
 * A panel that floats over the map (docs/11 "Glass and glow"): a Slate tint at 78% over the dark 2D basemap and at
 * 88% over satellite and 3D imagery, a 20 px backdrop blur and a faint white hairline; 92% without blur while the
 * map moves. Each tint keeps the text at WCAG AA over the brightest thing under it: the tinted basemap's label
 * colour, or white imagery (test/glass-contrast.test.ts). Text on glass is `fg` or `fg-secondary`, never
 * `fg-muted`. A browser without backdrop-filter gets the opaque surface instead. Over the map only; on the page
 * canvas use `Card`. No glow: a panel is never lit up because it is selected.
 */
export function GlassPanel({ as = 'div', over, className, ...props }: GlassPanelProps) {
  const backdrop = useContext(GlassBackdropContext);
  const Tag = as;
  return (
    <Tag
      data-glass=""
      data-over={over ?? backdrop ?? 'basemap'}
      className={cn('glass rounded-lg text-fg', className)}
      {...(props as HTMLAttributes<HTMLElement>)}
    />
  );
}
