'use client';

import { useEffect, useRef, useState } from 'react';
import { content, type Link } from '@/lib/content';

function Menu({ mobile, links }: { mobile?: boolean; links: Link[] }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const s = content.nav;
  useEffect(() => {
    const menu = ref.current!;
    function dismiss(event: Event) {
      if (!menu.contains(event.target as Node)) menu.open = false;
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, []);
  return (
    <details ref={ref} className={mobile ? 'mobile-menu' : 'resources'}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.currentTarget.open = false;
          e.currentTarget.querySelector('summary')?.focus();
        }
      }}>
      <summary aria-label={mobile ? s.menu : undefined}>
        {mobile ? <span className="burger" /> : <>
          {s.resourcesLabel}
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M3.5 5.5 7 9l3.5-3.5" stroke="currentColor" fill="none" strokeWidth="1.3" />
          </svg>
        </>}
      </summary>
      <div className="popover">
        {links.map((l) => <a key={l.href} href={l.href} onClick={() => { ref.current!.open = false; }}>{l.label}</a>)}
      </div>
    </details>
  );
}

export function Nav() {
  const s = content.nav;
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 60);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  return (
    <header className="mast">
      <nav className={scrolled ? 'glass' : ''} aria-label={s.label}>
        <a className="brand" href="/">{s.logo}</a>
        <div className="tabs">
          {s.product.map((l) => <a key={l.href} href={l.href}>{l.label}</a>)}
          <Menu links={s.resources} />
        </div>
        <Menu mobile links={[...s.product, ...s.resources]} />
        <a className="access" href={s.access.href}>{s.access.label}</a>
      </nav>
    </header>
  );
}
