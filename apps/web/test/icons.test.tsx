import { render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { IconCheck, IconClose, IconSync, iconPath } from '../src/components/icons';

const require = createRequire(import.meta.url);
const fromPackage = (name: string) =>
  readFileSync(require.resolve(`@material-symbols/svg-400/outlined/${name}.svg`), 'utf8');

describe('Material Symbols Outlined icons (UI-01, gate 2)', () => {
  it.each([
    ['check', IconCheck],
    ['close', IconClose],
    ['sync', IconSync],
  ] as const)(
    '%s is drawn from the package file, decorative and in the text colour',
    (name, Icon) => {
      const { container } = render(<Icon className="text-fg" />);
      const svg = container.querySelector('svg')!;
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      expect(svg).toHaveAttribute('viewBox', '0 -960 960 960');
      expect(svg).toHaveAttribute('fill', 'currentColor');
      expect(svg.querySelector('path')).toHaveAttribute('d', iconPath(fromPackage(name)));
    },
  );

  it('a file that is not a Material Symbols SVG is refused', () => {
    expect(() => iconPath('<svg></svg>')).toThrow();
  });

  it('icons come from SVG files, never an icon web font or a CDN', () => {
    const css = readFileSync('src/styles/tailwind.css', 'utf8');
    expect(css).not.toMatch(/material-symbols|material-icons|fonts\.googleapis/i);
  });
});
