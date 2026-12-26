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
let changes: string[]; // the mutations among them
let variables: any[];
let refuse: () => Error | undefined; // what the transport throws instead of answering
let envDir: string; // never the package's own .env, which can hold a real token
let replies: Record<string, unknown>;
let mcp: Client;
let internals: Record<string, jest.Mock>;

// Just enough of an answer for each query a tool sends.
const everyReply = {
  GetAccounts: { accounts: [{ id: 'a1', displayName: 'Checking', currentBalance: 5 }] },
  Common_AccountDetails_getAccount: { account: { id: 'a1', displayName: 'Checking', currentBalance: 5 } },
  AccountHistory: { account: { id: 'a1', displayName: 'Checking' }, snapshots: [] },
  Web_GetPortfolio: { portfolio: { aggregateHoldings: { edges: [] } } },
  Common_GetAggregateSnapshots: { aggregateSnapshots: [{ date: '2026-12-22', balance: 7, assetsBalance: 10, liabilitiesBalance: -3 }] },
  Web_GetTransactionsList: { allTransactions: { totalCount: 0, results: [] } },
  GetTransactionDrawer: { getTransaction: { id: 't1', amount: -1, date: '2026-12-10' } },
  Web_GetTransactionsSummaryCard: { allTransactions: { totalCount: 1234 } },
  GetMerchantsSearch: { merchants: [] },
  Common_GetHouseholdTransactionTags: { householdTransactionTags: [] },
  Web_CreateTransactionRuleV2: { createTransactionRuleV2: { transactionRule: { id: 'r1' } } },
  Web_UpdateTransactionRuleV2: { updateTransactionRuleV2: { transactionRule: { id: 'r1' } } },
  Web_UpdateTransactionRuleOrderV2: { updateTransactionRuleOrderV2: { transactionRules: [{ id: 'r1', order: 1 }] } },
  Common_GetJointPlanningData: {
    budgetData: { monthlyAmountsByCategory: [], monthlyAmountsByCategoryGroup: [], totalsByMonth: [] }, categoryGroups: [],
  },
  GetCategories: { categories: [] },
  Common_GetCategoryGroups: { categoryGroups: [{ id: 'g1', name: 'Food', type: 'expense', categories: [{ name: 'Groceries' }] }] },
  Web_GetCashFlowPage: { byCategory: [], summary: [{ summary: { sumIncome: 0, sumExpense: 0, savings: 0, savingsRate: 0, count: 0 } }] },
  Common_GetRecurringStreams: { recurringTransactionStreams: [{ stream: { id: 's1', name: 'Rent', amount: -2000, frequency: 'monthly' } }] },
  Web_GetUpcomingRecurringTransactionItems: { recurringTransactionItems: [{ date: '2026-12-31', amount: -2000, stream: { merchant: { name: 'Rent' } } }] },
  unnamed: { credentials: [{ institution: { id: 'i1', name: 'Bank' } }] },
  Web_GetInstitutionSettings: { credentials: [], accounts: [] },
};

