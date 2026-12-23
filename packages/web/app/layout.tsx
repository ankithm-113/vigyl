import { Nav } from '@/components/Nav';
import { Footer } from '@/components/Footer';
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { content } from '@/lib/content';
import './globals.css';

export const metadata: Metadata = {
  title: content.meta.title,
  description: content.meta.description,
};

export const viewport: Viewport = {
  themeColor: '#040406',
  colorScheme: 'dark',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-bg text-fg antialiased">
        <Nav />
        {children}
        <Footer />
      </body>
    </html>
  );
}
