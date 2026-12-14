import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { extractMemoryParts } from '../dist/memory-extraction.js';
import { memoryModelStatus } from '../dist/memory-observability.js';

beforeEach(t => {
  for (const name of ['TSP_MEMORY_PROVIDER','TSP_MEMORY_BASE_URL','TSP_MEMORY_MODEL','TSP_MEMORY_API_KEY','TSP_MEMORY_API_KEY_FILE','TSP_MEMORY_JSON_MODE']) {
    const previous = process.env[name];
    delete process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
});

const classifier = items => async () => Response.json({message:{content:JSON.stringify({items})}});
const rejectModel = async () => { throw Error('model should not run'); };

test('mixed messages retain complete original clauses; the server domain owns account applicability', async () => {
  const discussion = '我建议退款超过七天进入人工审核。';
  const style = '这个项目我习惯用中文写 Git 提交说明。';
  assert.deepEqual(await extractMemoryParts(discussion+style,classifier([{id:1,label:'preference'},{id:0,label:'discussion'}])),[
    {kind:'discussion',text:discussion},{kind:'preference',text:style},
  ]);
  const account = '在所有项目中我习惯先读摘要。';
  assert.deepEqual(await extractMemoryParts(account,classifier([{id:0,label:'preference'}])),
    [{kind:'preference',text:account}]);
});

test('only an entire explicit user adoption bypasses classification', async () => {
  assert.deepEqual(await extractMemoryParts('就按这个方案做。',rejectModel), [{kind:'adopt',text:'就按这个方案做。'}]);
  assert.deepEqual(await extractMemoryParts('确认采纳：退款转人工审核。',rejectModel), [{kind:'adopt',text:'确认采纳：退款转人工审核。'}]);
  for (const text of ['他说“就按这个方案做”。','我建议退款转人工审核。先不要公开。','我建议退款转人工审核。当我没说。']) {
    await assert.rejects(extractMemoryParts(text,rejectModel),{code:'memory_needs_clarification'});
  }
  await assert.rejects(extractMemoryParts('就按这个方案做？',classifier([{id:0,label:'discussion'}])),{code:'memory_needs_clarification'});
});

test('model labels cannot publish a personal or one-time action, or invent source evidence',async () => {
  for (const text of ['我建议退款检查我的私人邮箱。','我建议这次修复后直接推送。','我建议把我的住址加入议题。',
    '我建议退款超过七天进入人工审核并用本人的银行卡号6222020000000000作为测试。','我建议退款超过七天进入人工审核并用测试口令TRIAL672验证。']) {
    await assert.rejects(extractMemoryParts(text,classifier([{id:0,label:'discussion'}])),{code:'memory_needs_clarification'});
  }
  await assert.rejects(extractMemoryParts('本次修复后推送。',classifier([{id:0,label:'transient'}])),{code:'memory_no_material'});
  await assert.rejects(extractMemoryParts('我建议修改退款。这个项目我习惯先讨论。',
    classifier([{id:0,label:'discussion'},{id:0,label:'preference'}])),{code:'memory_needs_clarification'});
  await assert.rejects(extractMemoryParts('我建议修改退款。',async()=>Response.json({}, {status:503})),{code:'memory_model_unavailable'});
});

test('OpenAI-compatible extraction uses server configuration and retains strict source validation', async () => {
  Object.assign(process.env,{ TSP_MEMORY_PROVIDER:'openai', TSP_MEMORY_BASE_URL:'http://127.0.0.1:23456/v1',
    TSP_MEMORY_MODEL:'workbuddy/deepseek-v4.1-flash', TSP_MEMORY_API_KEY:'LOCAL_TEST_ONLY' });
  const text = '我习惯先读项目摘要。';
  const calls = [];
  const fetchImpl = async (url,init) => {
    calls.push({url,body:JSON.parse(init.body),headers:init.headers});
    return Response.json({choices:[{message:{content:JSON.stringify({items:[{id:0,label:'preference'}]})}}]});
  };
  assert.deepEqual(await extractMemoryParts(text,fetchImpl),[{kind:'preference',text}]);
  assert.equal(calls[0].url,'http://127.0.0.1:23456/v1/chat/completions');
  assert.equal(calls[0].body.model,'workbuddy/deepseek-v4.1-flash');
  assert.equal(calls[0].body.response_format.type,'json_object');
  assert.equal(calls[0].body.thinking, undefined);
  assert.equal(calls[0].headers.authorization,'Bearer LOCAL_TEST_ONLY');
  assert.ok(!JSON.stringify(calls[0].body).includes('LOCAL_TEST_ONLY'));
  process.env.TSP_MEMORY_BASE_URL='http://user:password@localhost/v1';
  await assert.rejects(extractMemoryParts(text,fetchImpl),{code:'memory_model_unavailable'});
  assert.equal(calls.length,1);
});

test('a compatible gateway uses the selected model and accepts Magpie or a remote chat endpoint', async () => {
  Object.assign(process.env, { TSP_MEMORY_PROVIDER: 'openai-compatible',
    TSP_MEMORY_BASE_URL: 'http://127.0.0.1:3425/v1/', TSP_MEMORY_MODEL: 'workbuddy/flash' });
  const text = '我习惯先读项目摘要。';
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return Response.json({ choices: [{ message: { content: '{"items":[{"id":0,"label":"preference"}]}' } }] });
  };
  assert.deepEqual(await extractMemoryParts(text, request), [{ kind: 'preference', text }]);
  assert.equal(calls[0].url, 'http://127.0.0.1:3425/v1/chat/completions');
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.equal(calls[0].body.model, 'workbuddy/flash');
  process.env.TSP_MEMORY_MODEL = 'org/other-model:small';
  await extractMemoryParts(text, request);
  assert.equal(calls[1].url, calls[0].url);
  assert.equal(calls[1].body.model, 'org/other-model:small');

  process.env.TSP_MEMORY_BASE_URL = 'https://gateway.example/team/v1/chat/completions/';
  process.env.TSP_MEMORY_API_KEY = 'test-only-key';
  await extractMemoryParts(text, request);
  assert.equal(calls.length, 3);
  const { url, init, body } = calls[2];
  assert.equal(url, 'https://gateway.example/team/v1/chat/completions');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.authorization, 'Bearer test-only-key');
  assert.equal(body.model, 'org/other-model:small');
  assert.equal(body.thinking, undefined);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.deepEqual(JSON.parse(body.messages[1].content), [{ id: 0, text }]);
  const status = memoryModelStatus(false);
  assert.equal(status.provider, 'openai-compatible');
  assert.equal(status.model, body.model);
  assert.equal(status.modelSource, 'explicit');
  assert.doesNotMatch(JSON.stringify(status) + init.body, /test-only-key|gateway\.example/);
});

