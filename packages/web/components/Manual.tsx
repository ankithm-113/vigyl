'use client';

import { useEffect, useState } from 'react';
import { content } from '@/lib/content';

const s = content.docs;

export function Contents() {
  const [current, select] = useState(s.chapters[0]!.id);
  useEffect(() => {
    const sections = s.chapters.map(({ id }) => document.getElementById(id)!);
    function update() {
      let current = sections[0]!;
      for (const section of sections) {
        if (section.getBoundingClientRect().top > 158) break;
        current = section;
      }
      select(current.id);
    }
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  return (
    <aside>
      <small>{s.label}</small>
      {s.chapters.map(({ id, title }) => (
        <a href={'#' + id} key={id} aria-current={current === id ? 'location' : undefined}>{title}</a>
      ))}
    </aside>
  );
}

export function Snippet({ lines }: { lines: string[] }) {
  const [label, setLabel] = useState(s.copy);
  const code = lines.join(String.fromCharCode(10));
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setLabel(s.copied);
    } catch {
      setLabel(s.failed);
    }
    setTimeout(() => setLabel(s.copy), 2200);
  }
  return <pre><button onClick={copy}>{label}</button><code>{code}</code></pre>;
}
