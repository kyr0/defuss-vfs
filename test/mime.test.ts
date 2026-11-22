// lookup against mime-types itself, whose table src/mime-table.ts precomputes: after a mime-db or mime-types upgrade
// this fails until `npm run mime-table` regenerates the table.
import assert from 'node:assert/strict';
import test from 'node:test';
import db from 'mime-db';
import mimeTypes from 'mime-types';
import { lookup } from '../src/mime.ts';

test('lookup matches mime-types for every mime-db extension, path and non-extension name', () => {
  const extensions = [...new Set(Object.values(db).flatMap((entry) => entry.extensions ?? []))];
  const names = [
    ...extensions,
    ...extensions.map((x) => 'dir.d/File.' + x.toUpperCase()),
    '',
    'noext',
    '.hidden',
    'a.',
    'a.tar.gz',
    'x.constructor',
    'toString',
    '__proto__',
    'x.hasOwnProperty',
  ];
  for (const name of names) assert.equal(lookup(name), mimeTypes.lookup(name), name);
});
