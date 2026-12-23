import { Manual } from '@/components/Manual';
import { pages } from '@/lib/docs';

const intro = pages[0]!;
export const metadata = { title: 'Documentation · Vigyl X', description: intro.summary };

export default function Page() {
  return <Manual doc={intro} />;
}
