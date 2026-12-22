/**
 * A minimal single-owner OAuth 2.1 server (authorization code + PKCE), because Gemini custom
 * apps can only authenticate with OAuth. The owner approves a connection by entering
 * MCP_AUTH_TOKEN on the consent page.
 *
 * It is stateless: codes and tokens are HMAC-signed with a key derived from MCP_AUTH_TOKEN,
 * so changing that secret revokes every issued token. An authorization code cannot be marked
 * as used, but it expires after five minutes and is useless without the PKCE verifier.
 *
 * Requirements: https://developers.google.com/connected-apps/mcp/oauth
 */
import type { Env } from './config.ts';
import { base64Decode, base64UrlEncode, constantTimeEqual, sha256, utf8DecodeText, utf8Encode } from './encoding.ts';
import { jsonResponse } from './mcp.ts';

const CODE_TTL = 5 * 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 365 * 24 * 60 * 60;
const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'];

interface Claims {
  typ: 'code' | 'access' | 'refresh';
  exp: number;
  cid: string;
  scope?: string;
  /** Authorization codes: redirect URI and PKCE challenge. */
  ruri?: string;
  cc?: string;
  /** Access tokens: the server origin they are valid for. */
  aud?: string;
}

const now = () => Math.floor(Date.now() / 1000);
const randomId = (bytes: number) => base64UrlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
const secretOf = (env: Env) => env.MCP_AUTH_TOKEN?.trim() ?? '';

async function signingKey(env: Env): Promise<CryptoKey> {
  const material = new Uint8Array(await sha256(`multi-repo-github-mcp:oauth:${secretOf(env)}`));
  return crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function sign(env: Env, claims: Claims): Promise<string> {
  const payload = base64UrlEncode(utf8Encode(JSON.stringify(claims)));
  const mac = await crypto.subtle.sign('HMAC', await signingKey(env), utf8Encode(payload));
  return `mcp1.${payload}.${base64UrlEncode(new Uint8Array(mac))}`;
}

async function verify(env: Env, token: string, type: Claims['typ']): Promise<Claims | null> {
  const match = /^mcp1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!match) return null;
  const [, payload, signature] = match;
  const key = await signingKey(env);
  if (!(await crypto.subtle.verify('HMAC', key, base64Decode(signature!), utf8Encode(payload!)))) return null;
  const claims = JSON.parse(utf8DecodeText(base64Decode(payload!))!) as Claims;
  return claims.typ === type && claims.exp > now() ? claims : null;
}

/** Accepts the static token or an OAuth access token issued for this origin. */
export async function authenticate(request: Request, env: Env): Promise<'ok' | 'missing' | 'invalid'> {
  const token = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) return 'missing';
  if (await constantTimeEqual(token, secretOf(env))) return 'ok';
  const claims = await verify(env, token, 'access');
  return claims && claims.aud === new URL(request.url).origin ? 'ok' : 'invalid';
}

export function unauthorized(origin: string, reason: 'missing' | 'invalid'): Response {
  const challenge =
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` +
    (reason === 'invalid' ? ', error="invalid_token"' : '');
  return jsonResponse(
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: missing or invalid bearer token' } },
    401,
    { 'WWW-Authenticate': challenge },
  );
}

/** Only Google's OAuth relay, which Gemini uses, may receive an authorization code. */
function isAllowedRedirect(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 2000 || !URL.canParse(uri)) return false;
  const url = new URL(uri);
  return (
    url.href === uri && // no dot segments or other normalisation tricks
    url.protocol === 'https:' &&
    /^oauth-redirect(-sandbox|-test)?\.googleusercontent\.com$/.test(url.host) &&
    /^\/[ra]\/./.test(url.pathname) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

function oauthError(error: string, description: string, status = 400): Response {
  return jsonResponse({ error, error_description: description }, status);
}

/** Dynamic Client Registration (RFC 7591). */
async function register(request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = ((await request.json()) ?? {}) as Record<string, unknown>;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return oauthError('invalid_client_metadata', 'The body must be JSON.');
  }
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(isAllowedRedirect)) {
    return oauthError('invalid_redirect_uri', 'Only Google OAuth redirect URIs (used by Gemini) are accepted.');
  }
  const method = body.token_endpoint_auth_method ?? 'none';
  if (typeof method !== 'string' || !AUTH_METHODS.includes(method)) {
    return oauthError('invalid_client_metadata', `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(', ')}.`);
  }
  // Registration is open, so a client secret could not identify anyone. Security rests on
  // PKCE, the redirect allowlist and the owner's consent; a secret is only issued to clients
  // that expect to receive one.
  return jsonResponse(
    {
      client_id: `client_${randomId(16)}`,
      client_id_issued_at: now(),
      ...(method === 'none' ? {} : { client_secret: randomId(32), client_secret_expires_at: 0 }),
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
    201,
  );
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function htmlPage(status: number, content: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>multi-repo-github-mcp</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem}
input,button{font:inherit;box-sizing:border-box;width:100%;margin-top:.5rem;padding:.6rem}
code{word-break:break-all}.error{color:#b00020}</style></head><body>${content}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // No form-action directive: browsers would apply it to Google's follow-up redirect too.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

const AUTHORIZE_PARAMS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'scope',
  'resource',
];

function consentPage(params: URLSearchParams, redirectUri: string, error?: string): Response {
  const hidden = AUTHORIZE_PARAMS.filter((name) => params.has(name))
    .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(params.get(name)!)}">`)
    .join('');
  const target = new URL(redirectUri);
  return htmlPage(
    error ? 401 : 200,
    `<h1>Connect your GitHub tools?</h1>
<p>An MCP client is asking to read and change the repositories this server allows, and to run their CI.</p>
<p>After approval you return to <code>${escapeHtml(target.host + target.pathname)}</code>.</p>
<p><strong>Continue only if you started this connection yourself just now.</strong></p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/oauth/authorize">${hidden}
<label>Server access token (MCP_AUTH_TOKEN)
<input type="password" name="token" required autocomplete="off"></label>
<button type="submit">Allow access</button></form>`,
  );
}

