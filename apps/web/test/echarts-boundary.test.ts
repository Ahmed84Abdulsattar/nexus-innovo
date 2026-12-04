import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

// ECharts stays out of the first load and the page chunks (S5-08, S7-03): one loader module per
// feature imports it for real (docs/11), each loaded lazily. Type-only imports are erased.
const SRC = join(process.cwd(), 'src');
const LOADER = 'features/energy/charts/echarts.ts';
const LOADERS = new Set([LOADER, 'features/explorer/chart/EchartsCanvas.tsx']);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

const sources = () =>
  files(SRC).map((f) => ({
    rel: relative(SRC, f).replaceAll('\\', '/'),
    text: readFileSync(f, 'utf8'),
  }));

it('imports echarts (other than its types) only in the chart loaders', () => {
  const offenders = sources()
    .filter(({ rel }) => !LOADERS.has(rel))
    .filter(({ text }) =>
      text
        .split('\n')
        .some(
          (line) => /from ['"](echarts|zrender)(\/|['"])/.test(line) && !/^import type /.test(line),
        ),
    )
    .map(({ rel }) => rel);
  expect(offenders).toEqual([]);
});

it('loads the chart loader lazily, from TrendChart only', () => {
  const withoutTypeImports = (text: string) => text.replace(/^import type [^;]*;$/gm, '');
  const users = sources()
    .filter(({ rel }) => rel !== LOADER)
    .filter(({ text }) => /['"]\.\/echarts['"]/.test(withoutTypeImports(text)))
    .map(({ rel }) => rel);
  expect(users).toEqual(['features/energy/charts/TrendChart.tsx']);
  expect(readFileSync(join(SRC, 'features/energy/charts/TrendChart.tsx'), 'utf8')).toMatch(
    /import\(['"]\.\/echarts['"]\)/,
  );
});

it('loads the explorer chart loader lazily, from ExplorerChart only', () => {
  const users = sources()
    .filter(({ rel }) => !LOADERS.has(rel))
    .filter(({ text }) => /['"]\.\.\/chart\/EchartsCanvas['"]/.test(text))
    .map(({ rel }) => rel);
  expect(users).toEqual(['features/explorer/components/ExplorerChart.tsx']);
  expect(readFileSync(join(SRC, 'features/explorer/components/ExplorerChart.tsx'), 'utf8')).toMatch(
    /import\(['"]\.\.\/chart\/EchartsCanvas['"]\)/,
  );
});
