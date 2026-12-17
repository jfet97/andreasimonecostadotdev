/// <reference types="node" />
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SatteriProcessorOptions } from '@astrojs/markdown-satteri';
import type { Mermaid, MermaidConfig } from 'mermaid';
import { chromium, type Browser, type Page } from 'playwright';

type HastPlugin = Exclude<NonNullable<SatteriProcessorOptions['hastPlugins']>[number], Function | readonly unknown[] | null | undefined | false>;
type Rendered = { svg: string; width: number; height: number; title?: string; description?: string };

type Colors = { paper: string; surface: string; ink: string; muted: string; rule: string; accent: string; accentPaper: string; series: string[] };

/*
 * The colors of the site, from site.css: the diagrams are images, which cannot read the page's variables.
 * The series colors tell slices, branches and tasks apart, and the ink is readable on each of them. Lines are too
 * thin for these quiet colors, so they take the series of the other theme, which stands out.
 */
const palettes = {
  light: { paper: '#f8f6f1', surface: '#f0ede6', ink: '#23241f', muted: '#5e5e56', rule: '#d5d0c4', accent: '#513ba2', accentPaper: '#ece5fa', series: ['#cfc2f3', '#f0cfa6', '#b9dcc6', '#f1bfc4', '#b7d5ea', '#e4dc9f'] },
  dark: { paper: '#17181a', surface: '#222329', ink: '#f3efe7', muted: '#b9b8af', rule: '#414145', accent: '#c9b8ff', accentPaper: '#29223c', series: ['#54458c', '#744f25', '#2f6148', '#7a3a47', '#2d5a7c', '#625a22'] },
} satisfies Record<string, Colors>;
type Theme = keyof typeof palettes;

