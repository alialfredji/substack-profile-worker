import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';
import type { ProfileCard, ProfilePublication } from '../api/contracts.js';

// Use the app's JSX configuration without changing the worker's test loader.
const { ProfileCardView } = await tsImport('../frontend/src/ProfileCard.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../frontend/tsconfig.json', import.meta.url)),
});

const publication: ProfilePublication = {
  name: 'Building Better Tools', url: 'https://tools.example.test/archive',
  imageUrl: null, heroText: 'Practical essays about useful software.',
};
const profile: ProfileCard = {
  id: '9007199254740993', username: 'alex-builder', name: 'Alex Builder',
  description: 'Independent writer and software builder.',
  subscriberCount: '0', subscriberCountVisibility: 'hidden', followerCount: '2400',
  publications: [publication], avatarUrl: null,
  profileUrl: 'https://substack.com/@alex-builder', updatedAt: '2026-08-31T12:00:00Z',
};

function render(overrides: Partial<ProfileCard> = {}) {
  return renderToStaticMarkup(createElement(ProfileCardView, { profile: { ...profile, ...overrides } }));
}

function elements(html: string, tag: 'a' | 'button' | 'summary' | 'p') {
  return [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>(.*?)</${tag}>`, 'gs'))].map(match => ({
    attributes: match[1]!, content: match[2]!,
    attribute(name: string) { return match[1]!.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1]; },
  }));
}

test('profile and publication expose independent, labelled icon actions and safe destinations', () => {
  const html = render();
  const links = elements(html, 'a');
  for (const link of links) {
    assert.equal(link.attribute('target'), '_blank');
    assert.equal(link.attribute('rel'), 'noopener noreferrer');
  }
  assert.equal(links.find(link => link.attribute('aria-label') === 'Open Alex Builder profile (opens in a new tab)')?.attribute('href'), profile.profileUrl);
  assert.equal(links.find(link => link.attribute('aria-label') === 'Open Building Better Tools publication (opens in a new tab)')?.attribute('href'), publication.url);
  assert.equal(links.find(link => link.attribute('aria-label')?.startsWith('Message Alex Builder'))?.attribute('href'), 'https://open.substack.com/chat/dm/user/9007199254740993-alex-builder');
  assert.equal(links.find(link => link.attribute('aria-label')?.startsWith('Subscribe to Building Better Tools'))?.attribute('href'), 'https://tools.example.test/subscribe');
  const copies = elements(html, 'button').filter(button => button.attribute('aria-label')?.startsWith('Copy '));
  assert.deepEqual(copies.map(button => button.attribute('aria-label')), [
    'Copy Alex Builder profile link', 'Copy Building Better Tools publication link',
  ]);
  for (const button of copies) {
    assert.equal(button.attribute('type'), 'button');
    assert.equal(button.content.replace(/<[^>]+>/g, '').trim(), '', 'Copy controls are icon-only, with an accessible label');
  }
  const headers = [...html.matchAll(/<header\b[^>]*>(.*?)<\/header>/gs)].map(match => match[1]!);
  assert.equal(headers.length, 2);
  assert.equal(elements(headers[0]!, 'button')[0]?.attribute('aria-label'), 'Copy Alex Builder profile link');
  assert.equal(elements(headers[1]!, 'button')[0]?.attribute('aria-label'), 'Copy Building Better Tools publication link');
  for (const header of headers) {
    assert.equal(elements(header, 'a').filter(link => link.attribute('aria-label')?.startsWith('Open ')).length, 1);
  }
});

test('audience precedes the bio and distinguishes zero, unavailable, and precise large counts', () => {
  for (const subscriberCountVisibility of ['hidden', 'public', 'unknown'] as const) {
    const html = render({ subscriberCountVisibility });
    const audience = html.match(/<dl\b[^>]*>(.*?)<\/dl>/s)?.[1];
    assert.ok(audience);
    assert.match(audience, /<dt[^>]*>subscribers<\/dt>\s*<dd[^>]*>0<\/dd>/);
    assert.match(audience, /<dt[^>]*>followers<\/dt>\s*<dd[^>]*>2,400<\/dd>/);
    assert.doesNotMatch(audience, /hidden|visibility unknown|not hidden/);
    assert.ok(html.indexOf('<dl') < html.indexOf(profile.description!));
  }
  const unavailable = render({ subscriberCount: null, followerCount: null });
  assert.equal((unavailable.match(/<dd[^>]*>Unavailable<\/dd>/g) ?? []).length, 2);
  assert.match(render({ subscriberCount: '9007199254740993' }), />9,007,199,254,740,993<\/dd>/);
});

test('profiles without publications retain Message and omit all Subscribe choices', () => {
  const html = render({ publications: [], description: null });
  assert.equal(elements(html, 'a').filter(link => link.attribute('aria-label')?.startsWith('Message ')).length, 1);
  assert.equal(elements(html, 'a').filter(link => link.attribute('href')?.endsWith('/subscribe')).length, 0);
  assert.equal(elements(html, 'summary').length, 0);
  assert.match(html, /This profile has no bio yet\./);
  assert.match(html, /No authored publication is stored for this profile\./);
});

test('one publication subscribes directly while several retain every named destination', () => {
  assert.equal(elements(render(), 'summary').length, 0);
  const second = { ...publication, name: 'Second Journal', url: 'https://second.substack.com/p/issue' };
  const html = render({ publications: [publication, second] });
  const summaries = elements(html, 'summary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.attribute('aria-label'), 'Choose a publication by Alex Builder to subscribe to');
  const signupLinks = elements(html, 'a').filter(link => link.attribute('href')?.endsWith('/subscribe'));
  assert.deepEqual(signupLinks.map(link => link.attribute('href')), ['https://tools.example.test/subscribe', 'https://second.substack.com/subscribe']);
  assert.ok(signupLinks[0]?.content.includes(publication.name));
  assert.ok(signupLinks[1]?.content.includes(second.name));
  assert.equal(elements(html, 'button').filter(button => button.attribute('aria-label')?.startsWith('Copy ')).length, 3);
});

test('long names and full descriptions remain available without information popup controls', () => {
  const name = 'Alexandra Lindstrom-Christiansen and the Independent Software Workshop';
  const pubName = 'Building Better Tools for Writers and Independent Software Makers';
  const description = 'A longer biography with enough words for multiple lines. '.repeat(12);
  const heroText = 'A longer publication description that must remain independently readable. '.repeat(12);
  const html = render({ name, username: 'alexandra-lindstrom-christiansen', description, publications: [{ ...publication, name: pubName, heroText }] });
  assert.ok(elements(html, 'a').some(link => link.attribute('href') === profile.profileUrl && link.content.includes(name)));
  assert.ok(elements(html, 'a').some(link => link.attribute('href') === publication.url && link.content.includes(pubName)));
  assert.ok(html.includes('@alexandra-lindstrom-christiansen'));
  const paragraphs = elements(html, 'p');
  assert.equal(paragraphs.find(paragraph => paragraph.content === description)?.attribute('class'), 'clamped-copy');
  assert.equal(paragraphs.find(paragraph => paragraph.content === heroText)?.attribute('class'), 'clamped-copy');
  assert.doesNotMatch(html, /<dialog\b|role="(?:dialog|tooltip)"|aria-label="Preview /);
  assert.doesNotMatch(html, /aria-expanded="true"/);
});

test('missing images and publication descriptions retain useful fallback content', () => {
  const html = render({ publications: [{ ...publication, heroText: null }] });
  assert.doesNotMatch(html, /<img\b/);
  assert.match(html, /No publication description available\./);
  const withImages = render({ avatarUrl: 'https://images.example.test/avatar.webp', publications: [{ ...publication, imageUrl: 'https://images.example.test/logo.webp' }] });
  const images = [...withImages.matchAll(/<img\b[^>]*>/g)].map(match => match[0]);
  assert.equal(images.length, 2);
  for (const image of images) {
    assert.match(image, /loading="lazy"/);
    assert.match(image, /decoding="async"/);
    assert.match(image, /referrerPolicy="no-referrer"/);
    assert.match(image, /alt=""/);
  }
});

test('unusable message identity still links safely to the profile', () => {
  const html = render({ id: '0' });
  const fallback = elements(html, 'a').find(link => link.attribute('aria-label')?.startsWith('Open Alex Builder&#x27;s profile to message'));
  assert.equal(fallback?.attribute('href'), profile.profileUrl);
});
