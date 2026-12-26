import { daysAgo, monthRange } from './dates.js';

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
    enhancedArgs.startDate = monthRange().startDate;
    enhancedArgs.endDate = daysAgo();
  } else if (lowerQuery.includes('last month')) {
    const dayBeforeThisMonth = daysAgo(Number(daysAgo().slice(8)));
    Object.assign(enhancedArgs, monthRange(dayBeforeThisMonth.slice(0, 7)));
  } else if (lowerQuery.includes('this week')) {
    enhancedArgs.startDate = daysAgo(new Date().getDay()); // weeks start on Sunday
    enhancedArgs.endDate = daysAgo();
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

  // Monarch does the ordering, so this covers every match, not only one page
  if (/largest|biggest|highest|\btop\s+\d/.test(lowerQuery)) {
    enhancedArgs._sortByAmount = 'desc';
  } else if (/smallest|lowest/.test(lowerQuery)) {
    enhancedArgs._sortByAmount = 'asc';
  }

  console.error(`🔍 Parsed query "${query}" into:`, JSON.stringify(enhancedArgs));

  return enhancedArgs;
}
