import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {GetNoteClient} from '../dist/client.js';
import {appendInput,noUserArgs} from '../dist/profile-input.js';
import {discoveryContract,verifyDiscovery} from '../dist/discovery.js';
import {profileTools} from '../dist/profile-tools.js';
test('separate profile scopes, no user selector, clear statistics semantics',()=>{
 for(const n of ['get_user_profile','get_memory_assets']){const t=profileTools.find(t=>t.name===n);assert.equal(t.annotations.readOnlyHint,true);assert.equal(t.inputSchema.additionalProperties,false)}
 assert.throws(()=>noUserArgs.parse({uid:'123'}));assert.throws(()=>appendInput.parse({note_id:'1',content:'x',expected_version:0,client_request_id:'ok',uid:'2'}));
});
test('profile reads and append conflict keep exact payload and never retry writes',async()=>{
 const calls=[];const s=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{calls.push({method:req.method,url:req.url,body:body?JSON.parse(body):null});res.setHeader('content-type','application/json');if(req.method==='POST'){res.statusCode=409;res.end(JSON.stringify({success:false,error:{code:10000,reason:'note_version_conflict',message:'conflict'}}))}else res.end(JSON.stringify({success:true,data:{profile_available:false,profile_unavailable_reason:'not_generated'}}))})});
 await new Promise(r=>s.listen(0,'127.0.0.1',r));try{
 const c=new GetNoteClient('test','client',`http://127.0.0.1:${s.address().port}`);await c.getUserProfile();await c.getMemoryAssets();await c.listNoteTags({query:'工作',page:2,page_size:10});
 const body={note_id:'1922071641760757698',content:'\n新进展\n',expected_version:0,client_request_id:'op:123'};await assert.rejects(c.appendNote(body));assert.equal(calls.length,4);assert.deepEqual(calls[3].body,body);assert.equal(calls[3].url,'/open/api/v1/resource/note/append');assert(calls.slice(0,2).every(x=>!x.url.includes('?')));
 await assert.rejects(c.appendNote({...body,expected_version:Number.MAX_SAFE_INTEGER+1}));assert.equal(calls.length,4);
 }finally{await new Promise(r=>s.close(r))}
});
test('title and tag queries are literal, reject missing or silently ignored selectors',()=>{
 const c=discoveryContract('notes',{title:' 100%_周报 ',tag_id:'9'});assert.equal(c.params.title,' 100%_周报 ');assert.equal(c.filters.title_match,'exact');assert.equal(c.filters.tag_id,'9');
 assert.throws(()=>discoveryContract('notes',{title_match:'contains'}));assert.throws(()=>discoveryContract('notes',{tag_id:'09'}));
 assert.throws(()=>verifyDiscovery({meta:{capabilities:['pagination.v1','note.filters.v1','note.reference.v1']},data:{applied_filters:{}}},c),/did not apply/);
});

test('profile generation uses a separate non-read-only tool and does not retry', async () => {
  const tool = profileTools.find(({ name }) => name === 'generate_user_profile');
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.inputSchema.additionalProperties, false);

  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, body]);
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      success: false,
      error: {
        code: 10202, reason: 'qps_exceeded', message: 'limited', retryable: true,
        rate_limit_detail: {
          dimension: 'qps', retryable: true,
          request_execution: 'not_started', retry_action: 'retry_same_operation',
        },
      },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = new GetNoteClient('generation-test', 'client', `http://127.0.0.1:${server.address().port}`);
    await assert.rejects(client.generateUserProfile(), /limited/);
    assert.deepEqual(calls, [['POST', '/open/api/v1/resource/user/profile/generate', '{}']]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
