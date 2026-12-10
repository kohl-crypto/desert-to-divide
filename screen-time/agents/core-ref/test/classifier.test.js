import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyApp, classifyDay, normalizeAppId, isNeverUpload } from '../src/classifier.js';
import { catalogs, mapping } from '../testkit/helpers.js';

const ctx = (platform, o = {}) => ({ platform, mapping: mapping(platform), ...catalogs({ platform, ...o }) .categories && { catalog: catalogs({ platform, ...o }).categories, neverUpload: catalogs({ platform, ...o }).neverUpload } });

test('never-upload apps are dropped entirely in both modes (identity and time)', () => {
  const c = ctx('android', { never: ['org.example.helpline'], apps: { 'org.example.helpline': 'other' } });
  for (const mode of ['category', 'app']) assert.deepEqual(classifyApp({ ...c, mode, appId: 'org.example.helpline' }), { drop: true });
  assert.deepEqual(classifyApp({ ...c, mode: 'category', appId: 'ORG.Example.Helpline' }), { drop: true }, 'case-insensitive');
  const day = classifyDay({ 'org.example.helpline': 600000, 'com.x': 60000 }, {}, { ...c, mode: 'category' });
  assert.deepEqual([...day.keys()], ['other'], 'helpline time vanishes from every total');
  assert.equal(day.get('other').ms, 60000);
});

test('category mode: catalog wins, then OS hint through the mapping table, unlisted is other', () => {
  const c = ctx('android', { apps: { 'com.example.testgame': 'games' } });
  const k = (appId, osCategory) => classifyApp({ ...c, mode: 'category', appId, osCategory }).key;
  assert.equal(k('com.example.testgame', 'UNDEFINED'), 'games', 'catalog beats the hint');
  assert.equal(k('com.unknown', 'VIDEO'), 'video', 'hint maps to a key');
  assert.equal(k('com.unknown', 'UNDEFINED'), 'other');
  assert.equal(k('com.unknown', 'NEWS'), 'other', 'hint with no home in the nine keys');
  assert.equal(k('com.unknown', 'SOMETHING_NEW'), 'other');
  assert.equal(k('com.unknown', undefined), 'other');
});

test('app mode: listed apps are named (with label), unlisted apps become _other with no label (D29)', () => {
  const c = ctx('android', { apps: { 'com.example.testgame': 'games' } });
  assert.deepEqual(classifyApp({ ...c, mode: 'app', appId: 'com.example.testgame', label: 'Test Game', osCategory: 'GAME' }), { key: 'com.example.testgame', label: 'Test Game' });
  assert.deepEqual(classifyApp({ ...c, mode: 'app', appId: 'com.unlisted', label: 'Secret Diary', osCategory: 'GAME' }), { key: '_other' });
  assert.equal(classifyApp({ ...c, mode: 'app', appId: 'com.example.testgame', label: 'x'.repeat(100) }).label.length, 60);
});

test('windows ids are lowercase executable names without the path; mapping is other', () => {
  assert.equal(normalizeAppId('windows', 'C:\\Games\\Test.EXE'), 'test.exe');
  const c = ctx('windows', { apps: { 'test.exe': 'games' }, never: ['helpline.exe'] });
  assert.equal(classifyApp({ ...c, mode: 'category', appId: 'C:\\Games\\Test.EXE' }).key, 'games');
  assert.equal(classifyApp({ ...c, mode: 'category', appId: 'notepad.exe' }).key, 'other');
  assert.ok(isNeverUpload('windows', 'D:\\x\\HELPLINE.exe', c.neverUpload));
});

test('mapping files: versioned, flagged unverified, values are only the nine keys', async () => {
  const { CATEGORY_KEYS } = await import('../src/classifier.js');
  for (const p of ['android', 'windows', 'macos']) {
    const m = mapping(p);
    assert.ok(m.version && m.unverified && /PROPOSAL/.test(m.status), p);
    assert.equal(m.default, 'other');
    for (const v of Object.values(m.map)) assert.ok(CATEGORY_KEYS.includes(v), `${p}: ${v}`);
  }
  assert.deepEqual(mapping('windows').map, {});
  assert.equal(mapping('android').map.UNDEFINED, 'other');
  assert.equal(mapping('macos').map['public.app-category.games'], 'games');
});
