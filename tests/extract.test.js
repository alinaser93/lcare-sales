// Run with node --test tests/extract.test.js. The handler only sees synthetic data.
import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';

const env = {
  VITE_SUPABASE_URL: 'https://sales-db.example.invalid',
  VITE_SUPABASE_ANON_KEY: 'unit-test-public-key',
  ANTHROPIC_API_KEY: 'unit-test-model-key',
};
const rpc = env.VITE_SUPABASE_URL + '/rest/v1/rpc/lcare_sales_access';
const model = 'https://api.anthropic.com/v1/messages';
const bearer = 'Bearer mockHeaderForSales.mockSessionForSales.mockSignatureForSales';
const messages = [{ role: 'user', content: 'Synthetic test input' }];
const modelReply = { content: [{ type: 'text', text: 'test only' }] };
const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
let extract;
let fetchMock;

before(async () => {
  Object.assign(process.env, env);
  // Block all network activity before the module is loaded, including unexpected requests.
  fetchMock = mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected fetch during initialization');
  });
  ({ default: extract } = await import('../netlify/functions/extract.js'));
  assert.equal(fetchMock.mock.callCount(), 0);
});

after(() => {
  mock.restoreAll();
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function exercise({
  method = 'POST', auth = bearer, permission = true, rpcStatus = 200, modelStatus = 200, offline = null,
  body = JSON.stringify({ messages }), status, expectedUrls = [rpc],
}) {
  const requests = [];
  fetchMock.mock.mockImplementation(async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    if (request.url === offline) throw Error('synthetic private network error');
    if (request.url === rpc) {
      return Response.json(permission, { status: rpcStatus });
    }
    if (request.url === model) return Response.json(modelReply, { status: modelStatus });
    throw Error('Unexpected outbound request');
  });
  const headers = new Headers({ 'content-type': 'application/json' });
  if (auth !== null) headers.set('authorization', auth);
  const request = new Request('https://sales.example.invalid/api/extract', {
    method, headers, body: method === 'POST' ? body : undefined,
  });
  const response = await extract(request);
  assert.deepEqual(requests.map(r => r.url), expectedUrls);
  assert.equal(response.status, status);
  assert.match(response.headers.get('cache-control') || '', /\bno-store\b/i);
  assert.notEqual(response.headers.get('access-control-allow-origin'), '*');
  const text = await response.text();
  for (const secret of [bearer.slice(7), env.ANTHROPIC_API_KEY, 'synthetic private network error']) {
    assert.ok(!text.includes(secret), 'response exposed private information');
  }
  return { requests, text };
}

for (const method of ['GET', 'OPTIONS']) {
  test(method + ' cannot inspect configuration or call the model', async () => {
    await exercise({ method, status: 405, expectedUrls: [] });
  });
}

for (const [kind, auth] of [
  ['missing', null], ['wrong scheme', 'Basic test'], ['empty token', 'Bearer'],
  ['extra words', bearer + ' extra'],
]) {
  test(kind + ' authorization is rejected before fetching', async () => {
    await exercise({ auth, status: 401, expectedUrls: [] });
  });
}

for (const rpcStatus of [401, 403]) {
  test('RPC rejection ' + rpcStatus + ' cannot reach the model', async () => {
    await exercise({ rpcStatus, permission: { message: 'denied' }, status: 401 });
  });
}

for (const permission of [false, 'true', 1, [true], { allowed: true }]) {
  test('permission ' + JSON.stringify(permission) + ' does not grant access', async () => {
    await exercise({ permission, status: 403 });
  });
}

test('RPC network failure fails closed', async () => {
  await exercise({ offline: rpc, status: 503 });
});

test('upstream server error never grants access, even with boolean true', async () => {
  await exercise({ rpcStatus: 500, status: 503 });
});

test('check permission before parsing malformed input', async () => {
  await exercise({ permission: false, body: '{', status: 403 });
  await exercise({ body: '{', status: 400 });
  await exercise({ body: '{"messages":{}}', status: 400 });
});

test('model network failure does not expose internal details', async () => {
  await exercise({ offline: model, status: 502, expectedUrls: [rpc, model] });
});

for (const modelStatus of [401, 403]) {
  test('model rejection ' + modelStatus + ' does not sign the owner out', async () => {
    await exercise({ modelStatus, status: 502, expectedUrls: [rpc, model] });
  });
}

test('only boolean true authorizes the model request, with separate credentials', async () => {
  const { requests: [check, upstream], text } = await exercise({
    status: 200, expectedUrls: [rpc, model],
  });
  assert.equal(check.method, 'POST');
  assert.equal(check.redirect, 'error');
  assert.equal(check.cache, 'no-store');
  assert.equal(check.headers.get('authorization'), bearer);
  assert.equal(check.headers.get('apikey'), env.VITE_SUPABASE_ANON_KEY);
  assert.equal(check.headers.has('x-api-key'), false);
  assert.ok(!(await check.text()).includes(messages[0].content));
  assert.equal(upstream.method, 'POST');
  assert.equal(upstream.redirect, 'error');
  assert.equal(upstream.headers.get('x-api-key'), env.ANTHROPIC_API_KEY);
  assert.equal(upstream.headers.has('authorization'), false);
  assert.equal(upstream.headers.has('apikey'), false);
  const payload = await upstream.text();
  const forwarded = JSON.stringify([...upstream.headers]) + payload;
  assert.ok(!forwarded.includes(bearer.slice(7)));
  assert.ok(!forwarded.includes(env.VITE_SUPABASE_ANON_KEY));
  assert.deepEqual(JSON.parse(payload).messages, messages);
  assert.deepEqual(JSON.parse(text), modelReply);
});
