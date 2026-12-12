'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  PLATFORM_EXPENSE_CATEGORIES,
  type FinanceAmounts,
  type PlatformFinanceReport,
} from '@voice/contracts';
import { ApiError } from '../../../lib/api';
import { useApi } from '../../../lib/use-api';
import { formatCredits } from '../../../lib/credits';
import { PageSkeleton } from '../../components/skeleton';
import { ExpenseForm } from './expense-form';
import { FinanceChart, formatFinanceDate, money } from './finance-chart';
import styles from './finance.module.css';

const RANGES = [7, 30, 90];
const costLabels: Record<string, string> = {
  telephony_seconds: 'Telephony',
  stt_seconds: 'Speech recognition',
  tts_characters: 'Voice synthesis',
  tts_audio_seconds: 'Voice synthesis time',
  llm_input_tokens: 'Model input tokens',
  llm_output_tokens: 'Model output tokens',
  storage_bytes: 'Storage',
  reviewer_minutes: 'Human review',
};

function totals(report: PlatformFinanceReport) {
  const receipts: FinanceAmounts = Object.create(null);
  const costs: FinanceAmounts = Object.create(null);
  let creditsSold = 0;
  let creditsUsed = 0;
  for (const day of report.days) {
    for (const [currency, amount] of Object.entries(day.receipts))
      receipts[currency] = (receipts[currency] ?? 0) + amount;
    for (const [currency, amount] of Object.entries(day.costs))
      costs[currency] = (costs[currency] ?? 0) + amount;
    creditsSold += day.creditsSold;
    creditsUsed += day.creditsUsed;
  }
  return { receipts, costs, creditsSold, creditsUsed };
}

