// Campaigns may use up to 10 different contact lists in a calendar month at no charge. The 11th list
// adds one CRM management fee for that month; more lists that month are included.
export const CRM_FEE_CREDITS = 600;
export const CRM_FEE_FREE_LISTS = 10;
/** From this many lists the contact list page stops reading as plain information. */
export const CRM_FEE_NEAR_LISTS = CRM_FEE_FREE_LISTS - 2;

/** Contact lists used by a workspace's campaigns in its current calendar month (`month` is `YYYY-MM`). */
export type CrmUsage = {
  month: string;
  lists: number;
  /** The lists counted this month, so each can be marked where it is shown. */
  listIds: string[];
  freeLists: number;
  feeCredits: number;
  charged: boolean;
  chargedAt: string | null;
};

export type CrmUsageNote = { tone: 'info' | 'near' | 'charged'; text: string };

/** `2026-11` → `November`. */
export function crmMonthName(month: string): string {
  const [year, index] = month.split('-').map(Number);
  if (!year || !index) return 'this month';
  return new Date(Date.UTC(year, index - 1, 1)).toLocaleString('en-US', {
    month: 'long',
    timeZone: 'UTC',
  });
}

const fee = (credits: number) => `${credits.toLocaleString('en-US')}-credit`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What the contact list page says about this month's lists: information first, a heads-up near 10. */
export function crmUsageNote(usage: CrmUsage): CrmUsageNote {
  const { lists, freeLists, feeCredits } = usage;
  const month = crmMonthName(usage.month);
  if (usage.charged)
    return {
      tone: 'charged',
      text: `Campaigns have used ${plural(lists, 'contact list')} in ${month}, so the ${fee(feeCredits)} CRM management fee for the month has been deducted. More lists this month are included.`,
    };
  const count = `${Math.min(lists, freeLists)} of ${freeLists} contact lists used by campaigns this month.`;
  if (lists >= freeLists)
    return {
      tone: 'near',
      text: `${count} A campaign on any other list adds the ${fee(feeCredits)} CRM management fee, once for ${month}.`,
    };
  if (lists >= CRM_FEE_NEAR_LISTS)
    return {
      tone: 'near',
      text: `${count} Using more than ${freeLists} adds a ${fee(feeCredits)} CRM management fee, once for ${month}.`,
    };
  return {
    tone: 'info',
    text: `${count} A list counts once its campaign calls this month, including campaigns still running from last month; past ${freeLists}, a ${fee(feeCredits)} CRM management fee is added once for the month.`,
  };
}

/** The notice shown once the fee is deducted. */
export function crmFeeChargedNotice(usage: Pick<CrmUsage, 'month' | 'feeCredits'>) {
  const month = crmMonthName(usage.month);
  return `${usage.feeCredits.toLocaleString('en-US')} credits were deducted for CRM management in ${month}: campaigns used more than ${CRM_FEE_FREE_LISTS} contact lists this month. It is charged once a month, so more lists in ${month} cost nothing extra.`;
}
