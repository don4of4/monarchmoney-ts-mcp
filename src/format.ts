export function formatTransactions(transactions: any[], originalArgs?: any): string {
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

export function formatTransactionRules(rules: any[]): string {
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

export function formatAccounts(accounts: any[], verbosity: string = 'summary'): string {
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
  Updated: ${acc.displayLastUpdatedAt ? new Date(acc.displayLastUpdatedAt).toLocaleDateString() : 'Unknown'}
  ID: ${acc.id}`;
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

export function formatAccount(account: any): string {
  return `📊 **${account.displayName || account.name}**
Type: ${account.type?.display || account.subtype?.display || 'Unknown'}
Balance: $${(account.currentBalance || account.displayBalance || 0).toLocaleString()}
Institution: ${account.institution?.name || 'Manual'}
Updated: ${account.displayLastUpdatedAt ? new Date(account.displayLastUpdatedAt).toLocaleDateString() : 'Unknown'}`;
}

export function formatCategories(categories: any[], verbosity: string = 'summary'): string {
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

export function money(amount: number): string {
  const digits = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${amount < 0 && digits !== '0.00' ? '-' : ''}$${digits}`;
}

function change(amount: number): string {
  return amount < 0 ? money(amount) : `+${money(amount)}`;
}

/** One line per item, all of them. */
export function formatList(title: string, items: any[], line: (item: any) => string): string {
  if (items.length === 0) {
    return `${title}: none found.`;
  }
  return `**${title}** (${items.length})\n\n${items.map(item => `• ${line(item)}`).join('\n')}`;
}

export function formatTransactionPage(page: any, args: any): string {
  if (page.transactions.length === 0) {
    return `No transactions found. (${page.totalCount} total, offset ${page.offset})`;
  }
  return formatTransactions(page.transactions, args) +
    `\n\n_Showing ${page.transactions.length} of ${page.totalCount} total (offset ${page.offset})._`;
}

export function formatTransactionDetails(txn: any): string {
  const part = (t: any) =>
    `${t.merchant?.name || 'Unknown merchant'} ${money(t.amount)}` +
    `${t.category ? `, ${t.category.name}` : ''}${t.date ? `, ${t.date}` : ''} (ID: ${t.id})`;
  const flags = [
    txn.pending && 'pending',
    txn.needsReview && 'needs review',
    txn.isRecurring && 'recurring',
    txn.isManual && 'entered by hand',
    txn.hideFromReports && 'hidden from reports',
  ].filter(Boolean);
  const bankText = txn.dataProviderDescription || txn.plaidName;

  return [
    `💳 **${txn.merchant?.name || bankText || 'Unknown merchant'}** ${money(txn.amount)}`,
    `Date: ${txn.date}${txn.originalDate && txn.originalDate !== txn.date ? ` (originally ${txn.originalDate})` : ''}`,
    `Category: ${txn.category ? `${txn.category.name} (ID: ${txn.category.id})` : 'Uncategorized'}`,
    `Account: ${txn.account?.displayName || 'Unknown'}${txn.account ? ` (ID: ${txn.account.id})` : ''}`,
    bankText && `Bank text: ${bankText}`,
    txn.merchant && `Merchant ID: ${txn.merchant.id}`,
    flags.length && `Status: ${flags.join(', ')}`,
    txn.reviewStatus && `Review status: ${txn.reviewStatus}`,
    txn.tags?.length && `Tags: ${txn.tags.map((t: any) => t.name).join(', ')}`,
    txn.goal && `Goal: ${txn.goal.name}`,
    txn.notes && `Notes: ${txn.notes}`,
    txn.attachments?.length && `Attachments: ${txn.attachments.map((a: any) => a.filename || a.id).join(', ')}`,
    ...(txn.splitTransactions || []).map((split: any) => `Split: ${part(split)}`),
    txn.originalTransaction && `Split from: ${part(txn.originalTransaction)}`,
    `ID: ${txn.id}`,
  ].filter(Boolean).join('\n');
}

export function formatNetWorthHistory(points: any[]): string {
  return formatList('Net worth by day', points, p =>
    `${p.date}: ${money(p.netWorth)} (assets ${money(p.assets)}, liabilities ${money(Math.abs(p.liabilities))})`);
}

export function formatBalanceTrends(points: any[]): string {
  if (points.length === 0) {
    return 'No balance history found.';
  }
  const first = points[0];
  const last = points[points.length - 1];
  const owed = (p: any) => Math.abs(p.liabilities);
  return `📊 ${first.date} to ${last.date}: ` +
    `Assets ${money(last.assets)} (${change(last.assets - first.assets)}) | ` +
    `Liabilities ${money(owed(last))} (${change(owed(last) - owed(first))}) | ` +
    `Net worth ${money(last.netWorth)} (${change(last.netWorth - first.netWorth)})`;
}

/** Expense categories with what was spent in each, refunds taken off, largest first. */
function spending(cashFlow: any): Array<[string, number]> {
  return cashFlow.byCategory
    .filter((c: any) => c.type === 'expense')
    .map((c: any) => [c.name, -c.sum])
    .sort((a: any, b: any) => b[1] - a[1]);
}

export function formatSpending(month: string, cashFlow: any, topN: number): string {
  const categories = spending(cashFlow);
  if (categories.length === 0) {
    return `💸 ${month} Spending: none`;
  }
  const rest = categories.slice(topN);
  const shown = categories.slice(0, topN).map(([name, amount]) => `${name} ${money(amount)}`);
  if (rest.length) {
    shown.push(`${rest.length} more categories ${money(rest.reduce((sum, [, amount]) => sum + amount, 0))}`);
  }
  return `💸 ${month} Spending: ${shown.join(', ')} | Total: ${money(-cashFlow.expenses)}`;
}

export function formatCashFlowSummary(cashFlow: any): string {
  return [
    `**Cash flow ${cashFlow.startDate} to ${cashFlow.endDate}** (transfers not counted)`,
    `Income: ${money(cashFlow.income)}`,
    `Expenses: ${money(-cashFlow.expenses)}`,
    `Savings: ${money(cashFlow.savings)} (${(cashFlow.savingsRate * 100).toFixed(1)}% of income)`,
  ].join('\n');
}

export function formatCashFlow(cashFlow: any): string {
  const section = (title: string, type: string) => {
    const categories = cashFlow.byCategory
      .filter((c: any) => c.type === type)
      .sort((a: any, b: any) => Math.abs(b.sum) - Math.abs(a.sum));
    return formatList(title, categories, c => `${c.name}: ${money(c.sum)}`);
  };
  return [
    formatCashFlowSummary(cashFlow),
    section('Income', 'income'),
    section('Expenses', 'expense'),
    section('Transfers', 'transfer'),
  ].join('\n\n');
}

export function formatQuickStats(netWorth: any[], cashFlow: any): string {
  const latest = netWorth[netWorth.length - 1];
  return `⚡ Net worth: ${latest ? money(latest.netWorth) : 'unknown'} | ` +
    `This month: ${money(-cashFlow.expenses)} spent, ${money(cashFlow.income)} income, ${cashFlow.count} transactions`;
}

/** One month of Monarch's planning data, with category names put to the figures. */
function budgetMonth(data: any) {
  const amounts = (items: any[], key: string) =>
    new Map<string, any>(items.map(item => [item[key].id, item.monthlyAmounts[0]]));
  const byCategory = amounts(data.budgetData.monthlyAmountsByCategory, 'category');
  const byGroup = amounts(data.budgetData.monthlyAmountsByCategoryGroup, 'categoryGroup');
  const flexible = data.budgetData.monthlyAmountsForFlexExpense?.monthlyAmounts?.[0];
  const figures = (a: any) => ({
    planned: (a?.plannedCashFlowAmount || 0) + (a?.plannedSetAsideAmount || 0),
    actual: a?.actualAmount || 0,
    remaining: a?.remainingAmount || 0, // counts what was carried over from last month
  });

  return {
    totals: data.budgetData.totalsByMonth[0],
    flexible: flexible ? figures(flexible) : undefined,
    groups: data.categoryGroups.map((group: any) => ({
      name: group.name,
      type: group.type,
      ...figures(byGroup.get(group.id)),
      categories: group.categories
        .filter((category: any) => !category.excludeFromBudget)
        .map((category: any) => ({
          name: category.name,
          variability: category.budgetVariability ?? group.budgetVariability,
          ...figures(byCategory.get(category.id)),
        })),
    })),
  };
}

const ofPlan = (b: any) => `${money(b.actual)} of ${money(b.planned)}`;

export function formatBudget(month: string, data: any): string {
  const { totals, flexible, groups } = budgetMonth(data);
  if (!totals) {
    return `No budget found for ${month}.`;
  }
  const total = (t: any) => `${money(t.actualAmount)} of ${money(t.plannedAmount)} planned`;
  const lines = [
    `💰 **Budget ${month}**`,
    `Income: ${total(totals.totalIncome)}`,
    `Expenses: ${total(totals.totalExpenses)}`,
  ];
  if (flexible?.planned) {
    lines.push(`Flexible spending, planned as one amount: ${ofPlan(flexible)}, ${money(flexible.remaining)} left`);
  }

  let empty = 0;
  for (const group of groups) {
    const used = group.categories.filter((c: any) => c.planned || c.actual);
    empty += group.categories.length - used.length;
    if (used.length === 0 && !group.planned) continue;
    lines.push('', `**${group.name}** (${group.type}): ${ofPlan(group)}`);
    for (const category of used) {
      lines.push(`• ${category.name}: ` + (category.planned
        ? `${ofPlan(category)}, ${money(category.remaining)} left`
        : `${money(category.actual)}, no plan of its own`));
    }
  }
  if (empty) {
    lines.push('', `${empty} categories with no plan and no activity are not listed.`);
  }
  return lines.join('\n');
}

export function formatBudgetVariance(month: string, data: any): string {
  const { totals, flexible, groups } = budgetMonth(data);
  if (!totals) {
    return `No budget found for ${month}.`;
  }
  const expenses = groups.filter((g: any) => g.type === 'expense').flatMap((g: any) => g.categories);
  const planned = expenses.filter((c: any) => c.planned > 0);
  const over = planned.filter((c: any) => c.remaining < -c.planned * 0.1);
  const under = planned.filter((c: any) => c.remaining > c.planned * 0.1);
  // A flexible category without its own plan is covered by the flexible amount.
  const unplanned = expenses.filter((c: any) =>
    !c.planned && c.actual > 0 && !(flexible?.planned && c.variability === 'flexible'));

  const names = (categories: any[], line: (c: any) => string) =>
    categories.length ? ` (${categories.map(line).join(', ')})` : '';
  return [
    `💰 Budget ${month}: ${money(totals.totalExpenses.actualAmount)} spent of ${money(totals.totalExpenses.plannedAmount)} planned`,
    flexible?.planned ? `Flexible spending: ${ofPlan(flexible)}` : '',
    `${over.length} over budget${names(over, c => `${c.name} by ${money(-c.remaining)}`)}`,
    `${planned.length - over.length - under.length} on track (within 10%)`,
    `${under.length} under budget`,
    unplanned.length ? `${unplanned.length} with spending but no plan${names(unplanned, c => `${c.name} ${money(c.actual)}`)}` : '',
  ].filter(Boolean).join('\n');
}

export function formatInstitutionSettings(settings: any): string {
  return formatList('Connections', settings.credentials, credential => {
    const accounts = settings.accounts.filter((a: any) => a.credential?.id === credential.id && !a.deletedAt);
    const problem = credential.disconnectedFromDataProviderAt
      ? `disconnected since ${credential.disconnectedFromDataProviderAt}`
      : credential.updateRequired ? 'needs you to sign in again' : 'connected';
    return `**${credential.institution?.name || 'Unknown institution'}** via ${credential.dataProvider}: ${problem}` +
      `, last updated ${credential.displayLastUpdatedAt || 'unknown'}` +
      `\n  Accounts: ${accounts.map((a: any) => `${a.displayName}${a.mask ? ` ***${a.mask}` : ''}`).join(', ') || 'none'}`;
  });
}
