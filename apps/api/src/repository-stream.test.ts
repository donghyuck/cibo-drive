import test from 'node:test';
import assert from 'node:assert/strict';
import {S3Client} from '@aws-sdk/client-s3';
import {Readable} from 'node:stream';
import {repositoryPart} from './repository-stream.js';

test('epoch UploadPart Date does not corrupt later S3 signatures', async () => {
  const signatures:string[]=[];
  const client = new S3Client({
    endpoint:'https://objects.example.test',region:'kr-standard',forcePathStyle:true,
    credentials:{accessKeyId:'fixture',secretAccessKey:'fixture'},requestChecksumCalculation:'WHEN_REQUIRED',
    requestHandler:{async handle(req:any){
      signatures.push(req.headers['x-amz-date']);
      return {response:{statusCode:200,headers:{date:'Thu, 01 Jan 1970 00:00:00 GMT',etag:'"part"'},body:Readable.from([])}};
    }},
  });
  try{
    for(const PartNumber of [1,2,3]){
      const result=await client.send(repositoryPart({Bucket:'example',Key:'example',UploadId:'test',Body:Buffer.from('test'),PartNumber}));
      assert.equal(result.ETag,'"part"');
      assert.equal(client.config.systemClockOffset,0);
    }
    assert.equal(signatures.length,3);
    assert.ok(signatures.every(v=>v.startsWith(String(new Date().getUTCFullYear()))));
  }finally{client.destroy()}
});
