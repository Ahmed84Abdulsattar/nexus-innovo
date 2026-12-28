import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { repeatedPeriodScans, repeatedProjectScans, sharedBuffers } from './helpers/plan-checks.js';

/**
 * The plan checks of `events-perf.test.ts`, on plans recorded in CI (P1-FLAKE-FIX). No database is needed.
 *  - `unread-count-periods-rescanned.txt`: the bad plan (run 51583039323). The unread count had a window bound on
 *    `event_read`, every bell event was read one by one, and 60 unread events arrived after ANALYZE. The planner
 *    expected 1 row after the anti join and scanned the 5,000 periods once per event (`loops=60`).
 *  - `unread-count-hash-joins.txt`: the good plan of today's statement (run 51588718968): the periods are read once,
 *    into a hash.
 */
const fixture = (name: string): string[] =>
  readFileSync(new URL(`./fixtures/plans/${name}`, import.meta.url), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l !== '');

describe('plan checks', () => {
  const bad = fixture('unread-count-periods-rescanned.txt');
  const good = fixture('unread-count-hash-joins.txt');

  it('finds the periods scanned once per event in the recorded bad plan', () => {
    const found = repeatedPeriodScans(bad);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^-> {2}Seq Scan on asset_project_period pp .* loops=60\)$/);
  });

  it('finds nothing in the recorded good plan (the periods are scanned once)', () => {
    expect(good.some((l) => /Seq Scan on asset_project_period pp .* loops=1\)/.test(l))).toBe(true);
    expect(repeatedPeriodScans(good)).toEqual([]);
  });

  it('finds the projects scanned once per event (the recorded bad plan has that too)', () => {
    const found = repeatedProjectScans(bad);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^-> {2}Seq Scan on project pr .* loops=60\)$/);
    expect(repeatedProjectScans(good)).toEqual([]);
    // The scan that fills a hashed SubPlan runs once per scan node that uses it (here two partitions): not counted.
    const scan = (loops: number) =>
      `      ->  Seq Scan on project lp_1  (cost=0.00..15.10 rows=510 width=16) (actual time=0.005..0.071 rows=510 loops=${String(loops)})`;
    expect(
      repeatedProjectScans([
        '  ->  Bitmap Heap Scan on event_p202611 e_6  (actual time=0.610..3.144 rows=2400 loops=1)',
        '        Filter: ((project_id IS NOT NULL) AND ((hashed SubPlan 2) IS TRUE))',
        '        SubPlan 2',
        scan(2),
      ]),
    ).toEqual([]);
    // A SubPlan that is not hashed (written here in the shape PostgreSQL 16 prints it): the projects are scanned
    // once into a Materialize, and that copy is walked once per period. The Materialize is what is counted.
    const notHashed = [
      '  ->  Seq Scan on asset_project_period pp  (cost=0.00..178117.00 rows=10000 width=48) (actual time=0.031..412.118 rows=20000 loops=1)',
      '        Filter: ((project_id IS NOT NULL) AND ((SubPlan 1) IS TRUE))',
      '        Rows Removed by Filter: 40',
      '        SubPlan 1',
      '          ->  Materialize  (cost=0.00..17.65 rows=510 width=16) (actual time=0.000..0.009 rows=255 loops=20040)',
      '                ->  Seq Scan on project lp  (cost=0.00..15.10 rows=510 width=16) (actual time=0.004..0.060 rows=510 loops=1)',
    ];
    const found2 = repeatedProjectScans(notHashed);
    expect(found2).toHaveLength(1);
    expect(found2[0]).toMatch(/^-> {2}Materialize .* loops=20040\)$/);
  });

  it('reads the shared buffers of the whole statement: hit, read, or both', () => {
    expect(sharedBuffers(good)).toBe(76_856);
    // 60 rescans of a 52-page table are 3,000 pages: too few for a buffer limit. The shape check is what catches it.
    expect(sharedBuffers(bad)).toBe(79_902);
    expect(
      sharedBuffers(['Aggregate (actual rows=1 loops=1)', '  Buffers: shared hit=7 read=5']),
    ).toBe(12);
    expect(sharedBuffers(['Aggregate (actual rows=1 loops=1)', '  Buffers: shared read=5'])).toBe(
      5,
    );
    expect(
      sharedBuffers([
        'Aggregate (actual rows=1 loops=1)',
        '  Buffers: shared hit=10 read=2 written=1, temp read=9',
        '  ->  Seq Scan on t (actual rows=1 loops=1)',
        '        Buffers: shared hit=4',
      ]),
    ).toBe(12);
    expect(sharedBuffers(['Result (actual rows=1 loops=1)'])).toBeNull();
  });

  // Hand-written shapes (PostgreSQL's layout), for the cases no recorded plan has.
  it('finds a Materialize over the period scan that is read once per event', () => {
    const plan = [
      'Aggregate (actual time=1.0..1.0 rows=1 loops=1)',
      '  ->  Nested Loop (actual time=0.1..9.0 rows=60 loops=1)',
      '        Join Filter: (e.asset_id = pp.asset_id)',
      '        Rows Removed by Join Filter: 299940',
      '        ->  Hash Anti Join (actual time=0.1..1.0 rows=60 loops=1)',
      '        ->  Materialize (actual time=0.000..0.2 rows=5000 loops=60)',
      '              ->  Seq Scan on asset_project_period pp (actual time=0.0..0.5 rows=5000 loops=1)',
      '                    Filter: (project_id IS NOT NULL)',
    ];
    expect(repeatedPeriodScans(plan)).toEqual([
      '->  Materialize (actual time=0.000..0.2 rows=5000 loops=60)',
    ]);
  });

  it('finds that Materialize through the nodes between it and the scan, and stops at a join', () => {
    const through = [
      'Aggregate (actual time=1.0..1.0 rows=1 loops=1)',
      '  ->  Nested Loop (actual time=0.1..9.0 rows=60 loops=1)',
      '        ->  Hash Anti Join (actual time=0.1..1.0 rows=60 loops=1)',
      '        ->  Materialize (actual time=0.000..0.2 rows=5000 loops=60)',
      '              ->  Sort (actual time=0.9..1.0 rows=5000 loops=1)',
      '                    Sort Key: pp.asset_id',
      '                    ->  Subquery Scan on x (actual time=0.0..0.8 rows=5000 loops=1)',
      '                          ->  Seq Scan on asset_project_period pp (actual time=0.0..0.5 rows=5000 loops=1)',
    ];
    expect(repeatedPeriodScans(through)).toEqual([
      '->  Materialize (actual time=0.000..0.2 rows=5000 loops=60)',
    ]);
    // The Materialize holds a join result here: the periods went into a hash once, which is the good shape.
    const behindJoin = [
      'Aggregate (actual time=1.0..1.0 rows=1 loops=1)',
      '  ->  Nested Loop (actual time=0.1..9.0 rows=60 loops=1)',
      '        ->  Seq Scan on project pr (actual time=0.0..0.0 rows=110 loops=1)',
      '        ->  Materialize (actual time=0.0..0.2 rows=60 loops=110)',
      '              ->  Hash Join (actual time=0.1..1.0 rows=60 loops=1)',
      '                    ->  Seq Scan on event_p202612 e (actual time=0.0..9.0 rows=97585 loops=1)',
      '                    ->  Hash (actual time=1.0..1.0 rows=5000 loops=1)',
      '                          ->  Seq Scan on asset_project_period pp (actual time=0.0..0.5 rows=5000 loops=1)',
    ];
    expect(repeatedPeriodScans(behindJoin)).toEqual([]);
  });

  it('accepts one scan into a hash, a Materialize read once, an index scan per event, and other tables', () => {
    const plan = [
      'Aggregate (actual time=1.0..1.0 rows=1 loops=1)',
      '  ->  Nested Loop (actual time=0.1..9.0 rows=60 loops=1)',
      '        ->  Hash Join (actual time=0.1..1.0 rows=60 loops=1)',
      '              ->  Seq Scan on event_p202612 e (actual time=0.0..9.0 rows=97585 loops=1)',
      '              ->  Hash (actual time=1.0..1.0 rows=5000 loops=1)',
      '                    ->  Seq Scan on asset_project_period pp (actual time=0.0..0.5 rows=5000 loops=1)',
      '        ->  Materialize (actual time=0.0..0.2 rows=5000 loops=1)',
      '              ->  Seq Scan on asset_project_period pp_1 (actual time=0.0..0.5 rows=5000 loops=1)',
      '        ->  Index Scan using asset_project_period_asset_idx on asset_project_period pp_2 (actual time=0.0..0.0 rows=1 loops=60)',
      '        ->  Seq Scan on project pr (actual time=0.0..0.0 rows=110 loops=60)',
      '        ->  Seq Scan on asset_project_period pp_3 (never executed)',
      '        ->  Materialize (actual time=0.0..0.0 rows=110 loops=60)',
      '              ->  Seq Scan on project pr_1 (actual time=0.0..0.0 rows=110 loops=1)',
    ];
    expect(repeatedPeriodScans(plan)).toEqual([]);
  });
});