async function authorize(request: Request, env: Env, url: URL): Promise<Response> {
  const params = request.method === 'POST' ? new URLSearchParams(await request.text()) : url.searchParams;
  const redirectUri = params.get('redirect_uri');
  const clientId = params.get('client_id');
  // Never redirect to an address that has not been checked.
  if (!isAllowedRedirect(redirectUri) || !clientId) {
    return htmlPage(400, '<h1>Invalid authorization request</h1><p>Unknown client or redirect address.</p>');
  }
  const redirectBack = (values: Record<string, string>) => {
    const target = new URL(redirectUri);
    for (const [key, value] of Object.entries(values)) target.searchParams.set(key, value);
    const state = params.get('state');
    if (state !== null) target.searchParams.set('state', state);
    return new Response(null, { status: 303, headers: { Location: target.href, 'Cache-Control': 'no-store' } });
  };

  if (params.get('response_type') !== 'code') return redirectBack({ error: 'unsupported_response_type' });
  const challenge = params.get('code_challenge');
  if (!challenge || params.get('code_challenge_method') !== 'S256') {
    return redirectBack({ error: 'invalid_request', error_description: 'PKCE with S256 is required.' });
  }
  const resource = params.get('resource');
  if (resource && !(URL.canParse(resource) && new URL(resource).origin === url.origin)) {
    return redirectBack({ error: 'invalid_target' });
  }
  if (!secretOf(env)) return htmlPage(500, '<h1>Not configured</h1><p>The MCP_AUTH_TOKEN secret is not set.</p>');

  if (request.method !== 'POST') return consentPage(params, redirectUri);
  if (!(await constantTimeEqual((params.get('token') ?? '').trim(), secretOf(env)))) {
    return consentPage(params, redirectUri, 'That token is not correct.');
  }
  const code = await sign(env, {
    typ: 'code',
    exp: now() + CODE_TTL,
    cid: clientId,
    ruri: redirectUri,
    cc: challenge,
    scope: params.get('scope') ?? undefined,
  });
  return redirectBack({ code });
}

/** client_id from the form body, or from HTTP Basic authentication. */
function readClientId(request: Request, form: URLSearchParams): string | null {
  const fromForm = form.get('client_id');
  if (fromForm) return fromForm;
  const basic = /^Basic\s+([A-Za-z0-9+/]+=*)\s*$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!basic) return null;
  const user = utf8DecodeText(base64Decode(basic))?.split(':')[0];
  return user ? new URLSearchParams(`id=${user}`).get('id') : null;
}

async function token(request: Request, env: Env, url: URL): Promise<Response> {
  if (!secretOf(env)) return oauthError('server_error', 'MCP_AUTH_TOKEN is not set.', 500);
  const form = new URLSearchParams(await request.text());
  const clientId = readClientId(request, form);

  const issue = async (claims: Claims, refreshToken: string) =>
    jsonResponse({
      access_token: await sign(env, {
        typ: 'access',
        exp: now() + ACCESS_TTL,
        cid: claims.cid,
        aud: url.origin,
      }),
      token_type: 'Bearer',
      expires_in: ACCESS_TTL,
      refresh_token: refreshToken,
      ...(claims.scope ? { scope: claims.scope } : {}),
    });

  switch (form.get('grant_type')) {
    case 'authorization_code': {
      const claims = await verify(env, form.get('code') ?? '', 'code');
      const challenge = base64UrlEncode(await sha256(form.get('code_verifier') ?? ''));
      const redirectUri = form.get('redirect_uri');
      if (!claims || claims.cid !== clientId || claims.cc !== challenge || (redirectUri && redirectUri !== claims.ruri)) {
        return oauthError('invalid_grant', 'The authorization code is invalid or expired, or PKCE verification failed.');
      }
      const refreshToken = await sign(env, {
        typ: 'refresh',
        exp: now() + REFRESH_TTL,
        cid: claims.cid,
        scope: claims.scope,
      });
      return issue(claims, refreshToken);
    }
    case 'refresh_token': {
      const refreshToken = form.get('refresh_token') ?? '';
      const claims = await verify(env, refreshToken, 'refresh');
      if (!claims || claims.cid !== clientId) return oauthError('invalid_grant', 'The refresh token is invalid or expired.');
      // Returned unchanged: Google asks servers not to rotate refresh tokens.
      return issue(claims, refreshToken);
    }
    default:
      return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }
}

/** Discovery and OAuth endpoints. Returns null for any other request. */
export async function handleOAuth(request: Request, env: Env, url: URL): Promise<Response | null> {
  const { origin, pathname } = url;
  const route = `${request.method} ${pathname}`;
  switch (route) {
    case 'GET /.well-known/oauth-protected-resource':
    case 'GET /.well-known/oauth-protected-resource/mcp':
      return jsonResponse({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        resource_name: 'multi-repo-github-mcp',
      });
    case 'GET /.well-known/oauth-authorization-server':
    case 'GET /.well-known/openid-configuration':
      return jsonResponse({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: AUTH_METHODS,
      });
    case 'POST /oauth/register':
      return register(request);
    case 'GET /oauth/authorize':
    case 'POST /oauth/authorize':
      return authorize(request, env, url);
    case 'POST /oauth/token':
      return token(request, env, url);
    default:
      return null;
  }
}
