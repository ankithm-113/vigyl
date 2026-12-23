import type { ReactNode } from 'react';
import { content, type Item } from '@/lib/content';

export function Intro({ label, heading, description }: typeof content.works.intro) {
  return (
    <section className="wrap lead">
      <small>{label}</small>
      <h1>{heading.join(String.fromCharCode(10))}</h1>
      <p>{description}</p>
    </section>
  );
}

export function Section({ title, children, id }: { title?: string; children: ReactNode; id?: string }) {
  return <section className="wrap chapter" id={id}>{title && <h2>{title}</h2>}{children}</section>;
}

export function Cards({ items, pairs }: { items: Item[]; pairs?: boolean }) {
  return (
    <div className={pairs ? 'cards pairs' : 'cards'}>
      {items.map(({ title, body }, i) => (
        <article key={title}>
          <small>{String(i + 1).padStart(2, '0')}</small>
          <h3>{title}</h3>
          <p className="whitespace-pre-line">{body}</p>
        </article>
      ))}
    </div>
  );
}

export function Rows({ items }: { items: Item[] }) {
  return items.map(({ title, body, link }) => (
    <div className="row" key={title}>
      <h3>{title}</h3>
      <p>{body}{link && <> <a href={link.href}>{link.label}</a>.</>}</p>
    </div>
  ));
}

export function Folds({ items }: { items: Item[] }) {
  return items.map(({ title, body, date }) => (
    <details key={title}>
      <summary>{date && <small>{date}</small>}<h3>{title}</h3></summary>
      <p>{body}</p>
    </details>
  ));
}
