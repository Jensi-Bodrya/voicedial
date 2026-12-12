import { describe, expect, it } from 'vitest';
import {
  contactTimeZones,
  effectiveCallingHours,
  isContactInCallingWindow,
  isWithinCallingWindow,
  lanesWithoutCallingHours,
  nextCallingTime,
} from './calling-window.js';
import { detectMapping, parseCsv, validateImportRows } from './csv.js';
import { UNKNOWN_AREA_CODE_ZONES, zonesForAreaCode } from './nanp-time-zones.js';

const weekdaySchedule = {
  timezone: 'Asia/Kolkata',
  daysOfWeek: [1, 2, 3, 4, 5],
  startHour: 10,
  endHour: 18,
};

describe('calling window edge cases', () => {
  it('treats start hour as inclusive and end hour as exclusive', () => {
    const atStart = new Date('2026-09-07T04:30:00.000Z'); // 10:00 IST Monday
    const lastHour = new Date('2026-09-07T12:30:00.000Z'); // 18:00 IST Monday
    const justBefore = new Date('2026-09-07T04:29:00.000Z'); // 09:59 IST
    expect(isWithinCallingWindow(weekdaySchedule, atStart)).toBe(true);
    expect(isWithinCallingWindow(weekdaySchedule, lastHour)).toBe(false);
    expect(isWithinCallingWindow(weekdaySchedule, justBefore)).toBe(false);
  });

  it('rejects Sunday when the campaign is weekdays-only', () => {
    const sundayNoonIst = new Date('2026-09-06T06:30:00.000Z'); // 12:00 IST Sunday
    expect(isWithinCallingWindow(weekdaySchedule, sundayNoonIst)).toBe(false);
  });

  it('allows Saturday when it is listed', () => {
    const saturday = new Date('2026-09-05T05:30:00.000Z'); // 11:00 IST Saturday
    expect(
      isWithinCallingWindow({ ...weekdaySchedule, daysOfWeek: [1, 2, 3, 4, 5, 6] }, saturday),
    ).toBe(true);
    expect(isWithinCallingWindow(weekdaySchedule, saturday)).toBe(false);
  });

  it('respects startAt even inside the daily band', () => {
    const mondayMorning = new Date('2026-09-07T05:00:00.000Z');
    expect(
      isWithinCallingWindow({ ...weekdaySchedule, startAt: '2026-09-08T00:00:00.000Z' }, mondayMorning),
    ).toBe(false);
  });
});

describe('next calling time', () => {
  it('finds when a contact outside their window opens, in their own time zone', () => {
    const schedule = { daysOfWeek: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 18 };
    // 18:00 IST Monday: India reopens at 10:00 IST Tuesday, which is 04:30 UTC.
    const evening = new Date('2026-09-07T12:30:00.000Z');
    expect(nextCallingTime(schedule, '+919812340000', evening)?.toISOString()).toBe('2026-09-08T04:30:00.000Z');
    // The same moment is 05:30 in Los Angeles: it opens at 10:00 local that day.
    expect(nextCallingTime(schedule, '+14155550100', evening)?.toISOString()).toBe('2026-09-07T17:00:00.000Z');
  });

  it('skips days the campaign does not call', () => {
    const schedule = { daysOfWeek: [1], startHour: 10, endHour: 18 };
    const tuesday = new Date('2026-09-08T06:30:00.000Z');
    expect(nextCallingTime(schedule, '+919812340000', tuesday)?.toISOString()).toBe('2026-09-14T04:30:00.000Z');
  });

  it('returns null when the hours never open', () => {
    expect(nextCallingTime({ daysOfWeek: [], startHour: 10, endHour: 18 }, '+919812340000', new Date())).toBeNull();
  });
});

describe('area code time zones', () => {
  it('maps area codes to their zone', () => {
    expect(zonesForAreaCode('212')).toEqual(['America/New_York']);
    expect(zonesForAreaCode('312')).toEqual(['America/Chicago']);
    expect(zonesForAreaCode('303')).toEqual(['America/Denver']);
    expect(zonesForAreaCode('602')).toEqual(['America/Phoenix']);
    expect(zonesForAreaCode('415')).toEqual(['America/Los_Angeles']);
    expect(zonesForAreaCode('808')).toEqual(['Pacific/Honolulu']);
    expect(zonesForAreaCode('416')).toEqual(['America/Toronto']);
    expect(zonesForAreaCode('604')).toEqual(['America/Vancouver']);
  });

  it('keeps every zone for an area code that crosses a zone line', () => {
    expect(zonesForAreaCode('850')).toEqual(['America/New_York', 'America/Chicago']);
  });

  it('falls back to both coasts for an unknown area code', () => {
    expect(zonesForAreaCode('999')).toEqual(UNKNOWN_AREA_CODE_ZONES);
    expect(contactTimeZones('+19995550100')).toEqual(UNKNOWN_AREA_CODE_ZONES);
    expect(contactTimeZones('+1415555')).toEqual(UNKNOWN_AREA_CODE_ZONES);
  });

  it('only names zones the runtime recognises', () => {
    for (let code = 200; code <= 999; code += 1) {
      for (const zone of zonesForAreaCode(String(code))) {
        expect(() => new Intl.DateTimeFormat('en-US', { timeZone: zone })).not.toThrow();
      }
    }
  });
});

