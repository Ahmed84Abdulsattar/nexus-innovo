import type { EChartsOption } from 'echarts';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ChartHandle } from './echarts';
import type { ChartColours } from './trendOption';

/** How many series colours tokens.css defines (`--chart-1` ... `--chart-4`). */
const SERIES_TOKENS = 4;

function read(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
}

let cached: { theme: string | undefined; colours: ChartColours } | undefined;

/** The chart colours from tokens.css for the current theme (ECharts draws on a canvas: no CSS vars). */
function snapshot(): ChartColours {
  const theme = document.documentElement.dataset['theme'];
  if (cached?.theme !== theme || cached === undefined) {
    cached = {
      theme,
      colours: {
        series: Array.from({ length: SERIES_TOKENS }, (_, i) => read(`chart-${i + 1}`)),
        text: read('fg'),
        muted: read('fg-muted'),
        grid: read('border'),
        surface: read('surface-raised'),
      },
    };
  }
  return cached.colours;
}

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

/** The current theme's chart colours; updates when the theme switches. */
export function useChartColours(): ChartColours {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * Draws one ECharts option. ECharts is loaded on first use (a separate chunk, see ./echarts), the
 * chart is resized with its box and disposed on unmount. The canvas is labelled as an image; the
 * numbers are also in the data table under the chart.
 */
export function TrendChart({ option, label }: { option: EChartsOption; label: string }) {
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<ChartHandle | null>(null);
  const latest = useRef(option);
  const [failed, setFailed] = useState(false);
  latest.current = option;

  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | undefined;
    import('./echarts')
      .then(({ createChart }) => {
        if (disposed || !element.current) return;
        chart.current = createChart(element.current);
        chart.current.setOption(latest.current);
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(() => chart.current?.resize());
          observer.observe(element.current);
        }
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
      observer?.disconnect();
      chart.current?.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    chart.current?.setOption(option);
  }, [option]);

  if (failed) {
    return (
      <p role="alert" className="text-sm">
        The chart could not be loaded. Reload the page to try again; the numbers are in the table
        below.
      </p>
    );
  }
  return <div ref={element} role="img" aria-label={label} className="h-72 w-full md:h-80" />;
}
