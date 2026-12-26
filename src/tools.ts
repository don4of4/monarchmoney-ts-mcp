import { daysAgo, monthRange } from './dates.js';
import {
  formatAccount,
  formatAccounts,
  formatBalanceTrends,
  formatBudget,
  formatBudgetVariance,
  formatCashFlow,
  formatCashFlowSummary,
  formatCategories,
  formatInstitutionSettings,
  formatList,
  formatNetWorthHistory,
  formatQuickStats,
  formatSpending,
  formatTransactionDetails,
  formatTransactionPage,
  formatTransactionRules,
  money,
} from './format.js';
import { ACCOUNT_HISTORY, CASH_FLOW, TRANSACTION_DETAILS, TRANSACTIONS_LIST } from './queries.js';
import { parseNaturalLanguageQuery } from './smart-query.js';

type Args = Record<string, any>;

export interface Tool {
  description: string;
  properties?: Record<string, object>;
  required?: string[];
  /** Changes data in Monarch. Never repeated by the server, and marked destructive. */
  write?: true;
  run: (args: Args) => Promise<any>;
  format: (result: any, args: Args) => string;
}

/** Both ignore the sign: a large refund and a large purchase rank alike. */
const ORDER_BY: Record<string, string> = { desc: 'amount', asc: 'inverse_amount' };

const text = (description: string) => ({ type: 'string', description });
const ids = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
const MONTH = text('Month in YYYY-MM format (defaults to the current month)');
const INCLUDE_HIDDEN = { type: 'boolean', description: 'Include accounts hidden in Monarch', default: false };
const VERBOSITY = {
  type: 'string',
  enum: ['brief', 'summary', 'detailed'],
  description: 'Output detail level: brief (totals only), summary (default), detailed (full info)',
  default: 'summary',
};
const dateRange = (defaults: string) => ({
  startDate: text(`Start date, YYYY-MM-DD (${defaults})`),
  endDate: text(`End date, YYYY-MM-DD (${defaults})`),
});

/** What a rule matches and does. Shared by create and update. */
const RULE_PROPERTIES = {
  merchantCriteria: { type: 'array', items: { type: 'object', properties: { operator: { type: 'string', enum: ['eq', 'contains'] }, value: { type: 'string' } }, required: ['operator', 'value'] }, description: 'Match merchant name criteria' },
  amountCriteria: { type: 'object', properties: { isExpense: { type: 'boolean' }, operator: { type: 'string', enum: ['gt', 'lt', 'eq', 'between'] }, value: { type: 'number' }, valueRange: { type: 'object', properties: { lower: { type: 'number' }, upper: { type: 'number' } } } }, description: 'Match amount criteria' },
  categoryIds: ids('Match category IDs'),
  accountIds: ids('Match account IDs'),
  setCategoryAction: text('Category ID to set on matching transactions'),
  setMerchantAction: text('Merchant name to set on matching transactions'),
  addTagsAction: ids('Tag IDs to add to matching transactions'),
  sendNotificationAction: { type: 'boolean', description: 'Send notification when rule applies' },
  setHideFromReportsAction: { type: 'boolean', description: 'Hide matching transactions from reports' },
  reviewStatusAction: { type: 'string', enum: ['reviewed', 'needs_review'], description: 'Set review status on matching transactions' },
};

/**
 * Every tool this server offers: what it takes, what it calls and how the
 * answer is printed. A client method without an entry here cannot be called.
 *
 * Reads are listed only if Monarch accepts their query. The only changes
 * offered are to transaction rules. The SDK's other mutations are known to be
 * rejected or were never shown to work, and deleting every rule at once is left
 * out on purpose: it takes no arguments, so a mistaken call could not be stopped.
 */
