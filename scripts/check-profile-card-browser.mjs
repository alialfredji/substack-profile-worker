import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// Optional browser regression check. Requires the installed agent-browser CLI and
// a running frontend. Fixtures and clipboard stubs exist only in this session.
const base = new URL(process.argv[2] ?? 'http://127.0.0.1:5173');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'Use a loopback frontend URL');
const session = `profile-card-check-${process.pid}`;
const browser = (...args) => {
  const output = execFileSync('rtk', ['proxy', 'agent-browser', '--session', session, '--json', ...args], {
    encoding: 'utf8', timeout: 20000, maxBuffer: 2 * 1024 * 1024,
  });
  const result = JSON.parse(output);
  assert.ok(result.success, result.error ?? output);
  return result.data;
};
const evaluate = (fn, ...args) => browser('eval', `(${fn})(${args.map(value => JSON.stringify(value)).join(',')})`).result;
const waitFor = expression => browser('wait', '--fn', expression);
const click = selector => { browser('scrollintoview', selector); browser('click', selector); };
const first = '.profile-card:first-child';
let fixtureNumber = 0;
let checks = 0;
const passed = label => { checks++; console.log(`PASS ${label}`); };

const publication = {
  name: 'Building Better Tools and Independent Software (browser fixture)',
  url: 'https://tools.example.test/archive', imageUrl: null,
  heroText: 'Practical essays about building useful tools, thoughtful products, and independent software. '.repeat(12),
};
const profile = {
  id: '9007199254740993', username: 'alexandra-lindstrom-christiansen-browser-fixture',
  name: 'Alexandra Lindstrom-Christiansen (browser fixture)',
  description: 'A writer and software builder exploring practical ways to make thoughtful, useful products. '.repeat(12),
  subscriberCount: '0', subscriberCountVisibility: 'hidden', followerCount: '9223372036854775807',
  publications: [publication], avatarUrl: null,
  profileUrl: 'https://substack.com/@alexandra-browser-fixture', updatedAt: '2026-08-31T12:00:00Z',
};

