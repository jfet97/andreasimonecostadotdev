/*
 * GoatCounter 2.7.0 settings, applied before the first start; see analytics.md.
 * collect 2: referral sources only. No sessions, individual page views, User-Agent, screen size, location or language.
 * data_retention: days.
 */
update sites set
  link_domain = 'andreasimonecosta.dev',
  settings = cast(json_set(cast(settings as text),
    '$.public', 'private',
    '$.allow_counter', json('false'),
    '$.collect', 2,
    '$.data_retention', 730) as blob);
/* the dashboard shows only what is collected */
update users set
  settings = cast(json_set(cast(settings as text), '$.widgets', json('[
    {"n": "pages", "s": {"limit_pages": 20, "limit_refs": 10, "style": "line"}},
    {"n": "totalpages", "s": {"align": false, "no-events": false, "style": "line"}},
    {"n": "toprefs", "s": {"key": null, "limit": 20}}
  ]')) as blob);
