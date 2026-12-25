import { agents } from './agents';
import { automation } from './automation';
import { configuration } from './configuration';
import { features } from './features';
import { integrations } from './integrations';
import { reference } from './reference';
import { releases } from './releases';
import { gettingStarted, intro } from './start';
import type { Block } from './format';

export const groups = [
  { section: '', label: 'Documentation', pages: [intro] },
  { section: 'getting-started', label: 'Getting started', pages: gettingStarted },
  { section: 'configuration', label: 'Configuration', pages: configuration },
  { section: 'agents', label: 'Agents', pages: agents },
  { section: 'integrations', label: 'Integrations', pages: integrations },
  { section: 'features', label: 'Features', pages: features },
  { section: 'automation', label: 'Automation', pages: automation },
  { section: 'releases', label: 'What’s new', pages: releases },
  { section: 'reference', label: 'Reference', pages: reference },
].map(group => ({
  ...group,
  pages: group.pages.map(page => ({
    ...page, section: group.section, label: group.label,
    href: group.section ? '/docs/' + group.section + '/' + page.slug + '/' : '/docs/',
  })),
}));

export const pages = groups.flatMap(group => group.pages);
export type Doc = typeof pages[number];

function blockText(block: Block) {
  if (typeof block === 'string') return block;
  if ('code' in block) return block.code.join(' ');
  if ('rows' in block) return block.rows.flat().join(' ');
  if ('note' in block) return block.note;
  if ('links' in block) return block.links.map(item => item.label).join(' ');
  return block.label;
}

// Only the server imports this registry. Static rendering serializes the
// searchable text alongside the page, without shipping the content modules.
export const searchIndex = pages.map(({ title, href, label, summary, sections }) => ({
  title, href, label,
  passages: [
    { id: '', heading: '', text: summary.toLowerCase() },
    ...sections.map(({ id, title, blocks }) => ({
      id, heading: title, text: blocks.map(blockText).join(' ').toLowerCase(),
    })),
  ],
}));
