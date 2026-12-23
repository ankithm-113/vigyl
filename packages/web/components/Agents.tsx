import { content } from '@/lib/content';

const glyphs = [
  <path key="plan" d="M50 30V48M15 64V48H85V64M50 48V64M38 10H62V30H38ZM4 64H26V86H4ZM39 64H61V86H39ZM74 64H96V86H74Z" />,
  <path key="shell" d="M6 16H94V84H6ZM6 32H94M16 24H20M26 24H30M21 46L36 58L21 70M46 70H76" />,
  <path key="monitor" d="M2 50H24L36 21L54 78L68 40L75 50H98M14 32A40 40 0 0 1 86 32M14 68A40 40 0 0 0 86 68" />,
  <g key="tools"><path d="M24 29L46 64M76 29L54 64M33 21H67" /><circle cx="20" cy="21" r="12" /><circle cx="80" cy="21" r="12" /><circle cx="50" cy="76" r="14" /></g>,
  <path key="auth" d="M50 5L86 20V46Q86 76 50 95Q14 76 14 46V20ZM31 46L45 60L70 35" />,
  <path key="scope" d="M9 34V10H33M67 10H91V34M9 66V90H33M67 90H91V66M26 34H47L54 41H75V69H26Z" />,
  <path key="lock" d="M20 41H80V89H20ZM31 41V27A19 19 0 1 1 69 27V41M50 58V72" />,
  <path key="approve" d="M11 56V44A39 39 0 0 1 89 44V59M21 73Q24 61 24 44A26 26 0 0 1 76 44Q76 79 69 88M32 86Q38 69 38 44A12 12 0 0 1 62 44Q62 75 54 93M50 46Q50 74 44 91" />,
];

function Diagram({ index }: { index: number }) {
  return (
    <svg className="diagram" aria-hidden="true" viewBox="0 0 100 100" stroke="currentColor" strokeWidth="1.6" fill="none">
      {glyphs[index]}
    </svg>
  );
}

export function Agents() {
  const s = content.agents;
  return (
    <section className="wrap crew">
      <div>
        <h2>{s.heading}<br /><mark>{s.highlight}</mark></h2>
        <p>{s.intro}</p>
      </div>
      <ul>
        {s.list.map((agent, i) => (
          <li key={agent.name}>
            <h3>{agent.name}</h3>
            <Diagram index={i} />
            <p><strong>{agent.role}</strong> {agent.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Security() {
  const s = content.security;
  return (
    <section className="safety">
      <div className="wrap">
        <div className="overview">
          <div><span className="tag">{content.nav.product[1]!.label}</span><h2>{s.heading}</h2></div>
          <div><p>{s.summary}</p><a className="button" href={s.link.href}>{s.link.label}</a></div>
        </div>
        <ul>
          {s.protections.map(({ title, body }, i) => (
            <li key={title}><Diagram index={4 + i} /><h3>{title}</h3><p>{body}</p></li>
          ))}
        </ul>
      </div>
    </section>
  );
}
