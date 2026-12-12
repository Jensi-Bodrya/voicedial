'use client';

import { useEffect, useMemo, useRef, useState } from 'react';

type Zone = { id: string; city: string; region: string; offset: string; minutes: number; search: string };

const POPULAR = [
  'UTC',
  'Asia/Kolkata',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'America/Vancouver',
];

/** "UTC+5:30" style offset for a zone, right now (so daylight saving is included). */
function zoneOffset(zone: string): { label: string; minutes: number } {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value;
    const match = part?.match(/GMT([+-])(\d{2}):(\d{2})/);
    if (!match) return { label: 'UTC+0', minutes: 0 };
    const sign = match[1] === '-' ? -1 : 1;
    const hours = Number(match[2]);
    const mins = Number(match[3]);
    return {
      label: `UTC${sign < 0 ? '−' : '+'}${hours}${mins ? `:${String(mins).padStart(2, '0')}` : ''}`,
      minutes: sign * (hours * 60 + mins),
    };
  } catch {
    return { label: 'UTC+0', minutes: 0 };
  }
}

function describe(id: string): Zone {
  const parts = id.split('/');
  const city = (parts.at(-1) ?? id).replaceAll('_', ' ');
  const region = parts.length > 1 ? parts.slice(0, -1).join(' / ').replaceAll('_', ' ') : '';
  const { label, minutes } = zoneOffset(id);
  const plain = label.replace('−', '-');
  return {
    id,
    city: id === 'UTC' ? 'UTC' : city,
    region,
    offset: label,
    minutes,
    search: `${id} ${city} ${region} ${plain} ${plain.replace('UTC', 'GMT')} ${id === 'Asia/Kolkata' ? 'india ist calcutta' : ''}`.toLowerCase(),
  };
}

let cache: Zone[] | null = null;
function allZones(): Zone[] {
  if (cache) return cache;
  const ids = (typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []).filter(
    (zone) => zone !== 'Asia/Calcutta' && !POPULAR.includes(zone),
  );
  const rest = ids.map(describe).sort((a, b) => a.minutes - b.minutes || a.id.localeCompare(b.id));
  cache = [...POPULAR.map(describe), ...rest];
  return cache;
}

const AUTOMATIC = 'Each contact’s local time (automatic)';

export function CallingTimezone({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (zone: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // Describing every zone builds hundreds of formatters; wait until the list is first opened.
  const [listed, setListed] = useState(false);
  if (open && !listed) setListed(true);
  const zones = useMemo(() => (listed ? allZones() : []), [listed]);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const selected = value ? (zones.find((zone) => zone.id === value) ?? describe(value)) : null;

  const options = useMemo(() => {
    const words = query.trim().toLowerCase().replace('−', '-').split(/\s+/).filter(Boolean);
    const matches = words.length
      ? zones.filter((zone) => words.every((word) => zone.search.includes(word)))
      : zones;
    return [null, ...matches.slice(0, 200)] as Array<Zone | null>;
  }, [query, zones]);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  function choose(zone: Zone | null) {
    onChange(zone?.id ?? '');
    setOpen(false);
    setQuery('');
  }

  return (
    <div className="tz-picker" ref={box}>
      <label htmlFor={id}>Calling timezone</label>
      <div className="tz-field">
        <input
          id={id}
          role="combobox"
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${id}-opt-${active}` : undefined}
          aria-describedby={`${id}-note`}
          autoComplete="off"
          placeholder={selected ? `${selected.city} (${selected.offset})` : AUTOMATIC}
          value={open ? query : selected ? `${selected.city} (${selected.offset})` : AUTOMATIC}
          onFocus={() => {
            setOpen(true);
            setQuery('');
            setActive(0);
          }}
          onClick={() => setOpen(true)}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setOpen(true);
              setActive((index) => Math.min(index + 1, options.length - 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActive((index) => Math.max(index - 1, 0));
            } else if (event.key === 'Enter' && open) {
              event.preventDefault();
              choose(options[active] ?? null);
            } else if (event.key === 'Escape') {
              setOpen(false);
              setQuery('');
            }
          }}
        />
        <span className="tz-caret" aria-hidden="true">
          ▾
        </span>
      </div>
      {open && (
        <ul className="tz-list" id={`${id}-list`} role="listbox" ref={list}>
          {options.map((zone, index) => (
            <li
              key={zone?.id ?? 'automatic'}
              id={`${id}-opt-${index}`}
              data-index={index}
              role="option"
              aria-selected={(zone?.id ?? '') === value}
              className={index === active ? 'active' : ''}
              onMouseEnter={() => setActive(index)}
              onMouseDown={(event) => {
                event.preventDefault();
                choose(zone);
              }}
            >
              {zone ? (
                <>
                  <span>
                    {zone.city}
                    {zone.region && <small> · {zone.region}</small>}
                  </span>
                  <span className="tz-offset">{zone.offset}</span>
                </>
              ) : (
                <span>{AUTOMATIC}</span>
              )}
            </li>
          ))}
          {options.length === 1 && <li className="tz-empty">No timezone matches “{query}”.</li>}
        </ul>
      )}
      <p className="field-note" id={`${id}-note`}>
        {value
          ? `Everyone is called on ${selected?.city ?? value} time (${selected?.offset ?? ''}). Calls must also fall within each contact’s local calling limits.`
          : 'We work out each contact’s timezone from their phone number. Search by city or offset, like “Kolkata” or “+5:30”.'}
      </p>
    </div>
  );
}
