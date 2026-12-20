// Optional operator mailboxes and the Super Admin address used in notification emails.
export function mailbox(value: string | undefined, key: string) {
  const address = value?.trim();
  if (!address) return undefined;
  if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(address)) throw new Error(`${key} must be a single email address`);
  return address;
}

export function portalOrigin(value: string | undefined, production: boolean) {
  const raw = value?.trim().replace(/\/$/, '');
  if (!raw) return undefined;
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.origin !== raw || !['http:', 'https:'].includes(url.protocol) || (production && url.protocol !== 'https:'))
    throw new Error('ADMIN_PORTAL_URL must be an exact HTTP(S) origin, using HTTPS in production');
  return url.origin;
}
