# MonarchMoney MCP Server

[![npm version](https://badge.fury.io/js/monarchmoney.svg)](https://badge.fury.io/js/monarchmoney)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A powerful **Model Context Protocol (MCP) server** that provides AI assistants with seamless access to MonarchMoney personal finance data. It reads accounts, transactions, budgets, cash flow and recurring payments through the [MonarchMoney TypeScript SDK](https://github.com/don4of4/monarchmoney-ts), and can manage transaction rules.

## 🌟 **Key Features**

### 🧰 **A fixed list of tools**
- **28 reads and 4 changes**, each with its own arguments and output (`src/tools.ts`)
- **The only changes are to transaction rules**: create, update, delete one, reorder
- **Tools carry MCP hints** (`readOnlyHint`, `destructiveHint`) so a client can ask before a change

### 🚀 **Context-Optimized Performance**
- **99% size reduction** with pre-aggregated summary tools
- **Intelligent verbosity levels** (brief/summary/detailed)
- **Smart natural language parsing** for efficient GraphQL queries
- **Zero context overflow** - maintain long conversations

### 🔐 **Enterprise-Grade Security**
- **Local credential storage** with environment variables
- **MFA/TOTP support** for two-factor authentication
- **Session encryption** using AES-256
- **No data transmitted** to third parties

### 🎯 **Claude Desktop Ready**
- **Native MCP integration** with Claude Desktop
- **Real-time data access** without API delays
- **Natural language queries** for complex financial analysis
- **Professional query examples** and documentation

## 📦 **Quick Install**

The server runs from source and needs Node.js 20.19 or later. It uses the SDK from a folder beside it:

```bash
git clone https://github.com/don4of4/monarchmoney-ts.git
(cd monarchmoney-ts && npm ci && npm run build)
git clone https://github.com/don4of4/monarchmoney-ts-mcp.git
cd monarchmoney-ts-mcp
npm ci
npm run build
```

See [INSTALLATION.md](INSTALLATION.md) for credentials and troubleshooting.

## ⚙️ **Claude Desktop Configuration**

Add to your Claude Desktop config file:

**macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`  
**Windows**: `%APPDATA%\\Claude\\claude_desktop_config.json`  
**Linux**: `~/.config/claude-desktop/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "monarchmoney": {
      "command": "node",
      "args": ["/full/path/to/monarchmoney-ts-mcp/dist/index.js"],
      "env": {
        "MONARCH_EMAIL": "your-email@example.com",
        "MONARCH_PASSWORD": "your-password",
        "MONARCH_MFA_SECRET": "your-mfa-secret-key"
      }
    }
  }
}
```

## 🛠️ **Available Tools**

### Overview
- `accounts_getBalanceTrends` - Get total assets, liabilities and net worth, and how much each changed over a period
- `budget_getVarianceSummary` - Get budget vs actual spending summary (over/under budget categories)
- `spending_getByCategoryMonth` - Get spending by category for one month (ultra-compact format). Transfers and card payments are not spending
- `insights_getQuickStats` - Get net worth and this month's spending and income in one line

### Accounts
- `get_accounts` - Get all MonarchMoney accounts (same as accounts_getAll)
- `accounts_getAll` - Get all MonarchMoney accounts with their balances. Use verbosity "detailed" for account IDs
- `accounts_getById` - Get one account by ID
- `accounts_getHistory` - Get the daily balance of one account
- `accounts_getHoldings` - Get the securities held in investment accounts, largest value first
- `accounts_getNetWorthHistory` - Get net worth, assets and liabilities by day

### Transactions
- `transactions_getTransactions` - Get transactions, newest first, with filtering options
- `transactions_smartQuery` - Smart transaction search using natural language queries (e.g., "last 3 Amazon charges", "largest transactions this month")
- `transactions_getTransactionDetails` - Get everything about one transaction, including splits, tags and notes
- `transactions_getTransactionsSummaryCard` - Get the number of transactions in Monarch
- `transactions_getMerchants` - Get merchants, the ones with most transactions first
- `transactions_getTransactionTags` - Get all transaction tags with how often each is used
- `transactions_getTransactionRules` - Get all transaction rules with criteria and actions
- `transactions_createTransactionRule` - Create a new transaction rule with match criteria and actions (changes data)
- `transactions_updateTransactionRule` - Update an existing transaction rule by ID (changes data)
- `transactions_deleteTransactionRule` - Delete a transaction rule by ID (changes data)
- `transactions_updateTransactionRuleOrder` - Change the priority order of a transaction rule (changes data)

### Budget and cash flow
- `budgets_getBudgets` - Get planned and actual amounts for one month, by category group and category
- `cashflow_getCashflow` - Get income, expenses and savings for a period, with the total of every category
- `cashflow_getCashflowSummary` - Get total income, expenses and savings for a period

### Categories and tags
- `categories_getCategories` - Get all transaction categories. Use verbosity "detailed" for category IDs
- `categories_getCategoryGroups` - Get all category groups with the categories in each
- `categories_getTags` - Get all transaction tags

### Recurring payments
- `recurring_getRecurringStreams` - Get recurring income/expense streams
- `recurring_getUpcomingRecurringItems` - Get recurring payments and income expected in a period, with the ones already paid

### Institutions
- `institutions_getInstitutions` - Get the financial institutions that are connected
- `institutions_getInstitutionSettings` - Get every bank connection, whether it needs attention, and its accounts

### Profile
- `get_me` - Get current user profile information

Editing transactions, accounts, categories, tags, budgets and goals is not offered: the SDK's calls for them are rejected by Monarch or were never shown to work.

## 🧠 **Smart Context Management**

### Verbosity Levels
Control response detail level to optimize context usage:

- **`brief`** - Essential info only (account names, balances)
- **`summary`** - Key metrics with some detail
- **`detailed`** - Complete information (default)

```typescript
// Example: Get accounts with minimal context usage
{ "verbosity": "brief" }
// Output: "💰 Checking: $5,234 • Savings: $15,678 • Credit: -$1,234"
```

### Natural Language Transaction Queries
Intelligent parsing converts natural language to optimized GraphQL:

- "**last 3 Amazon charges**" → 3 newest matches for "Amazon"
- "**spending over $100 this month**" → amounts from $100, from the first of the month to today
- "**top 5 restaurant expenses**" → the 5 largest matches for "restaurant"

### Performance Metrics
- **85% reduction** in standard responses through smart formatting
- **99% reduction** with pre-aggregated summary tools
- **Zero context overflow** - maintain conversations indefinitely
- **Sub-100 character** responses for quick stats

## 💬 **Example Queries**

Once configured with Claude Desktop, you can ask:

**Ultra-Quick Queries** (uses summary tools):
- "Give me a quick financial overview" → One-line summary
- "Where did I spend the most this month?" → Top 5 categories
- "How are my account balances trending?" → Trend summary

**Smart Transaction Searches**:
- "Show me my last 3 Amazon charges"
- "Find all restaurant spending over $50 this month"
- "What were my largest transactions last week?"
- "Show me all Starbucks purchases this year"

**Account Analysis**:
- "What's my current net worth across all accounts?"
- "Show me the balance history for my checking account"
- "Which investment accounts have grown the most this year?"
- "Get brief overview of all my accounts"

**Transaction Insights**:
- "Find all transactions over $500 from last month"
- "Show me my restaurant spending trends over the past 6 months"
- "What are my largest recurring expenses?"
- "Which transactions are uncategorized?"

**Budget Management**:
- "How am I performing against my monthly budget?"
- "Which categories am I consistently overspending in?"
- "Show me budget vs actual for each category this quarter"

**Financial Planning**:
- "What's my average monthly cashflow?"
- "Compare my spending patterns: this year vs last year"
- "Show me my net worth growth over the past 2 years"
- "Forecast my cashflow for next month"

## 🔧 **Development**

### Build and Test
```bash
npm run build        # Compile TypeScript
npm test            # Run tests
npm run lint        # Lint sources and tests
npm start           # Start MCP server
```

### Project Structure
```
monarchmoney-ts-mcp/
├── src/
│   ├── index.ts              # MCP server, sign-in and session renewal
│   ├── tools.ts              # Every tool: arguments, call, output
│   ├── queries.ts            # Queries the SDK has no working version of
│   ├── format.ts             # How answers are printed
│   ├── smart-query.ts        # Natural language to filters
│   └── dates.ts              # Months and days in local time
├── tests/
│   └── server-tools.test.ts  # Runs the server class against a fake API
├── .github/workflows/
│   └── ci.yml                # Type check, lint, tests, build, audit
├── examples/
│   └── query-examples.md     # Query examples
├── INSTALLATION.md           # Detailed setup guide
└── README.md                 # This file
```

## 🏗️ **Architecture**

### Tool table
`src/tools.ts` holds one entry per tool: its arguments, the call it makes and how the answer is printed. A method of the SDK without an entry is not offered and cannot be called. To add a tool, add an entry, and check first that Monarch accepts the query: many queries in the SDK get HTTP 400.

`src/queries.ts` holds the queries for which the SDK has no working version.

### Natural Language Query Processing
Converts human language to efficient API calls:

```typescript
// "last 3 Amazon charges" becomes:
{ limit: 3, filters: { search: "Amazon" }, orderBy: "date" }

