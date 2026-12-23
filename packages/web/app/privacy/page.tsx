import { content } from '@/lib/content';

export const metadata = { title: content.legal.privacy.label };

export default function Page() {
  return (
    <main className="wrap lead min-h-[60vh]">
      <h1>{metadata.title}</h1>
      <p>{content.legal.draft}</p>
    </main>
  );
}