const siteStyle = ({ paper, surface, ink, muted, rule, accent, accentPaper, series }: Colors, { series: lines }: Colors, darkMode: boolean): MermaidConfig => ({
  theme: 'base',
  themeVariables: {
    darkMode,
    background: surface,
    primaryColor: accentPaper, primaryBorderColor: accent, primaryTextColor: ink,
    secondaryColor: paper, secondaryBorderColor: rule, secondaryTextColor: ink,
    tertiaryColor: paper, tertiaryBorderColor: rule, tertiaryTextColor: ink,
    lineColor: muted, textColor: ink, titleColor: muted,
    clusterBkg: paper, clusterBorder: rule, edgeLabelBackground: surface,
    noteBkgColor: paper, noteBorderColor: rule, noteTextColor: ink,
    taskBorderColor: muted, taskTextDarkColor: ink, gridColor: rule, altSectionBkgColor: surface, todayLineColor: accent,
    activeTaskBkgColor: series[0], activeTaskBorderColor: accent, doneTaskBkgColor: rule, doneTaskBorderColor: muted,
    critBkgColor: series[3], critBorderColor: muted,
    pieStrokeColor: surface, pieOuterStrokeColor: rule, pieOpacity: 1,
    xyChart: { plotColorPalette: [series[0], ...lines].join(',') },
    packet: { startByteColor: muted, endByteColor: muted, labelColor: ink, titleColor: muted, blockStrokeColor: accent, blockFillColor: accentPaper },
    archEdgeColor: muted, archEdgeArrowColor: muted, archGroupBorderColor: muted,
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
      [`pie${i + 1}`, series[i % series.length]],
      [`venn${i + 1}`, lines[i % lines.length]],
      ...['cScale', 'git', 'fillType'].map((name) => [`${name}${i}`, series[i % series.length]]),
      ...['cScaleLabel', 'gitBranchLabel'].map((name) => [`${name}${i}`, ink]),
    ]).flat()),
    useGradient: false, dropShadow: 'none', strokeWidth: 1,
  },
  themeCSS: `
    .node :is(rect, circle, ellipse, polygon, path), .cluster rect, rect.actor { filter: none; stroke-width: 1px; }
    .node rect, .cluster rect { rx: 6px; ry: 6px; }
    .cluster[data-look] rect, .actor-line { stroke: ${rule}; stroke-width: 1px; }
    .cluster-label, .cluster-label span { color: ${muted}; }
    /* Mermaid measures a label with this style, so the layout leaves room around its text */
    .labelBkg { box-sizing: border-box; padding: 2px 6px; background-color: ${surface}; }
  `,
});
const styles = { light: siteStyle(palettes.light, palettes.dark, false), dark: siteStyle(palettes.dark, palettes.light, true) } satisfies Record<Theme, MermaidConfig>;
// for a diagram that sets a theme of its own, which must not mix with the site's colors
const plain = { light: { theme: 'default' }, dark: { theme: 'dark' } } satisfies Record<Theme, MermaidConfig>;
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
async function renderInPage({ source, style, plain, fontFamily }: { source: string; style: MermaidConfig; plain: MermaidConfig; fontFamily: string }) {
  const { mermaid } = window as unknown as { mermaid: Mermaid };

  // Mermaid puts a group's title on its border, and makes each group only as wide as its content
  function arrangeGroups(svg: SVGSVGElement) {
    // the columns of a board are equal already, and have no room between the title and the first card
    if (svg.getAttribute('aria-roledescription') === 'kanban') return;
    const groups = [...svg.querySelectorAll('.cluster:not(.statediagram-cluster)')].flatMap((group) => {
      const [rect, label] = [group.querySelector('rect'), group.querySelector('.cluster-label')];
      return rect && label ? [{ rect, label, box: rect.getBoundingClientRect() }] : [];
    });
    const inside = (a: DOMRect, b: DOMRect) => a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
    for (const { label } of groups) label.setAttribute('transform', `translate(0, 10) ${label.getAttribute('transform') ?? ''}`);

    // groups in one column get the width of the widest, if they share its center line and have nothing beside them
    const outer = groups.filter(({ box }) => !groups.some((other) => other.box !== box && inside(box, other.box)));
    const loose = [...svg.querySelectorAll('.node')].map((node) => node.getBoundingClientRect()).filter((node) => !outer.some(({ box }) => inside(node, box)));
    const beside = (a: DOMRect, b: DOMRect) => a !== b && a.top < b.bottom && a.bottom > b.top;
    if (outer.some(({ box }) => [...loose, ...outer.map((other) => other.box)].some((other) => beside(box, other)))) return;
    const centers = outer.map(({ box }) => box.left + box.width / 2);
    if (Math.max(...centers) - Math.min(...centers) > 1) return;
    const width = Math.max(...outer.map(({ rect }) => rect.width.baseVal.value));
    for (const { rect } of outer) {
      rect.setAttribute('x', String(rect.x.baseVal.value - (width - rect.width.baseVal.value) / 2));
      rect.setAttribute('width', String(width));
    }
  }

  try {
    const { config } = await mermaid.parse(source);
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', fontFamily, ...(config.theme ? plain : style) });
    const { svg } = await mermaid.render('mermaid', source);
    const element = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg')!;
    const { width, height } = element.viewBox.baseVal;
    element.setAttribute('width', String(width));
    element.setAttribute('height', String(height));
    element.style.removeProperty('max-width');
    document.body.replaceChildren(element);
    arrangeGroups(element);
    const text = (attribute: string) => element.getAttribute(attribute)?.split(/\s+/)
      .map((id) => element.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ') || undefined;
    return { svg: new XMLSerializer().serializeToString(element), width, height, title: text('aria-labelledby'), description: text('aria-describedby') };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String((error as { str?: string })?.str ?? error) };
  } finally {
    document.body.replaceChildren();
  }
}

/*
 * The editor's preview builds the whole article again after each change. With MERMAID_CACHE_DIR set, a diagram whose
 * source did not change comes from that folder, so Chromium starts only for new diagrams. The folder must not outlive
 * the code that rendered its files.
 */
async function render(source: string): Promise<Record<Theme, Rendered>> {
  const folder = process.env.MERMAID_CACHE_DIR;
  if (!folder) return draw(source);
  const file = join(folder, `${createHash('sha256').update(source).digest('hex')}.json`);
  const kept = await readFile(file, 'utf8').then((text) => JSON.parse(text) as Record<Theme, Rendered>, () => undefined);
  if (kept) return kept;
  const results = await draw(source);
  // a full disk only costs the next preview its speed
  await mkdir(folder, { recursive: true }).then(() => writeFile(file, JSON.stringify(results))).catch(() => {});
  return results;
}

async function draw(source: string): Promise<Record<Theme, Rendered>> {
  pending += 1;
  clearTimeout(idle);
  const task = queue.then(async () => {
    session ??= open();
    try {
      const { page } = await session;
      const results = {} as Record<Theme, Rendered>;
      for (const name of Object.keys(styles) as Theme[]) {
        const result = await page.evaluate(renderInPage, { source, style: styles[name], plain: plain[name], fontFamily });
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
