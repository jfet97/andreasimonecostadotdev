/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SatteriProcessorOptions } from '@astrojs/markdown-satteri';
import type { Mermaid, MermaidConfig } from 'mermaid';
import { chromium, type Browser, type Page } from 'playwright';

type HastPlugin = Exclude<NonNullable<SatteriProcessorOptions['hastPlugins']>[number], Function | readonly unknown[] | null | undefined | false>;
type Rendered = { svg: string; width: number; height: number; title?: string; description?: string };

const themes = { light: 'default', dark: 'dark' } as const satisfies Record<string, MermaidConfig['theme']>;
const labels: Record<string, string> = { en: 'Diagram', it: 'Diagramma' };
// arial-compatible metrics exist on every platform, so text measured at build time fits when it is shown
const fontFamily = 'Arial, "Liberation Sans", Helvetica, sans-serif';
const script = createRequire(import.meta.url).resolve('mermaid/dist/mermaid.min.js');

let session: Promise<{ browser: Browser; page: Page }> | undefined;
let queue: Promise<unknown> = Promise.resolve();
let pending = 0;
let idle: ReturnType<typeof setTimeout> | undefined;

async function open() {
  const browser = await chromium.launch().catch((error: Error) => {
    throw new Error(`Mermaid diagrams need Playwright's Chromium. Run \`npx playwright install chromium-headless-shell\`.\n${error.message}`);
  });
  try {
    const page = await browser.newPage();
    await page.route('**', (route) => route.abort());
    await page.addScriptTag({ path: script });
    return { browser, page };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

function close() {
  const current = session;
  session = undefined;
  current?.then(({ browser }) => browser.close(), () => {});
}

// runs inside Chromium: renders one diagram with the bundled Mermaid and returns standalone SVG markup
async function renderInPage({ source, theme, fontFamily }: { source: string; theme: MermaidConfig['theme']; fontFamily: string }) {
  const { mermaid } = window as unknown as { mermaid: Mermaid };
  try {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, fontFamily });
    const { svg } = await mermaid.render('mermaid', source);
    const element = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg')!;
    const { width, height } = element.viewBox.baseVal;
    element.setAttribute('width', String(width));
    element.setAttribute('height', String(height));
    element.style.removeProperty('max-width');
    const text = (attribute: string) => element.getAttribute(attribute)?.split(/\s+/)
      .map((id) => element.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ') || undefined;
    return { svg: new XMLSerializer().serializeToString(element), width, height, title: text('aria-labelledby'), description: text('aria-describedby') };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String((error as { str?: string })?.str ?? error) };
  } finally {
    document.body.replaceChildren();
  }
}

async function render(source: string): Promise<Record<keyof typeof themes, Rendered>> {
  pending += 1;
  clearTimeout(idle);
  const task = queue.then(async () => {
    session ??= open();
    try {
      const { page } = await session;
      const results = {} as Record<keyof typeof themes, Rendered>;
      for (const [name, theme] of Object.entries(themes) as [keyof typeof themes, MermaidConfig['theme']][]) {
        const result = await page.evaluate(renderInPage, { source, theme, fontFamily });
        if ('error' in result) throw new SyntaxError(result.error);
        results[name] = result;
      }
      return results;
    } catch (error) {
      // a failed launch or a crashed browser starts again with the next diagram
      if (!(error instanceof SyntaxError)) close();
      throw error;
    }
  });
  queue = task.catch(() => {});
  try {
    return await task;
  } finally {
    pending -= 1;
    // close the browser once rendering goes quiet, so builds and checks can exit
    if (!pending) idle = setTimeout(close, 1000);
  }
}

const dataUri = (svg: string) => `data:image/svg+xml,${svg.replace(/[\s"#%<>]/g, encodeURIComponent)}`;

/**
 * Replaces fenced `mermaid` code blocks with build-time SVG images, one per site theme.
 * Images keep each diagram's markup, IDs and styles isolated from the page and from other diagrams.
 */
export const mermaid = {
  name: 'mermaid',
  options: { position: true },
  element: {
    filter: ['pre'],
    async visit(node, ctx) {
      const code = node.children.find((child) => child.type === 'element' && child.tagName === 'code');
      if (code?.type !== 'element') return;
      const classes = Array.isArray(code.properties.className) ? code.properties.className : [];
      if ((code.data as { lang?: string } | undefined)?.lang !== 'mermaid' && !classes.includes('language-mermaid')) return;

      let diagram;
      try {
        diagram = await render(ctx.textContent(code).replace(/\n$/, ''));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        let where = 'Markdown';
        if (ctx.fileURL) {
          const path = fileURLToPath(ctx.fileURL);
          // positions count from the body that Astro passes in, so add the lines that precede it in the file
          const file = readFileSync(path, 'utf8');
          const start = file.indexOf(ctx.source);
          const before = start > 0 ? file.slice(0, start).split('\n').length - 1 : 0;
          where = `${relative(process.cwd(), path)}${node.position ? `:${node.position.start.line + before}` : ''}`;
        }
        throw new Error(`Invalid Mermaid diagram in ${where}\n${error.message}`);
      }

      const { title, description } = diagram.light;
      const fallback = labels[(ctx.data.astro as { frontmatter?: { lang?: string } } | undefined)?.frontmatter?.lang ?? 'en'] ?? labels.en;
      const alt = [title, description].filter(Boolean).join('. ') || fallback;
      return {
        type: 'element',
        tagName: 'div',
        properties: { className: ['mermaid-diagram'], role: 'region', tabIndex: 0, ariaLabel: title ?? fallback },
        children: Object.entries(diagram).map(([name, { svg, width, height }]) => ({
          type: 'element',
          tagName: 'img',
          properties: { className: [`mermaid-${name}`], src: dataUri(svg), alt, width: Math.ceil(width), height: Math.ceil(height) },
          children: [],
        })),
      };
    },
  },
} satisfies HastPlugin;
