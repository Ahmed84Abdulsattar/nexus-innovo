import { cn } from '../ui/cn';
import checkSvg from '@material-symbols/svg-400/outlined/check.svg?raw';
import closeSvg from '@material-symbols/svg-400/outlined/close.svg?raw';
import syncSvg from '@material-symbols/svg-400/outlined/sync.svg?raw';

/**
 * Material Symbols Outlined (weight 400), the UI icon set of gate 2, from `@material-symbols/svg-400`. Each icon is
 * imported as its own SVG file (`?raw`), so the bundle holds only the icons that are imported here; there is no icon
 * web font and no CDN. To add one: import its file from `outlined/<name>.svg?raw` and export it below. Icons are
 * decorative (`aria-hidden`): the control or the text next to them says what they mean.
 */

/** The path of a Material Symbols SVG file (one path in a 0 -960 960 960 box). */
export function iconPath(svg: string): string {
  const d = /\sd="([^"]+)"/.exec(svg)?.[1];
  if (!d) throw new Error('Not a Material Symbols SVG');
  return d;
}

type IconProps = { className?: string };

function makeIcon(svg: string, name: string) {
  const d = iconPath(svg);
  function Icon({ className }: IconProps) {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 -960 960 960"
        fill="currentColor"
        data-icon={name}
        className={cn('size-4 shrink-0', className)}
      >
        <path d={d} />
      </svg>
    );
  }
  Icon.displayName = `Icon(${name})`;
  return Icon;
}

export const IconCheck = makeIcon(checkSvg, 'check');
export const IconClose = makeIcon(closeSvg, 'close');
export const IconSync = makeIcon(syncSvg, 'sync');
