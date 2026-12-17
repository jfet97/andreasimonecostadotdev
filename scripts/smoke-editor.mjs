// runs inside the editor's container, from standard input: previews an article with a diagram, which needs the browser
const { Previewer } = await import('/app/editor/server/preview.js');

const preview = new Previewer('/tmp/smoke');
await preview.init();
const html = await preview.render(`---
title: Smoke
slug: smoke
description: Smoke
date: 2026-01-01
lang: en
draft: true
---

\`\`\`mermaid
flowchart LR
  a --> b
\`\`\`
`);
if (!html.includes('src="data:image/svg+xml')) throw new Error('The preview has no diagram.');
console.log('The editor previews a diagram.');
