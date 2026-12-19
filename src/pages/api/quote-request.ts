// Static Astro preview cannot persist an inquiry. Only Pages Functions own
// runtime intake. Never simulate a receipt or echo a request from this stub.
import type { APIRoute } from 'astro';

export const POST: APIRoute = () =>
  Response.json({ ok: false, error: 'This preview cannot accept requests.' }, {
    status: 503, headers: { 'cache-control': 'no-store' },
  });
export const GET: APIRoute = () =>
  Response.json({ ok: false, error: 'Method not allowed.' }, {
    status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' },
  });
