// VERIFIED: test/mime.test.ts shows lookup equals mime-types 3.0.2 lookup for every mime-db 1.54.0 extension. The table is
// precomputed by scripts/mime-table.ts: mime-db's full database was 41% of the minified browser bundle, and mime-types'
// entry module requires Node's path.
import { posix } from '#host';
import { types } from './mime-table.ts';

/** The content type for a file name or extension, or false when mime-db has none. */
export function lookup(name: string): string | false {
  const extension = posix.extname('x.' + name).toLowerCase().slice(1);
  return (extension && types[extension]) || false;
}
