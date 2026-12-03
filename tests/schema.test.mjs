import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateManifest } from '../scripts/schema.mjs';

const draft = {
  schemaVersion: 1,
  slug: 'game-template',
  status: 'draft',
  title: 'Your game title',
  shortDescription: 'A short invitation to play.',
  description: 'Describe the player, goal, and main challenge.',
  primaryCategory: 'Casual',
  categories: ['Casual'],
  dimension: '2D',
  controls: ['Describe keyboard controls.', 'Describe touch controls.'],
  languages: 'English',
  saveNote: 'Describe what is saved locally.',
  coverAlt: 'Describe the game cover.',
  accent: 'lime',
  startQuery: '',
  featured: false,
  showSource: false,
  supportedDevices: ['desktop', 'mobile'],
};

test('new template repositories stay drafts until the owner fills their slug', () => {
  assert.equal(validateManifest(draft, 'new-game').status, 'draft');
  assert.throws(() => validateManifest({ ...draft, status: 'published' }, 'new-game'), /slug/);
  assert.equal(validateManifest({ ...draft, slug: 'new-game', status: 'published' }, 'new-game').slug, 'new-game');
});

test('invalid metadata and address overrides cannot enter the catalog', () => {
  for (const patch of [{ schemaVersion: 2 }, { status: 'ready' }, { title: '' }, { categories: [] }, { dimension: '4D' }, { accent: 'blue' }, { featured: 'true' }, { startQuery: '//other.example' }]) {
    assert.throws(() => validateManifest({ ...draft, ...patch }));
  }
});

test('device declarations accept supported targets and reject invalid lists', () => {
  for (const supportedDevices of [['desktop'], ['desktop', 'mobile']]) assert.doesNotThrow(() => validateManifest({ ...draft, supportedDevices }));
  for (const supportedDevices of [[], ['console'], ['desktop', 'desktop'], 'desktop']) assert.throws(() => validateManifest({ ...draft, supportedDevices }), /supportedDevices/);
});

test('legacy manifests without supportedDevices stay valid', () => {
  const { supportedDevices, ...legacy } = draft;
  assert.doesNotThrow(() => validateManifest(legacy));
});

test('optional published version and commit enforce SemVer and full hex SHA', () => {
  for (const version of ['0.0.0', '1.2.3', '1.2.3-rc.1+build.007', '1.2.3-0', '1.2.3-01a']) {
    assert.doesNotThrow(() => validateManifest({ ...draft, version }));
  }
  for (const version of [null, 123, '', 'v1.2.3', '1.2', '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-rc.01', '1.2.3-', '1.2.3+', '1.2.3-a..b', '1.2.3\n']) {
    assert.throws(() => validateManifest({ ...draft, version }), /version/);
  }
  for (const commit of ['a'.repeat(40), 'ABCDEF0123'.repeat(4)]) {
    assert.doesNotThrow(() => validateManifest({ ...draft, commit }));
  }
  for (const commit of [null, 123, '', 'a'.repeat(7), 'a'.repeat(39), 'a'.repeat(41), 'g'.repeat(40), 'a'.repeat(39) + '\n']) {
    assert.throws(() => validateManifest({ ...draft, commit }), /commit/);
  }
  assert.doesNotThrow(() => validateManifest(draft));
});

test('optional cloudSaves accepts booleans, defaults when absent, and rejects non-booleans', () => {
  assert.doesNotThrow(() => validateManifest(draft));
  for (const cloudSaves of [true, false]) {
    assert.doesNotThrow(() => validateManifest({ ...draft, cloudSaves }));
  }
  for (const cloudSaves of ['false', 'true', 1, 0, null, {}]) {
    assert.throws(() => validateManifest({ ...draft, cloudSaves }), /cloudSaves/);
  }
});

test('optional cloudSaveKeys accepts 1-20 exact or trailing-* prefix strings and rejects invalid patterns', () => {
  const validLists = [
    ['missileCommand'],
    ['k'],
    ['k*'],
    ['missileCommand', 'littlejs.global', 'tiny-town-merge:*'],
    ['a'.repeat(128)],
    ['a'.repeat(127) + '*'],
    Array.from({ length: 20 }, (_, i) => `key-${i}`),
  ];
  for (const cloudSaveKeys of validLists) {
    assert.doesNotThrow(() => validateManifest({ ...draft, cloudSaveKeys }));
  }
  assert.doesNotThrow(() => validateManifest({ ...draft, cloudSaves: false, cloudSaveKeys: ['missileCommand'] }));

  const invalidLists = [
    null,
    'missileCommand',
    {},
    123,
    [],
    Array.from({ length: 21 }, (_, i) => `key-${i}`),
    [123],
    [null],
    [''],
    ['*'],
    ['*foo'],
    ['foo*bar'],
    ['foo**'],
    ['foo*bar*'],
    ['a'.repeat(129)],
    ['a'.repeat(128) + '*'],
  ];
  for (const cloudSaveKeys of invalidLists) {
    assert.throws(() => validateManifest({ ...draft, cloudSaveKeys }), /cloudSaveKeys/);
  }
});
