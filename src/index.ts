/** Cloudflare Worker entry point: GET /health, POST /mcp, and the OAuth endpoints. */
import type { Env } from './config.ts';
import { handleMcpPost, jsonResponse } from './mcp.ts';
import { authenticate, handleOAuth, unauthorized } from './oauth.ts';

const methodNotAllowed = (allow: string) => new Response('Method not allowed', { status: 405, headers: { Allow: allow } });

/** Server-to-server clients send no Origin; browser pages elsewhere are refused. */
function originAllowed(origin: string | null, self: string): boolean {
  if (!origin || origin === self) return true;
  if (!URL.canParse(origin)) return false;
  const { protocol, hostname } = new URL(origin);
  return protocol === 'https:' && (hostname === 'google.com' || hostname.endsWith('.google.com'));
}

async function mcpEndpoint(request: Request, env: Env, url: URL): Promise<Response> {
  // GET would open a server-to-client event stream, which a stateless server does not offer.
  if (request.method === 'GET') return methodNotAllowed('POST');
  if (!originAllowed(request.headers.get('origin'), url.origin)) return new Response('Forbidden origin', { status: 403 });
  if (!env.MCP_AUTH_TOKEN?.trim()) {
    return jsonResponse(
      { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Server misconfigured: MCP_AUTH_TOKEN is not set.' } },
      500,
    );
  }
  const auth = await authenticate(request, env);
  if (auth !== 'ok') return unauthorized(url.origin, auth);
  if (request.method !== 'POST') return methodNotAllowed('POST');
  return handleMcpPost(request, env);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/health') {
        if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed('GET');
        return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
      }
      if (url.pathname === '/mcp' || url.pathname === '/mcp/') return await mcpEndpoint(request, env, url);
      return (await handleOAuth(request, env, url)) ?? new Response('Not found', { status: 404 });
    } catch (error) {
      console.error(`${request.method} ${url.pathname} failed:`, error);
      return new Response('Internal server error', { status: 500 });
    }
  },
};
