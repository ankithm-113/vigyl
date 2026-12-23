import { Fragment } from 'react';
import { Contents, Snippet } from '@/components/Manual';
import { ExternalLink } from '@/components/ExternalLink';
import { Signup } from '@/components/Signup';
import { content } from '@/lib/content';

const s = content.docs;
export const metadata = { title: s.title };

function Block({ block }: { block: typeof s.chapters[number]['blocks'][number] }) {
  if (typeof block === 'string') return <p>{block}</p>;
  if ('heading' in block) return <h3>{block.heading}</h3>;
  if ('quote' in block) return <blockquote>{block.quote}</blockquote>;
  if ('notice' in block) return <div className="note"><b>{block.notice}</b><p>{block.text}</p></div>;
  if ('code' in block) return <Snippet lines={block.code} />;
  if ('rows' in block) return (
    <dl>{block.rows.map(([name, value]) => (
      <Fragment key={name}><dt>{name}</dt><dd>{value}</dd></Fragment>
    ))}</dl>
  );
  return block.href.startsWith('#') ? <a href={block.href}>{block.label}</a>
    : <ExternalLink href={block.href}>{block.label}</ExternalLink>;
}

export default function Page() {
  return (
    <main>
      <div className="wrap guide">
        <Contents />
        <article>
          {s.chapters.map(({ id, title, blocks }, i) => (
            <section key={id} id={id}>
              {i === 0 ? <h1>{s.title}</h1> : <h2>{title}</h2>}
              <div>{blocks.map((block, j) => <Block key={j} block={block} />)}</div>
            </section>
          ))}
        </article>
      </div>
      <Signup />
    </main>
  );
}
