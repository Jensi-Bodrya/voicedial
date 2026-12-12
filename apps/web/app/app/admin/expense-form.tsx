import { useRef, useState, type FormEvent } from 'react';
import { PLATFORM_EXPENSE_CATEGORIES, type PlatformExpenseEntry } from '@voice/contracts';
import { api } from '../../../lib/api';
import { formatFinanceDate, money } from './finance-chart';
import styles from './finance.module.css';

export function ExpenseForm({
  today,
  entries,
  onSaved,
}: {
  today: string;
  entries: PlatformExpenseEntry[];
  onSaved: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const submission = useRef<{ fields: string; id: string } | null>(null);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const amountMinor = Math.round(Number(data.get('amount')) * 100);
    const description = String(data.get('description')).trim();
    setMessage('');
    setError('');
    if (!amountMinor || !description) {
      setError('Enter a nonzero amount and a description.');
      return;
    }
    const expense = {
      amountMinor,
      description,
      incurredOn: data.get('date'),
      currency: data.get('currency'),
      category: data.get('category'),
    };
    const fields = JSON.stringify(expense);
    if (submission.current?.fields !== fields) {
      submission.current = { fields, id: crypto.randomUUID() };
    }
    setSaving(true);
    try {
      await api('/api/v1/admin/expenses', {
        method: 'POST',
        body: JSON.stringify({ ...expense, id: submission.current.id }),
      });
      submission.current = null;
      form.reset();
      setMessage('Expense recorded.');
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The expense could not be saved.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={`card ${styles.section}`} aria-labelledby="manual-expense-title">
      <div className={styles.sectionHeading}>
        <h2 id="manual-expense-title">Operating expenses</h2>
        <p className="muted">
          Record bills, fees, refunds, and adjustments. If a bill overlaps with metered usage, enter
          only the difference. Use a negative amount to reverse a charge.
        </p>
      </div>
      <details>
        <summary>Add expense</summary>
        <form className={styles.expenseForm} onSubmit={(event) => void save(event)}>
          <fieldset disabled={saving}>
            <label>
              Date
              <input name="date" type="date" defaultValue={today} max={today} required />
            </label>
            <label>
              Category
              <select name="category">
                {Object.entries(PLATFORM_EXPENSE_CATEGORIES).map(([key, label]) => (
                  <option value={key} key={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Currency
              <select name="currency">
                <option value="INR">INR</option>
                <option value="USD">USD</option>
              </select>
            </label>
            <label>
              Amount
              <input
                name="amount"
                type="number"
                step="0.01"
                max="21474836.47"
                min="-21474836.47"
                required
              />
            </label>
            <label className={styles.expenseDescription}>
              Description
              <input name="description" maxLength={200} required />
            </label>
            <button className="btn" type="submit">
              {saving ? 'Saving…' : 'Record expense'}
            </button>
          </fieldset>
          {error && (
            <p className="notice" role="alert">
              {error}
            </p>
          )}
          {message && (
            <p className="muted" role="status">
              {message}
            </p>
          )}
        </form>
      </details>
      {entries.length > 0 && (
        <div className={styles.tableScroller}>
          <table>
            <caption>Latest expenses in this period</caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Expense</th>
                <th scope="col">Amount</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td>{formatFinanceDate(entry.incurredOn)}</td>
                  <th scope="row">
                    {entry.description}
                    <span className={styles.secondaryText}>
                      {PLATFORM_EXPENSE_CATEGORIES[entry.category]}
                    </span>
                  </th>
                  <td>{money(entry.amountMinor, entry.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
