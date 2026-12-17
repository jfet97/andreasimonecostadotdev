import ocamlLanguages from '@shikijs/langs/ocaml';

/*
 * Shiki 4.6.1 treats attributes as comments. Enter the binding before
 * [@...] can consume the position after let, then let the binding's own
 * attribute rule match before its end pattern stops at the opening bracket.
 */
export const [ocaml] = structuredClone(ocamlLanguages);
const { declTerm, bindTerm } = ocaml.repository;
Object.assign(declTerm, { patterns: [{ include: '#bindTerm' }, { include: '#comment' }, { include: '#pragma' }] });
Object.assign(bindTerm.patterns![0].patterns![0], { applyEndPatternLast: true });
