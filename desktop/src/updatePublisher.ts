import { createRequire } from 'node:module';
import { requirePublisher } from './updateFeed.ts';

// Use the exact YAML parser shipped with electron-updater, including when
// its dependencies are nested. Both checks must agree on publisherName.
const updater = createRequire(import.meta.url).resolve('electron-updater');
const { load } = createRequire(updater)('js-yaml');
export function verifyUpdatePublisher(source: string) {
  return requirePublisher(load(source)?.publisherName);
}