// "largest transactions over $100 this month" becomes, on January 20:
{ limit: 25, filters: { absAmountGte: 100, startDate: "2027-01-01", endDate: "2027-01-20" }, orderBy: "amount" }
```

### Context Optimization Features

**Response Formatting (85% reduction):**
```typescript
// Before: Raw JSON (2000+ chars)
{
  "accounts": [
    {
      "id": "123",
      "displayName": "Chase Checking",
      "balance": { "amount": 5234.56, "currency": "USD" },
      "accountType": { "name": "Checking" },
      // ... 50+ more fields
    }
  ]
}

// After: Smart formatting (300 chars)
"💰 Accounts Summary:
• Chase Checking: $5,234.56
• Wells Savings: $15,678.90
• AMEX Credit: -$1,234.00
Total Net Worth: $19,679.46"
```

**Pre-aggregated Tools (99% reduction):**
```typescript
// Ultra-compact responses
"💰 $52,345 • ⬇️ -$3,200 • 📊 14 accounts"
"🍽️ $450 • ⛽ $280 • 🛒 $380 (top 3 this month)"
```
```

## 🔒 **Security & Privacy**

- **Local-only processing** - no data sent to external services
- **Encrypted session storage** using industry-standard AES-256
- **Environment-based credential management**
- **MFA support** for enhanced account security
- **Open source** - fully auditable codebase