export default function AdminDashboard() {
  const [range, setRange] = useState(30);
  const [currency, setCurrency] = useState('INR');
  const [exchangeRate, setExchangeRate] = useState('');
  const [mode, setMode] = useState<'money' | 'credits'>('money');
  const finance = useApi<PlatformFinanceReport>(`/api/v1/admin/finance?days=${range}`, {
    // Switching the range keeps the last report on screen until the new one arrives.
    keepPreviousData: true,
  });
  const forbidden = finance.error instanceof ApiError && (finance.error.status === 403 || finance.error.status === 401);
  const report = forbidden ? null : (finance.data ?? null);
  const error = finance.error && !forbidden ? 'Finance data could not be loaded.' : '';
  const reload = () => void finance.mutate();

  if (forbidden)
    return (
      <div>
        <h1>Admin dashboard</h1>
        <p role="alert">Platform administrator access is required.</p>
        <Link href="/app" className="btn secondary">
          Back to overview
        </Link>
      </div>
    );
  if (!report && !error) return <PageSkeleton title="Admin dashboard" />;

  const summary = report ? totals(report) : null;
  const currencies = [...new Set(['INR', 'USD', ...Object.keys(summary?.costs ?? {})])];
  const rate = Number(exchangeRate);
  const validRate = Number.isFinite(rate) && rate > 0 && rate <= 10_000;
  const chartCurrency = currency === 'combined' ? 'INR' : currency;
  function chartValue(amounts: FinanceAmounts) {
    return currency === 'combined'
      ? (amounts.INR ?? 0) + (amounts.USD ?? 0) * (validRate ? rate : 0)
      : (amounts[currency] ?? 0);
  }
  const chartFormat = (amount: number) => money(amount, chartCurrency);
  const days = report?.days ?? [];
  const today = days[days.length - 1]?.day;
  const loadingRange = Boolean(report && days.length !== range);

  return (
    <div className={styles.finance}>
      <div className={`page-title-row ${styles.heading}`}>
        <div>
          <h1>Admin dashboard</h1>
          <p className="muted">Platform-wide credit sales, usage, and operating costs.</p>
        </div>
        <div className={styles.controls} role="group" aria-label="Reporting period">
          {RANGES.map((days) => (
            <button
              key={days}
              type="button"
              aria-pressed={range === days}
              onClick={() => setRange(days)}
            >
              {days} days
            </button>
          ))}
        </div>
      </div>
      {error && (
        <div className="notice" role="alert">
          {error}{' '}
          <button className="table-action" onClick={reload}>
            Retry
          </button>
        </div>
      )}
      {report && summary && today && (
        <>
          <p className={styles.period} role="status">
            {loadingRange && !error
              ? 'Loading selected period…'
              : `${formatFinanceDate(days[0]!.day)}–${formatFinanceDate(today)} · India time`}
          </p>
          <section
            className={`card ${styles.section} ${styles.summary}`}
            aria-labelledby="financial-summary"
          >
            <div>
              <h2 id="financial-summary">Cash summary</h2>
              <div className={styles.tableScroller}>
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Measure</th>
                      {currencies.map((item) => (
                        <th scope="col" key={item}>
                          {item}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th scope="row">Gross checkout receipts</th>
                      {currencies.map((item) => (
                        <td key={item}>{money(summary.receipts[item] ?? 0, item)}</td>
                      ))}
                    </tr>
                    <tr>
                      <th scope="row">Recorded costs</th>
                      {currencies.map((item) => (
                        <td key={item}>{money(summary.costs[item] ?? 0, item)}</td>
                      ))}
                    </tr>
                    <tr className={styles.net}>
                      <th scope="row">Estimated cash surplus</th>
                      {currencies.map((item) => (
                        <td key={item}>
                          {money((summary.receipts[item] ?? 0) - (summary.costs[item] ?? 0), item)}
                        </td>
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
            <dl className={styles.creditSummary}>
              <div>
                <dt>Credits sold</dt>
                <dd>{formatCredits(summary.creditsSold)}</dd>
              </div>
              <div>
                <dt>Credits used</dt>
                <dd>{formatCredits(summary.creditsUsed)}</dd>
              </div>
            </dl>
          </section>
          <section className={`card ${styles.section}`} aria-labelledby="finance-trend">
            <div className={styles.chartHeading}>
              <h2 id="finance-trend">Activity over time</h2>
              <div className={styles.chartControls}>
                <div className={styles.controls} role="group" aria-label="Chart measure">
                  <button
                    type="button"
                    aria-pressed={mode === 'money'}
                    onClick={() => setMode('money')}
                  >
                    Money
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === 'credits'}
                    onClick={() => setMode('credits')}
                  >
                    Credits
                  </button>
                </div>
                {mode === 'money' && (
                  <select
                    aria-label="Reporting currency"
                    value={currency}
                    onChange={(event) => setCurrency(event.target.value)}
                  >
                    {currencies.map((item) => (
                      <option key={item}>{item}</option>
                    ))}
                    <option value="combined">INR + USD in rupees</option>
                  </select>
                )}
              </div>
            </div>
            {mode === 'money' && currency === 'combined' && (
              <label className={styles.fx}>
                Rupees per US dollar
                <input
                  type="number"
                  min="0.0001"
                  max="10000"
                  step="any"
                  value={exchangeRate}
                  onChange={(event) => setExchangeRate(event.target.value)}
                />
              </label>
            )}
            {mode === 'credits' || currency !== 'combined' || validRate ? (
              <>
                {mode === 'money' && (
                  <p className={styles.unitCost}>
                    Recorded cost per credit used
                    <strong>
                      {summary.creditsUsed > 0
                        ? chartFormat(chartValue(summary.costs) / summary.creditsUsed)
                        : '—'}
                    </strong>
                    {currency === 'combined' && (
                      <span>
                        Estimated cash surplus{' '}
                        <strong>
                          {chartFormat(chartValue(summary.receipts) - chartValue(summary.costs))}
                        </strong>
                      </span>
                    )}
                  </p>
                )}
                <FinanceChart
                  report={report}
                  mode={mode}
                  value={chartValue}
                  formatMoney={chartFormat}
                />
              </>
            ) : (
              <p className="muted">Enter a reporting exchange rate to combine USD and INR.</p>
            )}
          </section>
          <section className={`card ${styles.section}`} aria-labelledby="cost-breakdown">
            <h2 id="cost-breakdown">Cost breakdown</h2>
            {report.costs.length > 0 ? (
              <div className={styles.tableScroller}>
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Cost</th>
                      <th scope="col">Source</th>
                      <th scope="col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.costs.map((cost) => {
                      const manualLabel =
                        PLATFORM_EXPENSE_CATEGORIES[
                          cost.category as keyof typeof PLATFORM_EXPENSE_CATEGORIES
                        ];
                      const label =
                        (cost.source === 'usage' ? costLabels[cost.category] : manualLabel) ??
                        cost.category.replaceAll('_', ' ');
                      return (
                        <tr
                          key={JSON.stringify([
                            cost.source,
                            cost.provider,
                            cost.category,
                            cost.currency,
                          ])}
                        >
                          <th scope="row">
                            {label}
                            {cost.provider && (
                              <span className={styles.secondaryText}>{cost.provider}</span>
                            )}
                          </th>
                          <td>{cost.source === 'usage' ? 'Usage ledger' : 'Manual entry'}</td>
                          <td>{money(cost.amountMinor, cost.currency)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted">No provider usage costs or expenses in this period.</p>
            )}
          </section>
          <ExpenseForm
            today={today}
            entries={report.expenses}
            onSaved={() => reload()}
          />
          <details className={styles.method}>
            <summary>How the figures are calculated</summary>
            <p>
              Gross receipts are paid credit checkouts and can include taxes. Credits used counts
              settled calling charges and completed number charges. Cash surplus subtracts recorded
              costs from gross receipts for the period. Prepaid credits are counted at checkout.
              Cost per credit uses the period’s recorded costs and total credits used.
            </p>
            <p>
              Provider costs come from the usage ledger and may use estimated rates. Add untracked
              bills, taxes, and fees under operating expenses to include them. Known test payments
              are excluded.
            </p>
            {report.estimatedPayments > 0 && (
              <p>
                {report.estimatedPayments} older payments use the original order amount because the
                processor total was unavailable.
              </p>
            )}
            {report.unclassifiedPayments > 0 && (
              <p>
                {report.unclassifiedPayments} older payments have no recorded checkout environment.
              </p>
            )}
          </details>
        </>
      )}
    </div>
  );
}
