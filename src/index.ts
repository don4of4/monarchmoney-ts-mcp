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

// The SDK client also carries session, cache and raw GraphQL methods. Those are
// not tools: some return or replace the session token. Only these are offered.
const CLIENT_TOOLS = ['get_me', 'get_accounts'];

// SDK methods that are never offered as a tool. Deleting every rule takes no
// arguments, so a single mistaken call could not be stopped or undone.
const EXCLUDED_TOOLS = ['transactions_deleteAllTransactionRules'];

// Hints a client can use to decide when to ask before running a tool. Anything
// that is not plainly a read or a plain addition counts as destructive.
function toolAnnotations(toolName: string) {
  const method = CLIENT_TOOLS.includes(toolName) ? toolName : toolName.slice(toolName.indexOf('_') + 1);
  if (/^(get|is[A-Z]|smartQuery$)/.test(method)) {
    return { readOnlyHint: true };
  }
  const onlyAdds =
    /^(create|add|requestRefresh$)/.test(method) &&
    method !== 'createTransactionRule'; // can rewrite existing transactions
  return { readOnlyHint: false, destructiveHint: !onlyAdds };
}

// Monarch refused the session, or the SDK no longer has one to send.
function isAuthError(error: any): boolean {
  return error?.code === 'AUTH_ERROR' || error?.code === 'SESSION_EXPIRED' || error?.statusCode === 401;
}

export class MonarchMcpServer {
  readonly server: Server;
  private monarchClient: any;
  private isAuthenticated = false;
  private tokenInUse?: string;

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

