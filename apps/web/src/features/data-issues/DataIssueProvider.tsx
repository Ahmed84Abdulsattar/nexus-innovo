import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { myDataIssuesKey, useAccessCacheGuard } from '../../api/queries';
import { hasPermission, useAccess } from '../../auth';
import { ReportContext, subjectKey, type OpenReport, type ReportTarget } from './report';
import { ReportDataIssueDialog } from './ReportDataIssueDialog';

/**
 * The one "Report a data issue" dialog of the app, above the pages (AppShell). It does not live in the row or panel
 * that opened it, because the 60 s refresh can take that row, panel or page away, and the typed text must survive
 * that. Text that was not sent is kept in memory (never in storage or a URL) for the same subject until it is sent,
 * the page is reloaded or the user signs out.
 */
export function DataIssueProvider({ children }: { children: ReactNode }) {
  const access = useAccess();
  const canReport = hasPermission(access, 'data_issue.report');
  const { pathname } = useLocation();
  const drafts = useRef(new Map<string, string>());
  const nextId = useRef(0);
  const [shown, setShown] = useState<{
    id: number;
    target: ReportTarget;
    opener: HTMLElement;
    pathname: string;
  } | null>(null);

  const open = useCallback<OpenReport>(
    (target, opener) => {
      nextId.current += 1;
      setShown({ id: nextId.current, target, opener, pathname });
    },
    [pathname],
  );
  const close = useCallback(() => setShown(null), []);

  // Another page, or the permission went: the dialog closes (the text typed so far is kept, see above).
  if (shown && (shown.pathname !== pathname || !canReport)) setShown(null);

  // One person's unsent text is never offered to the next one.
  const signedIn = access.status === 'signed-in';
  useEffect(() => {
    if (!signedIn) drafts.current.clear();
  }, [signedIn]);
  useAccessCacheGuard(myDataIssuesKey, canReport, access.scopeKey);

  const draft = useMemo(() => {
    if (!shown) return null;
    const key = subjectKey(shown.target);
    return {
      read: () => drafts.current.get(key) ?? '',
      write: (text: string) => {
        if (text === '') drafts.current.delete(key);
        else drafts.current.set(key, text);
      },
    };
  }, [shown]);

  return (
    <ReportContext.Provider value={open}>
      {children}
      {shown && draft && canReport ? (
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
