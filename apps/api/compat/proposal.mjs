import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import expected from '../../../scripts/contracts/proposal.json' with {type:'json'};
import {compareGoogleSvn} from '../dist/google-svn-compare.js';
import {summarize} from '../dist/google-svn-review.js';
import {commitRequests} from '../dist/google-commit-request.js';
const owner='fixture', drive='fixture', token='fixture', bindingId=expected.review.bindingId;
const digest=v=>createHash('sha256').update(v).digest('hex');
const snapshot={google:[{id:'f1',path:'Pilot.txt',folder:false,hash:digest('file'),size:4}],svn:[{path:'Existing.txt',folder:false,size:5,hash:digest('other')}],
  author:'tester',revision:'123',checkedAt:'2027-01-01T00:00:00.000Z',hasExclusions:false};
const {rows}=await compareGoogleSvn(snapshot.google,snapshot.svn,[],async()=>Buffer.from('other'));
const review={bindingId,checkedAt:snapshot.checkedAt,hasExclusions:false,...summarize(rows,{bindingId,focus:['PILOT']})};
const engine={preview:async()=>({author:'tester',revision:'123',entries:[{action:'add',path:'Pilot.txt',folder:false}]})};
const proposals=commitRequests('http://127.0.0.1:3000',engine,async()=>({account:owner,drive,root:'root',id:bindingId,label:'Pilot',directory:'docs'}),async()=>({}));
const input={bindingId,fileIds:['f1'],message:'Example review'};
const prepared=await proposals.prepare(token,owner,input);
const approval=await proposals.requestApproval(token,owner,prepared.requestId);
const details=await proposals.inspect(owner,prepared.requestId);
const rejected=await proposals.decide(owner,prepared.requestId,'session','reject');

const stable = ({expiresAt,requestId,approvalUrl,...rest}) => JSON.parse(JSON.stringify(rest));
assert.deepEqual({review,prepared:stable(prepared),approval:stable(approval),details:stable(details),rejected:stable(rejected)},expected);
