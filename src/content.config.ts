import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const common = {
  title: z.string(),
  description: z.string().optional(),
  lang: z.enum(['en', 'it']),
  slug: z.string().regex(/^[\p{L}\p{N}-]+$/u),
  images: z.array(z.string()).default([]),
};

const posts = defineCollection({
  loader: glob({ base: './content/posts', pattern: '*.{md,mdx}', generateId: ({ entry }) => entry }),
  schema: z.object({
    ...common,
    date: z.coerce.date(),
    author: z.string().default('Andrea Simone Costa'),
    translation: z.string().optional(),
    categories: z.array(z.string()).default([]),
    series: z.array(z.string()).default([]),
    tags: z.array(z.string()).default([]),
    featuredImage: z.string().optional(),
    draft: z.boolean().default(false),
    published: z.boolean().default(true),
  }),
});

const pages = defineCollection({
  loader: glob({ base: './content', pattern: '*.md', generateId: ({ entry }) => entry }),
  schema: z.object({ ...common, slug: z.enum(['about-me', 'courses', 'privacy']) }),
});

export const collections = { posts, pages };
