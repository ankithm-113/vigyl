import type { Metadata } from 'next';
import { ExternalLink } from '@/components/ExternalLink';
import { Footer } from '@/components/Footer';
import { Nav } from '@/components/Nav';
import { checkoutForms } from '@/lib/checkout';
import { billingUrl } from '@/lib/config';
import { content } from '@/lib/content';

export const metadata: Metadata = {
  title: content.checkout.meta.title,
  description: content.checkout.meta.description,
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/**
 * Plain HTML forms that post to the billing server: no client script. ?plan=
 * only picks which card is highlighted and is never rendered.
 */
export default async function CheckoutPage({ searchParams }: Props) {
  const s = content.checkout;
  const forms = checkoutForms((await searchParams).plan);

  return (
    <>
      <Nav />
      <main className="border-b border-border">
        <section aria-labelledby="checkout-heading" className="mx-auto max-w-5xl px-4 py-16 sm:px-6">
          <h1 id="checkout-heading" className="text-3xl font-semibold tracking-tight sm:text-4xl">
            {s.heading}
          </h1>
          <p className="mt-4 max-w-2xl leading-relaxed text-muted">{s.intro}</p>
          <p className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted">
            <span>{s.pricesNote}</span>
            <ExternalLink
              href={billingUrl(s.pricesPath)}
              className="rounded border border-border px-4 py-2 font-mono text-fg hover:border-fg"
            >
              {s.pricesLinkLabel}
            </ExternalLink>
          </p>

          <ul className="mt-10 grid gap-4 md:grid-cols-2">
            {forms.map((form) => {
              const card = s.cards.find((c) => c.plan === form.plan);
              const plan = content.plans.list.find((p) => p.name === card?.name);
              const id = `checkout-${form.plan}`;
              return (
                <li
                  key={form.plan}
                  className={`min-w-0 rounded border bg-surface p-5 ${form.highlighted ? 'border-fg' : 'border-border'}`}
                >
                  <form action={form.action} method={form.method} encType={form.encType} aria-labelledby={`${id}-name`}>
                    {form.hidden.map((field) => (
                      <input key={field.name} type="hidden" name={field.name} value={field.value} />
                    ))}
                    <h2 id={`${id}-name`} className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-mono text-lg font-semibold">{card?.name}</span>
                      {form.highlighted ? <span className="font-mono text-xs text-muted">{s.selected}</span> : null}
                    </h2>
                    {plan ? (
                      <>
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
                      </>
                    ) : null}

                    <fieldset className="mt-6">
                      <legend className="font-mono text-sm">{s.billingLegend}</legend>
                      <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2 text-sm">
                        {form.billing.options.map((option) => (
                          <label key={option.value} className="flex items-center gap-2">
                            <input
                              type="radio"
                              name={form.billing.name}
                              value={option.value}
                              defaultChecked={option.checked}
                              className="accent-white"
                            />
                            {option.value === 'monthly' ? s.monthly : s.annual}
                          </label>
                        ))}
                      </div>
                    </fieldset>

                    <label htmlFor={`${id}-email`} className="mt-6 block font-mono text-sm">
                      {s.emailLabel}
                    </label>
                    <input
                      id={`${id}-email`}
                      name={form.email.name}
                      type={form.email.type}
                      required={form.email.required}
                      maxLength={form.email.maxLength}
                      autoComplete={form.email.autoComplete}
                      className="mt-2 w-full min-w-0 rounded border border-border bg-bg px-3 py-2 text-sm text-fg focus:border-fg"
                    />

                    <button
                      type="submit"
                      className="mt-6 rounded bg-fg px-4 py-2 font-mono text-sm font-semibold text-bg hover:bg-muted"
                    >
                      {s.submit}
                    </button>
                  </form>
                </li>
              );
            })}
          </ul>

          <p className="mt-6 max-w-2xl text-sm leading-relaxed text-muted">{s.annualNote}</p>

          <div className="mt-10 max-w-2xl">
            <h2 className="text-lg font-semibold">{s.after.heading}</h2>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              {s.after.emailed} {s.after.activate}
            </p>
            <pre className="mt-2 overflow-x-auto rounded border border-border bg-surface p-3 font-mono text-sm">
              <code>{s.after.command}</code>
            </pre>
            <p className="mt-4 text-sm leading-relaxed text-muted">{s.after.promo}</p>
            <p className="mt-4 text-sm">
              <a href={s.checkKey.href} className="font-mono underline underline-offset-4 hover:text-muted">
                {s.checkKey.label}
              </a>
            </p>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
