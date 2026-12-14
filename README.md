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

A fenced `mermaid` code block renders as a diagram that follows the site theme. A theme set inside the diagram applies in both modes. Add `accTitle` and `accDescr` to name and describe it for screen readers.

Run `npm run check` to check the project and `npm run build` to generate the static site.
