import { Intro, Section, Cards, Rows } from '@/components/Sections';
import { Signup } from '@/components/Signup';
import { content } from '@/lib/content';

const s = content.about;
export const metadata = { title: s.intro.label + ' — ' + content.nav.logo };

export default function Page() {
  return (
    <main>
      <Intro {...s.intro} />
      <Section title={s.why}><Rows items={s.story} /></Section>
      <Section title={s.numbers}><Cards items={s.stats} /></Section>
      <Section title={s.beliefs}><Cards items={s.values} /></Section>
      <Signup />
    </main>
  );
}
