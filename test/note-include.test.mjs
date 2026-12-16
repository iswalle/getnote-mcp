import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoveryContract, verifyDiscovery } from '../dist/discovery.js';

test('include controls projection only, not applied filters', () => {
  const include = 'classification,read_status';
  const c = discoveryContract('notes', { source: 'earclip', include, cursor: 'd1.keep', page_size: 1 });
  assert.equal(c.params.include, include);
  assert.deepEqual(c.filters, { source: 'earclip' });
  assert.equal(c.params.cursor, 'd1.keep');
  verifyDiscovery({
    meta: { capabilities: ['note.filters.v1','pagination.v1','note.reference.v1'] },
    data: {
      applied_filters: {source:'earclip'},
      notes: [{source:'earclip', classification:{source:'earphones'}}],
      pagination: {mode:'cursor',page:null,page_size:1,returned_count:1,total_count:null,has_more:false,next_page:null,next_cursor:null},
    },
  }, c);
  assert.equal(discoveryContract('detail', {id:'123',include}).params.include, include);
  assert.throws(() => discoveryContract('topicNotes', {topic_id:'kb',include}));
  assert.throws(() => discoveryContract('detail', {id:'123',include:'bad'}));
  assert.equal(discoveryContract('detail', {id:'123'}), undefined);
  assert.equal(discoveryContract('notes', {cursor:'123'}), undefined);
});
