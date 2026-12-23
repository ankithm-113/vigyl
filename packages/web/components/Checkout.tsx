'use client';

import { useEffect, useState } from 'react';
import { ExternalLink } from '@/components/ExternalLink';
import { checkoutForms } from '@/lib/checkout';
import { billingUrl } from '@/lib/config';
import { content } from '@/lib/content';

export function Checkout() {
  const s = content.checkout;
  const [plan, setPlan] = useState<string>();
  useEffect(() => {
    const values = new URLSearchParams(window.location.search).getAll('plan');
    if (values.length === 1) setPlan(values[0]);
  }, []);
  const forms = checkoutForms(plan);

  return (
    <main className="wrap purchase">
      <section aria-labelledby="checkout-heading" className="lead">
        <h1 id="checkout-heading">
          {s.heading}
        </h1>
        <p>{s.intro}</p>
        <p className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted">
          <span>{s.pricesNote}</span>
          <ExternalLink
            href={billingUrl(s.pricesPath)}
            className="border border-border px-4 py-2 font-mono text-fg hover:border-fg"
          >
            {s.pricesLinkLabel}
          </ExternalLink>
        </p>

        <ul className="offers mt-10 grid gap-4 lg:grid-cols-3">
          {forms.map((form) => {
            const card = s.cards.find((c) => c.plan === form.plan);
            const plan = content.plans.list.find((p) => p.name === card?.name);
            const id = `checkout-${form.plan}`;
            return (
              <li
                key={form.plan}
                className={`min-w-0 border bg-surface p-5 ${form.highlighted ? 'featured' : 'border-border'}`}
              >
                <form className="flex h-full flex-col" action={form.action} method={form.method} encType={form.encType} aria-labelledby={`${id}-name`}>
                  {form.hidden.map((field) => (
                    <input key={field.name} type="hidden" name={field.name} value={field.value} />
                  ))}
                  <h2 id={`${id}-name`} className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="plan-name">{card?.name}</span>
                    {form.highlighted ? <span className="font-mono text-xs text-muted">{s.selected}</span> : null}
                  </h2>
                  {plan ? (
                    <>
                      <p className="mt-1 text-sm text-muted">{plan.summary}</p>
                      <ul className="mt-4 mb-6 space-y-2 text-sm">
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

                  <fieldset className="mt-auto">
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
                    className="mt-2 w-full min-w-0 border border-border bg-bg px-3 py-2 text-sm text-fg focus:border-fg"
                  />

                  <button
                    type="submit"
                    className="mt-6 self-start bg-fg px-4 py-2 font-mono text-sm font-semibold text-bg hover:bg-muted"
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
          <pre className="mt-2 overflow-x-auto border border-border bg-surface p-3 font-mono text-sm">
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
  );
}
