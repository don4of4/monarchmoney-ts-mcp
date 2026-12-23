export function parseNaturalLanguageQuery(query: string): any {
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
