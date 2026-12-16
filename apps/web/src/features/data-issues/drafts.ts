import { createContext } from 'react';

/**
 * Texts typed for a report, or for its resolution, and not sent yet (Q150, Ahmed 2026-12-15). They belong to one person, named by the
 * `GET /v1/me` id, and are kept in memory only: never in storage, a URL or a log; closing the tab ends them.
 * - A session that only ended keeps them, for the same id.
 * - Another id deletes them before anything can be read, so nobody is ever offered another person's text.
 * - While the id is not known there are none to read and nothing is kept.
 */
export class DraftStore {
  #owner: string | undefined;
  #texts = new Map<string, string>();

  /** One subject's draft for this person. The check is here, at the only way in, not in an effect that may be late. */
  draftOf(userId: string | undefined, subject: string): Draft {
    if (userId === undefined) return { read: () => '', write: () => {} };
    this.keepOnly(userId);
    // This person's own map: after `clear` or another person, a late write from an old dialog reaches nobody.
    const texts = this.#texts;
    return {
      read: () => texts.get(subject) ?? '',
      write: (text) => {
        if (text === '') texts.delete(subject);
        else texts.set(subject, text);
      },
    };
  }

  /** This person is here now: anyone else's texts go. */
  keepOnly(userId: string): void {
    if (this.#owner === userId) return;
    this.clear();
    this.#owner = userId;
  }

  /** An explicit sign-out. */
  clear(): void {
    this.#texts.clear();
    this.#texts = new Map();
    this.#owner = undefined;
  }
}

export interface Draft {
  read: () => string;
  write: (text: string) => void;
}

/** The same store for resolution notes (DI-06): the app shell holds it, so a note survives the tab that shows it. */
export const NoteDraftsContext = createContext<DraftStore>(new DraftStore());

/** A resolution note's subject; never one of `subjectKey` in report.ts. */
export const noteSubject = (reportId: string): string => JSON.stringify(['resolution', reportId]);
