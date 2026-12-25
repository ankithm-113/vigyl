import { RELEASES } from '../content';
import { links, page, section } from './format';

// Built from the release list in content.ts, so the docs pages and the
// GitHub links checked by content.test.ts are one source.
export const releases = RELEASES.map(release => page(release.slug, release.title,
  release.theme + '. ' + release.summary,
  ...release.capabilities.map(({ id, title, body, docs }) => section(id, title, body, links(docs))),
));
