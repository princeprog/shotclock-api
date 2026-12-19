import { BadRequestException, ConflictException, ValidationPipe } from '@nestjs/common';
import { AcceptanceDto, PrivacyRequestDto, ReviewDto, versions } from './privacy.dto';
import { reviewTransition } from './privacy-workflow';

const pending = { status: 'pending_verification', kind: 'deletion', subject: 'player' };
const verified = { ...pending, status: 'verified' };
const restricted = { ...pending, status: 'restricted' };
const note = 'Check complete';
const resolution = 'Your request was handled.';
const verify = { action: 'verify', method: 'known_contact', note, confirmed: true } as const;
const anonymize = { action: 'anonymize', note, resolution, confirmed: true } as const;

describe('privacy workflow', () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
  it('requires explicit acceptance, not truthy strings or a client-selected identity', async () => {
    const accept = { ...versions, acceptTerms: true, acknowledgeNotice: true };
    for (const change of [{ acceptTerms: 'true' }, { acknowledgeNotice: false }, { userId: 'other' }]) {
      await expect(
        pipe.transform({ ...accept, ...change }, { type: 'body', metatype: AcceptanceDto }),
      ).rejects.toThrow(BadRequestException);
    }
  });
  it('rejects blank, oversized and injected fields', async () => {
    for (const input of [
      { details: '   ' },
      { details: 'a'.repeat(1001) },
      { status: 'verified' },
      { playerId: null },
      { kind: 'export_all' },
    ]) {
      await expect(
        pipe.transform(
          { kind: 'access', details: 'My profile', ...input },
          { type: 'body', metatype: PrivacyRequestDto },
        ),
      ).rejects.toThrow(BadRequestException);
    }
    await expect(
      pipe.transform({ ...verify, confirmed: false }, { type: 'body', metatype: ReviewDto }),
    ).rejects.toThrow(BadRequestException);
  });
  it('requires an explicit verification method and confirmation before any processing or custom reply', () => {
    expect(() => reviewTransition(pending, { action: 'verify', note })).toThrow(BadRequestException);
    expect(() => reviewTransition(pending, { ...verify, confirmed: undefined })).toThrow(BadRequestException);
    expect(() => reviewTransition(pending, { action: 'decline', note, resolution })).toThrow(BadRequestException);
    expect(reviewTransition(pending, { action: 'decline', note })).toBe('declined');
    for (const action of ['restrict', 'resolve', 'anonymize'] as const) {
      expect(() => reviewTransition(pending, { action, note })).toThrow(ConflictException);
    }
    expect(reviewTransition(pending, verify)).toBe('verified');
  });
  it('requires a restricted, verified deletion, a retention decision and a response before anonymizing', () => {
    expect(reviewTransition(verified, { action: 'restrict', note })).toBe('restricted');
    for (const invalid of [verified, { ...restricted, subject: 'account' }, { ...restricted, kind: 'withdrawal' }]) {
      expect(() => reviewTransition(invalid, anonymize)).toThrow(ConflictException);
    }
    expect(() => reviewTransition(restricted, { ...anonymize, confirmed: undefined })).toThrow(BadRequestException);
    expect(() => reviewTransition(restricted, { ...anonymize, resolution: undefined })).toThrow(BadRequestException);
    expect(reviewTransition(restricted, anonymize)).toBe('resolved');
  });
  it('prevents skipping withdrawal, reopening, and duplicate decisions', () => {
    const resolve = { action: 'resolve', note, resolution } as const;
    expect(() => reviewTransition({ ...verified, kind: 'withdrawal' }, resolve)).toThrow(ConflictException);
    expect(reviewTransition({ ...verified, kind: 'access' }, resolve)).toBe('resolved');
    for (const status of ['resolved', 'declined']) {
      expect(() => reviewTransition({ ...restricted, status }, resolve)).toThrow(ConflictException);
    }
  });
});
