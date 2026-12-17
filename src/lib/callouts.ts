import type { SatteriProcessorOptions } from '@astrojs/markdown-satteri';

type HastPlugin = Exclude<NonNullable<SatteriProcessorOptions['hastPlugins']>[number], Function | readonly unknown[] | null | undefined | false>;

const titles: Record<string, Record<string, string>> = {
  en: { note: 'Note', tip: 'Tip', important: 'Important', warning: 'Warning', caution: 'Caution' },
  it: { note: 'Nota', tip: 'Suggerimento', important: 'Importante', warning: 'Attenzione', caution: 'Pericolo' },
};

/** Turns a quote whose first line is `[!NOTE]`, or another of GitHub's five types, into a box with a title. */
export const callouts = {
  name: 'callouts',
  element: {
    filter: ['blockquote'],
    visit(node, ctx) {
      const first = node.children.find((child) => child.type === 'element');
      if (first?.type !== 'element' || first.tagName !== 'p') return;
      const [marker, next] = first.children;
      if (marker?.type !== 'text') return;
      const [line, type] = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n|$)/i.exec(marker.value) ?? [];
      // the marker is alone on its line, which can end with a hard break
      const broken = line === marker.value && next?.type === 'element' && next.tagName === 'br';
      if (!line || !type || (next && !broken && !line.endsWith('\n'))) return;

      const kind = type.toLowerCase();
      const lang = (ctx.data.astro as { frontmatter?: { lang?: string } } | undefined)?.frontmatter?.lang ?? 'en';
      ctx.setField(node, 'tagName', 'div');
      ctx.setProperty(node, 'className', ['callout', `callout-${kind}`]);
      ctx.setProperty(node, 'role', 'note');
      if (broken) ctx.removeNode(next);
      if (marker.value === line && !next) ctx.removeNode(first);
      else ctx.setField(marker, 'value', marker.value.slice(line.length));
      ctx.prependChild(node, { type: 'element', tagName: 'p', properties: { className: ['callout-title'] }, children: [{ type: 'text', value: (titles[lang] ?? titles.en)[kind] }] });
    },
  },
} satisfies HastPlugin;
