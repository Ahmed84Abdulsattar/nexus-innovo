import type { ModelSourceConnector, RequestBudget } from '@nexus/connectors-core';
import type { Database } from '@nexus/db';
import type { BimSourceSyncWarning, SyncNotShownItem } from '@nexus/shared';
import type { JobRunContext } from '../../common/job-runner.js';
import type { BimSourceSettings } from './bim-source-settings.js';

/**
 * The model source of the worker: a connector of the core interface, and its request budget when it has one. The
 * job knows no vendor. `packages/connectors/autodesk-forma` (P2-29) gives both; until it is wired, no source is
 * provided and the job is not registered.
 */
export interface ModelSource {
  connector: ModelSourceConnector;
  /**
   * The connector's own budget, one set of limits per endpoint class (docs/07b section 4). The CONNECTOR asks it
   * before every request; the job only sets the share (`bim.source_budget_share`) at the start of a run, and keeps
   * the counts over a restart (`integration.cursor`). A call the budget refuses rejects with
   * `RequestBudgetExceededError`: the job stops that part and goes on at a later run.
   */
  budget?: Pick<RequestBudget, 'setShare' | 'snapshot' | 'restore'>;
  /**
   * Tells the connector how long a request may wait for room in the budget from now on (the Autodesk connector's
   * `setMaxBudgetWaitMs`). The job calls it before every read: about a minute, and never more than the run has
   * left. Without it the connector never waits, and a refused request cuts that part of the run.
   */
  setBudgetWait?: (maxWaitMs: number) => void;
  /**
   * P2-OSS: the project list and the walks of the linked projects are due at EVERY run, not daily and every
   * `bim.source_linked_walk_hours`. For a source whose listing is cheap and whose uploads must show soon (the Forge
   * buckets: one list request per 100 objects of a bucket), so a model uploaded under a job number is found within
   * one run. Default false (Forma: its folder walks are the expensive part).
   */
  readEveryRun?: boolean;
}

/** Injection token of the model source. Not provided (or null), or no steps: `bim-source-sync` does not start. */
export const MODEL_SOURCE = Symbol('MODEL_SOURCE');

/**
 * EXTENSION POINTS of `bim-source-sync`: steps that other tasks add to a run. The job itself only copies what the
 * source lists (projects, folders, files, versions). The order of one run is fixed:
 *
 *   1. the project list            (daily)                         this job
 *   2. `link`                      (every run)                     P2-50: links projects by their key (Q490), and
 *                                                                  marks the files it knows (the rule of Q491)
 *   3. the folder walks            (LINKED projects only, Q701: every `bim.source_linked_walk_hours`, daily, when
 *                                   asked; at most `WALK_RUN_SHARE` of the run, Q700)            this job
 *   4. `markTracked`               (every run)                     P2-50: marks the files the walks found
 *   5. the version lists           (every run, tracked files)      this job
 *   6. `afterVersions`, in order   (every run)                     P2-39: manifest state, sheets, views and levels;
 *                                                                  then P2-50: models, versions, buildings, levels;
 *                                                                  P2-51's zones last
 *
 * So a project that step 2 links is walked by step 3 of the same run, a file that step 4 marks is polled by step 5,
 * and step 6 sees its new versions at once. The production list, in this order, is `createBimSourceSyncSteps`
 * (`bim-source-sync-steps.factory.ts`).
 *
 * A step:
 * - writes with the worker's column grants (`@nexus/db`: `BimSourceItemWorkerUpdate` for `tracked`,
 *   `BimSourceViewWorkerInsert`, `BimSourceLevelWorkerInsert`, `BimSourceVersionWorkerUpdate` for
 *   `derivative_state`), in short transactions with a statement timeout, and never deletes;
 * - makes every outbound call inside `run.call(fn, context.callOptions(...))` and stops when `run.signal` aborts,
 *   keeping what is complete;
 * - lets a `RequestBudgetExceededError` through, or returns `cut: true`: the step is recorded as cut and runs again
 *   at the next run. It is not a failure;
 * - never depends on the number of users (hard rule 4) and names no project, folder or file (hard rule 3).
 *
 * A step that throws anything else is recorded (`step_failed`) and the run goes on with the next part.
 */
export interface BimSourceSyncStep {
  /** A fixed code, lower case (`[a-z0-9_-]`, at most 64 characters): it goes into `sync_run.details`. */
  readonly name: string;
  run(context: BimSourceStepContext): Promise<BimSourceStepResult>;
}

export interface BimSourceStepContext {
  /** The worker's database (role `nexus_worker`). */
  readonly db: Database;
  readonly connector: ModelSourceConnector;
  /** `core.source_system.code` of the source: the catalogue rows of this run carry it. */
  readonly sourceSystem: string;
  /** The run: its signal, its time limit and `call` (one outbound call with a timeout). */
  readonly run: JobRunContext;
  /** The settings this run read. */
  readonly settings: BimSourceSettings;
  /** When the run started, on the job's clock. Use it for `retired_at` and the like. */
  readonly startedAt: Date;
  /**
   * The options of ONE outbound call, as the job itself makes them: call it right before every `run.call(...)`.
   * It tells the connector how long a request may wait for room in the budget (about a minute, never more than
   * the run has left) and returns the call's timeout: `baseTimeoutMs` (one read without that wait; the job's own
   * page timeout when omitted) plus the wait. `budgetWaitMs` is that wait, for the record: whether a call
   * was stopped by the budget is told by the error of the read itself (`RequestBudgetExceededError`), never by
   * this number.
   */
  callOptions(baseTimeoutMs?: number): { timeoutMs: number; budgetWaitMs: number };
}

export interface BimSourceStepResult {
  /** Rows read from the source or the catalogue (count only). */
  read: number;
  /** Rows written (count only). */
  written: number;
  /** HTTP requests the step made, when it knows. */
  calls?: number;
  /**
   * True when the step stopped early (budget, time) and has more to do at the next run. The run records a
   * `step_cut` warning, so it is `partial` (Q705).
   */
  cut?: boolean;
  /**
   * Why it was cut, when the step knows. Left out: `time_limit` when the run's time is up, `budget` otherwise (a
   * step stops early by itself only when the source's budget refused a read).
   */
  cutReason?: 'budget' | 'time_limit';
  /**
   * What this step could not show, and why (ADR 0026): its FULL current list, not only what changed in this run.
   * The job puts the lists of all steps together, in a fixed order, cuts them to `SYNC_NOT_SHOWN_MAX` lines and
   * stores them in the run's details. A step that has no such list leaves it out.
   */
  notShown?: readonly SyncNotShownItem[];
  /**
   * Warnings of the step for the run's details (P2-50: `model_files_failed`, `source_project_ambiguous`). A run with
   * a warning is `partial`, so integration health shows it.
   */
  warnings?: readonly BimSourceSyncWarning[];
}

export interface BimSourceSyncSteps {
  /**
   * P2-50. Runs after the project list and before the folder walks: only a project linked to a Nexus project is
   * walked (Q701), so a project linked here is walked in the same run.
   */
  link?: BimSourceSyncStep;
  /** P2-50. Runs after the folder walks and before the version lists. */
  markTracked?: BimSourceSyncStep;
  /** P2-39 and later. Run after the version lists, in this order. */
  afterVersions?: readonly BimSourceSyncStep[];
}

/**
 * Injection token of the steps (`createBimSourceSyncSteps`). Not provided: the job is not registered, as without a
 * model source.
 */
export const BIM_SOURCE_SYNC_STEPS = Symbol('BIM_SOURCE_SYNC_STEPS');
