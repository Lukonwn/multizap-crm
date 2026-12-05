'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@multizap/ui';

const TABS = [
  { href: '/pagamentos', label: 'Transações', exact: true },
  { href: '/pagamentos/gateways', label: 'Gateways' },
];

export function PaymentsTabs() {
  const pathname = usePathname();
  return (
    <nav
      aria-label="Áreas de Pagamentos"
      className="mb-6 flex max-w-full overflow-x-auto rounded-lg border border-border bg-bg-soft p-1 sm:inline-flex"
    >
      {TABS.map((t) => {
        const active = t.exact ? pathname === t.href : pathname.startsWith(t.href);
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'shrink-0 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
              active ? 'bg-surface-3 text-fg shadow-sm' : 'text-muted hover:text-fg',
            )}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
