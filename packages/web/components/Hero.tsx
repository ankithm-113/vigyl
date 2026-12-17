import { content } from '@/lib/content';
import { ExternalLink } from './ExternalLink';

export function Hero() {
  const { hero } = content;
  return (
    <section id="top" aria-labelledby="hero-heading" className="border-b border-border">
      <div className="mx-auto max-w-5xl px-4 py-16 sm:px-6 sm:py-24">
        <p className="inline-block rounded border border-border px-2 py-1 font-mono text-xs text-muted">
          {hero.badge}
        </p>
        <h1
          id="hero-heading"
          className="mt-6 max-w-3xl text-4xl font-semibold leading-tight tracking-tight sm:text-5xl"
        >
          {hero.heading}
        </h1>
        <p className="mt-6 max-w-2xl text-lg leading-relaxed text-muted">{hero.lede}</p>

        <div className="mt-10 max-w-xl">
          <p className="font-mono text-xs text-muted">{hero.install.label}</p>
          <pre className="mt-2 overflow-x-auto rounded border border-border bg-surface p-4 font-mono text-sm leading-7">
            <code>
              {hero.install.lines.map((line) => (
                <span key={line} className="block">
                  <span aria-hidden="true" className="select-none text-muted">
                    {'› '}
                  </span>
                  {line}
                </span>
              ))}
            </code>
          </pre>
        </div>

        <div className="mt-8 flex flex-wrap gap-3">
          <ExternalLink
            href={hero.primary.href}
            className="rounded bg-fg px-4 py-2 font-mono text-sm font-semibold text-bg hover:bg-muted"
          >
            {hero.primary.label}
          </ExternalLink>
          <ExternalLink
            href={hero.secondary.href}
            className="rounded border border-border px-4 py-2 font-mono text-sm hover:border-fg"
          >
            {hero.secondary.label}
          </ExternalLink>
        </div>

        <ul className="mt-10 max-w-2xl space-y-3 text-sm leading-relaxed text-muted">
          {hero.notes.map((note) => (
            <li key={note} className="border-l border-border pl-3">
              {note}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
