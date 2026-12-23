/**
 * Runs the real server class over an in-memory MCP connection, with the real SDK
 * modules on top of a fake GraphQL transport that records what would be sent.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MonarchMcpServer } from '../src/index';

const require = createRequire(import.meta.url);
const { MonarchClient } = require('monarchmoney');
const requireFromSdk = createRequire(require.resolve('monarchmoney'));
const { MonarchAPIError, MonarchAuthError, MonarchSessionExpiredError } = requireFromSdk('./utils/errors');

const MODULES = {
  accounts: 'AccountsAPIImpl',
  transactions: 'TransactionsAPIImpl',
  budgets: 'BudgetsAPIImpl',
  categories: 'CategoriesAPIImpl',
  cashflow: 'CashflowAPIImpl',
  recurring: 'RecurringAPIImpl',
  institutions: 'InstitutionsAPIImpl',
  insights: 'InsightsAPIImpl',
};

let sent: string[];
let variables: any[];
let refuse: () => Error | undefined; // what the transport throws instead of answering
let envDir: string; // never the package's own .env, which can hold a real token
let replies: Record<string, unknown>;
let mcp: Client;
let internals: Record<string, jest.Mock>;

// The MonarchClient constructor writes to ~/.mm, so build the object without it.
function fakeMonarchClient() {
  const record = async (document: string, sentVariables?: unknown) => {
    const operation = document.match(/(?:query|mutation)\s+(\w+)/)![1];
    sent.push(operation);
    variables.push(sentVariables);
    const error = refuse();
    if (error) throw error;
    return replies[operation];
  };
  const graphql = { query: record, mutation: record };
  const client = Object.create(MonarchClient.prototype);
  client.graphql = graphql;
  for (const [name, impl] of Object.entries(MODULES)) {
    client[name] = new (requireFromSdk(`./api/${name}`)[impl])(graphql);
  }
  internals = {};
  for (const name of ['setToken', 'deleteSession', 'getSessionInfo', 'gqlMutation', 'directLogin', 'login']) {
    internals[name] = client[name] = jest.fn();
  }
  return client;
}

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {}); // the server logs every call
  sent = [];
  variables = [];
  refuse = () => undefined;
  envDir = mkdtempSync(join(tmpdir(), 'monarch-mcp-'));
  replies = {
    Common_GetMe: { me: { id: '1' } },
    GetTransactionRules: { transactionRules: [] },
    Web_DeleteTransactionRule: { deleteTransactionRule: { deleted: false } }, // what Monarch answers on success
    Web_DeleteAllTransactionRules: { deleteAllTransactionRules: { deleted: false } },
  };
  process.env.MONARCH_TOKEN = 'fake-token';
  const [a, b] = InMemoryTransport.createLinkedPair();
  mcp = new Client({ name: 'test', version: '1' });
  await Promise.all([new MonarchMcpServer(fakeMonarchClient(), join(envDir, '.env')).server.connect(a), mcp.connect(b)]);
});

afterEach(async () => {
  await mcp.close();
  rmSync(envDir, { recursive: true });
});

async function callText(name: string, args = {}) {
  const result: any = await mcp.callTool({ name, arguments: args });
  return result.content[0].text;
}

async function listTools() {
  return new Map((await mcp.listTools()).tools.map(tool => [tool.name, tool]));
}

describe('tools offered', () => {
  test('SDK methods are offered, deleting all rules is not', async () => {
    const tools = await listTools();
    expect(tools.has('transactions_getTransactions')).toBe(true);
    expect(tools.has('transactions_deleteTransactionRule')).toBe(true);
    expect(tools.has('transactions_deleteAllTransactionRules')).toBe(false);
  });

  test('of the client itself only the two reads are offered', async () => {
    const own = Object.getOwnPropertyNames(MonarchClient.prototype);
    expect(own).toContain('setToken');
    const tools = await listTools();
    expect(own.filter(name => tools.has(name)).sort()).toEqual(['get_accounts', 'get_me']);
  });

  test('every tool says whether it reads, adds or can destroy', async () => {
    const tools = await listTools();
    const hints = (name: string) => tools.get(name)!.annotations;
    const read = { readOnlyHint: true };
    const adds = { readOnlyHint: false, destructiveHint: false };
    const destroys = { readOnlyHint: false, destructiveHint: true };

    for (const name of ['get_me', 'accounts_getAll', 'accounts_isRefreshComplete', 'transactions_smartQuery', 'spending_getByCategoryMonth']) {
      expect([name, hints(name)]).toEqual([name, read]);
    }
    for (const name of ['accounts_requestRefresh', 'categories_createCategory', 'categories_addTagToTransaction']) {
      expect([name, hints(name)]).toEqual([name, adds]);
    }
    for (const name of [
      'transactions_deleteTransactionRule', 'transactions_createTransactionRule', 'transactions_updateTransactionRule',
      'transactions_bulkHideTransactions', 'transactions_setTransactionTags', 'budgets_setBudgetAmount',
      'insights_dismissInsight', 'recurring_markStreamAsNotRecurring', 'transactions_reviewRecurringStream',
    ]) {
      expect([name, hints(name)]).toEqual([name, destroys]);
    }
  });

  test('no method that sends a mutation is marked read-only', async () => {
    const client = fakeMonarchClient();
    for (const [name, tool] of await listTools()) {
      const [module, method] = name.split('_');
      const source = client[module]?.[method]?.toString() ?? '';
      expect([name, tool.annotations!.readOnlyHint && source.includes('graphql.mutation')]).toEqual([name, false]);
    }
  });
});

describe('tools called', () => {
  test('deleting all rules is refused and nothing is sent', async () => {
    await expect(mcp.callTool({ name: 'transactions_deleteAllTransactionRules', arguments: {} }))
      .rejects.toThrow('Unknown tool');
    expect(sent).toEqual([]);
  });

  test.each(['setToken', 'deleteSession', 'getSessionInfo', 'gqlMutation', 'directLogin', 'login', 'constructor', 'graphql_mutation', 'transactions_constructor'])(
    '%s is refused',
    async name => {
      await mcp.listTools(); // signs in, which itself calls setToken once
      Object.values(internals).forEach(mock => mock.mockClear());
      await expect(mcp.callTool({ name, arguments: { data: 'x' } })).rejects.toThrow('Unknown tool');
      for (const mock of Object.values(internals)) {
        expect(mock).not.toHaveBeenCalled();
      }
      expect(sent).toEqual([]);
    }
  );

  test('reads and single rule deletion still work', async () => {
    expect(await callText('get_me')).toBe('id: 1');
    await callText('transactions_getTransactionRules');
    expect(await callText('transactions_deleteTransactionRule', { ruleId: '7' })).toBe('Successfully deleted.');
    expect(sent).toEqual(['Common_GetMe', 'GetTransactionRules', 'Web_DeleteTransactionRule']);
  });
});

describe('results printed', () => {
  test('a page of transactions is printed with its total', async () => {
    replies.Web_GetTransactionsList = {
      allTransactions: { totalCount: 482, results: [{ id: '1', amount: -12, date: '2026-12-10', category: { name: 'Shopping' } }] },
    };
    const text = await callText('transactions_getTransactions', { limit: 1 });
    expect(text).toContain('$12');
    expect(text).toContain('Showing 1 of 482 total (offset 0)');
  });

  test('a rule is printed with every kind of criteria it has', async () => {
    replies.GetTransactionRules = {
      transactionRules: [{
        id: '7',
        order: 0,
        merchantNameCriteria: [{ operator: 'contains', value: 'acme' }],
        originalStatementCriteria: [{ operator: 'contains', value: 'ACH' }],
        categoryIds: ['c1'],
        accountIds: ['a1', 'a2'],
        criteriaOwnerIsJoint: true,
        splitTransactionsAction: { splitsInfo: [{}, {}] },
      }],
    };
    const text = await callText('transactions_getTransactionRules');
    expect(text).toContain(
      'Match: Merchant name contains "acme" AND Statement contains "ACH" AND CategoryIds: c1 AND AccountIds: a1, a2 AND Owner: joint'
    );
    expect(text).toContain('Split → 2 parts');
  });

  const page = (count: number) => ({
    allTransactions: {
      totalCount: 482,
      results: Array.from({ length: count }, (_, i) => ({
        id: `t${i}`, amount: -12, date: '2026-12-10', plaidName: `RAW ${i}`,
        merchant: i === 0 ? null : { id: 'm', name: `Shop ${i}` },
      })),
    },
  });

  test.each(['summary', 'detailed'])('every fetched transaction is printed with name, date and ID (%s)', async verbosity => {
    replies.Web_GetTransactionsList = page(100);
    const text = await callText('transactions_getTransactions', { limit: 100, verbosity });
    expect(text.match(/^• 2026-12-10 - \*\*(Shop|RAW) \d+\*\*$/gm)).toHaveLength(100);
    expect(text.match(/^ {2}ID: t\d+$/gm)).toHaveLength(100);
    expect(text).toContain('**RAW 0**'); // no merchant: the bank's own text
    expect(text).not.toContain('Unknown merchant');
    expect(text).not.toContain('more transactions');
    expect(text).toContain('Showing 100 of 482 total (offset 0)');
  });

  test('every category is printed', async () => {
    replies.GetCategories = { categories: Array.from({ length: 40 }, (_, i) => ({ id: `${i}`, name: `Category ${i}` })) };
    expect((await callText('categories_getCategories')).match(/\*\*Category \d+\*\*/g)).toHaveLength(40);
  });

  test('every item of a plain list is printed', async () => {
    replies.GetInsights = { insights: Array.from({ length: 30 }, (_, i) => ({ id: `i${i}` })) };
    expect((await callText('insights_getInsights')).match(/"id":"i\d+"/g)).toHaveLength(30);
  });
});

