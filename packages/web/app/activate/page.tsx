import type { Metadata } from 'next';
import { ActivateForm } from '@/components/ActivateForm';
import { Footer } from '@/components/Footer';
import { Nav } from '@/components/Nav';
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
    <>
      <Nav />
      <main className="border-b border-border">
        <section aria-labelledby="activate-heading" className="mx-auto max-w-5xl px-4 py-16 sm:px-6">
          <h1 id="activate-heading" className="text-3xl font-semibold tracking-tight sm:text-4xl">
            {s.heading}
          </h1>
          <p className="mt-4 max-w-2xl leading-relaxed text-muted">{s.intro}</p>
          <ActivateForm />
        </section>
      </main>
      <Footer />
    </>
  );
}
