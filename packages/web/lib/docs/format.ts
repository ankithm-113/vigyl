export type Block = string | { code: string[] } | { rows: [string, string][] }
  | { note: string } | { href: string; label: string } | { links: { href: string; label: string }[] };

export function section(id: string, title: string, ...blocks: Block[]) {
  return { id, title, blocks };
}

export function page(slug: string, title: string, summary: string, ...sections: ReturnType<typeof section>[]) {
  return { slug, title, summary, sections };
}

export const code = (...lines: string[]) => ({ code: lines });
export const json = (value: object) => code(JSON.stringify(value, null, 2));
export const rows = (...items: [string, string][]) => ({ rows: items });
export function mcpExample(name: string, ...keys: string[]) {
  const env = Object.fromEntries(keys.map(key => [key, '${' + key + '}']));
  return json({ mcp_servers: [{ name, command: 'vigyl-mcp-' + name, env }] });
}

export const link = (label: string, href: string) => ({ label, href });
export const links = (items: { href: string; label: string }[]) => ({ links: items });
