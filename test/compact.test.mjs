import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyCompact,compactToolResult} from '../dist/compact.js';
import {normalizeBatch,normalizeSearchOptions,validateSearchOptions} from '../dist/experience.js';
import {discoveryContract} from '../dist/discovery.js';
test('compact opt-in is strict, preserving legacy and real filters',()=>{
 assert.equal(normalizeBatch({ids:['9007199254740993']}).response_mode,undefined);
 assert.equal(normalizeBatch({ids:['1'],response_mode:'compact'}).response_mode,'compact');
 validateSearchOptions({response_mode:'snippet'});validateSearchOptions({response_mode:'compact'});
 assert.throws(()=>normalizeBatch({ids:['1'],response_mode:'unknown'}));
 const c=discoveryContract('notes',{response_mode:'compact',source:'dedao'});
 assert.equal(c.filters.source,'dedao');assert.equal(c.filters.response_mode,undefined);
 assert.throws(()=>discoveryContract('topicNotes',{topic_id:'a',response_mode:'compact'}));
});
test('unsupported or over-budget server cannot silently downgrade',()=>{
 const data={response_mode:'compact',max_response_bytes:18432,response_budget_scope:'data_utf8_json'};
 const e={meta:{capabilities:['response.compact.v1']},data};verifyCompact(e,'compact');
 assert.throws(()=>verifyCompact({data},'compact'));
 assert.throws(()=>verifyCompact({...e,data:{...data,text:'中'.repeat(7000)}},'compact'));
 verifyCompact({data:{}},undefined);
});
test('serialized tool boundary includes UTF8 and escaping',()=>{
 for(const value of [{text:'中文😀',id:'9007199254740993'},{text:'"\\\n'.repeat(20000)}]){
  const r=compactToolResult(value);assert.ok(Buffer.byteLength(JSON.stringify(r))<=40960);
  if(!r.isError)assert.deepEqual(JSON.parse(r.content[0].text),value);
  else assert.equal(JSON.parse(r.content[0].text).reason,'compact_response_too_large');
 }
});

test('length-only normalization preserves input and explicit modes',()=>{
 const input={query:'工作\n会议',topic_id:'9007199254740993',max_snippet_chars:400,future:true};
 assert.deepEqual(normalizeSearchOptions(input),{...input,response_mode:'snippet'});
 assert.equal(input.response_mode,undefined);
 assert.equal(normalizeSearchOptions({...input,response_mode:'compact'}).response_mode,'compact');
 assert.equal(normalizeSearchOptions({query:'old'}).response_mode,undefined);
 for(const max_snippet_chars of [0,99,1001,1.5])assert.throws(()=>normalizeSearchOptions({...input,max_snippet_chars}));
 assert.throws(()=>normalizeSearchOptions({...input,response_mode:'bad'}));
});