export function buildTools(client: any): Record<string, Tool> {
  async function listTransactions(options: Args) {
    const { limit = 25, offset = 0, startDate, endDate, search, accountIds, categoryIds, absAmountRange } = options;
    const filters: Args = { transactionVisibility: 'non_hidden_transactions_only' };
    if (startDate) filters.startDate = startDate;
    if (endDate) filters.endDate = endDate;
    if (search) filters.search = search;
    if (accountIds?.length) filters.accounts = accountIds;
    if (categoryIds?.length) filters.categories = categoryIds;
    if (absAmountRange?.[0] != null) filters.absAmountGte = absAmountRange[0];
    if (absAmountRange?.[1] != null) filters.absAmountLte = absAmountRange[1];

    const { allTransactions } = await client.graphql.query(TRANSACTIONS_LIST, {
      limit: Math.min(limit, 100), offset, filters, orderBy: ORDER_BY[options._sortByAmount] ?? 'date',
    });
    return { transactions: allTransactions.results, totalCount: allTransactions.totalCount, offset };
  }

  // Without dates this is the current month, as in Monarch.
  async function cashFlow(args: Args) {
    const end = args.endDate || (args.startDate ? daysAgo() : monthRange().endDate);
    const start = args.startDate || `${end.slice(0, 7)}-01`;
    const data = await client.graphql.query(CASH_FLOW, { filters: { startDate: start, endDate: end } });
    const totals = data.summary[0].summary;
    return {
      startDate: start,
      endDate: end,
      income: totals.sumIncome,
      expenses: totals.sumExpense, // negative
      savings: totals.savings,
      savingsRate: totals.savingsRate,
      count: totals.count,
      byCategory: data.byCategory.map(({ groupBy: { category }, summary }: any) => ({
        name: category?.name || 'Uncategorized',
        type: category?.group?.type || 'expense',
        sum: summary.sum,
      })),
    };
  }

  // Monarch's own daily net worth. Adding up the account list gives another
  // figure: it holds accounts left out of net worth, and accounts whose value
  // is only in their holdings report a balance of 0.
  const netWorth = (start: string, end = daysAgo()) => client.accounts.getNetWorthHistory(start, end);

  const budget = (args: Args) => {
    const { startDate } = monthRange(args.month);
    return client.budgets.getBudgets({ startDate, endDate: startDate });
  };
  const monthOf = (args: Args) => monthRange(args.month).startDate.slice(0, 7);

  return {
    get_me: {
      description: 'Get current user profile information',
      run: () => client.get_me(),
      format: me => `id: ${me.id}${me.name ? `\nname: ${me.name}` : ''}`,
    },
    get_accounts: {
      description: 'Get all MonarchMoney accounts (same as accounts_getAll)',
      properties: { includeHidden: INCLUDE_HIDDEN, verbosity: VERBOSITY },
      run: args => client.get_accounts(args.includeHidden),
      format: (accounts, args) => formatAccounts(accounts, args.verbosity),
    },

    accounts_getAll: {
      description: 'Get all MonarchMoney accounts with their balances. Use verbosity "detailed" for account IDs',
      properties: { includeHidden: INCLUDE_HIDDEN, verbosity: VERBOSITY },
      run: args => client.accounts.getAll({ includeHidden: args.includeHidden }),
      format: (accounts, args) => formatAccounts(accounts, args.verbosity),
    },
    accounts_getById: {
      description: 'Get one account by ID',
      properties: { id: text('Account ID') },
      required: ['id'],
      run: args => client.accounts.getById(args.id),
      format: formatAccount,
    },
    accounts_getHistory: {
      description: 'Get the daily balance of one account',
      properties: { accountId: text('Account ID'), ...dateRange('the last 30 days by default') },
      required: ['accountId'],
      run: async args => {
        const { account, snapshots } = await client.graphql.query(ACCOUNT_HISTORY, { id: args.accountId });
        const end = args.endDate || daysAgo();
        const start = args.startDate || daysAgo(30);
        return { account, days: snapshots.filter((s: any) => s.date >= start && s.date <= end) };
      },
      format: ({ account, days }) =>
        formatList(`${account.displayName} by day`, days, day => `${day.date}: ${money(day.signedBalance)}`),
    },
    accounts_getHoldings: {
      description: 'Get the securities held in investment accounts, largest value first',
      properties: { accountId: text('Account ID (all accounts by default)') },
      run: args => client.accounts.getHoldings(args.accountId),
      format: holdings => formatList('Holdings', [...holdings].sort((a, b) => b.value - a.value), h =>
        `${h.name}${h.ticker ? ` (${h.ticker})` : ''}: ${h.quantity} worth ${money(h.value)}, ${h.account.displayName}`),
    },
    accounts_getNetWorthHistory: {
      description: 'Get net worth, assets and liabilities by day',
      properties: dateRange('the last 30 days by default'),
      run: args => netWorth(args.startDate || daysAgo(30), args.endDate),
      format: formatNetWorthHistory,
    },
    accounts_getBalanceTrends: {
      description: 'Get total assets, liabilities and net worth, and how much each changed over a period',
      properties: {
        period: { type: 'string', enum: ['week', 'month', 'quarter'], description: 'Compare with 7, 30 or 90 days ago', default: 'month' },
      },
      run: args => netWorth(daysAgo(args.period === 'week' ? 7 : args.period === 'quarter' ? 90 : 30)),
      format: formatBalanceTrends,
    },

    transactions_getTransactions: {
      description: 'Get transactions, newest first, with filtering options',
      properties: {
        limit: { type: 'number', description: 'Maximum number of results (default: 25, max: 100)', default: 25 },
        offset: { type: 'number', description: 'Pagination offset', default: 0 },
        startDate: text('Start date (YYYY-MM-DD, defaults to 30 days ago)'),
        endDate: text('End date (YYYY-MM-DD, defaults to today)'),
        accountIds: ids('Filter by account IDs'),
        categoryIds: ids('Filter by category IDs'),
        search: text('Search term for merchant names or descriptions'),
        absAmountRange: { type: 'array', items: { type: ['number', 'null'] }, description: 'Filter by amount without its sign, [min, max]. Use null for no limit' },
        verbosity: VERBOSITY,
      },
      run: args => listTransactions(
        args.startDate || args.endDate ? args : { ...args, startDate: daysAgo(30), endDate: daysAgo() }
      ),
      format: formatTransactionPage,
    },
    transactions_smartQuery: {
      description: 'Smart transaction search using natural language queries (e.g., "last 3 Amazon charges", "largest transactions this month")',
      properties: {
        query: text('Natural language query (e.g., "last 5 Amazon purchases", "biggest transactions this month", "Starbucks charges over $10")'),
        verbosity: VERBOSITY,
      },
      required: ['query'],
      run: async args => {
        const parsed = parseNaturalLanguageQuery(args.query);
        return { ...(await listTransactions(parsed)), parsed };
      },
      format: (page, args) =>
        `🧠 **Smart Query**: "${args.query}"\n\n${formatTransactionPage(page, { ...page.parsed, verbosity: args.verbosity })}`,
    },
    transactions_getTransactionDetails: {
      description: 'Get everything about one transaction, including splits, tags and notes',
      properties: { transactionId: text('Transaction ID') },
      required: ['transactionId'],
      run: async args => {
        const data = await client.graphql.query(TRANSACTION_DETAILS, { id: args.transactionId, redirectPosted: true });
        if (!data.getTransaction) throw new Error(`Transaction not found: ${args.transactionId}`);
        return data.getTransaction;
      },
      format: formatTransactionDetails,
    },
    transactions_getTransactionsSummaryCard: {
      description: 'Get the number of transactions in Monarch',
      run: () => client.transactions.getTransactionsSummaryCard(),
      format: card => `📊 Total Transactions: ${card.totalTransactions.toLocaleString('en-US')}`,
    },
    transactions_getMerchants: {
      description: 'Get merchants, the ones with most transactions first',
      properties: {
        search: text('Part of the merchant name'),
        limit: { type: 'number', description: 'Maximum number of merchants', default: 100 },
      },
      run: args => client.transactions.getMerchants({ search: args.search, limit: args.limit ?? 100 }),
      format: (merchants, args) => {
        const list = formatList('Merchants', merchants, m => `${m.name}: ${m.transactionCount} transactions (ID: ${m.id})`);
        const limit = args.limit ?? 100;
        return merchants.length < limit ? list : `${list}\n\n_Stopped at the limit of ${limit}; there may be more._`;
      },
    },
    transactions_getTransactionTags: {
      description: 'Get all transaction tags with how often each is used',
      run: () => client.transactions.getTransactionTags(),
      format: tags => formatList('Tags', tags, t => `${t.name}: ${t.transactionCount} transactions (ID: ${t.id})`),
    },
    transactions_getTransactionRules: {
      description: 'Get all transaction rules with criteria and actions',
      run: () => client.transactions.getTransactionRules(),
      format: rules => (rules.length ? formatTransactionRules(rules) : 'No transaction rules found.'),
    },
    transactions_createTransactionRule: {
      description: 'Create a new transaction rule with match criteria and actions',
      properties: {
        ...RULE_PROPERTIES,
        applyToExistingTransactions: { type: 'boolean', description: 'Apply rule to existing transactions' },
      },
      write: true,
      run: args => client.transactions.createTransactionRule(args),
      format: rule => formatTransactionRules([rule]),
    },
    transactions_updateTransactionRule: {
      description: 'Update an existing transaction rule by ID',
      properties: { id: text('ID of the rule to update'), ...RULE_PROPERTIES },
      required: ['id'],
      write: true,
      run: args => client.transactions.updateTransactionRule(args),
      format: rule => formatTransactionRules([rule]),
    },
    transactions_deleteTransactionRule: {
      description: 'Delete a transaction rule by ID',
      properties: { ruleId: text('ID of the rule to delete') },
      required: ['ruleId'],
      write: true,
      run: args => client.transactions.deleteTransactionRule(args.ruleId),
      format: () => 'Successfully deleted.', // the SDK throws when Monarch refuses
    },
    transactions_updateTransactionRuleOrder: {
      description: 'Change the priority order of a transaction rule',
      properties: {
        ruleId: text('ID of the rule to reorder'),
        order: { type: 'number', description: 'New position (0-based index)' },
      },
      required: ['ruleId', 'order'],
      write: true,
      run: args => client.transactions.updateTransactionRuleOrder(args.ruleId, args.order),
      format: formatTransactionRules,
    },

    budgets_getBudgets: {
      description: 'Get planned and actual amounts for one month, by category group and category',
      properties: { month: MONTH },
      run: budget,
      format: (data, args) => formatBudget(monthOf(args), data),
    },
    budget_getVarianceSummary: {
      description: 'Get budget vs actual spending summary (over/under budget categories)',
      properties: { month: MONTH },
      run: budget,
      format: (data, args) => formatBudgetVariance(monthOf(args), data),
    },

    categories_getCategories: {
      description: 'Get all transaction categories. Use verbosity "detailed" for category IDs',
      properties: { verbosity: VERBOSITY },
      run: () => client.categories.getCategories(),
      format: (categories, args) => formatCategories(categories, args.verbosity),
    },
    categories_getCategoryGroups: {
      description: 'Get all category groups with the categories in each',
      run: () => client.categories.getCategoryGroups(),
      format: groups => formatList('Category groups', groups, g =>
        `**${g.name}** (${g.type}, ID: ${g.id}): ${g.categories.map((c: any) => c.name).join(', ') || 'no categories'}`),
    },
    categories_getTags: {
      description: 'Get all transaction tags',
      run: () => client.categories.getTags(),
      format: tags => formatList('Tags', tags, t => `${t.name} (ID: ${t.id})`),
    },

    cashflow_getCashflow: {
      description: 'Get income, expenses and savings for a period, with the total of every category',
      properties: dateRange('the current month by default'),
      run: cashFlow,
      format: formatCashFlow,
    },
    cashflow_getCashflowSummary: {
      description: 'Get total income, expenses and savings for a period',
      properties: dateRange('the current month by default'),
      run: cashFlow,
      format: formatCashFlowSummary,
    },
    spending_getByCategoryMonth: {
      description: 'Get spending by category for one month (ultra-compact format). Transfers and card payments are not spending',
      properties: {
        month: MONTH,
        topN: { type: 'number', description: 'Number of top categories to show (default: 10)', default: 10 },
      },
      run: args => cashFlow(monthRange(args.month)),
      format: (result, args) => formatSpending(monthOf(args), result, args.topN ?? 10),
    },

    recurring_getRecurringStreams: {
      description: 'Get recurring income/expense streams',
      run: async () => (await client.recurring.getRecurringStreams()).map((item: any) => item.stream),
      format: streams => formatList('Recurring', streams, s =>
        `${s.name}: ${money(s.amount)}${s.isApproximate ? ' (about)' : ''} ${s.frequency}, ${s.recurringType}, ${s.reviewStatus} (ID: ${s.id})`),
    },
    recurring_getUpcomingRecurringItems: {
      description: 'Get recurring payments and income expected in a period, with the ones already paid',
      properties: dateRange('the next 30 days by default'),
      run: args => {
        const startDate = args.startDate || daysAgo();
        return client.recurring.getUpcomingRecurringItems({ startDate, endDate: args.endDate || daysAgo(-30) });
      },
      format: items => formatList('Recurring items', items, i =>
        `${i.date} ${i.stream.merchant?.name || 'Unknown merchant'}: ${money(i.amount)}` +
        `${i.transactionId ? ', paid' : ''}, ${i.category?.name || 'Uncategorized'}, ${i.account?.displayName || 'unknown account'}`),
    },

    institutions_getInstitutions: {
      description: 'Get the financial institutions that are connected',
      run: () => client.institutions.getInstitutions(),
      format: institutions => formatList('Institutions', institutions, i => `${i.name} (ID: ${i.id})`),
    },
    institutions_getInstitutionSettings: {
      description: 'Get every bank connection, whether it needs attention, and its accounts',
      run: () => client.institutions.getInstitutionSettings(),
      format: formatInstitutionSettings,
    },

    insights_getQuickStats: {
      description: 'Get net worth and this month\'s spending and income in one line',
      run: async () => {
        const [history, month] = await Promise.all([netWorth(daysAgo(7)), cashFlow({})]);
        return { history, month };
      },
      format: ({ history, month }) => formatQuickStats(history, month),
    },
  };
}
