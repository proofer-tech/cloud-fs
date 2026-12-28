import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { handleMcp } from '../mcp/handler.js';
import { TeamStore } from '../store/teams.js';
import { VercelBlobStore } from '../store/vercel.js';
import {
  authorize,
  authServerMetadata,
  configProblems,
  googleCallback,
  hostAllowed,
  protectedResourceMetadata,
  register,
  setTeamRosterLookup,
  token,
} from './oauth.js';

// Team members sign in even when they are not on the allow lists.
const teams = new TeamStore(new VercelBlobStore());
setTeamRosterLookup((email) => teams.isMember(email));

const app = new Hono();

app.use(
  '*',
  cors({
    origin: '*',
    allowHeaders: ['authorization', 'content-type', 'mcp-protocol-version', 'mcp-session-id', 'last-event-id'],
    exposeHeaders: ['WWW-Authenticate', 'mcp-session-id'],
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  }),
);

app.use('*', async (c, next) => {
  if (!hostAllowed(c)) return c.json({ error: 'misdirected_request', error_description: 'Use the production URL' }, 421);
  await next();
});

app.get('/', (c) => {
  const problems = configProblems();
  return c.json({
    name: 'cloud-fs',
    mcp_endpoint: `${new URL(c.req.url).origin}/mcp`,
    configured: problems.length === 0,
    ...(problems.length ? { problems } : {}),
  });
});

// Discovery (RFC 9728 and RFC 8414), served at the root and the path-suffixed forms.
app.get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata(c)));
app.get('/.well-known/oauth-protected-resource/*', (c) => c.json(protectedResourceMetadata(c)));
app.get('/.well-known/oauth-authorization-server', (c) => c.json(authServerMetadata(c)));
app.get('/.well-known/oauth-authorization-server/*', (c) => c.json(authServerMetadata(c)));
app.get('/.well-known/openid-configuration', (c) => c.json(authServerMetadata(c)));

app.post('/register', register);
app.get('/authorize', authorize);
app.get('/oauth/google/callback', googleCallback);
app.post('/token', token);

app.all('/mcp', (c) => handleMcp(c));
app.all('/mcp/', (c) => handleMcp(c));

app.notFound((c) => c.json({ error: 'not_found' }, 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: 'server_error', error_description: 'Internal error' }, 500);
});

export default app;
