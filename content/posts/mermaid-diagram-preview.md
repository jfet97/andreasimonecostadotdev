---
title: "Mermaid diagram preview"
description: "Diagrams written as Mermaid code blocks."
date: "2026-12-14"
lang: en
slug: mermaid-diagram-preview
translation: mermaid-diagram-preview
draft: true
---

A fenced `mermaid` code block becomes a diagram when the site is built. Add `accTitle` and `accDescr` to name and describe it for screen readers.

```mermaid
flowchart LR
  accTitle: Publishing a post
  accDescr: A post is written, checked, built into static pages and then served.
  Write[Write the post] --> Check[Check the site] --> Build[Build the pages] --> Serve[Serve the site]
```

Wide diagrams scroll inside their frame on small screens.

```mermaid
sequenceDiagram
  Reader->>Site: Open the post
  Site-->>Reader: Page with diagram images
```
