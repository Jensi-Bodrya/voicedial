/** Fired after a campaign launch so the console's CRM fee notice can appear without a reload. */
export const CRM_USAGE_CHANGED = 'voicedial:crm-usage-changed';

export function announceCrmUsageChange() {
  window.dispatchEvent(new Event(CRM_USAGE_CHANGED));
}
