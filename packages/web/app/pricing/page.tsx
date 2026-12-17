import { Intro, Section, Rows } from '@/components/Sections';
import { Signup } from '@/components/Signup';
import { Plans } from '@/components/Plans';
import { content } from '@/lib/content';

const s = content.plans;
export const metadata = { title: s.intro.label + ' — ' + content.nav.logo };

export default function Page() {
  return (
    <main>
      <Intro {...s.intro} />
      <Plans />
      <Section title={s.faq}><Rows items={s.questions} /></Section>
      <Signup />
    </main>
  );
}
