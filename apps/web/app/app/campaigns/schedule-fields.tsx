'use client';

export const hourLabel = (hour: number) => `${String(hour).padStart(2, '0')}:00`;

/** The calling-hours pair; moving the start past the end pushes the end along. */
export function ScheduleFields({
  idPrefix,
  startHour,
  endHour,
  onChange,
}: {
  idPrefix: string;
  startHour: number;
  endHour: number;
  onChange: (startHour: number, endHour: number) => void;
}) {
  return (
    <div className="grid two-even">
      <div>
        <label htmlFor={`${idPrefix}-start`}>Calling starts</label>
        <select
          id={`${idPrefix}-start`}
          value={startHour}
          onChange={(e) => {
            const value = Number(e.target.value);
            onChange(value, value >= endHour ? value + 1 : endHour);
          }}
        >
          {Array.from({ length: 23 }, (_, hour) => (
            <option key={hour} value={hour}>
              {hourLabel(hour)}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor={`${idPrefix}-end`}>Calling ends</label>
        <select id={`${idPrefix}-end`} value={endHour} onChange={(e) => onChange(startHour, Number(e.target.value))}>
          {Array.from({ length: 23 }, (_, hour) => hour + 1)
            .filter((hour) => hour > startHour)
            .map((hour) => (
              <option key={hour} value={hour}>
                {hourLabel(hour)}
              </option>
            ))}
        </select>
      </div>
    </div>
  );
}
