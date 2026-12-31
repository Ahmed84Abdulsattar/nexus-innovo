import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { glassBackdropFor } from '../src/components/map';
import { GlassBackdropContext, GlassPanel } from '../src/components/ui';

describe('GlassPanel (UI-01)', () => {
  it('takes its tint from the map mode: the 2D basemap, or imagery for satellite and 3D', () => {
    expect(glassBackdropFor('2d')).toBe('basemap');
    expect(glassBackdropFor('satellite')).toBe('imagery');
    expect(glassBackdropFor('3d')).toBe('imagery');
  });

  it('reads the backdrop from the map around it, else the basemap; `over` wins', () => {
    render(
      <>
        <GlassPanel aria-label="Alone">a</GlassPanel>
        <GlassBackdropContext.Provider value="imagery">
          <GlassPanel aria-label="Over imagery">b</GlassPanel>
          <GlassPanel aria-label="Forced" over="basemap">
            c
          </GlassPanel>
        </GlassBackdropContext.Provider>
      </>,
    );
    expect(screen.getByLabelText('Alone')).toHaveAttribute('data-over', 'basemap');
    expect(screen.getByLabelText('Over imagery')).toHaveAttribute('data-over', 'imagery');
    expect(screen.getByLabelText('Forced')).toHaveAttribute('data-over', 'basemap');
  });

  it('has no glow: never on a selection or a status', () => {
    render(<GlassPanel aria-label="Panel">x</GlassPanel>);
    expect(screen.getByLabelText('Panel').className).not.toMatch(/glow/);
  });
});
