import { Intro, Section, Cards, Rows } from '@/components/Sections';
import { Signup } from '@/components/Signup';
import { content } from '@/lib/content';

const s = content.security;
export const metadata = { title: s.intro.label + ' — ' + content.nav.logo };

export default function Page() {
  return (
    <main>
      <Intro {...s.intro} />
      <Section title={s.lock}>
        <Cards items={s.protections.slice(0, 3)} />
        <pre>{s.tree.join(String.fromCharCode(10))}</pre>
        <p>{s.network}</p>
      </Section>
      <Section title={s.threats}>
        <Rows items={s.protections.map(({ body }, i) => ({ title: s.risks[i]!, body }))} />
      </Section>
      <Signup />
    </main>
  );
}