function show(overrides = {}, additionalProfiles = []) {
  const current = { ...profile, ...overrides };
  const query = `browser-fixture-${++fixtureNumber}`;
  const profileCount = 1 + additionalProfiles.length;
  const publicationCount = current.publications.length;
  evaluate((item, rest) => {
    window.__cardFixture = { profiles: [item, ...rest], page: 1, pageSize: 10, total: 1 + rest.length, totalPages: 1 };
  }, current, additionalProfiles);
  // Change the controlled input through its native setter so repeated fixture
  // transitions do not depend on slow keystroke automation.
  evaluate(value => {
    const input = document.querySelector('#profile-search');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, query);
  waitFor(`window.__lastCardQuery === ${JSON.stringify(query)}
    && document.querySelector('#profiles[aria-busy="false"]') !== null
    && document.querySelectorAll('#profiles .profile-card').length === ${profileCount}
    && document.querySelectorAll('#profiles .profile-card:first-child .publication-tag').length === ${publicationCount}`);
  return current;
}

try {
  browser('open', base.href);
  browser('wait', '#profile-search');
  evaluate(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== '/api/profiles' || !window.__cardFixture) return realFetch(input, init);
      window.__lastCardQuery = url.searchParams.get('q');
      return new Response(JSON.stringify(window.__cardFixture), { headers: { 'Content-Type': 'application/json' } });
    };
  });
  show();

  for (const width of [320, 390, 768, 1440]) {
    browser('set', 'viewport', String(width), '1000');
    const layout = evaluate(() => {
      const card = document.querySelector('.profile-card');
      const panel = card.querySelector('.publication-tag');
      const text = panel.querySelector('.expandable-text > p');
      const panelStyle = getComputedStyle(panel);
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        headerActions: [...card.querySelectorAll('.card-top .profile-icon-action, .publication-heading .profile-icon-action')].map(e => ({ width: e.getBoundingClientRect().width, height: e.getBoundingClientRect().height })),
        ellipsis: [...card.querySelectorAll('.profile-name, .identity > span, .publication-name')].every(e => getComputedStyle(e).textOverflow === 'ellipsis' && getComputedStyle(e).whiteSpace === 'nowrap'),
        fullWidth: Math.abs(text.getBoundingClientRect().width - (panel.clientWidth - parseFloat(panelStyle.paddingLeft) - parseFloat(panelStyle.paddingRight))) < 2,
        audience: card.querySelector('.audience-counts').textContent,
        audienceBeforeBio: card.querySelector('.audience-counts').getBoundingClientRect().bottom <= card.querySelector('.bio').getBoundingClientRect().top,
        popups: document.querySelectorAll('.publication-preview, [role="tooltip"], dialog').length,
      };
    });
    assert.equal(layout.overflow, false, `Horizontal overflow at ${width}px`);
    assert.equal(layout.headerActions.length, 4);
    assert.ok(layout.headerActions.every(size => size.width >= 44 && size.height >= 44));
    assert.ok(layout.ellipsis);
    assert.ok(layout.fullWidth);
    assert.ok(layout.audienceBeforeBio);
    assert.doesNotMatch(layout.audience, /hidden|visibility/i);
    assert.equal(layout.popups, 0);
  }
  passed('320/390/768/1440px: header icons, ellipses, full-width descriptions, audience placement, huge counts');

  browser('set', 'viewport', '390', '1000');
  waitFor('document.querySelectorAll(".profile-card .read-more").length === 2');
  click(`${first} .bio .read-more`);
  assert.deepEqual(evaluate(() => [...document.querySelectorAll('.profile-card .read-more')].map(e => e.getAttribute('aria-expanded'))), ['true', 'false']);
  click(`${first} .publication-tag .read-more`);
  assert.ok(evaluate(() => [...document.querySelectorAll('.profile-card .expandable-text > p')].every(e => e.scrollHeight <= e.clientHeight + 1)));
  click(`${first} .bio .read-more`);
  click(`${first} .publication-tag .read-more`);
  assert.deepEqual(evaluate(() => [...document.querySelectorAll('.profile-card .read-more')].map(e => e.getAttribute('aria-expanded'))), ['false', 'false']);
  passed('independent Read more / Read less, complete text without clipping');

  evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async text => { window.__copiedCardLink = text; } }));
  for (const [scope, url] of [['.card-top', profile.profileUrl], ['.publication-heading', publication.url]]) {
    const selector = `${first} ${scope} button`;
    browser('scrollintoview', selector);
    browser('focus', selector);
    browser('press', 'Enter');
    assert.equal(evaluate(() => window.__copiedCardLink), url);
    const link = evaluate(selector => {
      const container = document.querySelector(selector);
      const open = container.querySelector('a.profile-icon-action');
      return { href: open.href, target: open.target, rel: open.rel, status: container.querySelector('[role="status"]').textContent };
    }, `${first} ${scope}`);
    assert.equal(link.href, url);
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.match(link.status, /link copied$/);
  }
  passed('keyboard copy success and independent new-tab profile/publication destinations');

  evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async () => { throw Error('Browser fixture clipboard denial'); } }));
  for (const scope of ['.card-top', '.publication-heading']) {
    click(`${first} ${scope} button`);
    assert.ok(evaluate(() => document.activeElement.tagName === 'INPUT' && document.activeElement.selectionEnd === document.activeElement.value.length));
    assert.equal(evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false);
  }
  passed('clipboard-denied manual URL field, selected and focused, without overflow');

  show({ publications: [publication, { ...publication, name: 'Another Journal (browser fixture)', url: 'https://another.example.test/p/article' }] }, [{ ...profile, id: '9007199254740994' }]);
  click('.subscribe-chooser summary');
  assert.equal(evaluate(() => document.querySelector('.subscribe-chooser').open), true);
  assert.deepEqual(evaluate(() => [...document.querySelectorAll('.subscription-options a')].map(e => e.href)), ['https://tools.example.test/subscribe', 'https://another.example.test/subscribe']);
  browser('press', 'Escape');
  assert.ok(evaluate(() => !document.querySelector('.subscribe-chooser').open && document.activeElement.tagName === 'SUMMARY'));
  click('.subscribe-chooser summary');
  click('.page-heading');
  assert.equal(evaluate(() => document.querySelector('.subscribe-chooser').open), false);
  evaluate(() => {
    const trigger = document.querySelector('.subscribe-chooser summary');
    scrollTo(0, scrollY + trigger.getBoundingClientRect().top - 80);
  });
  browser('click', '.subscribe-chooser summary');
  waitFor('document.querySelector(".subscribe-chooser").open');
  assert.ok(evaluate(() => {
    const bounds = document.querySelector('.subscription-options').getBoundingClientRect();
    return bounds.top >= 8 && bounds.bottom <= innerHeight - 8;
  }), 'Chooser must stay visible when its trigger is near the viewport top');
  browser('press', 'Escape');
  passed('multiple-publication chooser: named destinations, Escape focus return, outside dismissal');

  show({ description: null, subscriberCount: null, followerCount: null, publications: [] });
  const missing = evaluate(() => ({
    counts: [...document.querySelectorAll('.audience-counts dd')].map(e => e.textContent),
    signup: [...document.querySelectorAll('.profile-card a')].some(e => e.href.endsWith('/subscribe')),
    chooser: document.querySelector('.subscribe-chooser') !== null,
    text: document.querySelector('.profile-card').textContent,
  }));
  assert.deepEqual(missing.counts, ['Unavailable', 'Unavailable']);
  assert.equal(missing.signup, false);
  assert.equal(missing.chooser, false);
  assert.match(missing.text, /This profile has no bio yet/);
  passed('missing data and no-publication state retain honest counts and omit Subscribe');

  show({ description: 'Short bio.', publications: [{ ...publication, heroText: 'Short publication text.' }] });
  waitFor('document.querySelectorAll(".profile-card .read-more").length === 0');
  assert.equal(evaluate(() => document.querySelector('.profile-actions .subscribe-action').href), 'https://tools.example.test/subscribe');
  passed('short text has no unnecessary Read more and one publication subscribes directly');

  // An in-flight clipboard failure must not focus a fallback after unmount.
  evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: () => new Promise((resolve, reject) => { window.__rejectCardCopy = reject; }) }));
  click(`${first} .card-top button`);
  show({ id: '9007199254740994', name: 'Replacement profile (browser fixture)' });
  evaluate(() => window.__rejectCardCopy(Error('Late clipboard failure')));
  assert.equal(evaluate(() => document.querySelector('.copy-fallback') !== null), false);
  passed('late clipboard failure is ignored after card unmount');

  console.log(`${checks} browser regression groups passed. No database, clipboard, message, or subscription writes performed.`);
} finally {
  try { browser('close'); } catch { /* Preserve the original failure if browser setup failed. */ }
}
