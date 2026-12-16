import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  adminProjectSourceCreateSchema,
  type AdminProject,
  type AdminProjectSourceCreate,
  type AdminSourceSite,
} from '@nexus/shared';
import { describeError } from '../../../api/errors';
import { useLinkSource, useSourceSites } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import { Button, ConfirmDialog } from '../../../components/ui';
import { Row } from '../integrations/format';
import { LinkConsequences, SitePosition, SourceText } from '../linking/fields';
import { inputClass } from '../users/shared';
import { describeProjectProblem, ProjectProblemNote } from './problems';
import { useSearchText } from './shared';

const siteText = (site: AdminSourceSite) => `${site.name ?? 'No name'} (${site.externalId})`;

/** Choose a DATOMS site that no project has yet. Only for a person who may read the site list. */
function SitePicker({
  site,
  onChange,
}: {
  site: AdminSourceSite | null;
  onChange: (site: AdminSourceSite | null) => void;
}) {
  const id = useId();
  const search = useSearchText();
  const query = useSourceSites({ status: 'active', linked: 'false', q: search.q }, true);
  const found = query.data?.pages.flatMap((page) => page.items) ?? [];
  // The chosen site stays in the list whatever is searched next.
  const options = site && !found.some((s) => s.id === site.id) ? [site, ...found] : found;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <label htmlFor={`${id}-q`} className="mb-1 block text-sm font-medium">
          Find a site
        </label>
        <input
          id={`${id}-q`}
          type="search"
          dir="auto"
          value={search.text}
          maxLength={100}
          onChange={(event) => search.setText(event.target.value)}
          // Enter searches (the list follows the typing); it must not send the site chosen before.
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.preventDefault();
          }}
          placeholder="Site id or name"
          autoComplete="off"
          className={inputClass}
        />
      </div>
      <div>
        <label htmlFor={`${id}-site`} className="mb-1 block text-sm font-medium">
          DATOMS site
        </label>
        <select
          id={`${id}-site`}
          value={site?.id ?? ''}
          onChange={(event) => onChange(options.find((s) => s.id === event.target.value) ?? null)}
          aria-busy={query.isPending}
          className={inputClass}
        >
          <option value="">{query.isPending ? 'Loading sites…' : 'Choose a site'}</option>
          {options.map((s) => (
            <option key={s.id} value={s.id}>
              {siteText(s)}
            </option>
          ))}
        </select>
        {query.isError ? (
          <p role="alert" className="mt-1 text-sm">
            The sites could not be loaded. {describeError(query.error).message} You can type the id
            instead.
          </p>
        ) : null}
        {query.isSuccess && found.length === 0 ? (
          <p className="mt-1 text-sm text-fg-muted">
            No site without a project matches. If DATOMS has not listed it yet, type its id.
          </p>
        ) : null}
        {query.hasNextPage ? (
          <p className="mt-1 text-sm text-fg-muted">More sites match: narrow the search.</p>
        ) : null}
      </div>
      {site ? (
        <dl className="sm:col-span-2">
          <Row label="Site type">
            <SourceText value={site.siteTypeName} why="The source gave no site type" />
          </Row>
          <Row label="Position">
            <SitePosition latitude={site.latitude} longitude={site.longitude} />
          </Row>
        </dl>
      ) : null}
    </div>
  );
}

/** A typed id or source code, with its rule under it; the rule stands out when the value breaks it. */
function TypedField({
  label,
  rule,
  wrong,
  value,
  maxLength,
  placeholder,
  onChange,
}: {
  label: string;
  rule: string;
  wrong: boolean;
  value: string;
  maxLength: number;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        type="text"
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        aria-invalid={wrong || undefined}
        aria-describedby={`${id}-rule`}
        className={inputClass}
      />
      <p id={`${id}-rule`} className={`mt-1 text-xs ${wrong ? 'font-medium' : 'text-fg-muted'}`}>
        {wrong ? <span aria-hidden="true">! </span> : null}
        {rule}
      </p>
    </div>
  );
}

/**
 * Link a site to the project: from the DATOMS site list where the person may read it, or by typing an id, also one
 * DATOMS has not listed yet. Shown only to a role with all projects (site ids are global).
 */
