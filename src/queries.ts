/**
 * Queries the SDK does not have in a form Monarch accepts. The SDK's own
 * versions get HTTP 400 (transaction details, cash flow by category, the
 * account, category and amount filters) or leave out the account's name
 * (account history). These follow what the Monarch web app sends.
 */

export const TRANSACTIONS_LIST = `
  query Web_GetTransactionsList($offset: Int, $limit: Int, $filters: TransactionFilterInput, $orderBy: TransactionOrdering) {
    allTransactions(filters: $filters) {
      totalCount
      results(offset: $offset, limit: $limit, orderBy: $orderBy) {
        id
        amount
        pending
        date
        plaidName
        notes
        dataProviderDescription
        category { id name group { id type } }
        merchant { id name }
        account { id displayName }
      }
    }
  }
`;

export const TRANSACTION_DETAILS = `
  query GetTransactionDrawer($id: UUID!, $redirectPosted: Boolean) {
    getTransaction(id: $id, redirectPosted: $redirectPosted) {
      id
      amount
      pending
      date
      originalDate
      plaidName
      dataProviderDescription
      notes
      isRecurring
      isManual
      needsReview
      reviewStatus
      hideFromReports
      merchant { id name }
      category { id name group { id name type } }
      account { id displayName }
      tags { id name }
      goal { id name }
      splitTransactions { id amount merchant { id name } category { id name } }
      originalTransaction { id date amount merchant { id name } }
      attachments { id filename }
    }
  }
`;

export const ACCOUNT_HISTORY = `
  query AccountHistory($id: UUID!) {
    account(id: $id) { id displayName }
    snapshots: snapshotsForAccount(accountId: $id) { date signedBalance }
  }
`;

// Totals come from Monarch, so they cover every transaction in the range and
// leave out transfers and card payments the way its own cash flow page does.
export const CASH_FLOW = `
  query Web_GetCashFlowPage($filters: TransactionFilterInput) {
    byCategory: aggregates(filters: $filters, groupBy: ["category"]) {
      groupBy { category { id name group { id name type } } }
      summary { sum }
    }
    summary: aggregates(filters: $filters, fillEmptyValues: true) {
      summary { sumIncome sumExpense savings savingsRate count }
    }
  }
`;
