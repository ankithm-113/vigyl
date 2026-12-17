import { Intro, Section, Cards, Rows } from '@/components/Sections';
import { Signup } from '@/components/Signup';
import { content } from '@/lib/content';

const s = content.works;
export const metadata = { title: s.intro.label + ' — ' + content.nav.logo };

export default function Page() {
  const { agents, howItWorks } = content;
  const integrations = agents.integrations;
  return (
    <main>
      <Intro {...s.intro} />
      <Section title={s.team}>
        <Cards pairs items={agents.list.map((a) => ({ title: a.name, body: a.body + ' ' + a.detail }))} />
      </Section>
      <Section title={s.loop}><Rows items={howItWorks.steps} /></Section>
      <Section id="integrations" title={integrations.heading}>
        <Cards items={integrations.list.map((title, i) => ({ title, body: integrations.descriptions[i]! }))} />
      </Section>
      <Section title={s.approvals}><Rows items={s.modes} /></Section>
      <Signup />
    </main>
  );
}
