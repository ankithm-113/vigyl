import { content } from '@/lib/content';
import { ExternalLink } from './ExternalLink';

export function Nav() {
  const { nav } = content;
  return (
    <header className="border-b border-border">
      <nav
        aria-label="Main"
        className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-4 sm:px-6"
      >
        <a href="#top" className="font-mono text-lg font-semibold tracking-tight">
          {nav.logo}
          <span aria-hidden="true" className="animate-blink text-live">
            {nav.cursor}
          </span>
        </a>
        <ul className="flex flex-wrap items-center gap-x-5 gap-y-1 font-mono text-sm">
          {nav.anchors.map((link) => (
            <li key={link.href}>
              <a href={link.href} className="text-muted hover:text-fg">
                {link.label}
              </a>
            </li>
          ))}
          <li>
            <ExternalLink href={nav.github.href} className="text-muted hover:text-fg">
              {nav.github.label}
            </ExternalLink>
          </li>
        </ul>
      </nav>
    </header>
  );
}
