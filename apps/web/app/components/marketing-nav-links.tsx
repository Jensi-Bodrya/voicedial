'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export const MARKETING_LINKS = [
  ['/#how', 'How it works'],
  ['/#campaigns', 'Campaigns'],
  ['/playground', 'Playground'],
  ['/pricing', 'Pricing'],
] as const;

export function MarketingNavLinks() {
  const pathname = usePathname();

  return (
    <>
      {MARKETING_LINKS.map(([href, label]) => {
        const active = href.startsWith('/#') ? false : pathname === href;
        return (
          <Link
            key={href}
            href={href}
            className={active ? 'active' : undefined}
            aria-current={active ? 'page' : undefined}
          >
            {label}
          </Link>
        );
      })}
    </>
  );
}

