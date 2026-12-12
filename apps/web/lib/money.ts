export type Currency = 'INR' | 'USD';
export type WorkspaceCountry = 'IN' | 'US' | 'CA';

export const WORKSPACE_LOCATIONS: Array<{
  id: WorkspaceCountry;
  label: string;
  currency: Currency;
}> = [
  { id: 'IN', label: 'India', currency: 'INR' },
  { id: 'US', label: 'United States', currency: 'USD' },
  { id: 'CA', label: 'Canada', currency: 'USD' },
];

export function currencyFor(country: string | null | undefined): Currency {
  return country === 'US' || country === 'CA' ? 'USD' : 'INR';
}

/** Format an amount in minor units (paise or cents): 30000 INR → ₹300, 300 USD → $3. */
export function formatMoney(minor: number, currency: Currency) {
  const whole = Number.isInteger(minor / 100);
  return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(minor / 100);
}
