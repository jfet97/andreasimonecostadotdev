// @ts-check
import markdown from '@shikijs/langs/markdown';
import mermaid from '@shikijs/langs/mermaid';
import { createHighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import dark from 'shiki/themes/github-dark.mjs';
import light from 'shiki/themes/github-light.mjs';
import { ocaml } from '../../src/lib/ocaml.ts';

/**
 * Where a line starts: inside a fenced block, or in the Markdown around it.
 * @typedef {import('shiki/core').GrammarState | undefined} Grammar
 * @typedef {{ fence: string, name: string, language: string, grammar: Grammar }} Code
 * @typedef {{ markdown: Grammar, code: Code | null }} Place
 * @typedef {{ text: string, start: Place, end: Place, element: HTMLElement }} Line
 */

/*
 * The colors of the site's code, for both color schemes at once. The two themes have the same rules in the same order,
 * so one theme can hold their color pairs. Shiki takes only hex colors: each one here is the number of a pair.
 */
/** @type {string[]} */
const pairs = [];
const theme = {
  name: 'site',
  type: /** @type {const} */ ('light'),
  fg: '#FFFFFF',
  bg: '#FFFFFF',
  settings: (light.tokenColors ?? []).map((rule, index) => {
    const [day, night] = [rule, dark.tokenColors?.[index]].map((half) => half?.settings.foreground);
    if (!day || !night) return { ...rule, settings: { fontStyle: rule.settings.fontStyle } };
    pairs.push(`light-dark(${day}, ${night})`);
    return { ...rule, settings: { fontStyle: rule.settings.fontStyle, foreground: `#${String(pairs.length).padStart(6, '0')}` } };
  }),
};

const highlighter = await createHighlighterCore({
  themes: [theme],
  langs: [markdown, mermaid, ocaml],
  engine: createJavaScriptRegexEngine({ forgiving: true }),
});

/** @param {Grammar} a @param {Grammar} b */
const sameGrammar = (a, b) => a === b || Boolean(a && b && a.lang === b.lang && a.getInternalStack()?.equals(/** @type {any} */ (b.getInternalStack())));

/** @param {Place} a @param {Place} b */
const samePlace = (a, b) => sameGrammar(a.markdown, b.markdown) && a.code?.fence === b.code?.fence
  && a.code?.name === b.code?.name && a.code?.language === b.code?.language && sameGrammar(a.code?.grammar, b.code?.grammar);

/** @param {string} text @param {string} language @param {Grammar} grammar @param {HTMLElement} element @returns {Grammar} */
function color(text, language, grammar, element) {
  if (language === 'text') return void element.append(text);
  const tokens = highlighter.codeToTokensBase(text, { lang: language, theme: 'site', grammarState: grammar });
  element.append(...tokens[0].map(({ content, color: pair, fontStyle = 0 }) => {
    const span = document.createElement('span');
    span.textContent = content;
    span.style.color = pairs[Number(pair?.slice(1)) - 1] ?? '';
    if (fontStyle & 1) span.style.fontStyle = 'italic';
    if (fontStyle & 2) span.style.fontWeight = 'bold';
    if (fontStyle & 4) span.style.textDecoration = 'underline';
    return span;
  }));
  return highlighter.getLastGrammarState(tokens);
}

/** @param {string} text @param {Place} start @returns {Line} */
function paintLine(text, start) {
  const element = document.createElement('div');
  const { code } = start;
  /** @type {Place} */
  let end;
  const mark = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(text)?.[1];
  if (code && !mark?.startsWith(code.fence)) {
    end = { ...start, code: { ...code, grammar: color(text, code.language, code.grammar, element) } };
  } else {
    // the Markdown grammar sees the fences, but not the code between them
    const [, fence, name] = (!code && /^(?:[\s>]|[-*+]\s|\d+[.)]\s)*(`{3,}|~{3,})\s*([\w-]*)[^`]*$/.exec(text.toLowerCase())) || [];
    const language = highlighter.getLoadedLanguages().includes(name) ? name : 'text';
    end = { markdown: color(text, 'markdown', start.markdown, element), code: fence ? { fence, name, language, grammar: undefined } : null };
  }
  // ends the line in the copy, and gives an empty one its height
  element.append('\n');
  return { text, start, end, element };
}

/**
 * Colors the Markdown in a text area, with a copy of its text in an element under it.
 * @param {HTMLTextAreaElement} field @param {HTMLElement} copy @param {HTMLElement} box the parent of both
 * @returns {() => void} call it after a script changes the text
 */
export function colorMarkdown(field, copy, box) {
  /** @type {Line[]} */
  let lines = [];

  /** Languages that were asked for, so that each one is fetched once. @type {Set<string>} */
  const requested = new Set();

  /** @param {string} name */
  async function load(name) {
    requested.add(name);
    try {
      await highlighter.loadLanguage((await import(`/editor/assets/langs/${name}.mjs`)).default);
    } catch {
      return; // not a language that Shiki knows: its code stays plain
    }
    // a new language can also change the grammars that embed it, and then the old places no longer fit them
    lines = [];
    copy.replaceChildren();
    paint();
  }

  function paint() {
    const texts = field.value.split('\n');
    const added = texts.length - lines.length;
    let same = 0;
    while (same < lines.length && lines[same].text === texts[same]) same++;
    /** @type {Place} */
    let place = { markdown: undefined, code: null };
    const painted = texts.map((text, index) => {
      // the lines before the change, and after it; never one of the first group again
      const old = index < same ? lines[index] : index - added >= same ? lines[index - added] : undefined;
      const line = old && old.text === text && samePlace(old.start, place) ? old : paintLine(text, place);
      place = line.end;
      return line;
    });

    const kept = new Set(painted);
    for (const line of lines) if (!kept.has(line)) line.element.remove();
    let next = copy.firstChild;
    for (const { element } of painted) {
      if (element === next) next = next.nextSibling;
      else copy.insertBefore(element, next);
    }
    lines = painted;
    follow();

    for (const { end: { code } } of painted) {
      if (code?.name && code.language === 'text' && !requested.has(code.name)) void load(code.name);
    }
  }

  const follow = () => { copy.scrollTop = field.scrollTop; };
  field.addEventListener('scroll', follow);
  // the browser's search can scroll the copy to what it finds there
  copy.addEventListener('scroll', follow);
  field.addEventListener('input', paint);
  // also when its scroll bar appears, and when its view is shown
  new ResizeObserver(([{ contentRect }]) => {
    box.style.setProperty('--text-width', `${contentRect.width}px`);
    follow();
  }).observe(field);

  paint();
  box.classList.add('colored');
  return paint;
}
