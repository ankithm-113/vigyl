import { notFound } from 'next/navigation';
import { Manual } from '@/components/Manual';
import { pages } from '@/lib/docs';

export const dynamicParams = false;

export function generateStaticParams() {
  return pages.filter(doc => doc.section).map(({ section, slug }) => ({ section, page: slug }));
}

type Props = { params: Promise<{ section: string; page: string }> };

async function resolveDoc({ params }: Props) {
  const { section, page } = await params;
  return pages.find(doc => doc.section === section && doc.slug === page) ?? notFound();
}

export async function generateMetadata(props: Props) {
  const doc = await resolveDoc(props);
  return { title: doc.title + ' · Vigyl X docs', description: doc.summary };
}

export default async function Page(props: Props) {
  return <Manual doc={await resolveDoc(props)} />;
}
