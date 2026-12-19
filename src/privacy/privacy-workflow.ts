import { BadRequestException, ConflictException } from '@nestjs/common';
import type { ReviewDto } from './privacy.dto';

type Case = { status: string; kind: string; subject: string };

export function reviewTransition(current: Case, input: ReviewDto) {
  const { status, subject, kind } = current;
  const { action, method, confirmed, resolution } = input;
  const terminal = ['decline', 'resolve', 'anonymize'].includes(action);
  const unverified = status === 'pending_verification';

  if (status === 'declined' || status === 'resolved') throw new ConflictException('Request already closed.');
  if (action === 'verify' ? !unverified : unverified && action !== 'decline')
    throw new ConflictException('Check the current verification status.');
  if ((action === 'verify') !== !!method || (action === 'verify' || action === 'anonymize') !== !!confirmed)
    throw new BadRequestException('Confirm the identity and authority checks or the retention decision.');
  // No custom reply to an unverified requester, even on a decline.
  if ((terminal && !unverified) !== !!resolution) throw new BadRequestException('Check the public response.');

  if (action === 'verify') return 'verified';
  if (action === 'decline') return 'declined';
  if (action === 'restrict') {
    if (status !== 'verified') throw new ConflictException('Already restricted.');
    return 'restricted';
  }
  if (action === 'anonymize' && (subject !== 'player' || kind !== 'deletion' || status !== 'restricted'))
    throw new ConflictException('Only a restricted player deletion can be anonymized.');
  if (subject === 'player' && ['withdrawal', 'deletion'].includes(kind) && status !== 'restricted')
    throw new ConflictException('Restrict this player before closing the request.');
  return 'resolved';
}
