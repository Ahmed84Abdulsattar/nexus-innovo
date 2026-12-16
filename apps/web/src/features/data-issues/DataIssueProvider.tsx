import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { myDataIssuesKey, receivedDataIssuesKey, useAccessCacheGuard } from '../../api/queries';
import { hasPermission, useAccess } from '../../auth';
import { DraftStore, NoteDraftsContext } from './drafts';
import { ReportContext, subjectKey, type OpenReport, type ReportTarget } from './report';
import { ReportDataIssueDialog } from './ReportDataIssueDialog';

/**
 * The one "Report a data issue" dialog of the app, above the pages (AppShell). It does not live in the row or panel
 * that opened it, because the 60 s refresh can take that row, panel or page away, and the typed text must survive
 * that. Text that was not sent is kept for the same person and subject (DraftStore).
 */
export function DataIssueProvider({ children }: { children: ReactNode }) {
  const access = useAccess();
  const canReport = hasPermission(access, 'data_issue.report');
  const { pathname } = useLocation();
  const [drafts] = useState(() => new DraftStore());
  const nextId = useRef(0);
  const [shown, setShown] = useState<{
    id: number;
    target: ReportTarget;
    opener: HTMLElement;
    pathname: string;
    userId: string | undefined;
  } | null>(null);

  const open = useCallback<OpenReport>(
    (target, opener) => {
      nextId.current += 1;
      setShown({ id: nextId.current, target, opener, pathname, userId: access.userId });
    },
    [pathname, access.userId],
  );
  const close = useCallback(() => setShown(null), []);

  // Another page or person, or the permission went: the dialog closes (the text typed so far is kept, see above).
  const stays = shown?.pathname === pathname && shown.userId === access.userId && canReport;
  if (shown && !stays) setShown(null);

  // Deleted as soon as it is known, not only when the next dialog opens (DraftStore checks there too).
  const { userId, signOuts } = access;
  useEffect(() => drafts.clear(), [drafts, signOuts]);
  useEffect(() => {
    if (userId !== undefined) drafts.keepOnly(userId);
  }, [drafts, userId, signOuts]);
  useAccessCacheGuard(myDataIssuesKey, canReport, access.scopeKey);
  useAccessCacheGuard(
    receivedDataIssuesKey,
    hasPermission(access, 'data_issue.read'),
    access.scopeKey,
  );

  const draft = useMemo(
    () => (shown ? drafts.draftOf(shown.userId, subjectKey(shown.target)) : null),
    [drafts, shown],
  );

  return (
    <ReportContext.Provider value={open}>
      <NoteDraftsContext.Provider value={drafts}>{children}</NoteDraftsContext.Provider>
      {shown && draft && stays ? (
        <ReportDataIssueDialog
          key={shown.id}
          target={shown.target}
          opener={shown.opener}
          draft={draft}
          onClose={close}
        />
      ) : null}
    </ReportContext.Provider>
  );
}
