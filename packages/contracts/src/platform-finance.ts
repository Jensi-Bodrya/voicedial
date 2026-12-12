export const PLATFORM_EXPENSE_CATEGORIES = {
  provider_invoices: 'API and carrier invoices',
  hosting: 'Hosting and infrastructure',
  numbers: 'Phone number rentals',
  payment_fees: 'Payment processing fees',
  taxes_refunds: 'Taxes and refunds',
  other: 'Other operating costs',
} as const;

export type PlatformExpenseCategory = keyof typeof PLATFORM_EXPENSE_CATEGORIES;
export type FinanceCurrency = 'INR' | 'USD';
export type FinanceAmounts = Record<string, number>;

export type PlatformExpenseEntry = {
  id: string;
  incurredOn: string;
  currency: FinanceCurrency;
  amountMinor: number;
  category: PlatformExpenseCategory;
  description: string;
};

export type PlatformFinanceReport = {
  days: Array<{
    day: string;
    receipts: FinanceAmounts;
    costs: FinanceAmounts;
    creditsSold: number;
    creditsUsed: number;
  }>;
  estimatedPayments: number;
  unclassifiedPayments: number;
  costs: Array<{
    source: 'usage' | 'expense';
    provider: string | null;
    category: string;
    currency: string;
    amountMinor: number;
  }>;
  expenses: PlatformExpenseEntry[];
};
