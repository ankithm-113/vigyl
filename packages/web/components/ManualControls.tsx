'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { search, type Index } from '@/lib/docs/search';

function Search({ index, onFocus }: { index: Index; onFocus: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const open = focused && !!query.trim();
  const matches = open ? search(index, query) : [];

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== '/' || event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);

  useEffect(() => {
    if (open) document.getElementById('result-' + active)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, query]);

  return (
    <div className="doc-search">
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" stroke="currentColor" fill="none" strokeWidth="1.5">
        <circle cx="8" cy="8" r="5.5" /><path d="M12 12l5 5" />
      </svg>
      <input ref={input} aria-label="Search docs" placeholder="Search docs" role="combobox"
        aria-keyshortcuts="/" aria-autocomplete="list" aria-expanded={open}
        aria-controls={open ? 'doc-results' : undefined}
        aria-activedescendant={matches[active] ? 'result-' + active : undefined}
        autoComplete="off" spellCheck={false} value={query}
        onFocus={() => { onFocus(); setFocused(true); }}
        onBlur={() => setFocused(false)}
        onChange={event => { setQuery(event.target.value); setActive(0); }}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            setQuery('');
            setActive(0);
            input.current?.blur();
          } else if (matches.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
            event.preventDefault();
            const delta = event.key === 'ArrowDown' ? 1 : -1;
            setActive((active + delta + matches.length) % matches.length);
          } else if (event.key === 'Enter' && matches[active]) {
            event.preventDefault();
            input.current?.blur();
            window.location.assign(matches[active].href);
          }
        }} />
      {!focused && <kbd>/</kbd>}
      {open && <div className="doc-results" id="doc-results" role="listbox" aria-label="Search results">
        {matches.length === 0 && <p role="status">No matching pages</p>}
        {matches.map((result, i) => (
          <a role="option" aria-selected={active === i} id={'result-' + i} key={result.href}
            tabIndex={-1} href={result.href} onMouseDown={e => e.preventDefault()}
            onClick={() => setFocused(false)}>
            {result.title}<span>{result.detail}</span>
          </a>
        ))}
      </div>}
    </div>
  );
}

export function Sidebar({ index, children }: { index: Index; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const menu = nav.current!;
    const item = menu.querySelector<HTMLElement>('[aria-current]');
    if (item && item.offsetTop + item.offsetHeight > menu.clientHeight) {
      menu.scrollTop = item.offsetTop - menu.clientHeight / 2;
    }
  }, [expanded]);

  return (
    <aside className="doc-sidebar" onKeyDown={e => { if (e.key === 'Escape') setExpanded(false); }}>
      <Search index={index} onFocus={() => setExpanded(false)} />
      <button className="doc-toggle" aria-expanded={expanded} aria-controls="topics"
        onClick={() => setExpanded(!expanded)}>{expanded ? 'Close' : 'Topics'} <span>{expanded ? '−' : '+'}</span></button>
      <nav id="topics" ref={nav} aria-label="Documentation" onClick={() => setExpanded(false)}>
        {children}
      </nav>
    </aside>
  );
}

export function Contents({ headings }: { headings: { id: string; title: string }[] }) {
  const [current, select] = useState(headings[0]?.id);
  useEffect(() => {
    const sections = headings.map(({ id }) => document.getElementById(id)!);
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
  }, [headings]);
  return (
    <nav className="doc-toc" aria-label="On this page">
      <small>On this page</small>
      {headings.map(({ id, title }) => (
        <a href={'#' + id} key={id} aria-current={current === id ? 'location' : undefined}>{title}</a>
      ))}
    </nav>
  );
}

export function Snippet({ lines }: { lines: string[] }) {
  const [label, setLabel] = useState('Copy');
  const code = lines.join(String.fromCharCode(10));
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setLabel('Copied');
    } catch {
      setLabel('Select and copy manually');
    }
    setTimeout(() => setLabel('Copy'), 2200);
  }
  return <pre><button onClick={copy}>{label}</button><code>{code}</code></pre>;
}
