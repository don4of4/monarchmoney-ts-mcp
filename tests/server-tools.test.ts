/**
 * Runs the real server class over an in-memory MCP connection, with the real SDK
 * modules on top of a fake GraphQL transport that records what would be sent.
 */
import { createRequire } from 'module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MonarchMcpServer } from '../src/index';

const require = createRequire(import.meta.url);
const { MonarchClient } = require('monarchmoney');
const requireFromSdk = createRequire(require.resolve('monarchmoney'));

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
let replies: Record<string, unknown>;
let mcp: Client;
let internals: Record<string, jest.Mock>;

// The MonarchClient constructor writes to ~/.mm, so build the object without it.
function fakeMonarchClient() {
  const record = async (document: string) => {
    const operation = document.match(/(?:query|mutation)\s+(\w+)/)![1];
    sent.push(operation);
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
  replies = {
    Common_GetMe: { me: { id: '1' } },
    GetTransactionRules: { transactionRules: [] },
    Web_DeleteTransactionRule: { deleteTransactionRule: { deleted: false } }, // what Monarch answers on success
    Web_DeleteAllTransactionRules: { deleteAllTransactionRules: { deleted: false } },
  };
  process.env.MONARCH_TOKEN = 'fake-token';
  const [a, b] = InMemoryTransport.createLinkedPair();
  mcp = new Client({ name: 'test', version: '1' });
  await Promise.all([new MonarchMcpServer(fakeMonarchClient()).server.connect(a), mcp.connect(b)]);
});

afterEach(() => mcp.close());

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
});
