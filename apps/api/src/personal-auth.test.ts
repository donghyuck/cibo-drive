import {test} from 'node:test';
import assert from 'node:assert/strict';
import {authStatus} from './personal-auth.js';
test('personal credential notices start seven days before the known expiration',()=>{
  const now=Date.parse('2026-12-22T00:00:00Z'),day=86400000;
  assert.equal(authStatus({credential_expires_at:new Date(now+8*day)},now).state,'ok');
  assert.equal(authStatus({credential_expires_at:new Date(now+7*day)},now).state,'expiring');
  assert.equal(authStatus({credential_expires_at:new Date(now)},now).state,'reauth_required');
  assert.deepEqual(authStatus({},now),{state:'ok',expiresAt:null});
  assert.equal(authStatus({reauth_required:true},now).state,'reauth_required');
});
