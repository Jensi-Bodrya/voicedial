import type { CampaignSchedule } from '@voice/contracts';
import { UNKNOWN_AREA_CODE_ZONES, zonesForAreaCode } from './nanp-time-zones.js';

export type CallingLane = 'IN' | 'US_CA';

type CallingHours = { startHour: number; endHour: number };

/** Legal limits in the contact's local time: TRAI for India, TCPA for US/Canada. */
export const CALLING_HOUR_LIMITS: Record<CallingLane, CallingHours> = {
  IN: { startHour: 9, endHour: 21 },
  US_CA: { startHour: 8, endHour: 21 },
};

const INDIA_ZONE = 'Asia/Kolkata';

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-IN', {
      timeZone,
      weekday: 'short',
      hour: 'numeric',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isWithinCallingWindow(
  schedule: CampaignSchedule,
  now: Date,
  timeZone = schedule.timezone ?? INDIA_ZONE,
): boolean {
  const parts = formatterFor(timeZone).formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const map: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const day = map[weekday.slice(0, 3)] ?? now.getDay();
  if (!schedule.daysOfWeek.includes(day)) return false;
  if (hour < schedule.startHour || hour >= schedule.endHour) return false;
  if (schedule.startAt && now < new Date(schedule.startAt)) return false;
  return true;
}

/** Matches the import and telephony routing: everything that is not +91 goes the US/Canada way. */
export function callingLane(e164: string): CallingLane {
  return e164.startsWith('+91') ? 'IN' : 'US_CA';
}

export function contactTimeZones(e164: string): readonly string[] {
  if (callingLane(e164) === 'IN') return [INDIA_ZONE];
  const areaCode = /^\+1(\d{3})\d{7}$/.exec(e164)?.[1];
  return areaCode ? zonesForAreaCode(areaCode) : UNKNOWN_AREA_CODE_ZONES;
}

/** The customer's hours, cut down to what the lane legally allows. Empty when start >= end. */
export function effectiveCallingHours(
  schedule: Pick<CampaignSchedule, 'startHour' | 'endHour'>,
  lane: CallingLane,
): CallingHours {
  const limit = CALLING_HOUR_LIMITS[lane];
  return {
    startHour: Math.max(schedule.startHour, limit.startHour),
    endHour: Math.min(schedule.endHour, limit.endHour),
  };
}

/** Lanes in a contact list that the chosen hours could never reach. An unsplit legacy list is checked against both. */
export function lanesWithoutCallingHours(
  schedule: Pick<CampaignSchedule, 'startHour' | 'endHour' | 'timezoneOverride'>,
  countries: Record<string, number> | null | undefined,
): CallingLane[] {
  // A comparison of hour numbers only works when the schedule and limits use the same clock.
  if (schedule.timezoneOverride) return [];
  const lanes = (['IN', 'US_CA'] as const).filter((lane) => countries?.[lane]);
  return (lanes.length ? lanes : (['IN', 'US_CA'] as const)).filter((lane) => {
    const hours = effectiveCallingHours(schedule, lane);
    return hours.startHour >= hours.endHour;
  });
}

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** The configured schedule and the contact's local calling limits must both allow the call. */
export function isContactInCallingWindow(
  schedule: CampaignSchedule,
  e164: string,
  now: Date,
): boolean {
  const lane = callingLane(e164);
  const zones = contactTimeZones(e164);
  if (schedule.timezoneOverride) {
    if (!isWithinCallingWindow(schedule, now, schedule.timezoneOverride)) return false;
    const localLimits = { ...CALLING_HOUR_LIMITS[lane], daysOfWeek: EVERY_DAY };
    return zones.every((zone) => isWithinCallingWindow(localLimits, now, zone));
  }
  const hours = effectiveCallingHours(schedule, lane);
  if (hours.startHour >= hours.endHour) return false;
  const capped = { ...schedule, ...hours };
  return zones.every((zone) => isWithinCallingWindow(capped, now, zone));
}

const QUARTER_HOUR_MS = 15 * 60_000;
const SEARCH_DAYS = 8;

/**
 * The next moment this contact may be dialled, or null if their hours never open.
 * Quarter-hour steps cover time zones such as Kathmandu.
 */
export function nextCallingTime(schedule: CampaignSchedule, e164: string, now: Date): Date | null {
  const afterNow = now.getTime() + 1;
  const first = Math.max(afterNow, schedule.startAt ? Date.parse(schedule.startAt) : afterNow);
  if (first > afterNow && isContactInCallingWindow(schedule, e164, new Date(first))) return new Date(first);
  const firstQuarter = Math.ceil(first / QUARTER_HOUR_MS);
  for (let step = 0; step < SEARCH_DAYS * 96; step += 1) {
    const candidate = new Date((firstQuarter + step) * QUARTER_HOUR_MS);
    if (isContactInCallingWindow(schedule, e164, candidate)) return candidate;
  }
  return null;
}
