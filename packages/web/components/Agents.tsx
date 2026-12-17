import { content } from '@/lib/content';

export function Agents() {
  const { agents: s } = content;
  return (
    <section id={s.id} aria-labelledby="agents-heading" className="scroll-mt-4 border-b border-border">
      <div className="mx-auto max-w-5xl px-4 py-16 sm:px-6">
        <h2 id="agents-heading" className="text-3xl font-semibold tracking-tight">
          {s.heading}
        </h2>
        <p className="mt-3 text-muted">{s.intro}</p>

        <ul className="mt-10 grid gap-4 sm:grid-cols-2">
          {s.list.map((agent) => (
            <li key={agent.name} className="min-w-0 rounded border border-border bg-surface p-5">
              <h3 className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-lg font-semibold">{agent.name}</span>
                <span className="font-mono text-xs text-muted">{agent.role}</span>
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-muted">{agent.body}</p>
            </li>
          ))}
        </ul>

        <div className="mt-10">
          <h3 className="text-lg font-semibold">{s.integrations.heading}</h3>
          <p className="mt-2 text-sm text-muted">{s.integrations.body}</p>
          <ul className="mt-4 flex flex-wrap gap-2">
            {s.integrations.list.map((name) => (
              <li key={name} className="rounded border border-border px-3 py-1 font-mono text-sm">
                {name}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
