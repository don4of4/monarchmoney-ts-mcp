#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { config } from 'dotenv';
import { z } from 'zod';
import { realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import { buildTools, type Tool } from './tools.js';

// Load the .env that sits next to this package, not whatever the launcher's
// cwd happens to be, and let it win over values the MCP client passes in.
// The login refresh script rewrites MONARCH_TOKEN in that file only, so a
// token copied into a client config goes stale and must not shadow it.
const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));
const loadEnv = (path: string) => config({ path, override: true });
loadEnv(ENV_FILE);

// Globally redirect ALL console output to stderr to prevent JSON-RPC protocol issues
// This must be done before importing MonarchClient
console.log = (...args: any[]) => console.error(...args);
console.info = (...args: any[]) => console.error(...args);
console.warn = (...args: any[]) => console.error(...args);
console.debug = (...args: any[]) => console.error(...args);

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { MonarchClient } = require('monarchmoney');

// Keep console redirected for the entire lifecycle to prevent any stdout pollution
// Don't restore console methods

const ConfigSchema = z.object({
  MONARCH_EMAIL: z.string().email().optional(),
  MONARCH_PASSWORD: z.string().min(1).optional(),
  MONARCH_MFA_SECRET: z.string().optional(),
  MONARCH_TOKEN: z.string().optional(),
}).refine(
  data => data.MONARCH_TOKEN || (data.MONARCH_EMAIL && data.MONARCH_PASSWORD),
  { message: 'Either MONARCH_TOKEN or both MONARCH_EMAIL and MONARCH_PASSWORD are required' }
);

// Monarch refused the session, or the SDK no longer has one to send.
function isAuthError(error: any): boolean {
  return error?.code === 'AUTH_ERROR' || error?.code === 'SESSION_EXPIRED' || error?.statusCode === 401;
}

export class MonarchMcpServer {
  readonly server: Server;
  private monarchClient: any;
  private isAuthenticated = false;
  private tokenInUse?: string;
  private readonly tools: Map<string, Tool>;