describe('per-contact calling window', () => {
  // Monday 2026-09-07 is in US daylight time; Monday 2026-12-07 is in standard time.
  const anyHours = { daysOfWeek: [1], startHour: 0, endHour: 23 };
  const newYork = '+12125550100';
  const losAngeles = '+14155550100';
  const phoenix = '+16025550100';
  const mumbai = '+919812345678';
  const unknown = '+19995550100';

  it('caps the chosen hours at the legal limit for each lane', () => {
    expect(effectiveCallingHours(anyHours, 'US_CA')).toEqual({ startHour: 8, endHour: 21 });
    expect(effectiveCallingHours(anyHours, 'IN')).toEqual({ startHour: 9, endHour: 21 });
    expect(effectiveCallingHours({ startHour: 10, endHour: 18 }, 'US_CA')).toEqual({
      startHour: 10,
      endHour: 18,
    });
  });

  it('never dials a +1 contact outside 08:00-21:00 their time, whatever the customer chose', () => {
    const at = (iso: string) => isContactInCallingWindow(anyHours, newYork, new Date(iso));
    expect(at('2026-09-07T11:59:00.000Z')).toBe(false); // 07:59 EDT
    expect(at('2026-09-07T12:00:00.000Z')).toBe(true); // 08:00 EDT
    expect(at('2026-09-08T00:59:00.000Z')).toBe(true); // 20:59 EDT
    expect(at('2026-09-08T01:00:00.000Z')).toBe(false); // 21:00 EDT
  });

  it('honours hours narrower than the legal limit', () => {
    const narrow = { daysOfWeek: [1], startHour: 10, endHour: 18 };
    const at = (iso: string) => isContactInCallingWindow(narrow, newYork, new Date(iso));
    expect(at('2026-09-07T13:59:00.000Z')).toBe(false); // 09:59 EDT
    expect(at('2026-09-07T14:00:00.000Z')).toBe(true); // 10:00 EDT
    expect(at('2026-09-07T22:00:00.000Z')).toBe(false); // 18:00 EDT
  });

  it('follows daylight saving time', () => {
    const at = (iso: string) => isContactInCallingWindow(anyHours, newYork, new Date(iso));
    expect(at('2026-09-07T12:00:00.000Z')).toBe(true); // 08:00 EDT
    expect(at('2026-12-07T12:00:00.000Z')).toBe(false); // 07:00 EST
    expect(at('2026-12-07T13:00:00.000Z')).toBe(true); // 08:00 EST
  });

  it('stays on one clock in Arizona, which has no daylight saving', () => {
    const at = (iso: string) => isContactInCallingWindow(anyHours, phoenix, new Date(iso));
    expect(at('2026-09-07T15:00:00.000Z')).toBe(true); // 08:00 MST
    expect(at('2026-12-07T15:00:00.000Z')).toBe(true); // 08:00 MST
    expect(at('2026-09-07T14:59:00.000Z')).toBe(false);
  });

  it('judges each contact on its own clock at the same moment', () => {
    const moment = new Date('2026-09-07T12:30:00.000Z'); // 08:30 EDT, 05:30 PDT, 18:00 IST
    expect(isContactInCallingWindow(anyHours, newYork, moment)).toBe(true);
    expect(isContactInCallingWindow(anyHours, losAngeles, moment)).toBe(false);
    expect(isContactInCallingWindow(anyHours, mumbai, moment)).toBe(true);
  });

  it('uses the contact day of the week, not the caller day', () => {
    const mondayOnly = { daysOfWeek: [1], startHour: 8, endHour: 21 };
    // 02:00 UTC Monday is still 19:00 PDT Sunday in Los Angeles.
    expect(isContactInCallingWindow(mondayOnly, losAngeles, new Date('2026-09-07T02:00:00.000Z'))).toBe(false);
  });

  it('holds an unknown area code to hours safe on both coasts', () => {
    const at = (iso: string) => isContactInCallingWindow(anyHours, unknown, new Date(iso));
    expect(at('2026-09-07T12:00:00.000Z')).toBe(false); // 08:00 EDT, but 05:00 PDT
    expect(at('2026-09-07T14:59:00.000Z')).toBe(false); // 07:59 PDT
    expect(at('2026-09-07T15:00:00.000Z')).toBe(true); // 08:00 PDT, 11:00 EDT
    expect(at('2026-09-08T00:59:00.000Z')).toBe(true); // 20:59 EDT, 17:59 PDT
    expect(at('2026-09-08T01:00:00.000Z')).toBe(false); // 21:00 EDT, 18:00 PDT
  });

  it('holds an area code crossing a zone line to hours safe in both zones', () => {
    const panhandle = '+18505550100';
    const at = (iso: string) => isContactInCallingWindow(anyHours, panhandle, new Date(iso));
    expect(at('2026-09-07T12:00:00.000Z')).toBe(false); // 08:00 EDT, 07:00 CDT
    expect(at('2026-09-07T13:00:00.000Z')).toBe(true); // 09:00 EDT, 08:00 CDT
  });

  it('leaves India behaviour unchanged', () => {
    const legacy = {
      timezone: 'Asia/Kolkata',
      daysOfWeek: [1, 2, 3, 4, 5, 6],
      startHour: 10,
      endHour: 18,
    };
    for (const iso of [
      '2026-09-07T04:29:00.000Z', // 09:59 IST
      '2026-09-07T04:30:00.000Z', // 10:00 IST
      '2026-09-07T12:29:00.000Z', // 17:59 IST
      '2026-09-07T12:30:00.000Z', // 18:00 IST
      '2026-09-06T06:30:00.000Z', // 12:00 IST Sunday
    ]) {
      const now = new Date(iso);
      expect(isContactInCallingWindow(legacy, mumbai, now)).toBe(isWithinCallingWindow(legacy, now));
    }
  });

  it('caps India at 09:00-21:00 even when the customer chose wider hours', () => {
    const at = (iso: string) => isContactInCallingWindow(anyHours, mumbai, new Date(iso));
    expect(at('2026-09-07T03:29:00.000Z')).toBe(false); // 08:59 IST
    expect(at('2026-09-07T03:30:00.000Z')).toBe(true); // 09:00 IST
    expect(at('2026-09-07T15:30:00.000Z')).toBe(false); // 21:00 IST
  });

  it('respects startAt for every contact', () => {
    const later = { ...anyHours, startAt: '2026-09-08T00:00:00.000Z' };
    expect(isContactInCallingWindow(later, newYork, new Date('2026-09-07T14:00:00.000Z'))).toBe(false);
  });

  it('uses the override clock while keeping the contact’s local calling limits', () => {
    const schedule = { ...anyHours, timezoneOverride: 'America/New_York', startHour: 10, endHour: 14 };
    const at = (iso: string) => isContactInCallingWindow(schedule, losAngeles, new Date(iso));
    expect(at('2026-09-07T14:00:00Z')).toBe(false); // 10:00 EDT, only 07:00 PDT
    expect(at('2026-09-07T15:00:00Z')).toBe(true);
    expect(at('2026-09-07T18:00:00Z')).toBe(false); // 14:00 EDT, the campaign closes
  });

  it('finds the next opening on an allowed day with a quarter-hour timezone offset', () => {
    const schedule = { daysOfWeek: [1, 3], startHour: 10, endHour: 18, timezoneOverride: 'Asia/Kathmandu' };
    const mondayClosing = new Date('2026-09-07T12:15:00Z');
    expect(nextCallingTime(schedule, mumbai, mondayClosing)?.toISOString()).toBe('2026-09-09T04:15:00.000Z');
  });

  it('reports the lanes a list cannot reach with the chosen hours', () => {
    const earlyMorning = { startHour: 7, endHour: 9 };
    expect(lanesWithoutCallingHours(earlyMorning, { IN: 3, US_CA: 2 })).toEqual(['IN']);
    expect(lanesWithoutCallingHours(earlyMorning, { US_CA: 2 })).toEqual([]);
    expect(lanesWithoutCallingHours({ startHour: 9, endHour: 21 }, {})).toEqual([]);
    expect(lanesWithoutCallingHours({ startHour: 21, endHour: 23 }, { IN: 1, US_CA: 1 })).toEqual([
      'IN',
      'US_CA',
    ]);
  });
});

describe('contact name column', () => {
  it('reads the person, not the company, from a sheet with both', () => {
    expect(detectMapping(['Company Name', 'Contact Name', 'Phone']).name).toBe('Contact Name');
  });
});

describe('opt-out suppression on import', () => {
  it('drops globally suppressed numbers from a CSV batch', () => {
    const hashPhone = (p: string) => `hash:${p}`;
    const csv = 'phone,name\n9876543210,Riya\n9812345678,Arjun\n';
    const parsed = parseCsv(csv);
    const mapping = detectMapping(parsed.headers);
    const result = validateImportRows(parsed.rows, mapping, new Set([hashPhone('+919876543210')]), hashPhone);
    expect(result.valid.map((r) => r.phone)).toEqual(['+919812345678']);
    expect(result.issues.some((i) => i.code === 'suppressed')).toBe(true);
  });
});