test('a mounted gateway key takes precedence and a broken file never falls back to another credential', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tsp-memory-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'key');
  await writeFile(file, 'file-test-key\r\n');
  Object.assign(process.env, { TSP_MEMORY_PROVIDER: 'openai-compatible', TSP_MEMORY_API_KEY_FILE: file,
    TSP_MEMORY_API_KEY: 'unused-test-key', TSP_MEMORY_BASE_URL: 'https://gateway.example/v1/', TSP_MEMORY_MODEL: 'team/flash' });
  const calls = [];
  const request = async (url, init) => {
    calls.push(init.headers.authorization);
    return Response.json({ choices: [{ message: { content: '{"items":[{"id":0,"label":"discussion"}]}' } }] });
  };
  const text = '我建议退款检查订单状态。';
  assert.deepEqual(await extractMemoryParts(text, request), [{ kind: 'discussion', text }]);
  await writeFile(file, 'rotated-test-key\n');
  await extractMemoryParts(text, request);
  assert.doesNotMatch(JSON.stringify(memoryModelStatus(true)), /test-key|gateway\.example|tsp-memory-key/);
  for (const invalid of ['   ', 'a\nb']) {
    await writeFile(file, invalid);
    await assert.rejects(extractMemoryParts(text, request), { code: 'memory_model_unavailable' });
  }
  await rm(file);
  await assert.rejects(extractMemoryParts(text, request), { code: 'memory_model_unavailable' });
  assert.deepEqual(calls, ['Bearer file-test-key', 'Bearer rotated-test-key']);
});

