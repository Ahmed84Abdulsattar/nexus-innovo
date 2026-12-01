import type { EChartsOption } from 'echarts';
import { BarChart, LineChart } from 'echarts/charts';
import { AxisPointerComponent, GridComponent, TooltipComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';

/**
 * The only module that imports ECharts. It is loaded with a dynamic `import()` from TrendChart, so
 * ECharts is a separate chunk: not in the first load and not in the energy page chunk, and fetched
 * only when a trend is drawn (a user without `telemetry.history` never downloads it). Only the parts
 * the trend charts use are registered (line, bar, grid, tooltip, axis pointer; canvas renderer).
 */
echarts.use([
  LineChart,
  BarChart,
  GridComponent,
  TooltipComponent,
  AxisPointerComponent,
  CanvasRenderer,
]);

export interface ChartHandle {
  setOption(option: EChartsOption): void;
  resize(): void;
  dispose(): void;
}

export function createChart(element: HTMLElement): ChartHandle {
  const chart = echarts.init(element, undefined, { renderer: 'canvas' });
  return {
    setOption: (option) => chart.setOption(option, { notMerge: true }),
    resize: () => chart.resize(),
    dispose: () => chart.dispose(),
  };
}
