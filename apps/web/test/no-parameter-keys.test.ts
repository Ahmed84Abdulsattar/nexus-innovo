import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * CLAUDE.md hard rule 3 (and Q72, Q84): the web names no DATOMS parameter key. Which parameter is a
 * load, a generation, a time or a duration comes from the API as data (`energyRole`, `displayFormat`),
 * so no screen picks, hides or formats a value by its key. This guard reads every key of the DATOMS
 * parameter list (`docs/source/datoms-parameters.md`) and fails when one appears in the app code:
 * - any key with an underscore (`mt_power`, `fuel_filling_start_time`) anywhere, comments included;
 * - any key at all (`watt`, `rpm`) as a whole quoted string ('watt', "watt", `watt`).
 * Test data (`src/test/`, the MSW mocks) and the generated `src/api/schema.d.ts` are not app code.
 */
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');
const PARAMETER_LIST = resolve(ROOT, '../../docs/source/datoms-parameters.md');
const SKIP = [join(SRC, 'test'), join(SRC, 'api', 'schema.d.ts')];

/** The keys of the parameter list: the backticked "Key" cell of every table row. */
function parameterKeys(): string[] {
  const keys = new Set<string>();
  for (const line of readFileSync(PARAMETER_LIST, 'utf8').split(/\r?\n/)) {
    const cells = line.split('|').map((cell) => cell.trim());
    const key = /^`([^`]+)`$/.exec(cells[2] ?? '')?.[1];
    if (key) keys.add(key);
  }
  return [...keys];
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (
      SKIP.some(
        (skip) => path === skip || path.startsWith(`${skip}\\`) || path.startsWith(`${skip}/`),
      )
    )
      return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('no DATOMS parameter key in the web app code (hard rule 3)', () => {
  const keys = parameterKeys();
  const files = sourceFiles(SRC);

  it('reads the parameter list and the app sources', () => {
    // The list has hundreds of keys; a broken parse must not make the guard pass silently.
    expect(keys.length).toBeGreaterThan(100);
    expect(keys).toContain('mt_power');
    expect(files.length).toBeGreaterThan(50);
  });

  it('finds no key in the app code', () => {
    const anywhere = keys.filter((key) => key.includes('_'));
    const anywhereRe = new RegExp(
      `(?<![A-Za-z0-9_])(${anywhere.map(escape).join('|')})(?![A-Za-z0-9_])`,
    );
    const quotedRe = new RegExp(`(['"\`])(${keys.map(escape).join('|')})\\1`);
    const found: string[] = [];
    for (const file of files) {
      readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .forEach((line, i) => {
          const hit = anywhereRe.exec(line)?.[1] ?? quotedRe.exec(line)?.[2];
          if (hit) found.push(`${relative(ROOT, file)}:${i + 1} names "${hit}"`);
        });
    }
    expect(found).toEqual([]);
  });

  it('catches a key named in code (the guard itself works)', () => {
    const quotedRe = new RegExp(`(['"\`])(${keys.map(escape).join('|')})\\1`);
    expect(quotedRe.test("keys: ['watt', 'other']")).toBe(true);
    expect(quotedRe.test("const label = 'wattage';")).toBe(false);
  });
});