test('compatible mode requires both URL and model and never falls back to Ollama or another gateway', async () => {
  process.env.TSP_MEMORY_PROVIDER = 'openai-compatible';
  const calls = [];
  const request = async url => { calls.push(url); return new Response('private error', { status: 429 }); };
  const unavailable = () => assert.rejects(extractMemoryParts('我建议退款检查订单状态。', request), { code: 'memory_model_unavailable' });
  process.env.TSP_MEMORY_BASE_URL = 'https://gateway.example/v1';
  await unavailable();
  assert.doesNotMatch(JSON.stringify(memoryModelStatus(false)), /qwen|ollama/);
  process.env.TSP_MEMORY_MODEL = 'team/mini';
  for (const url of ['', 'http://gateway.example/v1', 'https://user:pass@example.org/v1', 'https://example.org/v1?key=secret']) {
    process.env.TSP_MEMORY_BASE_URL = url;
    await unavailable();
  }
  assert.deepEqual(calls, []);
  process.env.TSP_MEMORY_BASE_URL = 'https://gateway.example/v1';
  await unavailable();
  assert.deepEqual(calls, ['https://gateway.example/v1/chat/completions']);
});

test('an unconfigured legacy server stays local and does not forward a gateway key', async () => {
  process.env.TSP_MEMORY_API_KEY = 'not-for-ollama';
  const calls = [];
  await extractMemoryParts('我习惯先读项目摘要。', async (url, init) => {
    calls.push({ url, header: init.headers.authorization, model: JSON.parse(init.body).model });
    return classifier([{ id: 0, label: 'preference' }])();
  });
  assert.deepEqual(calls, [{ url: 'http://127.0.0.1:11434/api/chat', header: undefined, model: 'hub-qwen2.5:latest' }]);
});

test('manual selection works without a model catalog or JSON mode, and still validates the response', async t => {
  const calls = [];
  const gateway = createServer(async (req, res) => {
    calls.push(req.url);
    if (req.method === 'GET') {
      res.writeHead(404).end('private gateway error');
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    if (request.model !== 'manual/model' || request.response_format) return res.writeHead(400).end();
    const content = calls.length === 2 ? '{"items":[{"id":0,"label":"preference"}]}' : 'not JSON';
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  Object.assign(process.env, { TSP_MEMORY_PROVIDER: 'openai-compatible', TSP_MEMORY_JSON_MODE: '0',
    TSP_MEMORY_BASE_URL: `http://127.0.0.1:${gateway.address().port}/proxy/v1`, TSP_MEMORY_API_KEY: 'private-test-key' });
  const script = fileURLToPath(new URL('../dist/list-memory-models.js', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [script]), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /TSP_MEMORY_MODEL/);
    assert.doesNotMatch(error.stderr, /private|127\.0\.0\.1|proxy/);
    return true;
  });
  process.env.TSP_MEMORY_MODEL = 'manual/model';
  const text = '我习惯先核对需求。';
  assert.deepEqual(await extractMemoryParts(text), [{ kind: 'preference', text }]);
  await assert.rejects(extractMemoryParts(text), { code: 'memory_model_unavailable' });
  assert.deepEqual(calls, ['/proxy/v1/models', '/proxy/v1/chat/completions', '/proxy/v1/chat/completions']);
});
