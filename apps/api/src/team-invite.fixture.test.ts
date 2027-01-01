import assert from 'node:assert/strict';

type Session = (path:string, body?:object) => Promise<Pick<Response,'status'|'json'>>;

// These test accounts have one invitation at a time. Accept as the recipient,
// never as the service administrator who issued it.
export async function joinTeam(admin:Session, member:Session, recipient:string, space=1) {
  const sent=await admin('admin/team-invites',{recipient,space});
  assert.equal(sent.status,200,'create team invitation');
  const inbox=await member('team-invites');
  assert.equal(inbox.status,200);
  const {invites}=await inbox.json();
  assert.equal(invites.length,1);
  assert.equal(invites[0].recipient,recipient);
  const path='team-invites/'+invites[0].id;
  assert.equal((await member(path,{accept:true})).status,200,'accept team invitation');
  assert.equal((await member(path,{accept:true})).status,404,'cannot reuse invitation');
}
