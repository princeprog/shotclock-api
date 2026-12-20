import type { FeedbackPriority, FeedbackStatus } from './feedback.dto';

export const closedStatuses: readonly FeedbackStatus[] = ['resolved', 'declined'];

export function feedbackReference(id: string) {
  return 'FB-' + id.slice(0, 8).toUpperCase();
}

export function referencePrefix(reference: string) {
  const match = /^FB-([0-9A-F]{8})$/i.exec(reference.trim());
  return match ? match[1].toLowerCase() : null;
}

type Current = { status: FeedbackStatus; priority: FeedbackPriority | null; awaiting_operator: boolean };
type Change = { status?: FeedbackStatus; priority?: FeedbackPriority; reply?: string; note?: string };

// The operator answers by replying or changing the public status. A priority change or private note alone is
// triage and leaves the feedback waiting for a response.
export function operatorUpdate(current: Current, change: Change) {
  const status = change.status && change.status !== current.status ? change.status : undefined;
  const priority = change.priority && change.priority !== current.priority ? change.priority : undefined;
  if (!status && !priority && !change.reply && !change.note) return null;
  const closing = status ? closedStatuses.includes(status) : undefined;
  return {
    status,
    priority,
    closing,
    awaitingOperator: status || change.reply ? false : current.awaiting_operator,
    // The submitter is emailed about replies and public status changes, never about notes or priorities.
    notifySubmitter: !!(status || change.reply),
  };
}