describe('searches sent', () => {
  beforeEach(() => {
    replies.Web_GetTransactionsList = { allTransactions: { totalCount: 0, results: [] } };
  });

  test.each(['Applebees', 'Target Optical', 'lyft', 'top 5 over $20 this month'])('getTransactions sends "%s" as it is', async search => {
    await callText('transactions_getTransactions', { search, limit: 50, startDate: '2026-01-01', endDate: '2026-02-01', absAmountRange: [1, 2] });
    expect(variables).toEqual([{
      limit: 50,
      offset: 0,
      orderBy: 'date',
      filters: {
        search, startDate: '2026-01-01', endDate: '2026-02-01', minAmount: 1, maxAmount: 2,
        transactionVisibility: 'non_hidden_transactions_only',
      },
    }]);
  });

  test.each([
    ['last 3 Amazon charges', 'Amazon'],
    ['my applebees visits', 'applebees'],
    ['lyft rides this month', 'lyft'],
    ['youtube payments', 'youtube'],
    ['groceries at Walmart', 'Walmart'],
    ['restaurants over $50', 'restaurants'],
    ['everything over $50', undefined],
  ])('smartQuery "%s" searches for %s', async (query, search) => {
    await callText('transactions_smartQuery', { query });
    expect(variables[0].filters.search).toBe(search);
  });
});