    this.setupToolHandlers();
  }

  private setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      console.error('🔍 Client requesting tools list...');

      try {
        await this.ensureAuthenticated();
        console.error('✅ Authentication successful, discovering tools...');

        // Dynamically discover all available methods from the MonarchMoney client
        const tools = this.discoverAvailableTools();
        console.error(`🛠️ Discovered ${tools.length} tools`);

        return { tools };
      } catch (error) {
        console.error('❌ Failed to authenticate for tools list');
        throw error; // Re-throw to let MCP handle it
      }
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      console.error(`🔧 Executing tool: ${name}`);

      try {
        const result = await this.callWithSession(name, args || {});
        console.error(`✅ Tool ${name} executed successfully`);

        return {
          content: [
            {
              type: 'text',
              text: this.formatResult(name, result, args),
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

  private discoverAvailableTools() {
    const tools: any[] = [];
    
    // Dynamically discover all API modules and their methods
    const apiModules = [
      { name: 'accounts', client: this.monarchClient.accounts },
      { name: 'transactions', client: this.monarchClient.transactions },
      { name: 'budgets', client: this.monarchClient.budgets },
      { name: 'categories', client: this.monarchClient.categories },
      { name: 'cashflow', client: this.monarchClient.cashflow },
      { name: 'recurring', client: this.monarchClient.recurring },
      { name: 'institutions', client: this.monarchClient.institutions },
      { name: 'insights', client: this.monarchClient.insights },
    ];

    apiModules.forEach(({ name: moduleName, client }) => {
      if (!client) return;
      
      // Get all method names from the client
      const methodNames = Object.getOwnPropertyNames(Object.getPrototypeOf(client))
        .filter(name => 
          name !== 'constructor' && 
          typeof client[name] === 'function' &&
          !name.startsWith('_') // Skip private methods
        );

      methodNames.forEach(methodName => {
        const toolName = `${moduleName}_${methodName}`;
        
        tools.push({
          name: toolName,
          description: `${this.generateMethodDescription(moduleName, methodName)}`,
          inputSchema: this.generateInputSchema(moduleName, methodName),
        });
      });
    });

    // Add direct client methods (like get_me)
    CLIENT_TOOLS.forEach(methodName => {
      tools.push({
        name: methodName,
        description: `${this.generateMethodDescription('client', methodName)}`,
        inputSchema: this.generateInputSchema('client', methodName),
      });
    });

    // Add special natural language transaction query tool
    tools.push({
      name: 'transactions_smartQuery',
      description: 'Smart transaction search using natural language queries (e.g., "last 3 Amazon charges", "largest transactions this month")',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Natural language query (e.g., "last 5 Amazon purchases", "biggest transactions this month", "Starbucks charges over $10")'
          },
          verbosity: {
            type: 'string',
            enum: ['brief', 'summary', 'detailed'],
            description: 'Output detail level: brief (totals only), summary (default), detailed (full info)',
            default: 'summary'
          },
        },
        required: ['query'],
      },
    });

    // Add pre-aggregated summary tools for ultra-efficient queries
    const summaryTools = [
      {
        name: 'spending_getByCategoryMonth',
        description: 'Get spending breakdown by category for current month (ultra-compact format)',
        inputSchema: {
          type: 'object',
          properties: {
            month: { type: 'string', description: 'Month in YYYY-MM format (defaults to current month)' },
            topN: { type: 'number', description: 'Number of top categories to show (default: 10)', default: 10 },
          },
        },
      },
      {
        name: 'accounts_getBalanceTrends',
        description: 'Get account balance changes summary (gains/losses)',
        inputSchema: {
          type: 'object',
          properties: {
            period: { type: 'string', enum: ['week', 'month', 'quarter'], description: 'Period for comparison', default: 'month' },
          },
        },
      },
      {
        name: 'budget_getVarianceSummary',
        description: 'Get budget vs actual spending summary (over/under budget categories)',
        inputSchema: {
          type: 'object',
          properties: {
            month: { type: 'string', description: 'Month in YYYY-MM format (defaults to current month)' },
          },
        },
      },
      {
        name: 'insights_getQuickStats',
        description: 'Get key financial metrics in ultra-compact format',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
    ];

    summaryTools.forEach(tool => tools.push(tool));

    return tools
      .filter(tool => !EXCLUDED_TOOLS.includes(tool.name))
      .map(tool => ({ ...tool, annotations: toolAnnotations(tool.name) }));
  }

  private generateMethodDescription(moduleName: string, methodName: string): string {
    const descriptions: { [key: string]: string } = {
      // Accounts
      'accounts_getAll': 'Get all MonarchMoney accounts',
      'accounts_getById': 'Get account by ID',
      'accounts_getBalanceHistory': 'Get account balance history',
      'accounts_getNetWorthHistory': 'Get net worth history',
      'accounts_updateAccount': 'Update account information',
      'accounts_createManualAccount': 'Create a manual account',
      'accounts_deleteAccount': 'Delete an account',
      
      // Transactions
      'transactions_getTransactions': 'Get transactions with filtering options',
      'transactions_getTransactionDetails': 'Get detailed transaction information',
      'transactions_createTransaction': 'Create a new transaction',
      'transactions_updateTransaction': 'Update transaction details',
      'transactions_deleteTransaction': 'Delete a transaction',
      'transactions_getTransactionsSummary': 'Get transactions summary',
      'transactions_getTransactionRules': 'Get all transaction rules with criteria and actions',
      'transactions_createTransactionRule': 'Create a new transaction rule with match criteria and actions',
      'transactions_updateTransactionRule': 'Update an existing transaction rule by ID',
      'transactions_deleteTransactionRule': 'Delete a transaction rule by ID',
      'transactions_updateTransactionRuleOrder': 'Change the priority order of a transaction rule',
      
      // Budgets
      'budgets_getBudgets': 'Get budget information',
      'budgets_createBudget': 'Create a new budget',
      'budgets_updateBudget': 'Update budget details',
      'budgets_deleteBudget': 'Delete a budget',
      'budgets_getBudgetSummary': 'Get budget summary',
      
      // Categories
      'categories_getCategories': 'Get all transaction categories',
      'categories_createCategory': 'Create a new category',
      'categories_updateCategory': 'Update category details',
      'categories_deleteCategory': 'Delete a category',
      
      // Cashflow
      'cashflow_getCashflowSummary': 'Get cashflow summary',
      'cashflow_getCashflowWidget': 'Get cashflow widget data',
      
      // Recurring
      'recurring_getRecurringStreams': 'Get recurring income/expense streams',
      'recurring_createRecurringStream': 'Create recurring stream',
      'recurring_updateRecurringStream': 'Update recurring stream',
      'recurring_deleteRecurringStream': 'Delete recurring stream',
      
      // Institutions
      'institutions_getInstitutions': 'Get financial institutions',
      'institutions_getInstitutionAccounts': 'Get accounts for specific institution',
      
      // Insights
      'insights_getNetWorthHistory': 'Get net worth over time',
      'insights_getSpendingByCategory': 'Get spending breakdown by category',
      'insights_getIncomeVsExpenses': 'Get income vs expenses analysis',
      
      // Direct client methods
      'get_me': 'Get current user profile information',
    };

    const key = moduleName === 'client' ? methodName : `${moduleName}_${methodName}`;
    return descriptions[key] || `Execute ${methodName} on ${moduleName} module`;
  }

  private generateInputSchema(moduleName: string, methodName: string): any {
    // Transaction rule CRUD schemas
    if (methodName === 'createTransactionRule') {
      return {
        type: 'object',
        properties: {
          merchantCriteria: { type: 'array', items: { type: 'object', properties: { operator: { type: 'string', enum: ['eq', 'contains'] }, value: { type: 'string' } }, required: ['operator', 'value'] }, description: 'Match merchant name criteria' },
          amountCriteria: { type: 'object', properties: { isExpense: { type: 'boolean' }, operator: { type: 'string', enum: ['gt', 'lt', 'eq', 'between'] }, value: { type: 'number' }, valueRange: { type: 'object', properties: { lower: { type: 'number' }, upper: { type: 'number' } } } }, description: 'Match amount criteria' },
          categoryIds: { type: 'array', items: { type: 'string' }, description: 'Match category IDs' },
          accountIds: { type: 'array', items: { type: 'string' }, description: 'Match account IDs' },
          setCategoryAction: { type: 'string', description: 'Category ID to set on matching transactions' },
          setMerchantAction: { type: 'string', description: 'Merchant name to set on matching transactions' },
          addTagsAction: { type: 'array', items: { type: 'string' }, description: 'Tag IDs to add to matching transactions' },
          sendNotificationAction: { type: 'boolean', description: 'Send notification when rule applies' },
          setHideFromReportsAction: { type: 'boolean', description: 'Hide matching transactions from reports' },
          reviewStatusAction: { type: 'string', enum: ['reviewed', 'needs_review'], description: 'Set review status on matching transactions' },
          applyToExistingTransactions: { type: 'boolean', description: 'Apply rule to existing transactions' },
        },
      };
    }
    if (methodName === 'updateTransactionRule') {
      return {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'ID of the rule to update' },
          merchantCriteria: { type: 'array', items: { type: 'object', properties: { operator: { type: 'string', enum: ['eq', 'contains'] }, value: { type: 'string' } }, required: ['operator', 'value'] }, description: 'Match merchant name criteria' },
          amountCriteria: { type: 'object', properties: { isExpense: { type: 'boolean' }, operator: { type: 'string', enum: ['gt', 'lt', 'eq', 'between'] }, value: { type: 'number' } }, description: 'Match amount criteria' },
          categoryIds: { type: 'array', items: { type: 'string' }, description: 'Match category IDs' },
          accountIds: { type: 'array', items: { type: 'string' }, description: 'Match account IDs' },
          setCategoryAction: { type: 'string', description: 'Category ID to set' },
          setMerchantAction: { type: 'string', description: 'Merchant name to set' },
          addTagsAction: { type: 'array', items: { type: 'string' }, description: 'Tag IDs to add' },
          sendNotificationAction: { type: 'boolean', description: 'Send notification when rule applies' },
          setHideFromReportsAction: { type: 'boolean', description: 'Hide from reports' },
          reviewStatusAction: { type: 'string', enum: ['reviewed', 'needs_review'], description: 'Set review status' },
        },
        required: ['id'],
      };
    }
    if (methodName === 'deleteTransactionRule') {
      return {
        type: 'object',
        properties: {
          ruleId: { type: 'string', description: 'ID of the rule to delete' },
        },
        required: ['ruleId'],
      };
    }
    if (methodName === 'updateTransactionRuleOrder') {
      return {
        type: 'object',
        properties: {
          ruleId: { type: 'string', description: 'ID of the rule to reorder' },
          order: { type: 'number', description: 'New position (0-based index)' },
        },
        required: ['ruleId', 'order'],
      };
    }
    if (methodName === 'getTransactionRules') {
      return { type: 'object', properties: {} };
    }

    // Common schema patterns based on method names
    if (methodName.includes('getById') || methodName.includes('ById')) {
      return {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The ID of the item to retrieve' },
        },
        required: ['id'],
      };
    }

    if (methodName.includes('Transactions') || methodName === 'getTransactions') {
      return {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum number of results (default: 25, max: 100)', default: 25 },
          offset: { type: 'number', description: 'Pagination offset', default: 0 },
          startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, defaults to 30 days ago)' },
          endDate: { type: 'string', description: 'End date (YYYY-MM-DD, defaults to today)' },
          accountIds: { type: 'array', items: { type: 'string' }, description: 'Filter by account IDs' },
          categoryIds: { type: 'array', items: { type: 'string' }, description: 'Filter by category IDs' },
          search: { type: 'string', description: 'Search term for merchant names or descriptions' },
          absAmountRange: { type: 'array', items: { type: 'number' }, description: 'Filter by amount range [min, max]' },
          verbosity: {
            type: 'string',
            enum: ['brief', 'summary', 'detailed'],
            description: 'Output detail level: brief (totals only), summary (default), detailed (full info)',
            default: 'summary'
          },
        },
      };
    }

    if (methodName.includes('History') || methodName.includes('OverTime')) {
      return {
        type: 'object',
        properties: {
          startDate: { type: 'string', description: 'Start date (YYYY-MM-DD)' },
          endDate: { type: 'string', description: 'End date (YYYY-MM-DD)' },
        },
      };
    }

    if (methodName.includes('create') || methodName.includes('update')) {
      return {
        type: 'object',
        properties: {
          data: { type: 'object', description: 'Data for the operation' },
        },
        required: ['data'],
      };
    }

    // Default schema for methods without specific parameters - add verbosity to data-heavy operations
    const properties: any = {};

    if (methodName.includes('getAll') || methodName.includes('get') && !methodName.includes('ById')) {
      properties.verbosity = {
        type: 'string',
        enum: ['brief', 'summary', 'detailed'],
        description: 'Output detail level: brief (totals only), summary (default), detailed (full info)',
        default: 'summary'
      };
    }

    return {
      type: 'object',
      properties,
    };
  }

  // The login script can replace the token in .env while this server runs, and
  // the SDK drops its session after a week. Both are picked up here.
  private async callWithSession(toolName: string, args: any): Promise<any> {
    await this.ensureAuthenticated();
    const tokenSent = this.tokenInUse;

    try {
      return await this.callDynamicMethod(toolName, args);
    } catch (error) {
      if (!isAuthError(error)) throw error;
      if (!(await this.renewSession(tokenSent, error))) throw this.rejectedSessionError(error);
    }

    if (!toolAnnotations(toolName).readOnlyHint) {
      throw new Error(
        'The Monarch session had expired and is renewed now. This change was not sent again: ' +
        'check whether it was applied, then call the tool again.'
      );
    }

    try {
      return await this.callDynamicMethod(toolName, args);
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

  private async callDynamicMethod(toolName: string, args: any): Promise<any> {
    // A name that is not in the tool list must not reach the client.
    if (!this.discoverAvailableTools().some(tool => tool.name === toolName)) {
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`);
    }

    // Handle special smart query tool
    if (toolName === 'transactions_smartQuery') {
      return await this.handleSmartTransactionQuery(args.query);
    }

    // Handle pre-aggregated summary tools
    if (toolName === 'spending_getByCategoryMonth') {
      return await this.getSpendingByCategory(args);
    }
    if (toolName === 'accounts_getBalanceTrends') {
      return await this.getBalanceTrends(args);
    }
    if (toolName === 'budget_getVarianceSummary') {
      return await this.getBudgetVarianceSummary(args);
    }
    if (toolName === 'insights_getQuickStats') {
      return await this.getQuickStats(args);
    }

    // Handle direct client methods
    if (typeof this.monarchClient[toolName] === 'function') {
      return await this.monarchClient[toolName](...this.adaptArguments(toolName, args));
    }

    // Handle module methods (e.g., "accounts_getAll")
    const parts = toolName.split('_');
    if (parts.length >= 2) {
      const moduleName = parts[0];
      const methodName = parts.slice(1).join('_');

      const module = this.monarchClient[moduleName];
      if (module && typeof module[methodName] === 'function') {
        return await module[methodName](...this.adaptArguments(toolName, args));
      }
    }

    throw new McpError(
      ErrorCode.MethodNotFound,
      `Unknown tool: ${toolName}`
    );
  }

  private async handleSmartTransactionQuery(query: string): Promise<any> {
    console.error(`🧠 Processing smart query: "${query}"`);

    // Parse the natural language query
    const parsedArgs = this.parseNaturalLanguageQuery(query);

    // Default to searching transactions with the parsed parameters
    const transactionArgs: any = {
      search: parsedArgs.search,
      limit: parsedArgs.limit || 25,
      startDate: parsedArgs.startDate,
      endDate: parsedArgs.endDate,
      absAmountRange: parsedArgs.absAmountRange,
      _sortByAmount: parsedArgs._sortByAmount,
      _originalQuery: query, // Store for formatting context
    };

    // Remove undefined values
    Object.keys(transactionArgs).forEach(key => {
      if (transactionArgs[key] === undefined) {
        delete transactionArgs[key];
      }
    });

    console.error(`🎯 Executing optimized query:`, JSON.stringify(transactionArgs));

    // Call the transactions API with optimized parameters
    const paginatedResult = await this.monarchClient.transactions.getTransactions(transactionArgs);

    // Extract the transactions array and add metadata for formatting
    const transactions = paginatedResult.transactions || [];

    // Store the original args in the result for formatting context
    (transactions as any)._smartQueryArgs = parsedArgs;
    (transactions as any)._originalQuery = query;

    console.error(`🎯 Smart query returned ${transactions.length} transactions`);

    return transactions;
  }

  private async getSpendingByCategory(args: any): Promise<string> {
    console.error('📊 Getting spending by category...');

    const month = args.month || new Date().toISOString().substring(0, 7);
    const topN = args.topN || 10;

    const startDate = `${month}-01`;
    const endDate = new Date(month + '-01');
    endDate.setMonth(endDate.getMonth() + 1);
    endDate.setDate(0);

    // Get transactions for the month
    const result = await this.monarchClient.transactions.getTransactions({
      startDate,
      endDate: endDate.toISOString().substring(0, 10),
      limit: 1000, // Get more to calculate totals
    });

    const transactions = result.transactions || [];

    // Group by category and sum amounts
    const categoryTotals: { [key: string]: number } = {};
    transactions.forEach((txn: any) => {
      if (txn.amount < 0) { // Only expenses
        const category = txn.category?.name || 'Uncategorized';
        categoryTotals[category] = (categoryTotals[category] || 0) + Math.abs(txn.amount);
      }
    });

    // Sort by spending amount and take top N
    const sortedCategories = Object.entries(categoryTotals)
      .sort(([,a], [,b]) => b - a)
      .slice(0, topN);

    const totalSpending = sortedCategories.reduce((sum, [,amount]) => sum + amount, 0);

    return `💸 ${month} Spending: ${sortedCategories.map(([cat, amt]) =>
      `${cat} $${amt.toFixed(0)}`).join(', ')} | Total: $${totalSpending.toFixed(0)}`;
  }

  private async getBalanceTrends(args: any): Promise<string> {
    console.error('📈 Getting balance trends...');

    const accounts = await this.monarchClient.accounts.getAll();

    // For now, return current balances (would need historical data for real trends)
    const totalBalance = accounts.reduce((sum: number, acc: any) => sum + (acc.currentBalance || 0), 0);
    const assetAccounts = accounts.filter((acc: any) => acc.isAsset);
    const liabilityAccounts = accounts.filter((acc: any) => !acc.isAsset);

    const assets = assetAccounts.reduce((sum: number, acc: any) => sum + (acc.currentBalance || 0), 0);
    const liabilities = Math.abs(liabilityAccounts.reduce((sum: number, acc: any) => sum + (acc.currentBalance || 0), 0));

    return `📊 Assets: $${assets.toLocaleString()} | Liabilities: $${liabilities.toLocaleString()} | Net Worth: $${totalBalance.toLocaleString()}`;
  }

  private async getBudgetVarianceSummary(args: any): Promise<string> {
    console.error('💰 Getting budget variance...');

    try {
      const budgets = await this.monarchClient.budgets.getBudgets();

      let overBudget = 0;
      let underBudget = 0;
      let onTrack = 0;

      budgets.forEach((budget: any) => {
        const spent = budget.actual || budget.spent || 0;
        const budgeted = budget.budgeted || budget.limit || 0;

        if (budgeted > 0) {
          const variance = spent - budgeted;
          if (variance > budgeted * 0.1) overBudget++;
          else if (variance < -budgeted * 0.1) underBudget++;
          else onTrack++;
        }
      });

      return `💰 Budget Status: ${overBudget} over budget, ${onTrack} on track, ${underBudget} under budget`;
    } catch (error) {
      if (isAuthError(error)) throw error;
      return `💰 Budget data unavailable`;
    }
  }

  private async getQuickStats(args: any): Promise<string> {
    console.error('⚡ Getting quick stats...');

    const [accounts, transactions] = await Promise.all([
      this.monarchClient.accounts.getAll(),
      this.monarchClient.transactions.getTransactions({ limit: 100 })
    ]);

    const totalBalance = accounts.reduce((sum: number, acc: any) => sum + (acc.currentBalance || 0), 0);
    const recentTransactions = transactions.transactions?.length || 0;
    const thisMonthSpending = transactions.transactions?.filter((t: any) =>
      t.amount < 0 && new Date(t.date).getMonth() === new Date().getMonth()
    ).reduce((sum: number, t: any) => sum + Math.abs(t.amount), 0) || 0;

    return `⚡ Net Worth: $${totalBalance.toLocaleString()} | This Month: -$${thisMonthSpending.toFixed(0)} | ${recentTransactions} recent transactions`;
  }

  private formatResult(toolName: string, result: any, originalArgs?: any): string {
    if (!result) {
      return `No data returned for ${toolName}`;
    }

    // Handle pre-aggregated summary tools that return formatted strings directly
    const summaryTools = ['spending_getByCategoryMonth', 'accounts_getBalanceTrends', 'budget_getVarianceSummary', 'insights_getQuickStats'];
    if (summaryTools.includes(toolName)) {
      return String(result);
    }

    // Handle paginated transaction results {transactions, totalCount, hasMore, ...}
    // (getTransactions / getHiddenTransactions return an object, not an array)
    if (result && Array.isArray(result.transactions) &&
        (result.totalCount !== undefined || result.hasMore !== undefined)) {
      const formatted = this.formatTransactions(result.transactions, originalArgs);
      const shown = result.transactions.length;
      const totalNote = result.totalCount !== undefined
        ? `\n\n_Showing ${shown} of ${result.totalCount} total (offset ${result.offset ?? 0})._`
        : '';
      return formatted + totalNote;
    }

    // Handle arrays (like accounts, transactions)
    if (Array.isArray(result)) {
      return this.formatArrayResult(toolName, result, originalArgs);
    }

    // Handle objects (like summaries, single items)
    if (typeof result === 'object') {
      return this.formatObjectResult(toolName, result);
    }

    // Handle primitives
    if (typeof result === 'boolean') {
      if (toolName.includes('delete') || toolName.includes('Delete')) {
        return result ? 'Successfully deleted.' : 'Delete operation completed.';
      }
      return result ? 'Operation succeeded.' : 'Operation returned false.';
    }
    return String(result);
  }

  private formatArrayResult(toolName: string, data: any[], originalArgs?: any): string {
    if (data.length === 0) {
      return `No ${toolName.replace(/.*_/, '')} found.`;
    }

    // Extract verbosity level
    const verbosity = originalArgs?.verbosity || 'summary';

    // Format based on data type
    if (toolName.includes('TransactionRule') || toolName.includes('transactionRule')) {
      return this.formatTransactionRules(data);
    } else if (toolName.includes('accounts')) {
      return this.formatAccounts(data, verbosity);
    } else if (toolName.includes('transactions') || toolName === 'transactions_smartQuery') {
      // For smart queries, use the stored smart query args
      const smartArgs = { ...(data as any)._smartQueryArgs, ...originalArgs };
      const query = (data as any)._originalQuery;

      // Add query context to the formatted output
      const formatted = this.formatTransactions(data, smartArgs);

      if (query) {
        return `🧠 **Smart Query**: "${query}"\n\n${formatted}`;
      }

      return formatted;
    } else if (toolName.includes('categories')) {
      return this.formatCategories(data, verbosity);
    } else if (toolName.includes('budgets')) {
      return this.formatBudgets(data, verbosity);
    }

    // Default formatting for other arrays
    return `Found ${data.length} items:\n` +
           data.map((item, i) => `${i + 1}. ${JSON.stringify(item)}`).join('\n');
  }

  private formatObjectResult(toolName: string, data: any): string {
    // Handle transaction rule objects (single rule from create/update)
    if (toolName.includes('TransactionRule') || toolName.includes('transactionRule')) {
      return this.formatTransactionRules([data]);
    }

    // Handle specific object types
    if (data.totalIncome !== undefined || data.totalExpenses !== undefined) {
      return this.formatSummary(data);
    }

    if (data.currentBalance !== undefined) {
      return this.formatAccount(data);
    }

    // Default object formatting - show key fields only
    const relevantFields = this.getRelevantFields(data);
    return Object.entries(relevantFields)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\n');
  }

  private formatTransactionRules(rules: any[]): string {
    const header = `📋 **Transaction Rules** (${rules.length} rules)\n\n`;
    const formatted = rules.map((rule, i) => {
      const parts: string[] = [];
      parts.push(`**Rule ${i + 1}** (ID: ${rule.id}, order: ${rule.order ?? '?'})`);

      // Criteria
      const criteria: string[] = [];
      const critStr = (arr: any[]) => arr.map((c: any) => `${c.operator} "${c.value}"`).join(' OR ');
      if (rule.merchantCriteria?.length) {
        criteria.push(`Merchant ${critStr(rule.merchantCriteria)}`);
      }
      if (rule.merchantNameCriteria?.length) {
        criteria.push(`Merchant name ${critStr(rule.merchantNameCriteria)}`);
      }
      if (rule.originalStatementCriteria?.length) {
        criteria.push(`Statement ${critStr(rule.originalStatementCriteria)}`);
      }
      if (rule.amountCriteria) {
        const ac = rule.amountCriteria;
        const type = ac.isExpense ? 'expense' : 'income';
        if (ac.operator === 'between' && ac.valueRange) {
          criteria.push(`Amount (${type}): $${ac.valueRange.lower}-$${ac.valueRange.upper}`);
        } else {
          criteria.push(`Amount (${type}): ${ac.operator} $${ac.value}`);
        }
      }
      if (rule.categories?.length) {
        criteria.push(`Categories: ${rule.categories.map((c: any) => c.name).join(', ')}`);
      } else if (rule.categoryIds?.length) {
        criteria.push(`CategoryIds: ${rule.categoryIds.join(', ')}`);
      }
      if (rule.accounts?.length) {
        criteria.push(`Accounts: ${rule.accounts.map((a: any) => a.displayName).join(', ')}`);
      } else if (rule.accountIds?.length) {
        criteria.push(`AccountIds: ${rule.accountIds.join(', ')}`);
      }
      if (rule.criteriaOwnerIsJoint) criteria.push('Owner: joint');
      if (criteria.length) {
        parts.push(`  Match: ${criteria.join(' AND ')}`);
      }

      // Actions
      const actions: string[] = [];
      if (rule.setCategoryAction) actions.push(`Set category → ${rule.setCategoryAction.name}`);
      if (rule.setMerchantAction) actions.push(`Set merchant → ${rule.setMerchantAction.name}`);
      if (rule.addTagsAction?.length) actions.push(`Add tags → ${rule.addTagsAction.map((t: any) => t.name).join(', ')}`);
      if (rule.reviewStatusAction) actions.push(`Review status → ${rule.reviewStatusAction}`);
      if (rule.sendNotificationAction) actions.push('Send notification');
      if (rule.setHideFromReportsAction) actions.push('Hide from reports');
      if (rule.linkGoalAction) actions.push(`Link goal → ${rule.linkGoalAction.name}`);
      if (rule.needsReviewByUserAction) actions.push(`Needs review by → ${rule.needsReviewByUserAction.displayName}`);
      if (rule.splitTransactionsAction?.splitsInfo?.length) actions.push(`Split → ${rule.splitTransactionsAction.splitsInfo.length} parts`);
      if (actions.length) {
        parts.push(`  Actions: ${actions.join(', ')}`);
      }

      return parts.join('\n');
    }).join('\n\n');

    return header + formatted;
  }

  private formatAccounts(accounts: any[], verbosity: string = 'summary'): string {
    let totalBalance = 0;
    accounts.forEach(acc => {
      totalBalance += acc.currentBalance || acc.displayBalance || 0;
    });

    if (verbosity === 'brief') {
      // Ultra-compact format
      return `📊 ${accounts.length} accounts, Total: $${totalBalance.toLocaleString()}`;
    }

    if (verbosity === 'detailed') {
      // Full detail format (existing format)
      const summary = `📊 **Account Summary** (${accounts.length} accounts)\n\n`;
      const formatted = accounts.map(acc => {
        const balance = acc.currentBalance || acc.displayBalance || 0;

        return `• **${acc.displayName || acc.name}**
  Type: ${acc.type?.display || acc.subtype?.display || 'Unknown'}
  Balance: $${balance.toLocaleString()}
  Institution: ${acc.institution?.name || 'Manual'}
  ${acc.mask ? `Account: ***${acc.mask}` : ''}
  Updated: ${acc.displayLastUpdatedAt ? new Date(acc.displayLastUpdatedAt).toLocaleDateString() : 'Unknown'}`;
      }).join('\n\n');

      return summary + formatted + `\n\n**Total Balance: $${totalBalance.toLocaleString()}**`;
    }

    // Summary format (current default)
    const summary = `📊 **Account Summary** (${accounts.length} accounts)\n\n`;
    const formatted = accounts.map(acc => {
      const balance = acc.currentBalance || acc.displayBalance || 0;

      return `• **${acc.displayName || acc.name}**
  Type: ${acc.type?.display || acc.subtype?.display || 'Unknown'}
  Balance: $${balance.toLocaleString()}
  Institution: ${acc.institution?.name || 'Manual'}
  ${acc.mask ? `Account: ***${acc.mask}` : ''}`;
    }).join('\n\n');

    return summary + formatted + `\n\n**Total Balance: $${totalBalance.toLocaleString()}**`;
  }

  private formatTransactions(transactions: any[], originalArgs?: any): string {
    const processedTransactions = [...transactions];
    const verbosity = originalArgs?.verbosity || 'summary';

    // Apply post-processing sorting if requested
    if (originalArgs?._sortByAmount) {
      processedTransactions.sort((a, b) => {
        const amountA = Math.abs(a.amount || 0);
        const amountB = Math.abs(b.amount || 0);
        return originalArgs._sortByAmount === 'desc' ? amountB - amountA : amountA - amountB;
      });
    }

    let totalAmount = 0;
    processedTransactions.forEach(txn => {
      totalAmount += Math.abs(txn.amount || 0);
    });

    if (verbosity === 'brief') {
      // Ultra-compact format
      return `💳 ${processedTransactions.length} transactions, Total: $${totalAmount.toLocaleString()}`;
    }

    if (verbosity === 'detailed') {
      // Full detail format with more information
      const summary = `💳 **Transaction Summary** (${processedTransactions.length} transactions)\n\n`;

      const formatted = processedTransactions.map((txn, index) => {
        const amount = txn.amount || 0;
        const date = txn.date || 'Unknown date';
        const merchant = txn.merchant?.name || txn.plaidName || txn.dataProviderDescription || 'Unknown merchant';
        const category = txn.category?.name || 'Uncategorized';
        const ranking = originalArgs?._sortByAmount ? `${index + 1}. ` : '• ';

        return `${ranking}${date} - **${merchant}**
  Amount: ${amount >= 0 ? '+' : '-'}$${Math.abs(amount).toLocaleString()}
  Category: ${category}
  Account: ${txn.account?.displayName || 'Unknown'}
  ID: ${txn.id || 'N/A'}
  ${txn.notes ? `Notes: ${txn.notes}` : ''}`;
      }).join('\n\n');

      return summary + formatted +
             `\n\n**Total Transaction Volume: $${totalAmount.toLocaleString()}**`;
    }

    // Summary format (current default)
    const summary = `💳 **Transaction Summary** (${processedTransactions.length} transactions)\n\n`;

    const formatted = processedTransactions.map((txn, index) => {
      const amount = txn.amount || 0;
      const date = txn.date || 'Unknown date';
      const merchant = txn.merchant?.name || txn.plaidName || txn.dataProviderDescription || 'Unknown merchant';
      const category = txn.category?.name || 'Uncategorized';
      const ranking = originalArgs?._sortByAmount ? `${index + 1}. ` : '• ';

      return `${ranking}${date} - **${merchant}**
  Amount: ${amount >= 0 ? '+' : '-'}$${Math.abs(amount).toLocaleString()}
  Category: ${category}
  Account: ${txn.account?.displayName || 'Unknown'}
  ID: ${txn.id || 'N/A'}`;
    }).join('\n\n');

    return summary + formatted +
           `\n\n**Total Transaction Volume: $${totalAmount.toLocaleString()}**`;
  }

  private formatCategories(categories: any[], verbosity: string = 'summary'): string {
    if (verbosity === 'brief') {
      return `🏷️ ${categories.length} categories`;
    }

    if (verbosity === 'detailed') {
      return `🏷️ **Categories** (${categories.length} total)\n\n` +
             categories.map(cat =>
               `• **${cat.name}** ${cat.group ? `(${cat.group.name})` : ''}\n  ID: ${cat.id || 'N/A'}`
             ).join('\n\n');
    }

    // Summary format (current default)
    return `🏷️ **Categories** (${categories.length} total)\n\n` +
           categories.map(cat =>
             `• **${cat.name}** ${cat.group ? `(${cat.group.name})` : ''}`
           ).join('\n');
  }

  private formatBudgets(budgets: any[], verbosity: string = 'summary'): string {
    if (verbosity === 'brief') {
      const totalBudgeted = budgets.reduce((sum, b) => sum + (b.budgeted || b.limit || 0), 0);
      const totalSpent = budgets.reduce((sum, b) => sum + (b.actual || b.spent || 0), 0);
      return `💰 ${budgets.length} budget categories, $${totalSpent.toLocaleString()}/$${totalBudgeted.toLocaleString()} spent`;
    }

    if (verbosity === 'detailed') {
      return `💰 **Budget Summary** (${budgets.length} categories)\n\n` +
             budgets.map(budget => {
               const spent = budget.actual || budget.spent || 0;
               const budgeted = budget.budgeted || budget.limit || 0;
               const remaining = budgeted - spent;
               const percentage = budgeted > 0 ? Math.round((spent / budgeted) * 100) : 0;

               return `• **${budget.category?.name || budget.name}**
  Budgeted: $${budgeted.toLocaleString()}
  Spent: $${spent.toLocaleString()} (${percentage}%)
  Remaining: $${remaining.toLocaleString()}
  ID: ${budget.id || 'N/A'}`;
             }).join('\n\n');
    }

    // Summary format (current default)
    return `💰 **Budget Summary** (${budgets.length} categories)\n\n` +
           budgets.map(budget => {
             const spent = budget.actual || budget.spent || 0;
             const budgeted = budget.budgeted || budget.limit || 0;
             const remaining = budgeted - spent;
             const percentage = budgeted > 0 ? Math.round((spent / budgeted) * 100) : 0;

             return `• **${budget.category?.name || budget.name}**
  Budgeted: $${budgeted.toLocaleString()}
  Spent: $${spent.toLocaleString()} (${percentage}%)
  Remaining: $${remaining.toLocaleString()}`;
           }).join('\n\n');
  }

  private formatSummary(data: any): string {
    const lines = [];

    if (data.totalIncome !== undefined) lines.push(`💰 Total Income: $${data.totalIncome.toLocaleString()}`);
    if (data.totalExpenses !== undefined) lines.push(`💸 Total Expenses: $${data.totalExpenses.toLocaleString()}`);
    if (data.netIncome !== undefined) lines.push(`📈 Net Income: $${data.netIncome.toLocaleString()}`);
    if (data.totalTransactions !== undefined) lines.push(`📊 Total Transactions: ${data.totalTransactions.toLocaleString()}`);

    return lines.join('\n');
  }

  private formatAccount(account: any): string {
    return `📊 **${account.displayName || account.name}**
Type: ${account.type?.display || account.subtype?.display || 'Unknown'}
Balance: $${(account.currentBalance || account.displayBalance || 0).toLocaleString()}
Institution: ${account.institution?.name || 'Manual'}
Updated: ${account.displayLastUpdatedAt ? new Date(account.displayLastUpdatedAt).toLocaleDateString() : 'Unknown'}`;
  }

  private getRelevantFields(obj: any): any {
    const relevant: any = {};
    const importantKeys = [
      'id', 'name', 'displayName', 'amount', 'balance', 'currentBalance', 'displayBalance',
      'date', 'description', 'category', 'type', 'status', 'total', 'count'
    ];

    importantKeys.forEach(key => {
      if (obj[key] !== undefined) {
        relevant[key] = obj[key];
      }
    });

    return relevant;
  }

  private parseNaturalLanguageQuery(query: string): any {
    const enhancedArgs: any = {};
    const lowerQuery = query.toLowerCase();

    // Extract number/quantity (e.g., "last 3", "5 recent", "10 largest")
    const numberMatch = lowerQuery.match(/(?:last|recent|top|first)\s+(\d+)|(\d+)\s+(?:last|recent|top|largest|biggest|smallest)/);
    if (numberMatch) {
      const number = parseInt(numberMatch[1] || numberMatch[2]);
      if (number && number <= 100) {
        enhancedArgs.limit = number;
      }
    }

    // Known merchants first, then spending words. The search is the whole word the
    // user wrote ("applebees", "lyft"), never a different one it resembles.
    const knownWords = [
      /\w*(?:amazon|amzn)\w*/i,
      /\w*(?:walmart|wal-mart)\w*/i,
      /\w*target\w*/i,
      /\w*costco\w*/i,
      /\w*starbucks\w*/i,
      /\w*mcdonald'?s\w*/i,
      /\w*netflix\w*/i,
      /\w*spotify\w*/i,
      /\w*(?:uber|lyft)\w*/i,
      /\w*(?:apple|app store)\w*/i,
      /\w*(?:google|youtube)\w*/i,
      /\w*(?:gas\s+station|gasoline|fuel)\w*/i,
      /\w*(?:restaurant|dining|food)\w*/i,
      /\w*(?:grocery|groceries)\w*/i,
      /\w*subscription\w*/i,
    ];

    for (const word of knownWords) {
      const match = query.match(word);
      if (match) {
        enhancedArgs.search = match[0];
        break;
      }
    }

    // Extract time periods
    if (lowerQuery.includes('this month')) {
      const now = new Date();
      enhancedArgs.startDate = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
      enhancedArgs.endDate = now.toISOString().split('T')[0];
    } else if (lowerQuery.includes('last month')) {
      const now = new Date();
      const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
      enhancedArgs.startDate = lastMonth.toISOString().split('T')[0];
      enhancedArgs.endDate = lastMonthEnd.toISOString().split('T')[0];
    } else if (lowerQuery.includes('this week')) {
      const now = new Date();
      const startOfWeek = new Date(now);
      startOfWeek.setDate(now.getDate() - now.getDay());
      enhancedArgs.startDate = startOfWeek.toISOString().split('T')[0];
      enhancedArgs.endDate = now.toISOString().split('T')[0];
    }

    // Extract amount ranges
    const amountMatch = lowerQuery.match(/(?:over|above|more than)\s*\$?(\d+(?:,\d{3})*(?:\.\d{2})?)|(?:under|below|less than)\s*\$?(\d+(?:,\d{3})*(?:\.\d{2})?)/);
    if (amountMatch) {
      const amount = parseFloat((amountMatch[1] || amountMatch[2]).replace(/,/g, ''));
      if (lowerQuery.includes('over') || lowerQuery.includes('above') || lowerQuery.includes('more than')) {
        enhancedArgs.absAmountRange = [amount, undefined];
      } else {
        enhancedArgs.absAmountRange = [undefined, amount];
      }
    }

    // Handle "largest" or "biggest" - sort by amount desc
    if (lowerQuery.includes('largest') || lowerQuery.includes('biggest') || lowerQuery.includes('highest')) {
      // Note: We'll need to sort results after fetching since GraphQL might not support this
      enhancedArgs._sortByAmount = 'desc';
    } else if (lowerQuery.includes('smallest') || lowerQuery.includes('lowest')) {
      enhancedArgs._sortByAmount = 'asc';
    }

    console.error(`🔍 Parsed query "${query}" into:`, JSON.stringify(enhancedArgs));

    return enhancedArgs;
  }

  private adaptArguments(toolName: string, args: any): any[] {
    // Methods that take no parameters
    const noParamMethods = [
      'accounts_getAll',
      'accounts_getBalances',
      'accounts_getTypeOptions',
      'transactions_getTransactionsSummary',
      'transactions_getTransactionsSummaryCard',
      'transactions_getTransactionRules',
      'budgets_getBudgets',
      'categories_getCategories',
      'cashflow_getCashflowSummary',
      'recurring_getRecurringStreams',
      'institutions_getInstitutions',
      'insights_getInsights',
      'get_me'
    ];

    if (noParamMethods.includes(toolName)) {
      return [];
    }

    // Methods that take a single ID parameter
    if (toolName.includes('getById') || toolName.includes('ById')) {
      return [args.id];
    }

    // Methods that take date range parameters
    if (toolName.includes('History') || toolName.includes('NetWorth')) {
      const params = [];
      if (args.startDate) params.push(args.startDate);
      if (args.endDate) params.push(args.endDate);
      return params.length > 0 ? [{ startDate: args.startDate, endDate: args.endDate }] : [];
    }

    // Transaction methods with filtering options
    if (toolName.includes('Transactions') || toolName.includes('transactions_get')) {
      // Apply smart defaults to prevent massive data returns
      const transactionArgs = { ...args };

      // Default limit for transactions to prevent context overflow
      if (!transactionArgs.limit) {
        transactionArgs.limit = 25; // Default to 25 transactions
      }

      // If no date range specified, default to last 30 days
      if (!transactionArgs.startDate && !transactionArgs.endDate) {
        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - 30);

        transactionArgs.startDate = startDate.toISOString().split('T')[0];
        transactionArgs.endDate = endDate.toISOString().split('T')[0];
      }

      // Cap limit to reasonable maximum
      if (transactionArgs.limit && transactionArgs.limit > 100) {
        transactionArgs.limit = 100;
      }

      return [transactionArgs];
    }

    // Transaction rule CRUD methods
    if (toolName === 'transactions_createTransactionRule') {
      return [args];
    }
    if (toolName === 'transactions_updateTransactionRule') {
      return [args];
    }
    if (toolName === 'transactions_deleteTransactionRule') {
      return [args.ruleId];
    }
    if (toolName === 'transactions_updateTransactionRuleOrder') {
      return [args.ruleId, args.order];
    }

    // Create/update methods that expect data object
    if (toolName.includes('create') || toolName.includes('update')) {
      return [args.data];
    }

    // Apply smart defaults for data-heavy operations
    const safeArgs = { ...args };

    // For methods that might return lots of data, add reasonable limits
    if (toolName.includes('getAll') && toolName.includes('accounts')) {
      // Accounts are usually not too many, keep as-is
      return Object.keys(safeArgs || {}).length === 0 ? [] : [safeArgs];
    }

    // Default: if args is empty object, pass no parameters; otherwise pass as single object
    return Object.keys(safeArgs || {}).length === 0 ? [] : [safeArgs];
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
