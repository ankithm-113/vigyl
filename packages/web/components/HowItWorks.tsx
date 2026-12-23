'use client';

import { useEffect, useRef, useState } from 'react';
import { content } from '@/lib/content';

const s = content.howItWorks;

export function HowItWorks() {
  const [current, select] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const items = Array.from(list.current!.children);
    function update() {
      const next = items.findIndex((item) => item.getBoundingClientRect().top > 160);
      select(next < 0 ? items.length - 1 : Math.max(0, next - 1));
    }
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  return (
    <section className="wrap recovery">
      <span className="tag">{s.label}</span>
      <div className="overview"><h2>{s.heading}</h2><p>{s.intro}</p></div>
      <nav aria-label={s.nav}>
        {s.steps.map(({ tab }, i) => (
          <a key={tab} href={'#' + tab.toLowerCase()} aria-current={i === current ? 'step' : undefined}>{tab}</a>
        ))}
      </nav>
      <ol ref={list}>
        {s.steps.map(({ tab, title, body, route, screen }, i) => (
          <li key={tab} id={tab.toLowerCase()}>
            <div><h3>{title}</h3><p>{route}</p><p>{body}</p></div>
            <div className="screen">
              <div>
                <small>{content.nav.logo}　 /　 {s.exampleLabel}　 0{i + 1}</small>
                <b>{screen[0]}</b>
                {screen.slice(1).map((line) => <code key={line}>{line}</code>)}
              </div>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
