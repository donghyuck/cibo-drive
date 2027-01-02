import { core } from './rust-core.js';
import {createHash} from 'node:crypto';
import {HttpError} from './drive-db.js';

export type PersonalAuth = {
  credential_expires_at?: Date | string | null;
  credential_revision?: number;
  provider_identity_hash?: string|null;
  reauth_required?: boolean;
  auth_checked_at?: Date|string|null;
};
export const credentialIdentity = (accountIdentity: string) => createHash('sha256').update(accountIdentity).digest('hex');
export const authError = (error:unknown) => error instanceof HttpError && [401,403,409].includes(error.status);
export function authStatus(row:PersonalAuth,now=Date.now()) {
  const expiry = row.credential_expires_at ? new Date(row.credential_expires_at).getTime() : null;
  if (core) return {
    expiresAt:expiry===null?null:new Date(expiry).toISOString(),
    state:(['ok','expiring','reauth_required'] as const)[core.credential(Number(!!row.reauth_required),expiry===null?Infinity:expiry-now)],
  };
  const expired = expiry!==null && expiry<=now;
  return {expiresAt:expiry===null?null:new Date(expiry).toISOString(),
    state:row.reauth_required||expired?'reauth_required' as const:expiry!==null&&expiry-now<=7*24*3600000?'expiring' as const:'ok' as const};
}