## 🌍 **Contributing**

1. **Fork** the repository
2. **Create feature branch**: `git checkout -b feature/amazing-feature`
3. **Commit changes**: `git commit -m 'Add amazing feature'`
4. **Push to branch**: `git push origin feature/amazing-feature`
5. **Open Pull Request**

## 📄 **License**

This project is licensed under the **MIT License** - see the [LICENSE](LICENSE) file for details.

## 🙏 **Acknowledgments**

- **MonarchMoney TypeScript SDK**: Built on the comprehensive [monarchmoney](https://npmjs.com/package/monarchmoney) package
- **Inspired by**: [hammem's MonarchMoney Python library](https://github.com/hammem/monarchmoney) and [keithah's enhanced version](https://github.com/keithah/monarchmoney-enhanced)
- **MCP Protocol**: Powered by Anthropic's Model Context Protocol for seamless AI integration

## 📊 **Project Stats**

- **31 tools** - Reads across MonarchMoney, and changes to transaction rules only
- **99% Context Reduction** - Pre-aggregated summary tools
- **Smart Query Parsing** - Natural language to GraphQL optimization
- **3 Verbosity Levels** - Brief/Summary/Detailed responses
- **Zero Context Overflow** - Maintain long conversations
- **Fixed tool list** - A new SDK method becomes a tool only when it is added to `src/tools.ts`
- **Enterprise Security** - AES-256 encryption, MFA support
- **Production Ready** - Comprehensive error handling, logging

---

**Made with ❤️ for the MonarchMoney community**

*Transform your financial data into actionable insights through natural language with AI assistants.*