// The MonarchClient constructor writes to ~/.mm, so build the object without it.
function fakeMonarchClient() {
  const record = async (document: string, sentVariables?: unknown) => {
    const [, kind, operation = 'unnamed'] = document.match(/(query|mutation)(?:\s+(\w+))?/)!;
    sent.push(operation);
    if (kind === 'mutation') changes.push(operation);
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
  changes = [];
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
  test('the only changes offered are to transaction rules, and they are marked destructive', async () => {
    const tools = await listTools();
    const writes = [...tools.values()].filter(tool => !tool.annotations!.readOnlyHint);
    expect(writes.map(tool => tool.name).sort()).toEqual([
      'transactions_createTransactionRule', 'transactions_deleteTransactionRule',
      'transactions_updateTransactionRule', 'transactions_updateTransactionRuleOrder',
    ]);
    for (const tool of writes) {
      expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
  });

  test('of the client itself only the two reads are offered', async () => {
    const own = Object.getOwnPropertyNames(MonarchClient.prototype);
    expect(own).toContain('setToken');
    const tools = await listTools();
    expect(own.filter(name => tools.has(name)).sort()).toEqual(['get_accounts', 'get_me']);
  });

  test('every tool runs with only its required arguments, and no read sends a change', async () => {
    Object.assign(replies, everyReply);
    for (const [name, tool] of await listTools()) {
      changes = [];
      sent = [];
      const args = Object.fromEntries((tool.inputSchema.required ?? []).map(key => [key, key === 'order' ? 1 : 'x']));
      expect([name, await callText(name, args)]).toEqual([name, expect.stringMatching(/\w/)]);
      expect([name, sent.length > 0]).toEqual([name, true]);
      expect([name, changes.length]).toEqual([name, tool.annotations!.readOnlyHint ? 0 : 1]);
    }
  });

  test('every ID a tool needs is a required argument, and without it nothing is sent', async () => {
    const needed = [...(await listTools()).values()].filter(tool => tool.inputSchema.required?.length);
    expect(needed.map(tool => [tool.name, tool.inputSchema.required]).sort()).toEqual([
      ['accounts_getById', ['id']],
      ['accounts_getHistory', ['accountId']],
      ['transactions_deleteTransactionRule', ['ruleId']],
      ['transactions_getTransactionDetails', ['transactionId']],
      ['transactions_smartQuery', ['query']],
      ['transactions_updateTransactionRule', ['id']],
      ['transactions_updateTransactionRuleOrder', ['ruleId', 'order']],
    ]);
    for (const tool of needed) {
      await expect(mcp.callTool({ name: tool.name, arguments: {} })).rejects.toThrow(`Missing: ${tool.inputSchema.required!.join(', ')}`);
    }
    expect(sent).toEqual([]);
  });
});

describe('tools called', () => {
  test('deleting all rules is refused and nothing is sent', async () => {
    await expect(mcp.callTool({ name: 'transactions_deleteAllTransactionRules', arguments: {} }))
      .rejects.toThrow('Unknown tool');
    expect(sent).toEqual([]);
  });

  // Their mutations are not the ones Monarch accepts, or their queries get HTTP 400.
  test.each([
    'transactions_updateTransaction', 'transactions_deleteTransaction', 'transactions_bulkUpdateTransactions',
    'transactions_bulkHideTransactions', 'accounts_deleteAccount', 'categories_deleteCategories', 'budgets_setBudgetAmount',
    'budgets_getGoals', 'insights_getInsights', 'accounts_isRefreshComplete',
  ])('%s is refused and nothing is sent', async name => {
    await expect(mcp.callTool({ name, arguments: { data: {}, id: '1' } })).rejects.toThrow('Unknown tool');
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

  test('a change that worked but returned nothing is not reported as an error', async () => {
    replies.Web_UpdateTransactionRuleOrderV2 = { updateTransactionRuleOrderV2: { transactionRules: null } };
    expect(await callText('transactions_updateTransactionRuleOrder', { ruleId: '7', order: 0 }))
      .toBe('No data returned for transactions_updateTransactionRuleOrder');
    expect(variables).toEqual([{ id: '7', order: 0 }]);
  });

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
    replies.Common_GetHouseholdTransactionTags = {
      householdTransactionTags: Array.from({ length: 30 }, (_, i) => ({ id: `i${i}`, name: `Tag ${i}`, transactionCount: i })),
    };
    expect((await callText('transactions_getTransactionTags')).match(/^• Tag \d+: \d+ transactions \(ID: i\d+\)$/gm)).toHaveLength(30);
  });

  test('merchants are printed as merchants, with a note when the limit cut the list', async () => {
    replies.GetMerchantsSearch = { merchants: [{ id: 'm1', name: 'Acme', transactionCount: 4 }] };
    expect(await callText('transactions_getMerchants', { search: 'ac', limit: 5 }))
      .toBe('**Merchants** (1)\n\n• Acme: 4 transactions (ID: m1)');
    expect(variables).toEqual([{ search: 'ac', limit: 5 }]);
    expect(await callText('transactions_getMerchants', { limit: 1 })).toContain('Stopped at the limit of 1');
  });

  test('a transaction is printed with its splits, and asked for by ID', async () => {
    replies.GetTransactionDrawer = { getTransaction: {
      id: 't1', amount: -30.5, date: '2026-12-10', originalDate: '2026-12-10', needsReview: true, notes: 'gift',
      merchant: { id: 'm1', name: 'Acme' }, category: { id: 'c1', name: 'Shopping' }, account: { id: 'a1', displayName: 'Card' },
      tags: [{ id: 'g1', name: 'Trip' }],
      splitTransactions: [{ id: 't2', amount: -10, merchant: { name: 'Acme' }, category: { name: 'Food' } }],
    } };
    const text = await callText('transactions_getTransactionDetails', { transactionId: 't1' });
    expect(variables).toEqual([{ id: 't1', redirectPosted: true }]);
    for (const part of ['**Acme** -$30.50', 'Date: 2026-12-10\n', 'Shopping (ID: c1)', 'Card (ID: a1)', 'needs review', 'Tags: Trip', 'Notes: gift', 'Split: Acme -$10.00, Food (ID: t2)', 'ID: t1']) {
      expect(text).toContain(part);
    }
  });

  test('an unknown transaction is an error', async () => {
    replies.GetTransactionDrawer = { getTransaction: null };
    await expect(callText('transactions_getTransactionDetails', { transactionId: 't1' })).rejects.toThrow('Transaction not found: t1');
  });

  test('holdings are listed by value, for one account if asked', async () => {
    const holding = (name: string, ticker: string | null, value: number, id: string) =>
      ({ id: name, name, ticker, quantity: 2, value, account: { id, displayName: `Account ${id}` } });
    replies.Web_GetPortfolio = { portfolio: { aggregateHoldings: { edges: [
      { node: { holdings: [holding('Small', 'SML', 10, '111111'), holding('Big', null, 5000, '222222')] } },
    ] } } };
    const all = await callText('accounts_getHoldings');
    expect(all).toContain('Small (SML): 2 worth $10.00, Account 111111');
    expect(all.indexOf('Big: 2 worth $5,000.00')).toBeLessThan(all.indexOf('Small'));
    expect(await callText('accounts_getHoldings', { accountId: '111111' })).not.toContain('Big');
  });

  test('account history holds the days asked for', async () => {
    replies.AccountHistory = {
      account: { id: 'a1', displayName: 'Checking' },
      snapshots: ['2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03'].map((date, i) => ({ date, signedBalance: i * 100 })),
    };
    expect(await callText('accounts_getHistory', { accountId: 'a1', startDate: '2026-11-01', endDate: '2026-11-02' }))
      .toBe('**Checking by day** (2)\n\n• 2026-11-01: $100.00\n• 2026-11-02: $200.00');
    expect(variables).toEqual([{ id: 'a1' }]);
  });

  test('detailed accounts show the ID the other tools need', async () => {
    replies.GetAccounts = { accounts: [{ id: 'a1', displayName: 'Checking', currentBalance: 5 }] };
    expect(await callText('accounts_getAll', { verbosity: 'detailed' })).toContain('ID: a1');
  });

  test('bank connections show what needs attention', async () => {
    replies.Web_GetInstitutionSettings = {
      credentials: [{ id: 'k1', updateRequired: true, dataProvider: 'PLAID', institution: { name: 'Bank' }, displayLastUpdatedAt: '2026-12-01' }],
      accounts: [
        { displayName: 'Checking', mask: '1234', credential: { id: 'k1' } },
        { displayName: 'Closed', credential: { id: 'k1' }, deletedAt: '2025-01-01' },
        { displayName: 'Manual', credential: null },
      ],
    };
    expect(await callText('institutions_getInstitutionSettings')).toContain(
      '**Bank** via PLAID: needs you to sign in again, last updated 2026-12-01\n  Accounts: Checking ***1234'
    );
  });
});

describe('money figures', () => {
  const category = (name: string, type: string, sum: number) => ({ groupBy: { category: { name, group: { type } } }, summary: { sum } });

  beforeEach(() => {
    replies.Web_GetCashFlowPage = {
      byCategory: [
        category('Paychecks', 'income', 5000), category('Groceries', 'expense', -300), category('Rent', 'expense', -2000),
        category('Coffee', 'expense', -20.5), category('Returns', 'expense', 10), category('Credit Card Payment', 'transfer', -900),
      ],
      summary: [{ summary: { sumIncome: 5000, sumExpense: -2310.5, savings: 2689.5, savingsRate: 0.5379, count: 41 } }],
    };
    const amounts = (plannedCashFlowAmount: number, actualAmount: number, remainingAmount = plannedCashFlowAmount - actualAmount) =>
      [{ plannedCashFlowAmount, plannedSetAsideAmount: 0, actualAmount, remainingAmount }];
    const names = ['Rent', 'Food', 'Travel', 'Fun', 'Gifts', 'Vet', 'Unused', 'Excluded'];
    const total = (actualAmount: number, plannedAmount: number) => ({ actualAmount, plannedAmount });
    replies.Common_GetJointPlanningData = {
      budgetData: {
        monthlyAmountsByCategory: [
          amounts(2000, 2000), amounts(500, 700), amounts(100, 50, -300), amounts(0, 80), amounts(200, 20), amounts(0, 60), amounts(0, 0), amounts(10, 999),
        ].map((monthlyAmounts, i) => ({ category: { id: `${i}` }, monthlyAmounts }))
          .concat({ category: { id: 'p' }, monthlyAmounts: amounts(5000, 9000) }),
        monthlyAmountsByCategoryGroup: [
          { categoryGroup: { id: 'g' }, monthlyAmounts: amounts(2800, 2910) },
          { categoryGroup: { id: 'h' }, monthlyAmounts: amounts(5000, 9000) },
        ],
        monthlyAmountsForFlexExpense: { monthlyAmounts: amounts(1000, 80) },
        totalsByMonth: [{ totalIncome: total(9000, 5000), totalExpenses: total(2910, 3800) }],
      },
      categoryGroups: [
        { id: 'h', name: 'Income', type: 'income', categories: [{ id: 'p', name: 'Paychecks' }] },
        { id: 'g', name: 'Living', type: 'expense', budgetVariability: 'fixed', categories: names.map((name, i) => ({
          id: `${i}`, name, excludeFromBudget: name === 'Excluded', budgetVariability: name === 'Fun' ? 'flexible' : null,
        })) },
      ],
    };
  });

  test.each([['2026-12', '2026-12-31'], ['2026-11', '2026-11-30'], ['2028-02', '2028-02-29']])('spending in %s ends on %s', async (month, endDate) => {
    await callText('spending_getByCategoryMonth', { month });
    expect(variables).toEqual([{ filters: { startDate: `${month}-01`, endDate } }]);
  });

  test('spending leaves transfers out, and the total covers every category', async () => {
    expect(await callText('spending_getByCategoryMonth', { month: '2026-12', topN: 1 }))
      .toBe('💸 2026-12 Spending: Rent $2,000.00, 3 more categories $310.50 | Total: $2,310.50');
  });

  test('a month that is not one is refused before anything is sent', async () => {
    await expect(callText('spending_getByCategoryMonth', { month: '2026-13' })).rejects.toThrow('month must look like');
    await expect(callText('budgets_getBudgets', { month: 'December' })).rejects.toThrow('month must look like');
    expect(sent).toEqual([]);
  });

  test('cash flow shows its totals, and with every category when asked', async () => {
    const summary = '**Cash flow 2026-11-01 to 2026-11-30** (transfers not counted)\n' +
      'Income: $5,000.00\nExpenses: $2,310.50\nSavings: $2,689.50 (53.8% of income)';
    const range = { startDate: '2026-11-01', endDate: '2026-11-30' };
    expect(await callText('cashflow_getCashflowSummary', range)).toBe(summary);
    const text = await callText('cashflow_getCashflow', range);
    expect(text).toContain(summary);
    expect(text).toContain('**Expenses** (4)\n\n• Rent: -$2,000.00\n• Groceries: -$300.00');
    expect(text).toContain('**Transfers** (1)\n\n• Credit Card Payment: -$900.00');
  });

  test('balance trends compare the first and last day of the period', async () => {
    replies.Common_GetAggregateSnapshots = { aggregateSnapshots: [
      { date: '2026-12-15', balance: 700, assetsBalance: 1000, liabilitiesBalance: -300 },
      { date: '2026-12-22', balance: 850, assetsBalance: 1100, liabilitiesBalance: -250 },
    ] };
    expect(await callText('accounts_getBalanceTrends', { period: 'week' })).toBe(
      '📊 2026-12-15 to 2026-12-22: Assets $1,100.00 (+$100.00) | Liabilities $250.00 (-$50.00) | Net worth $850.00 (+$150.00)'
    );
    await callText('accounts_getBalanceTrends', { period: 'quarter' });
    const [week, quarter] = variables.map(v => (Date.parse(v.filters.endDate) - Date.parse(v.filters.startDate)) / 86400000);
    expect([week, quarter]).toEqual([7, 90]);
  });

  test('quick stats use net worth and month totals from Monarch', async () => {
    replies.Common_GetAggregateSnapshots = { aggregateSnapshots: [{ date: '2026-12-22', balance: 850, assetsBalance: 1100, liabilitiesBalance: -250 }] };
    expect(await callText('insights_getQuickStats'))
      .toBe('⚡ Net worth: $850.00 | This month: $2,310.50 spent, $5,000.00 income, 41 transactions');
  });

  test('the budget is printed by group and category', async () => {
    const text = await callText('budgets_getBudgets', { month: '2026-11' });
    expect(variables).toEqual([{ startDate: '2026-11-01', endDate: '2026-11-01' }]);
    expect(text).toContain('Expenses: $2,910.00 of $3,800.00 planned');
    expect(text).toContain('Flexible spending, planned as one amount: $80.00 of $1,000.00, $920.00 left');
    expect(text).toContain('**Living** (expense): $2,910.00 of $2,800.00\n• Rent: $2,000.00 of $2,000.00, $0.00 left');
    expect(text).toContain('• Fun: $80.00, no plan of its own');
    expect(text).toContain('1 categories with no plan and no activity are not listed.');
  });

  test('the budget summary counts expense categories, including what was carried over', async () => {
    expect((await callText('budget_getVarianceSummary', { month: '2026-11' })).split('\n')).toEqual([
      '💰 Budget 2026-11: $2,910.00 spent of $3,800.00 planned',
      'Flexible spending: $80.00 of $1,000.00',
      '2 over budget (Food by $200.00, Travel by $300.00)',
      '1 on track (within 10%)',
      '1 under budget',
      '1 with spending but no plan (Vet $60.00)',
    ]);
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
        search, startDate: '2026-01-01', endDate: '2026-02-01', absAmountGte: 1, absAmountLte: 2,
        transactionVisibility: 'non_hidden_transactions_only',
      },
    }]);
  });

  test('getTransactions filters by account, category and one-sided amount under the names Monarch uses', async () => {
    await callText('transactions_getTransactions', { startDate: '2026-01-01', accountIds: ['a1'], categoryIds: ['c1'], absAmountRange: [null, 50] });
    expect(variables[0].filters).toEqual({
      startDate: '2026-01-01', accounts: ['a1'], categories: ['c1'], absAmountLte: 50,
      transactionVisibility: 'non_hidden_transactions_only',
    });
  });

  test('smartQuery filters by amount', async () => {
    await callText('transactions_smartQuery', { query: 'restaurants over $50' });
    expect(variables[0].filters).toMatchObject({ search: 'restaurants', absAmountGte: 50 });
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

describe('smartQuery', () => {
  beforeEach(() => {
    replies.Web_GetTransactionsList = everyReply.Web_GetTransactionsList;
  });
  const send = async (query: string) => {
    await callText('transactions_smartQuery', { query });
    return variables[0];
  };
  afterEach(() => jest.useRealTimers());

  // The largest of the newest 25 is not the largest of the month.
  test.each([
    ['largest transactions this month', 'amount', 25],
    ['5 biggest purchases', 'amount', 5],
    ['top 5 restaurant expenses', 'amount', 5],
    ['smallest charges', 'inverse_amount', 25],
    ['last 3 Amazon charges', 'date', 3],
  ])('"%s" asks Monarch to order by %s', async (query, orderBy, limit) => {
    expect(await send(query)).toMatchObject({ orderBy, limit });
  });

  test.each([
    ['this month', '2026-03-01', '2026-03-31'],
    ['last month', '2026-02-01', '2026-02-28'],
    ['this week', '2026-03-29', '2026-03-31'],
  ])('"%s" uses local days, also late in the evening', async (period, startDate, endDate) => {
    jest.useFakeTimers({ now: new Date(2026, 2, 31, 23, 30), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] });
    expect((await send(`charges ${period}`)).filters).toMatchObject({ startDate, endDate });
  });

  test.each([
    ['under $1,250.50', { absAmountLte: 1250.5 }],
    ['more than 40', { absAmountGte: 40 }],
  ])('reads the amount in "%s"', async (query, filters) => {
    expect((await send(query)).filters).toMatchObject(filters);
  });

  test('ignores a count above the page size', async () => {
    expect((await send('last 500 charges')).limit).toBe(25);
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
      .toEqual(['id: 1', 'No transaction rules found.']);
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
