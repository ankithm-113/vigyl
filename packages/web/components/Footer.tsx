import { content } from '@/lib/content';
import { ExternalLink } from './ExternalLink';

export function Footer() {
  const { footer } = content;
  return (
    <footer>
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-4 py-8 font-mono text-sm text-muted sm:px-6">
        <ul className="flex flex-wrap gap-x-5 gap-y-1">
          {footer.links.map((link) => (
            <li key={link.href}>
              <ExternalLink href={link.href} className="hover:text-fg">
                {link.label}
              </ExternalLink>
            </li>
          ))}
        </ul>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          <span>{footer.licence}</span>
          <span>{footer.version}</span>
        </p>
      </div>
    </footer>
  );
}
