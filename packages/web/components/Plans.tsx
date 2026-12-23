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
          <a href={plan.action.href}>{plan.action.label}</a>
        </article>
      ))}
    </section>
  );
}
