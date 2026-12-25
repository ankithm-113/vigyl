import { Fragment } from 'react';
import { groups, pages, searchIndex, type Doc } from '@/lib/docs';
import type { Block } from '@/lib/docs/format';
import { ExternalLink } from './ExternalLink';
import { Contents, Sidebar, Snippet } from './ManualControls';

function Paragraph({ block }: { block: Block }) {
  if (typeof block === 'string') return <p>{block}</p>;
  if ('note' in block) return <p className="note">{block.note}</p>;
  if ('code' in block) return <Snippet lines={block.code} />;
  if ('rows' in block) return (
    <dl>{block.rows.map(([name, value]) => (
      <Fragment key={name}><dt>{name}</dt><dd>{value}</dd></Fragment>
    ))}</dl>
  );
  if ('links' in block) return (
    <ul className="doc-links">{block.links.map(({ href, label }) => (
      <li key={href}><ExternalLink href={href}>{label}</ExternalLink></li>
    ))}</ul>
  );
  return <a className="doc-link" href={block.href}>{block.label} →</a>;
}

export function Manual({ doc }: { doc: Doc }) {
  const position = pages.indexOf(doc);
  const previous = pages[position - 1];
  const next = pages[position + 1];
  return (
    <main className="guide wrap">
      <Sidebar index={searchIndex}>
        {groups.map(group => (
          <div key={group.label}>
            <small>{group.label}</small>
            {group.pages.map(({ href, title }) => (
              <a key={href} href={href} aria-current={href === doc.href ? 'page' : undefined}>{title}</a>
            ))}
          </div>
        ))}
      </Sidebar>
      <article>
        <small>{doc.section ? 'Docs / ' + doc.label : 'Vigyl X docs'}</small>
        <h1>{doc.title}</h1>
        <p className="doc-summary">{doc.summary}</p>
        {doc.sections.map(({ id, title, blocks }) => (
          <section key={id} id={id}>
            <h2>{title}</h2>
            {blocks.map((block, i) => <Paragraph key={i} block={block} />)}
          </section>
        ))}
        <nav className="doc-pager" aria-label="Adjacent pages">
          {previous && <a rel="prev" href={previous.href}><small>← Previous</small>{previous.title}</a>}
          {next && <a rel="next" href={next.href}><small>Next →</small>{next.title}</a>}
        </nav>
      </article>
      <Contents headings={doc.sections.map(({ id, title }) => ({ id, title }))} />
    </main>
  );
}
