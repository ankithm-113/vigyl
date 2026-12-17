import { content } from '@/lib/content';

export function HowItWorks() {
  const { howItWorks: s } = content;
  return (
    <section id={s.id} aria-labelledby="how-heading" className="scroll-mt-4 border-b border-border">
      <div className="mx-auto max-w-5xl px-4 py-16 sm:px-6">
        <h2 id="how-heading" className="text-3xl font-semibold tracking-tight">
          {s.heading}
        </h2>
        <p className="mt-3 text-muted">{s.intro}</p>

        <ol className="mt-10 grid gap-4 sm:grid-cols-2">
          {s.steps.map((step, i) => (
            <li key={step.title} className="min-w-0 rounded border border-border bg-surface p-5">
              <p className="font-mono text-xs text-muted">{String(i + 1).padStart(2, '0')}</p>
              <h3 className="mt-2 text-lg font-semibold">{step.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted">{step.body}</p>
              {step.code ? (
                <pre className="mt-4 overflow-x-auto rounded border border-border bg-bg p-3 font-mono text-sm">
                  <code>{step.code.join(String.fromCharCode(10))}</code>
                </pre>
              ) : null}
            </li>
          ))}
        </ol>

        <figure className="mt-10 overflow-hidden rounded border border-border bg-surface">
          <div className="flex items-center justify-between gap-4 border-b border-border px-4 py-2">
            <figcaption className="font-mono text-xs text-muted">{s.example.caption}</figcaption>
            <span className="flex items-center gap-2 font-mono text-xs text-muted">
              <span aria-hidden="true" className="animate-pulse-dot inline-block h-2 w-2 rounded-full bg-live" />
              {s.example.live}
            </span>
          </div>
          <div className="space-y-1 p-4 font-mono text-sm leading-6">
            {s.example.lines.map((line, i) => (
              <p key={i} className="flex min-w-0 gap-3">
                <span className={line.who === 'you' ? 'w-12 shrink-0 text-fg' : 'w-12 shrink-0 text-muted'}>
                  {line.who}
                </span>
                <span className={line.who === 'you' ? 'min-w-0 break-words text-fg' : 'min-w-0 break-words text-muted'}>
                  {line.text}
                </span>
              </p>
            ))}
          </div>
        </figure>

        <p className="mt-6 max-w-2xl text-sm leading-relaxed text-muted">{s.selfHealLimits}</p>
      </div>
    </section>
  );
}