describe('an expired session', () => {
  const token = () => internals.setToken.mock.lastCall?.[0];
  const saveToken = (value: string) => writeFileSync(join(envDir, '.env'), `MONARCH_TOKEN=${value}\n`);
  const onlyAccept = (value: string, error = () => new MonarchAuthError('Unauthorized - check your credentials')) => {
    refuse = () => (token() === value ? undefined : error());
  };

  test.each([
    ['HTTP 401', () => new MonarchAuthError('Unauthorized - check your credentials')],
    ['GraphQL error', () => new MonarchAPIError('Authentication failed - session expired', 401)],
  ])('a read picks up a new token from .env without a restart (%s)', async (_, error) => {
    await callText('get_me');
    onlyAccept('new-token', error);
    saveToken('new-token');
    expect(await callText('get_me')).toBe('id: 1');
    expect(sent).toHaveLength(3);
    expect(await callText('get_me')).toBe('id: 1');
    expect(sent).toHaveLength(4);
  });

  test('two reads at once both succeed', async () => {
    onlyAccept('new-token');
    saveToken('new-token');
    expect(await Promise.all([callText('get_me'), callText('transactions_getTransactionRules')]))
      .toEqual(['id: 1', expect.stringContaining('No getTransactionRules found')]);
  });

  test('an unchanged token is not sent twice, and the error says what to do', async () => {
    onlyAccept('new-token');
    await expect(callText('get_me')).rejects.toThrow(`writes a new MONARCH_TOKEN to ${join(envDir, '.env')}`);
    expect(sent).toHaveLength(1);
  });

  test('a new token that is refused too is tried once', async () => {
    onlyAccept('new-token');
    saveToken('also-dead');
    await expect(callText('get_me')).rejects.toThrow('Monarch did not accept the session');
    expect(sent).toHaveLength(2);
  });

  test('a session the SDK dropped is set again from the same token', async () => {
    await callText('get_me');
    refuse = () => (internals.setToken.mock.calls.length > 1 ? undefined : new MonarchSessionExpiredError('No valid session available'));
    expect(await callText('get_me')).toBe('id: 1');
    expect(token()).toBe('fake-token');
  });

  test('a write is not sent again, but the next one uses the new token', async () => {
    onlyAccept('new-token');
    saveToken('new-token');
    await expect(callText('transactions_deleteTransactionRule', { ruleId: '7' })).rejects.toThrow('This change was not sent again');
    expect(sent).toEqual(['Web_DeleteTransactionRule']);
    expect(await callText('transactions_deleteTransactionRule', { ruleId: '7' })).toBe('Successfully deleted.');
  });

  test('with an email and password, a refused call does not log in again', async () => {
    Object.assign(process.env, { MONARCH_TOKEN: '', MONARCH_EMAIL: 'a@example.com', MONARCH_PASSWORD: 'x' });
    refuse = () => new MonarchAuthError('Unauthorized - check your credentials');
    await expect(callText('get_me')).rejects.toThrow('Monarch did not accept the session');
    expect(internals.login).toHaveBeenCalledTimes(1);
    delete process.env.MONARCH_EMAIL;
    delete process.env.MONARCH_PASSWORD;
  });

  test('other errors are passed on without a second try', async () => {
    refuse = () => new MonarchAPIError('Server error: 500', 500);
    saveToken('new-token');
    await expect(callText('get_me')).rejects.toThrow('Server error: 500');
    expect(sent).toHaveLength(1);
  });

  test('the budget summary reports it instead of "unavailable"', async () => {
    onlyAccept('new-token');
    await expect(callText('budget_getVarianceSummary')).rejects.toThrow('Monarch did not accept the session');
  });
});
