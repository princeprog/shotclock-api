import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { RecordConsentDto, validateConsent } from './consent.dto';

const record: RecordConsentDto = {
  playerId: randomUUID(), approvedFields: ['name', 'stats'], consentDate: '2026-03-01',
  authority: 'adult', evidenceReference: 'FORM/2026-2', expiresAt: '2027-01-01T00:00:00Z',
};
const today = '2026-03-02';
const now = Date.parse(today);

describe('publication consent', () => {
  it('requires a nonempty allowlist, a calendar date, a reference and a zoned expiration', async () => {
    const parse = (changes: object) => validate(plainToInstance(RecordConsentDto, { ...record, ...changes }),
      { whitelist: true, forbidNonWhitelisted: true });
    expect(await parse({})).toHaveLength(0);
    expect(await parse({ allowDownloads: true })).toHaveLength(0);
    expect(await parse({ allowDownloads: false })).toHaveLength(0);
    for (const change of [
      { allowDownloads: 'false' }, { allowDownloads: 'true' }, { allowDownloads: 1 }, { allowDownloads: null },
      { approvedFields: [] }, { approvedFields: ['name', 'name'] }, { approvedFields: ['birth'] },
      { authority: 'coach' }, { consentDate: '2026-02-30' }, { consentDate: record.expiresAt },
      { expiresAt: today }, { evidenceReference: ' ' }, { evidenceReference: 'https://private.example' },
      { attachment: 'data:' }, { recordedBy: randomUUID() },
    ]) expect((await parse(change)).length).toBeGreaterThan(0);
  });

  it('requires name and statistics for downloadable reports while preserving field-only choices', () => {
    const validateGrant = (changes: Partial<RecordConsentDto>) =>
      validateConsent({ ...record, ...changes }, '1990-01-01', today, now);
    expect(() => validateGrant({ allowDownloads: true })).not.toThrow();
    expect(() => validateGrant({ approvedFields: ['name'] })).not.toThrow();
    for (const approvedFields of [['stats'], ['name', 'jersey'], ['plays']] as RecordConsentDto['approvedFields'][]) {
      expect(() => validateGrant({ approvedFields, allowDownloads: true })).toThrow(/name and game statistics/);
    }
    expect(() => validateConsent({ ...record, allowDownloads: true }, null, today, now)).toThrow(/Guardian/);
  });

  it('checks age on the date signed, including unknown dates and the eighteenth birthday', () => {
    for (const birth of [null, '2008-03-02']) {
      expect(() => validateConsent(record, birth, today, now)).toThrow(/Guardian/);
      expect(() => validateConsent({ ...record, authority: 'guardian' }, birth, today, now)).not.toThrow();
    }
    expect(() => validateConsent(record, '2008-03-01', today, now)).not.toThrow();
    expect(() => validateConsent({ ...record, consentDate: '2026-02-28' }, '2008-02-29', today, now)).toThrow(/Guardian/);
  });

  it('rejects future signatures, pre-birth signatures and elapsed or invalid expiration', () => {
    expect(() => validateConsent(record, '1990-01-01', '2026-02-28', now)).toThrow(/date/);
    expect(() => validateConsent(record, today, today, now)).toThrow(/date/);
    expect(() => validateConsent(record, '1990-01-01', today, Date.parse(record.expiresAt))).toThrow(/expiry/);
    expect(() => validateConsent({ ...record, expiresAt: 'invalid' }, '1990-01-01', today, now)).toThrow(/expiry/);
  });
});
