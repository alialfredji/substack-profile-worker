// Version-checked transport hooks: observe every response, including protected
// session bootstrap and the final 429. Queue retries own backoff in this app.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.resolve('@alialf/substack-api')));
const version = JSON.parse(readFileSync(join(root, '../package.json'), 'utf8')).version;
if (version !== '0.2.2') throw new Error('Review the Substack transport patch before upgrading the SDK.');
const marker = '// profile-worker transport hooks v1';
function patch(file, changes) {
  const path = join(root, file);
  let text = readFileSync(path, 'utf8');
  if (text.includes(marker)) return;
  for (const [before, after] of changes) {
    if (!text.includes(before)) throw new Error(`Substack patch no longer applies: ${file}`);
    text = text.replace(before, after);
  }
  writeFileSync(path, marker + '\n' + text);
}
patch('client/config.js', [['return {\n        cookie:', 'return {\n        transportHooks: overrides.transportHooks,\n        cookie:']]);
const hooks = `\n    transportHooks?: {\n        beforeRequest(signal?: AbortSignal | null): Promise<void>;\n        afterResponse(response: Response): Promise<void>;\n    };`;
patch('client/config.d.ts', [
  ['export interface SubstackClientConfig {', 'export interface SubstackClientConfig {' + hooks],
  ['export interface ResolvedConfig {', 'export interface ResolvedConfig {' + hooks],
]);
patch('client/http.js', [
  ['await fetchImpl(url, init)', 'await this.observedFetch(fetchImpl, url, init)'],
  ['await session.fetch(url, init)', 'await this.observedFetch(session.fetch.bind(session), url, init)'],
  ['response = await session.fetch(url, init)', 'response = await this.observedFetch(session.fetch.bind(session), url, init)'],
  ['await session.fetch(`${this.config.baseUrl}/`, { signal })',
    'await this.observedFetch(session.fetch.bind(session), `${this.config.baseUrl}/`, { signal })'],
  ['    async fetchOnce(url, options) {', `    async observedFetch(fetcher, url, init) {
        await this.config.transportHooks?.beforeRequest(init.signal);
        const response = await fetcher(url, init);
        try {
            await this.config.transportHooks?.afterResponse(response);
            return response;
        } catch (error) {
            try { await response.body?.cancel(); } catch {}
            throw error;
        }
    }
    async fetchOnce(url, options) {`],
]);
console.log('Substack transport hooks verified (0.2.2).');
