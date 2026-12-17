import { Intro, Section, Folds } from '@/components/Sections';
import { Signup } from '@/components/Signup';
import { content } from '@/lib/content';

const s = content.blog;
export const metadata = { title: s.intro.label + ' — ' + content.nav.logo };

export default function Page() {
  return (
    <main>
      <Intro {...s.intro} />
      <Section><Folds items={s.posts} /></Section>
      <Signup name="newsletter" />
    </main>
  );
}
