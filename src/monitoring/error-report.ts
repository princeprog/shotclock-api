import { createHash } from 'node:crypto';

export type ErrorSource = 'api' | 'organizer';
export type ErrorReport = {
  fingerprint: string;
  reference: string;
  source: ErrorSource;
  name: string;
  message: string;
  route: string;
  status: number | null;
  stack: string | null;
};

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
// Opaque tokens, signatures and digests. UUIDs (36 characters) stay readable for debugging.
const TOKEN = /[A-Za-z0-9_-]{40,}/g;
const LONG_NUMBER = /\d{7,}/g;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const UUID_PART = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const IS_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Keeps tabs and line breaks for stack traces and drops other control characters.
const printable = (text: string) =>
  Array.from(text)
    .filter((char) => {
      const code = char.codePointAt(0)!;
      return code === 9 || code === 10 || (code >= 32 && code !== 127);
    })
    .join('');

// Removes values that could identify a person or grant access before an error is logged, stored or emailed.
// UUIDs are split out first so a long digit run inside one is not mistaken for a phone number.
export function redact(text: string, limit: number) {
  const clean = printable(
    text
      .split(UUID_PART)
      .map((part, index) =>
        index % 2 ? part : part.replace(EMAIL, '[email]').replace(TOKEN, '[redacted]').replace(LONG_NUMBER, '[number]'),
      )
      .join(''),
  );
  return clean.length > limit ? clean.slice(0, limit - 1) + '…' : clean;
}

// Collapses identifiers so repeated failures on different records share one error group.
export function routeKey(path: string) {
  const segments = path.split(/[?#]/)[0].split('/').map((part) =>
    IS_UUID.test(part) ? ':id' : /^\d+$/.test(part) ? ':n' : part.length >= 24 && /^[\w-]+$/.test(part) ? ':token' : part,
  );
  return redact(segments.join('/') || '/', 200);
}

function messageKey(message: string) {
  return message.replace(UUID, ':id').replace(/"[^"]*"/g, '"?"').replace(/\d+/g, 'n');
}

export function errorReference(fingerprint: string) {
  return 'ERR-' + fingerprint.slice(0, 8).toUpperCase();
}

export function referencePrefix(reference: string) {
  const match = /^ERR-([0-9A-F]{8})$/i.exec(reference.trim());
  return match ? match[1].toLowerCase() : null;
}

export function buildReport(input: { source: ErrorSource; name: string; message: string; route: string; status?: number | null; stack?: string | null }): ErrorReport {
  const name = /^[\w$.]{1,100}$/.test(input.name) ? input.name : 'Error';
  const message = redact(input.message.trim(), 500) || '(no message)';
  const route = redact(input.route, 200);
  const fingerprint = createHash('sha256').update([input.source, name, route, messageKey(message)].join('\n')).digest('hex');
  return {
    fingerprint,
    reference: errorReference(fingerprint),
    source: input.source,
    name,
    message,
    route,
    status: input.status ?? null,
    stack: input.stack ? redact(input.stack, 4000) : null,
  };
}

export function describeException(exception: unknown): { name: string; message: string; stack: string | null } {
  if (exception instanceof Error) return { name: exception.name || exception.constructor?.name || 'Error', message: exception.message, stack: exception.stack ?? null };
  return { name: 'NonError', message: typeof exception === 'string' ? exception : 'A non-error value was thrown', stack: null };
}
