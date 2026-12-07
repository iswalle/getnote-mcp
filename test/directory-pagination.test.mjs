import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('knowledge directory tool forwards page arguments and returns continuation', async () => {
  const requests = [];
  const api = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push([url.pathname, Object.fromEntries(url.searchParams)]);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      success: true,
      data: {
        directories: [], resources: [{ id: '9000000000020341', status: 'UPLOADING' }], total: 12,
        pagination: { page: 2, page_size: 5, has_more: true, next_page: 3 },
      },
    }));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'directory-pagination', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: { ...process.env, GETNOTE_API_KEY: 'test', GETNOTE_CLIENT_ID: 'test', GETNOTE_API_URL: `http://127.0.0.1:${api.address().port}` },
    stderr: 'pipe',
  });

  try {
    await client.connect(transport);
    const name = 'list_knowledge_base_directories';
    const { tools } = await client.listTools();
    const { properties } = tools.find(tool => tool.name === name).inputSchema;
    assert.equal(properties.page.minimum, 1);
    assert.equal(properties.page_size.maximum, 100);

    const arguments_ = { topic_id: 'kb', directory_id: '9000000000020341', page: 2, page_size: 5 };
    const invalid = await client.callTool({ name, arguments: { ...arguments_, page_size: 101 } });
    assert.equal(invalid.isError, true);
    assert.equal(requests.length, 0);

    const result = await client.callTool({ name, arguments: arguments_ });
    assert.ok(!result.isError);
    const data = JSON.parse(result.content[0].text);
    assert.deepEqual(data.pagination, { page: 2, page_size: 5, has_more: true, next_page: 3 });
    assert.equal(data.resources[0].status, 'UPLOADING');
    assert.deepEqual(requests, [['/open/api/v1/resource/knowledge/directories', {
      topic_id: 'kb', directory_id: '9000000000020341', page: '2', page_size: '5',
    }]]);
  } finally {
    await client.close();
    api.closeAllConnections();
    await new Promise(resolve => api.close(resolve));
  }
});
