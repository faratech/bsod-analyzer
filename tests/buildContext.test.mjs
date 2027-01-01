// The build and deploy contexts hold only what the image needs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const read = name => fs.readFile(new URL(`../${name}`, import.meta.url), 'utf8');

test('git submodules stay out of the Docker and Cloud Build contexts', async () => {
  const submodules = [...(await read('.gitmodules')).matchAll(/^\s*path = (.+)$/gm)].map(match => match[1].trim());
  assert.ok(submodules.includes('windbg-server'), `${submodules}`);
  for (const file of ['.dockerignore', '.gcloudignore']) {
    const patterns = (await read(file)).split(/\r?\n/).map(line => line.trim());
    for (const path of submodules) assert.ok(patterns.includes(`${path}/`), `${file} must list ${path}/`);
  }
});