export function LinkSite({
  project,
  onLinked,
  onCloseAutoFocus,
}: {
  project: AdminProject;
  onLinked: (text: string) => void;
  /** Where the focus goes when the question closes because the site was linked. */
  onCloseAutoFocus: (event: Event) => void;
}) {
  const access = useAccess();
  const canPick = access.allProjects && hasPermission(access, 'admin.integrations');
  const id = useId();
  const link = useLinkSource();
  // No endpoint lists the source systems, so the one this project already uses is the only suggestion.
  const known = [...new Set(project.sources.map((source) => source.sourceSystem))];
  const [way, setWay] = useState<'pick' | 'type'>(canPick ? 'pick' : 'type');
  const [site, setSite] = useState<AdminSourceSite | null>(null);
  const [externalId, setExternalId] = useState('');
  const [sourceSystem, setSourceSystem] = useState(known.length === 1 ? (known[0] ?? '') : '');
  const [feeds, setFeeds] = useState(false);
  const [checked, setChecked] = useState(false);
  // A refused typed field takes the focus, so it and its rule are read and can be fixed at once.
  const form = useRef<HTMLFormElement>(null);
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals > 0) {
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    }
  }, [refusals]);
  const [asking, setAsking] = useState<{
    body: AdminProjectSourceCreate;
    name: string | null;
  } | null>(null);

  const feedTaken = project.sources.some((source) => source.active && source.feedsFields);
  const adminOwned = project.locationOrigin === 'admin' && project.typeOrigin === 'admin';
  const picking = canPick && way === 'pick';
  const parsed = adminProjectSourceCreateSchema.safeParse({
    sourceSystem: picking ? site?.sourceSystem : sourceSystem.trim(),
    externalId: picking ? site?.externalId : externalId.trim(),
    feedsFields: feeds && !feedTaken,
  });
  const wrong = (field: keyof AdminProjectSourceCreate) =>
    checked && !parsed.success && parsed.error.issues.some((issue) => issue.path[0] === field);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (link.isPending) return;
    link.reset();
    setChecked(true);
    if (!parsed.success) {
      setRefusals((n) => n + 1);
      return;
    }
    setAsking({ body: parsed.data, name: picking ? (site?.name ?? null) : null });
  };
  const run = () => {
    if (!asking) return;
    link.mutate(
      { projectId: project.id, body: asking.body },
      {
        onSuccess: () =>
          onLinked(
            `Linked site ${asking.name ?? asking.body.externalId} to ${project.name}. Its equipment that was never in a project joins at the next catalogue run.`,
          ),
      },
    );
  };

  return (
    <form
      ref={form}
      aria-label="Link a site"
      onSubmit={submit}
      noValidate
      className="flex flex-col gap-4"
    >
      {canPick ? (
        <fieldset className="flex flex-wrap gap-x-6">
          <legend className="mb-1 text-sm font-medium">Which site</legend>
          {(['pick', 'type'] as const).map((value) => (
            <label key={value} className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="radio"
                name={`${id}-way`}
                checked={way === value}
                onChange={() => {
                  setWay(value);
                  setChecked(false);
                  link.reset();
                }}
                className="size-5"
              />
              {value === 'pick' ? 'Choose from the DATOMS sites' : 'Type a site id'}
            </label>
          ))}
        </fieldset>
      ) : null}
      {picking ? (
        <div>
          <SitePicker site={site} onChange={setSite} />
          {checked && site === null ? (
            <p role="alert" className="mt-1 text-sm font-medium">
              <span aria-hidden="true">! </span>Choose a site.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <TypedField
            label="Site id"
            rule="Exactly as the source writes it: letters, digits and . _ : - only. The source need not have listed it yet."
            wrong={wrong('externalId')}
            value={externalId}
            maxLength={200}
            onChange={setExternalId}
          />
          <TypedField
            label="Source system"
            rule="Its code in Nexus, in small letters."
            wrong={wrong('sourceSystem')}
            value={sourceSystem}
            maxLength={50}
            placeholder="For example datoms"
            onChange={setSourceSystem}
          />
        </div>
      )}
      <div>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={feeds && !feedTaken}
            disabled={feedTaken}
            onChange={(event) => setFeeds(event.target.checked)}
            aria-describedby={`${id}-feeds`}
            className="size-5 shrink-0"
          />
          Let this site fill the position and type of the project
        </label>
        <p id={`${id}-feeds`} className="text-xs text-fg-muted">
          {feedTaken
            ? 'Another site of this project already does. Only one can.'
            : adminOwned
              ? 'An administrator set both, so DATOMS does not change them, with or without this.'
              : 'Only for what no administrator has set.'}
        </p>
      </div>
      <div>
        <Button type="submit">Link this site</Button>
      </div>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => {
          if (open) return;
          setAsking(null);
          link.reset();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
        title="Link this site?"
        confirmLabel="Link site"
        pending={link.isPending}
        onConfirm={run}
        description={
          asking ? (
            <>
              <p>
                {asking.name ? (
                  <>
                    <strong>
                      <bdi>{asking.name}</bdi>
                    </strong>{' '}
                    with site id{' '}
                  </>
                ) : (
                  'The site with id '
                )}
                <strong>{asking.body.externalId}</strong> ({asking.body.sourceSystem}) will be
                linked to{' '}
                <strong>
                  <bdi>{project.name}</bdi>
                </strong>
                .
              </p>
              <LinkConsequences />
            </>
          ) : null
        }
        error={
          link.isError ? (
            <ProjectProblemNote problem={describeProjectProblem(link.error, 'link')} />
          ) : null
        }
      />
    </form>
  );
}
