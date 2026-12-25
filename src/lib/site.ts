export const languages = ['en', 'it'] as const;
export type Language = (typeof languages)[number];

export const opposite = (lang: Language) => lang === 'en' ? 'it' : 'en';
export const localPath = (lang: Language, path = '/') => lang === 'en' ? path : `/it${path}`;
export const languageName = { en: 'English', it: 'Italiano' };
export const author = 'Andrea Simone Costa';

export const copy = {
  en: {
    writing: 'Articles', courses: 'Courses', about: 'About',
    skip: 'Skip to content', theme: 'Color theme', system: 'System', light: 'Light', dark: 'Dark',
    introduction: 'I write about type systems, functional programming, and the details that make code work.',
    recent: 'Recent articles', all: 'Read the articles', browse: 'Browse articles',
    contents: 'On this page', readingTime: 'min read',
    sameSeries: 'More in this series', comments: 'Comments', showComments: 'Show comments',
    onGitHub: 'Find the comments on GitHub', draft: 'Draft',
    noCourses: 'See the courses in Italian',
    missing: 'Page not found', home: 'Go to the homepage',
    series: 'Series', categories: 'Topics', tags: 'Tags', showMore: 'Show more', rss: 'RSS feed', subscribe: 'Subscribe via RSS',
    edit: 'Edit', editor: 'Editor', signIn: 'Sign in', signOut: 'Sign out', privacy: 'Privacy notice',
  },
  it: {
    writing: 'Articoli', courses: 'Corsi', about: 'Chi sono',
    skip: 'Vai al contenuto', theme: 'Tema', system: 'Sistema', light: 'Chiaro', dark: 'Scuro',
    introduction: 'Scrivo di sistemi di tipi, programmazione funzionale e dei dettagli che fanno funzionare il codice.',
    recent: 'Ultimi articoli', all: 'Leggi gli articoli', browse: 'Esplora gli articoli',
    contents: 'In questa pagina', readingTime: 'min di lettura',
    sameSeries: 'Altri articoli della serie', comments: 'Commenti', showComments: 'Mostra i commenti',
    onGitHub: 'Cerca i commenti su GitHub', draft: 'Bozza',
    noCourses: '', missing: 'Pagina non trovata', home: 'Vai alla pagina iniziale',
    series: 'Serie', categories: 'Argomenti', tags: 'Tag', showMore: 'Mostra altro', rss: 'Feed RSS', subscribe: 'Segui via RSS',
    edit: 'Modifica', editor: 'Editor', signIn: 'Accedi', signOut: 'Esci', privacy: 'Informativa sulla privacy',
  },
};

export function formatDate(date: Date, lang: Language) {
  return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
}
