import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

// the only part of the editor page that needs packages: one file for the browser, with the Markdown grammar and its colors
const path = (/** @type {string} */ name) => fileURLToPath(new URL(`app/${name}`, import.meta.url));
await build({ input: path('colors.js'), platform: 'browser', output: { file: path('dist/colors.js'), minify: true } });
