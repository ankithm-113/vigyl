import type { Metadata } from 'next';
import { ActivateForm } from '@/components/ActivateForm';
import { content } from '@/lib/content';

export const metadata: Metadata = {
  title: content.activate.meta.title,
  description: content.activate.meta.description,
  // A tool page, not something to index.
  robots: { index: false },
};

export default function ActivatePage() {
  const s = content.activate;
  return (
    <main className="wrap purchase">
      <section aria-labelledby="activate-heading" className="lead">
        <h1 id="activate-heading">
          {s.heading}
        </h1>
        <p>{s.intro}</p>
        <ActivateForm />
      </section>
    </main>
  );
}
