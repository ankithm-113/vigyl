import type { ReactNode } from 'react';

/** Every off-site link goes through here, so none leaks a referrer or an opener. */
export function ExternalLink({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a href={href} className={className} rel="noopener noreferrer">
      {children}
    </a>
  );
}
