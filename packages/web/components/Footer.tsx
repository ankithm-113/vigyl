import { content } from '@/lib/content';
import { ExternalLink } from './ExternalLink';

export function Footer() {
  const s = content.footer;
  return (
    <footer className="wrap">
      <div>
        <a className="brand" href="/">{content.nav.logo}</a>
        <p>{s.tagline}</p>
        <p>{s.credit}<br />{s.copyright}</p>
      </div>
      <nav>
        {s.groups.map(({ title, links }) => (
          <div key={title}>
            <h3>{title}</h3>
            {links.map(({ label, href }) => href.startsWith('https:')
              ? <ExternalLink key={href} href={href}>{label}</ExternalLink>
              : <a key={href} href={href}>{label}</a>)}
          </div>
        ))}
      </nav>
    </footer>
  );
}
