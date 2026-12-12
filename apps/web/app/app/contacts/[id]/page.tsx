'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { api } from '../../../../lib/api';
import { useApi } from '../../../../lib/use-api';
import { useConfirm } from '../../../components/confirm-dialog';
import { PageSkeleton } from '../../../components/skeleton';

type Person = { id: string; name: string; phone: string; details: Record<string, string> };
type Draft = { id: string; name: string; phone: string; details: Record<string, string> };
type ListData = {
  list: { id: string; name: string; validCount: number; columnsJson: string[] };
  contacts: Person[];
  pageSize: number;
};

export default function ContactListDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const confirm = useConfirm();
  const [offset, setOffset] = useState(0);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [adding, setAdding] = useState<Omit<Draft, 'id'> | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  // The rename box is seeded from each load, so don't refetch on focus while someone types.
  const list = useApi<ListData>(`/api/v1/contact-lists/${id}?offset=${offset}`, {
    keepPreviousData: true,
    revalidateOnFocus: false,
    onSuccess: (result) => setName(result.list.name),
  });
  const data = list.data ?? null;
  const load = list.mutate;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setMessage('');
    try {
      await action();
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'That change could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  if (!data)
    return (
      <PageSkeleton
        title="Contact list"
        message={message || (list.error ? 'This contact list could not be loaded.' : '')}
      />
    );

  const phoneOrNameColumns = new Set(['phone', 'name']);
  const columns = [
    ...new Set([
      ...(data.list.columnsJson ?? []),
      ...data.contacts.flatMap((c) => Object.keys(c.details)),
    ]),
  ].filter((c) => data.contacts.some((p) => c in p.details) && !phoneOrNameColumns.has(c));

  return (
    <div>
      <Link className="back-link" href="/app/contacts">
        ← Contacts
      </Link>
      <div className="page-title-row">
        <div>
          <h1>{data.list.name}</h1>
          <p className="muted">{data.list.validCount.toLocaleString()} contacts</p>
        </div>
        <div className="action-row">
          <input aria-label="List name" value={name} onChange={(e) => setName(e.target.value)} />
          <button
            className="btn secondary"
            disabled={busy || !name.trim() || name === data.list.name}
            onClick={() =>
              run(() =>
                api(`/api/v1/contact-lists/${id}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ name }),
                }),
              )
            }
          >
            Rename
          </button>
          <button
            className="btn danger"
            disabled={busy}
            onClick={async () => {
              if (!(await confirm(`Delete the list "${data.list.name}"?`, 'Delete list'))) return;
              setBusy(true);
              try {
                await api(`/api/v1/contact-lists/${id}`, { method: 'DELETE' });
                router.push('/app/contacts');
              } catch (error) {
                setMessage(error instanceof Error ? error.message : 'The list could not be deleted.');
                setBusy(false);
              }
            }}
          >
            Delete list
          </button>
        </div>
      </div>
      <div className="action-row" style={{ marginBottom: 12 }}>
        <button
          className="btn btn-small"
          disabled={busy || adding !== null}
          onClick={() => setAdding({ name: '', phone: '', details: {} })}
        >
          Add contact
        </button>
      </div>
      {message && (
        <p className="notice" role="alert">
          {message}
        </p>
      )}
      <section className="card data-card">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Phone</th>
                {columns.map((c) => (
                  <th key={c}>{c}</th>
                ))}
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {adding && (
                <tr>
                  <td>
                    <input
                      aria-label="New contact name"
                      placeholder="Name"
                      value={adding.name}
                      onChange={(e) => setAdding({ ...adding, name: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      aria-label="New contact phone"
                      placeholder="Phone"
                      autoFocus
                      value={adding.phone}
                      onChange={(e) => setAdding({ ...adding, phone: e.target.value })}
                    />
                  </td>
                  {columns.map((c) => (
                    <td key={c}>
                      <input
                        aria-label={`New contact ${c}`}
                        placeholder={c}
                        value={adding.details[c] ?? ''}
                        onChange={(e) =>
                          setAdding({ ...adding, details: { ...adding.details, [c]: e.target.value } })
                        }
                      />
                    </td>
                  ))}
                  <td>
                    <div className="action-row">
                      <button
                        className="table-action"
                        disabled={busy || !adding.phone.trim()}
                        onClick={() =>
                          run(async () => {
                            await api(`/api/v1/contact-lists/${id}/contacts`, {
                              method: 'POST',
                              body: JSON.stringify(adding),
                            });
                            setAdding(null);
                          })
                        }
                      >
                        Add
                      </button>
                      <button className="table-action" onClick={() => setAdding(null)}>
                        Cancel
                      </button>
                    </div>
                  </td>
                </tr>
              )}
              {data.contacts.map((person) =>
                draft?.id === person.id ? (
                  <tr key={person.id}>
                    <td>
                      <input
                        aria-label="Name"
                        value={draft.name}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label="Phone"
                        value={draft.phone}
                        onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
                      />
                    </td>
                    {columns.map((c) => (
                      <td key={c}>
                        <input
                          aria-label={c}
                          value={draft.details[c] ?? ''}
                          onChange={(e) =>
                            setDraft({ ...draft, details: { ...draft.details, [c]: e.target.value } })
                          }
                        />
                      </td>
                    ))}
                    <td>
                      <div className="action-row">
                        <button
                          className="table-action"
                          disabled={busy}
                          onClick={() =>
                            run(async () => {
                              await api(`/api/v1/contact-lists/${id}/contacts/${person.id}`, {
                                method: 'PATCH',
                                body: JSON.stringify({
                                  name: draft.name,
                                  phone: draft.phone,
                                  details: draft.details,
                                }),
                              });
                              setDraft(null);
                            })
                          }
                        >
                          Save
                        </button>
                        <button className="table-action" onClick={() => setDraft(null)}>
                          Cancel
                        </button>
                      </div>
                    </td>
                  </tr>
                ) : (
                  <tr key={person.id}>
                    <td>{person.name || '—'}</td>
                    <td>{person.phone}</td>
                    {columns.map((c) => (
                      <td key={c}>{person.details[c]}</td>
                    ))}
                    <td>
                      <div className="action-row">
                        <button className="table-action" onClick={() => setDraft({ ...person })}>
                          Edit
                        </button>
                        <button
                          className="table-action"
                          disabled={busy}
                          onClick={async () => {
                            if (!(await confirm(`Remove ${person.name || person.phone} from this list?`, 'Remove')))
                              return;
                            void run(() =>
                              api(`/api/v1/contact-lists/${id}/contacts/${person.id}`, {
                                method: 'DELETE',
                              }),
                            );
                          }}
                        >
                          Remove
                        </button>
                      </div>
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        </div>
        {!data.contacts.length && !adding && <div className="empty-state">This list has no contacts.</div>}
        {data.list.validCount > data.pageSize && (
          <div className="action-row" style={{ marginTop: 12 }}>
            <button
              className="table-action"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - data.pageSize))}
            >
              Previous
            </button>
            <button
              className="table-action"
              disabled={offset + data.pageSize >= data.list.validCount}
              onClick={() => setOffset(offset + data.pageSize)}
            >
              Next
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
