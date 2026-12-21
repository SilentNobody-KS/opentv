import assert from 'node:assert/strict';
import test from 'node:test';
import { extractFirstUrl, validateVideo } from '../web/src/components/remake/adapt-input.ts';
import { clearSourceDraft, sourceDraftStore } from '../web/src/components/remake/source-draft.ts';
import { localPreferences } from '../web/src/store/preferences.ts';
import { zh } from '../web/src/i18n/zh.ts';
import { en } from '../web/src/i18n/en.ts';

test('extract a video link from share text and ignore surrounding punctuation', () => {
  assert.equal(extractFirstUrl('分享【https://example.org/v?id=7】。'), 'https://example.org/v?id=7');
  assert.equal(extractFirstUrl('missing scheme'), null);
  assert.equal(extractFirstUrl('https://'), null);
  assert.equal(extractFirstUrl('https://example.org/' + 'a'.repeat(8000)), null);
});

test('validate the uploaded file before hashing or submission', () => {
  const limit = 500 * 1024 * 1024;
  for (const ext of ['MP4', 'mov', 'm4v', 'webm', 'mkv']) {
    assert.equal(validateVideo({ name: 'clip.' + ext, size: limit }), null);
  }
  assert.equal(validateVideo({ name: 'clip.mp4', size: limit + 1 }), 'tooLarge');
  assert.equal(validateVideo({ name: 'clip.mov', size: 0 }), 'emptyFile');
  assert.equal(validateVideo({ name: 'clip.mp4.pdf', size: 1 }), 'invalidFile');
});

test('both studio locales offer the same fields and interpolation parameters', () => {
  const placeholders = (copy: object) => JSON.stringify(copy).match(/\{\w+\}/g)?.sort();
  const source = zh.remake.studio;
  const translation = en.remake.studio;
  assert.deepEqual(Object.keys(translation).sort(), Object.keys(source).sort());
  assert.deepEqual(Object.keys(translation.kind).sort(), Object.keys(source.kind).sort());
  assert.deepEqual(Object.keys(translation.linkErrors).sort(), Object.keys(source.linkErrors).sort());
  for (const key of Object.keys(source) as Array<keyof typeof source>) {
    assert.deepEqual(placeholders({ text: translation[key] }), placeholders({ text: source[key] }), key);
  }
});

test('source drafts share the home storage adapter but stay separate by workspace and source', () => {
  const values = new Map<string, string>();
  const preferences = () => localPreferences({
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
  });
  const storage = preferences();
  storage.set('homeDraft.one', 'home prompt');
  const draft = sourceDraftStore(storage, 'one', true);
  draft.setState({ sourceTab: 'story', storyTitle: 'Title', storyText: '  first\n', videoUrl: 'share text' });
  const submitted = draft.getState();
  draft.setState({ storyText: 'second', sourceTab: 'link' });
  clearSourceDraft(draft, submitted);
  assert.equal(draft.getState().storyText, 'second');
  clearSourceDraft(draft, draft.getState());
  assert.equal(draft.getState().videoUrl, '');
  assert.equal(sourceDraftStore(preferences(), 'one', true).getState().storyText, 'second');
  assert.equal(sourceDraftStore(storage, 'two', true).getState().storyText, '');
  assert.equal(storage.get('homeDraft.one'), 'home prompt');
});

test('source drafts survive navigation when browser storage is damaged or unavailable', () => {
  const storage = {
    get: () => '{',
    set() { throw new Error('quota exceeded'); },
  };
  const draft = sourceDraftStore(storage, 'local', true);
  assert.equal(draft.getState().sourceTab, 'link');
  draft.setState({ sourceTab: 'story', storyTitle: 'Only title' });
  const reopened = sourceDraftStore(storage, 'local', true);
  assert.equal(reopened.getState().storyTitle, 'Only title');
  clearSourceDraft(reopened, reopened.getState());
  assert.equal(reopened.getState().storyTitle, '');
  assert.equal(reopened.getState().sourceTab, 'story');
});

test('retired sample tab restores the link composer while preserving old story and link drafts', () => {
  const values = new Map<string, string>();
  const prefs = localPreferences({
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
  });
  prefs.set('homeDraft.adapt.legacy', JSON.stringify({
    sourceTab: 'sample', sampleId: 'old', videoUrl: 'old link', storyText: 'draft',
  }));
  const draft = sourceDraftStore(prefs, 'legacy', true);
  assert.deepEqual(draft.getState(), { sourceTab: 'link', storyTitle: '', videoUrl: 'old link', storyText: 'draft' });
});
