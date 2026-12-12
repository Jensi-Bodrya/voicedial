// Placeholders shown while data loads, shaped like what is coming so the page does not jump.

export function Skeleton({ width = '100%', height = 14 }: { width?: number | string; height?: number }) {
  return <span className="skeleton" style={{ width, height }} aria-hidden="true" />;
}

const WIDTHS = ['72%', '48%', '60%', '36%', '54%'];

/** Rows of a table that is still loading; use in place of the table body or the whole table. */
export function TableSkeleton({ rows = 4, columns = 4 }: { rows?: number; columns?: number }) {
  return (
    <div className="table-skeleton" role="status" aria-busy="true">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: rows }, (_, row) => (
        <div className="table-skeleton-row" key={row} style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
          {Array.from({ length: columns }, (_, column) => (
            <Skeleton key={column} width={WIDTHS[(row + column) % WIDTHS.length]} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** A card of text lines that is still loading. */
export function CardSkeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="card" role="status" aria-busy="true">
      <span className="sr-only">Loading…</span>
      <div className="skeleton-stack">
        <Skeleton width="34%" height={18} />
        {Array.from({ length: lines }, (_, i) => (
          <Skeleton key={i} width={WIDTHS[i % WIDTHS.length]} />
        ))}
      </div>
    </div>
  );
}

/** A whole page that is still loading: its title, then a summary card and a table. */
export function PageSkeleton({ title, message }: { title: string; message?: string }) {
  return (
    <div>
      <h1>{title}</h1>
      {message ? (
        <p className="notice" role="alert">
          {message}
        </p>
      ) : (
        <>
          <Skeleton width={180} height={14} />
          <div className="skeleton-stack" style={{ marginTop: 24 }}>
            <CardSkeleton />
            <section className="card data-card">
              <TableSkeleton />
            </section>
          </div>
        </>
      )}
    </div>
  );
}
