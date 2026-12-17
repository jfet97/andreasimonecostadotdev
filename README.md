# [andreasimonecosta.dev](https://andreasimonecosta.dev)

Andrea Simone Costa's programming blog in English and Italian, built with Astro.

## Write and preview

Use Node.js 24 and npm.

```sh
npm ci
npx playwright install chromium-headless-shell
npm run dev
```

Add articles in `content/posts/` as Markdown or MDX. Set `draft: true` to preview unpublished articles locally.

A fenced `mermaid` code block renders as a diagram in the site's colors, for the light and the dark theme. A wide one shrinks to the text column. Groups in one column share one width. A theme set inside the diagram applies in both modes. Add `accTitle` and `accDescr` to name and describe it for screen readers.

A quote whose first line is `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]` becomes a box, with a title in the article's language.

Run `npm run check` to check the project, `npm test` to test the scripts and `npm run build` to generate the static site.

Article comments use Utterances until the switch to Remark42 described in [deploy/comments.md](deploy/comments.md).

Private page-load statistics are optional and off by default: [deploy/analytics.md](deploy/analytics.md).

The site owner can also write, preview and publish articles in a private browser editor on its own origin; the site's `/editor/` address leads there. See [editor/README.md](editor/README.md) for how it works and how to provision it.
