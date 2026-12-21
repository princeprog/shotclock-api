import { feedbackReference, operatorUpdate, referencePrefix } from './feedback-rules';

const waiting = { status: 'new' as const, priority: null, awaiting_operator: true };

describe('operator feedback updates', () => {
  it('ignores submissions that change nothing', () => {
    expect(operatorUpdate(waiting, {})).toBeNull();
    expect(operatorUpdate({ ...waiting, status: 'planned', priority: 'high' }, { status: 'planned', priority: 'high' })).toBeNull();
  });

  it('treats priorities and private notes as triage that keeps the submitter waiting', () => {
    expect(operatorUpdate(waiting, { priority: 'urgent', note: 'Check the venue tablets' })).toEqual({
      status: undefined,
      priority: 'urgent',
      closing: undefined,
      awaitingOperator: true,
      notifySubmitter: false,
    });
  });

  it('answers the submitter with a reply or a public status change', () => {
    expect(operatorUpdate(waiting, { reply: 'Thanks, we are checking.' })).toMatchObject({ awaitingOperator: false, notifySubmitter: true });
    expect(operatorUpdate(waiting, { status: 'resolved' })).toMatchObject({ status: 'resolved', closing: true, awaitingOperator: false });
    expect(operatorUpdate({ ...waiting, status: 'declined', awaiting_operator: false }, { status: 'reviewing' })).toMatchObject({
      status: 'reviewing',
      closing: false,
      notifySubmitter: true,
    });
  });

  it('uses short references that map back to the record', () => {
    const id = '9f8e7d6c-5b4a-4321-8fed-cba987654321';
    expect(feedbackReference(id)).toBe('FB-9F8E7D6C');
    expect(referencePrefix('fb-9f8e7d6c')).toBe('9f8e7d6c');
    expect(referencePrefix('ERR-9F8E7D6C')).toBeNull();
  });
});
