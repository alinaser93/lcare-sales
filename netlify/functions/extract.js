// Netlify Function: secure proxy to Anthropic's Messages API.
// The API key is read from the ANTHROPIC_API_KEY environment variable
// (set it in Netlify dashboard → Site settings → Environment variables).
// This keeps the key off the client and avoids browser CORS issues.
//
// Using Claude Haiku — the cheapest current model ($1/$5 per 1M tokens),
// ideal for structured extraction. ~3x cheaper than Sonnet.

const MODEL = 'claude-haiku-4-5';

export default async (request) => {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const authorization = request.headers.get('authorization');
  if (!/^Bearer [a-zA-Z0-9._~-]+$/i.test(authorization || '')) return json({ error: 'Unauthorized' }, 401);
  const { VITE_SUPABASE_URL: url, VITE_SUPABASE_ANON_KEY: apikey } = process.env;
  if (!apikey || !url?.startsWith('https://')) return json({ error: 'Access check unavailable' }, 503);
  try {
    // PostgREST validates the bearer token. Use the exact same session check as the sales table.
    const approval = await fetch(new URL('/rest/v1/rpc/lcare_sales_access', url).href, {
      method: 'POST', headers: { 'Content-Type': 'application/json', apikey, Authorization: authorization },
      body: '{}', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    if (approval.status === 401 || approval.status === 403) return json({ error: 'Unauthorized' }, 401);
    if (!approval.ok) return json({ error: 'Access check unavailable' }, 503);
    if (await approval.json() !== true) return json({ error: 'Forbidden' }, 403);
  } catch {
    return json({ error: 'Access check unavailable' }, 503);
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return json({ error: 'ANTHROPIC_API_KEY غير مضبوط في إعدادات Netlify' }, 500);
  }

  let body;
  try {
    body = await request.json();
    if (!body || !Array.isArray(body.messages)) return json({ error: 'Invalid messages' }, 400);
  } catch (e) {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  // Only forward the fields we expect; force a known-good model server-side.
  const payload = {
    model: MODEL,
    max_tokens: Math.min(body.max_tokens || 1500, 4096),
    messages: body.messages || [],
  };

  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(payload),
    });

    if (resp.status === 401 || resp.status === 403) return json({ error: 'Extraction service unavailable' }, 502);
    const text = await resp.text();
    return new Response(text, {
      status: resp.status,
      headers: {
        'content-type': 'application/json',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return json({ error: 'Upstream error' }, 502);
  }
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'content-type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}
