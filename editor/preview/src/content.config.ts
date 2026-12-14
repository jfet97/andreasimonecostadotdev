import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { collections as site } from '../../../src/content.config';

// the draft is the only post, with the site's schema
export const collections = {
  posts: defineCollection({
    loader: glob({ base: process.env.EDITOR_PREVIEW_INPUT, pattern: 'post.md', generateId: ({ entry }) => entry }),
    schema: site.posts.schema,
  }),
};
