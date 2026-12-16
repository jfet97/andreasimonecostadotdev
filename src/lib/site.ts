export const languages = ['en', 'it'] as const;
export type Language = (typeof languages)[number];

export const opposite = (lang: Language) => lang === 'en' ? 'it' : 'en';
export const localPath = (lang: Language, path = '/') => lang === 'en' ? path : `/it${path}`;
export const languageName = { en: 'English', it: 'Italiano' };
export const author = 'Andrea Simone Costa';

export const copy = {
  en: {
    writing: 'Writing', courses: 'Courses', about: 'About',
    skip: 'Skip to content', theme: 'Color theme', system: 'System', light: 'Light', dark: 'Dark',
    introduction: 'I write about type systems, functional programming, and the details that make code work.',
    recent: 'Recent writing', all: 'All articles', read: 'Read article',
    browse: 'Browse by series', archive: 'Article archive',
    archiveDescription: 'Essays on TypeScript, JavaScript, and functional programming.',
    contents: 'On this page', back: 'All articles', readingTime: 'min read',
    sameSeries: 'More in this series', discussion: 'Discussion', showComments: 'Show comments',
    onGitHub: 'Find the discussion on GitHub', draft: 'Draft preview',
    noCourses: 'The current course listings are in Italian.',
    missing: 'Page not found', home: 'Back to the homepage',
    series: 'Series', categories: 'Topics', tags: 'Tags', rss: 'RSS feed', subscribe: 'Subscribe via RSS',
    edit: 'Edit', editor: 'Editor', signOut: 'Sign out', privacy: 'Privacy notice',
  },
  it: {
    writing: 'Articoli', courses: 'Corsi', about: 'Chi sono',
    skip: 'Vai al contenuto', theme: 'Tema', system: 'Sistema', light: 'Chiaro', dark: 'Scuro',
    introduction: 'Scrivo di sistemi di tipi, programmazione funzionale e dei dettagli che fanno funzionare il codice.',
    recent: 'Ultimi articoli', all: 'Tutti gli articoli', read: 'Leggi l’articolo',
    browse: 'Esplora per serie', archive: 'Archivio degli articoli',
    archiveDescription: 'Articoli su TypeScript, JavaScript e programmazione funzionale.',
    contents: 'In questa pagina', back: 'Tutti gli articoli', readingTime: 'min di lettura',
    sameSeries: 'Altri articoli della serie', discussion: 'Discussione', showComments: 'Mostra i commenti',
    onGitHub: 'Cerca la discussione su GitHub', draft: 'Anteprima della bozza',
    noCourses: '', missing: 'Pagina non trovata', home: 'Torna alla pagina iniziale',
    series: 'Serie', categories: 'Argomenti', tags: 'Tag', rss: 'Feed RSS', subscribe: 'Segui via RSS',
    edit: 'Modifica', editor: 'Editor', signOut: 'Esci', privacy: 'Informativa sulla privacy',
  },
};

export function formatDate(date: Date, lang: Language) {
  return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
}
