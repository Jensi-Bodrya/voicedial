import { CardSkeleton, Skeleton, TableSkeleton } from '../components/skeleton';

export default function Loading() {
  return (
    <div>
      <Skeleton width={220} height={28} />
      <div className="skeleton-stack" style={{ marginTop: 24 }}>
        <CardSkeleton />
        <section className="card data-card">
          <TableSkeleton />
        </section>
      </div>
    </div>
  );
}