  constructor(monarchClient?: any, private envFile = ENV_FILE) {
    this.server = new Server(
      {
        name: 'monarchmoney-mcp',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.monarchClient = monarchClient ?? new MonarchClient({
      baseURL: 'https://api.monarch.com',
      timeout: 30000,
    });
    this.tools = new Map(Object.entries(buildTools(this.monarchClient)));

    this.setupToolHandlers();
  }

  private setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      console.error('🔍 Client requesting tools list...');

      try {
        await this.ensureAuthenticated();
        console.error('✅ Authentication successful');

        return {
          tools: [...this.tools].map(([name, tool]) => ({
            name,
            description: tool.description,
            inputSchema: { type: 'object', properties: tool.properties ?? {}, required: tool.required ?? [] },
            // Lets a client decide when to ask before running a tool
            annotations: tool.write ? { readOnlyHint: false, destructiveHint: true } : { readOnlyHint: true },
          })),
        };
      } catch (error) {
        console.error('❌ Failed to authenticate for tools list');
        throw error; // Re-throw to let MCP handle it
      }
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {} } = request.params;
      console.error(`🔧 Executing tool: ${name}`);

      try {
        const tool = this.findTool(name, args);
        const result = await this.callWithSession(tool, args);
        console.error(`✅ Tool ${name} executed successfully`);

        return {
          content: [
            {
              type: 'text',
              text: result == null ? `No data returned for ${name}` : tool.format(result, args),
            },
          ],
        };
      } catch (error) {
        console.error(`💥 Tool ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
        throw new McpError(
          ErrorCode.InternalError,
          `🔧 Tool Error (${name}): ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  }

  // Refuses a call that could only fail, or do something else than was asked, before anything is sent.
  private findTool(name: string, args: Record<string, any>): Tool {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }
    const missing = (tool.required ?? []).filter(key => args[key] === undefined || args[key] === null || args[key] === '');
    if (missing.length) {
      throw new McpError(ErrorCode.InvalidParams, `Missing: ${missing.join(', ')}`);
    }
    return tool;
  }

  // The login script can replace the token in .env while this server runs, and
  // the SDK drops its session after a week. Both are picked up here.
  private async callWithSession(tool: Tool, args: any): Promise<any> {
    await this.ensureAuthenticated();
    const tokenSent = this.tokenInUse;

    try {
      return await tool.run(args);
    } catch (error) {
      if (!isAuthError(error)) throw error;
      if (!(await this.renewSession(tokenSent, error))) throw this.rejectedSessionError(error);
    }

    if (tool.write) {
      throw new Error(
        'The Monarch session had expired and is renewed now. This change was not sent again: ' +
        'check whether it was applied, then call the tool again.'
      );
    }

    try {
      return await tool.run(args);
    } catch (error) {
      throw isAuthError(error) ? this.rejectedSessionError(error) : error;
    }
  }

  // False when signing in again would only send the token that was just refused.
  private async renewSession(tokenSent: string | undefined, error: any): Promise<boolean> {
    loadEnv(this.envFile);
    const sessionLost = error.code === 'SESSION_EXPIRED'; // the SDK's own copy, nothing was sent
    if ((process.env.MONARCH_TOKEN || undefined) === tokenSent && !sessionLost) {
      return false;
    }
    this.isAuthenticated = false;
    await this.ensureAuthenticated();
    return true;
  }

  private rejectedSessionError(error: any): Error {
    return new Error(
      `Monarch did not accept the session (${error.message}). Run your Monarch login script so that it ` +
      `writes a new MONARCH_TOKEN to ${this.envFile}, then call the tool again. No restart is needed.`
    );
  }

  private async ensureAuthenticated() {
    if (this.isAuthenticated) {
      return;
    }

    try {
      ConfigSchema.parse(process.env);
    } catch (configError) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Configuration Error: Please set MONARCH_TOKEN or both MONARCH_EMAIL and MONARCH_PASSWORD. ${configError instanceof Error ? configError.message : String(configError)}`
      );
    }

    try {
      const config = ConfigSchema.parse(process.env);
      this.tokenInUse = config.MONARCH_TOKEN || undefined;

      if (config.MONARCH_TOKEN) {
        // Token-based auth — use pre-existing session token directly
        console.error('Using token-based authentication');
        this.monarchClient.setToken(config.MONARCH_TOKEN);
        this.isAuthenticated = true;
        console.error('Token authentication configured');
      } else {
        // Email/password login
        console.error(`Attempting login for: ${config.MONARCH_EMAIL}`);
        await this.monarchClient.login({
          email: config.MONARCH_EMAIL,
          password: config.MONARCH_PASSWORD,
          mfaSecretKey: config.MONARCH_MFA_SECRET,
        });
        this.isAuthenticated = true;
        console.error(`Login successful: ${config.MONARCH_EMAIL}`);
      }
    } catch (error: any) {
      // Enhanced error messages based on MonarchMoney API responses
      let userFriendlyMessage = '';

      if (error.message?.includes('Forbidden')) {
        userFriendlyMessage = '🚫 AUTH ERROR: Invalid email/password combination. Please check your MonarchMoney credentials in Claude Desktop extension settings.';
      } else if (error.message?.includes('401')) {
        userFriendlyMessage = '🔑 AUTH ERROR: Unauthorized - Please verify your MonarchMoney email and password are correct.';
      } else if (error.message?.includes('429')) {
        userFriendlyMessage = '⏳ RATE LIMITED: Too many login attempts. Please wait a few minutes before trying again.';
      } else if (error.message?.includes('MFA') || error.message?.includes('totp')) {
        userFriendlyMessage = '🔐 MFA ERROR: Multi-Factor Authentication required. Please configure your TOTP secret in Claude Desktop extension settings.';
      } else if (error.message?.includes('network') || error.message?.includes('timeout')) {
        userFriendlyMessage = '🌐 NETWORK ERROR: Unable to connect to MonarchMoney servers. Check your internet connection.';
      } else if (error.code === 'AUTH_ERROR') {
        userFriendlyMessage = `🚫 MONARCH AUTH ERROR: ${error.message}`;
      } else {
        userFriendlyMessage = `❌ LOGIN FAILED: ${error.message || 'Unknown authentication error'}`;
      }

      // Log detailed error to stderr for debugging
      console.error(`💥 Authentication Error Details: ${JSON.stringify({
        message: error.message,
        code: error.code,
        details: error.details,
        stack: error.stack?.split('\n')[0]  // Just first line
      }, null, 2)}`);

      throw new McpError(
        ErrorCode.InternalError,
        userFriendlyMessage
      );
    }
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('🚀 MonarchMoney MCP server running on stdio');
    console.error('📋 Waiting for client connection...');
  }
}

// Start only when run as a program, so tests can import the class.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  new MonarchMcpServer().run().catch((error) => {
    console.error('Fatal error in main():', error);
    process.exit(1);
  });
}
