import { type CSSProperties } from 'react';
import type { FinanceAmounts, PlatformFinanceReport } from '@voice/contracts';
import { formatCredits } from '../../../lib/credits';
import styles from './finance.module.css';

const dateLabel = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

export function formatFinanceDate(day: string) {
  return dateLabel.format(new Date(`${day}T00:00:00Z`));
}

export function money(minor: number, currency: string) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  }).format(Math.round(minor) / 100);
}

export function FinanceChart({
  report,
  mode,
  formatMoney,
  value,
}: {
  report: PlatformFinanceReport;
  mode: 'money' | 'credits';
  value: (amounts: FinanceAmounts) => number;
  formatMoney: (amountMinor: number) => string;
}) {
  const moneyMode = mode === 'money';
  const labels = moneyMode
    ? ['Gross receipts', 'Recorded costs']
    : ['Credits sold', 'Credits used'];
  const format = moneyMode ? formatMoney : formatCredits;
  const interval = report.days.length <= 7 ? 1 : 7;
  const buckets = [];
  for (let start = 0; start < report.days.length; start += interval) {
    const days = report.days.slice(start, start + interval);
    const first = formatFinanceDate(days[0]!.day);
    const last = formatFinanceDate(days[days.length - 1]!.day);
    buckets.push({
      label: first === last ? first : `${first}–${last}`,
      first,
      values: [
        days.reduce((total, day) => total + (moneyMode ? value(day.receipts) : day.creditsSold), 0),
        days.reduce((total, day) => total + (moneyMode ? value(day.costs) : day.creditsUsed), 0),
      ],
    });
  }
  const values = buckets.flatMap((bucket) => bucket.values);
  const high = Math.max(0, ...values);
  const low = Math.min(0, ...values);
  const span = high - low || 1;
  const baseline = high || low ? (high / span) * 100 : 100;

  return (
    <div>
      <div className={styles.legend} aria-hidden="true">
        {labels.map((label, index) => (
          <span key={label}>
            <i className={index === 0 ? styles.receipts : styles.costs} />
            {label}
          </span>
        ))}
      </div>
      <div className={styles.chartScroller}>
        <div
          className={styles.chart}
          aria-hidden="true"
          style={{ '--baseline': `${baseline}%`, '--buckets': buckets.length } as CSSProperties}
        >
          <div className={styles.chartGrid}>
            {buckets.map((bucket) => (
              <div
                className={styles.bucket}
                key={bucket.label}
                title={`${bucket.label}\n${labels[0]} ${format(bucket.values[0]!)}\n${labels[1]} ${format(bucket.values[1]!)}`}
              >
                {bucket.values.map((amount, index) => (
                  <div className={styles.barSlot} key={labels[index]}>
                    <i
                      className={index === 0 ? styles.receipts : styles.costs}
                      style={{
                        top: `${baseline - Math.max(0, amount / span) * 100}%`,
                        height: `${(Math.abs(amount) / span) * 100}%`,
                      }}
                    />
                  </div>
                ))}
                <span>{bucket.first}</span>
              </div>
            ))}
          </div>
          <span className={styles.axisTop}>{format(high)}</span>
          <span className={styles.axisBottom}>{format(low)}</span>
        </div>
      </div>
      {high === 0 && low === 0 && <p className="muted">No activity for this view.</p>}
      <details className={styles.chartData}>
        <summary>View chart data</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Period</th>
              {labels.map((label) => (
                <th scope="col" key={label}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {buckets.map((bucket) => (
              <tr key={bucket.label}>
                <th scope="row">{bucket.label}</th>
                {bucket.values.map((amount, index) => (
                  <td key={labels[index]}>{format(amount)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
