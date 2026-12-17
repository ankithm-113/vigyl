import { Agents, Security } from '@/components/Agents';
import { Hero } from '@/components/Hero';
import { HowItWorks } from '@/components/HowItWorks';
import { Cards, Rows, Section } from '@/components/Sections';
import { Signup } from '@/components/Signup';
import { content } from '@/lib/content';

export default function Home() {
  const s = content.home;
  return (
    <main>
      <Hero />
      <Agents />
      <HowItWorks />
      <Security />
      <Section title={s.problems}><Rows items={s.pain} /></Section>
      <Section title={s.why}><Cards items={s.reasons} /></Section>
      <Section title={s.roadmap} id="roadmap"><Cards items={s.phases} /></Section>
      <Signup />
    </main>
  );
}
