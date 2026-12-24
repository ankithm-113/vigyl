import { content } from '@/lib/content';

export function Plans() {
  return (
    <section className="wrap cards rates" id="plans">
      {content.plans.list.map((plan) => (
        <article key={plan.name}>
          <small>{plan.name}</small>
          <h2>{plan.price}{plan.period && <span>{plan.period}</span>}</h2>
          <p>{plan.annualPrice ?? plan.summary}</p>
          <ul>{plan.features.map((feature) => <li key={feature}>{feature}</li>)}</ul>
          <div className="mt-auto flex flex-wrap gap-x-5 gap-y-2">
            <a href={plan.action.href}>{plan.action.label}</a>
            {plan.details && <a href={plan.details.href}>{plan.details.label}</a>}
          </div>
        </article>
      ))}
    </section>
  );
}
