import { billingUrl } from '@/lib/config';
import { content } from '@/lib/content';
import { ExternalLink } from './ExternalLink';

export function Plans() {
  const { plans: s } = content;
  return (
    <section id={s.id} aria-labelledby="plans-heading" className="scroll-mt-4 border-b border-border">
      <div className="mx-auto max-w-5xl px-4 py-16 sm:px-6">
        <h2 id="plans-heading" className="text-3xl font-semibold tracking-tight">
          {s.heading}
        </h2>
        <p className="mt-3 text-muted">{s.intro}</p>

        <ul className="mt-10 grid gap-4 md:grid-cols-3">
          {s.list.map((plan) => (
            <li key={plan.name} className="min-w-0 rounded border border-border bg-surface p-5">
              <h3 className="font-mono text-lg font-semibold">{plan.name}</h3>
              <p className="mt-1 text-sm text-muted">{plan.summary}</p>
              <ul className="mt-4 space-y-2 text-sm">
                {plan.features.map((feature) => (
                  <li key={feature} className="flex gap-2">
                    <span aria-hidden="true" className="text-muted">
                      +
                    </span>
                    {feature}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>

        <p className="mt-8 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted">
          <span>{s.pricingNote}</span>
          <ExternalLink
            href={billingUrl(s.pricingPath)}
            className="rounded border border-border px-4 py-2 font-mono text-fg hover:border-fg"
          >
            {s.pricingLinkLabel}
          </ExternalLink>
          <a
            href={s.checkoutLink.href}
            className="rounded bg-fg px-4 py-2 font-mono font-semibold text-bg hover:bg-muted"
          >
            {s.checkoutLink.label}
          </a>
        </p>
      </div>
    </section>
  );
}
