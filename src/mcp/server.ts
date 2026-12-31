import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { services as defaultServices, type Services } from '../server/services.js';
import { workspaceNotice } from '../mounts/workspaces.js';
import { PERSONAL_WORKSPACE } from '../store/teams.js';
import { INTRO } from './intro.js';
import { registerTools } from './tools.js';

/** Who is calling, and which MCP session the call belongs to. */
export type RequestContext = { sub: string; email: string; sessionId: string; initializing?: boolean };

/** Introduces the server, then names the context-protocol workspaces a new session starts with. */
async function instructionsFor(ctx: RequestContext, services: Services): Promise<string> {
  const user = { sub: ctx.sub, email: ctx.email };
  const { control } = services.session(user, PERSONAL_WORKSPACE, ctx.sessionId);
  const drives = await control.contextWorkspaces(PERSONAL_WORKSPACE);
  if (drives.length === 0) return INTRO;
  return [INTRO, `context-protocol workspaces: ${drives.map((d) => `${d}:`).join(', ')}`, ...drives.map(workspaceNotice)].join('\n');
}

// One server per request.
export async function buildServer(ctx: RequestContext, services: Services = defaultServices): Promise<McpServer> {
  // Only the initialize response carries instructions.
  const instructions = ctx.initializing ? await instructionsFor(ctx, services) : undefined;
  const server = new McpServer({ name: 'cloud-fs', title: 'cloud-fs', version: '0.1.0', description: INTRO }, { instructions });
  registerTools(server, services, { user: { sub: ctx.sub, email: ctx.email }, sessionId: ctx.sessionId });
  return server;
}
