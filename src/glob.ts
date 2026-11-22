// Adapted from Node.js v24.22.3 lib/internal/fs/glob.js (MIT).
// The async walker operates entirely on the mounted namespace. See docs/NOTICE.md.
import {
  Minimatch,
  GLOBSTAR,
  type MinimatchOptions,
  type ParseReturnFiltered,
} from 'minimatch';
import { fileURLToPath, posix as path } from '#host';
import { Dirent, invalid, type Stats } from './posix.ts';
const { join, dirname, basename } = path;
const resolve = (...parts: string[]) => path.resolve('/', ...parts);
function validateStrings(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || !value.every((p) => typeof p === 'string'))
    throw invalid('expected an array of strings');
}
function createMatcher(pattern: string, options: MinimatchOptions = {}) {
  const opts = {
    __proto__: null,
    nocase: false,
    windowsPathsNoEscape: true,
    nonegate: true,
    nocomment: true,
    optimizationLevel: 2,
    platform: 'linux' as const,
    nocaseMagicOnly: true,
    ...options,
  };
  return new Minimatch(pattern, opts);
}
/** The namespace calls the walker makes. */
export interface GlobFs {
  lstat(p: string): Promise<Stats>;
  stat(p: string): Promise<Stats>;
  realpath(p: string): Promise<string | Buffer>;
  readdir(p: string, o: { withFileTypes: true }): Promise<unknown[]>;
}
export interface GlobOptions {
  cwd?: string | URL;
  exclude?: string[] | ((value: Dirent | string) => boolean);
  followSymlinks?: boolean;
  withFileTypes?: boolean;
}
type Element = ParseReturnFiltered;
type StatEntry = Dirent | null;

class Cache {
  fs: GlobFs;
  constructor(fs: GlobFs) {
    this.fs = fs;
  }
  #cache = new Map<string, Set<string>>();
  #statsCache = new Map<string, Promise<StatEntry> | StatEntry>();
  #followStatsCache = new Map<string, Promise<Stats | null>>();
  #readdirCache = new Map<string, Promise<Dirent[]>>();
  #realpathCache = new Map<string, Promise<string | Buffer | null>>();

  stat(path: string): Promise<StatEntry> | StatEntry {
    const cached = this.#statsCache.get(path);
    if (cached) {
      return cached;
    }
    const promise = this.fs.lstat(path).then(
      (s) => new Dirent(basename(path), dirname(path), s.mode),
      () => null,
    );
    this.#statsCache.set(path, promise);
    return promise;
  }
  followStat(path: string): Promise<Stats | null> {
    const cached = this.#followStatsCache.get(path);
    if (cached) {
      return cached;
    }
    const promise = this.fs.stat(path).catch(() => null);
    this.#followStatsCache.set(path, promise);
    return promise;
  }
  realpath(path: string): Promise<string | Buffer | null> {
    const cached = this.#realpathCache.get(path);
    if (cached) {
      return cached;
    }
    const promise = this.fs.realpath(path).catch(() => null);
    this.#realpathCache.set(path, promise);
    return promise;
  }
  addToStatCache(path: string, val: Dirent): void {
    this.#statsCache.set(path, val);
  }
  async readdir(path: string): Promise<Dirent[]> {
    const cached = this.#readdirCache.get(path);
    if (cached) {
      return cached;
    }
    const promise = this.fs
      .readdir(path, { withFileTypes: true })
      .then((entries) => entries as Dirent[])
      .catch((): Dirent[] => []);
    this.#readdirCache.set(path, promise);
    return promise;
  }
  add(path: string, pattern: Pattern): boolean {
    let cache = this.#cache.get(path);
    if (!cache) {
      cache = new Set();
      this.#cache.set(path, cache);
    }
    const originalSize = cache.size;
    pattern.indexes.forEach((index) => cache.add(pattern.cacheKey(index)));
    return cache.size !== originalSize + pattern.indexes.size;
  }
  seen(path: string, pattern: Pattern, index: number): boolean | undefined {
    return this.#cache.get(path)?.has(pattern.cacheKey(index));
  }
}

class Pattern {
  #pattern: Element[];
  #globStrings: string[];
  indexes: Set<number>;
  symlinks: Set<number>;
  realpaths: Set<string | Buffer>;
  last: number;

  constructor(
    pattern: Element[],
    globStrings: string[],
    indexes: Set<number>,
    symlinks: Set<number>,
    realpaths = new Set<string | Buffer>(),
  ) {
    this.#pattern = pattern;
    this.#globStrings = globStrings;
    this.indexes = indexes;
    this.symlinks = symlinks;
    this.realpaths = realpaths;
    this.last = pattern.length - 1;
  }

  isLast(isDirectory: boolean): boolean {
    return (
      this.indexes.has(this.last) ||
      (this.at(-1) === '' &&
        isDirectory &&
        this.indexes.has(this.last - 1) &&
        this.at(-2) === GLOBSTAR)
    );
  }
  isFirst(): boolean {
    return this.indexes.has(0);
  }
  get hasSeenSymlinks(): boolean {
    return Array.from(this.indexes).some((i) => !this.symlinks.has(i));
  }
  at(index: number): Element | undefined {
    return this.#pattern.at(index);
  }
  child(
    indexes: Set<number>,
    symlinks = new Set<number>(),
    realpaths = this.realpaths,
  ): Pattern {
    return new Pattern(
      this.#pattern,
      this.#globStrings,
      indexes,
      symlinks,
      realpaths,
    );
  }
  test(index: number, path: string): boolean {
    if (index > this.#pattern.length) {
      return false;
    }
    const pattern = this.#pattern[index];
    if (pattern === GLOBSTAR) {
      return true;
    }
    if (typeof pattern === 'string') {
      return pattern === path;
    }
    if (typeof pattern?.test === 'function') {
      return pattern.test(path);
    }
    return false;
  }

  cacheKey(index: number): string {
    let key = '';
    for (let i = index; i < this.#globStrings.length; i++) {
      key += this.#globStrings[i];
      if (i !== this.#globStrings.length - 1) {
        key += '/';
      }
    }
    return key;
  }
}

// Node's walker subclasses Set and changes add's return type; a wrapper keeps the same has/add contract.
class ResultSet {
  #values = new Set<string>();
  #root = '.';
  #isExcluded: (value: string) => boolean = () => false;

  setup(root: string, isExcludedFn: (value: string) => boolean): void {
    this.#root = root;
    this.#isExcluded = isExcludedFn;
  }

  has(value: string): boolean {
    return this.#values.has(value);
  }

  add(value: string): boolean {
    if (this.#isExcluded(resolve(this.#root, value))) {
      return false;
    }
    this.#values.add(value);
    return true;
  }
}

interface QueueItem {
  path: string;
  patterns: Pattern[];
}
export class Glob {
  #root: string;
  #exclude?: (value: Dirent | string) => boolean;
  #cache: Cache;
  #results = new ResultSet();
  #queue: QueueItem[] = [];
  #subpatterns = new Map<string, Pattern[]>();
  #patterns: Pattern[];
  #withFileTypes: boolean;
  #followSymlinks = false;
  #isExcluded: (value: string) => boolean = () => false;
  matchers: Minimatch[];
  constructor(fs: GlobFs, pattern: unknown, options: GlobOptions = {}) {
    this.#cache = new Cache(fs);
    if (!options || typeof options !== 'object')
      throw invalid('options must be an object');
    const { exclude, cwd, followSymlinks, withFileTypes } = options;
    this.#root = cwd instanceof URL ? fileURLToPath(cwd) : (cwd ?? '/');
    if (followSymlinks != null) {
      if (typeof followSymlinks !== 'boolean')
        throw invalid('followSymlinks must be boolean');
      this.#followSymlinks = followSymlinks;
    }
    this.#withFileTypes = !!withFileTypes;
    if (exclude != null) {
      if (typeof exclude !== 'function') validateStrings(exclude);
      if (Array.isArray(exclude)) {
        // Convert the path part of exclude patterns to absolute paths for
        // consistent comparison before instantiating matchers.
        const matchers = exclude
          .map((pattern) => resolve(this.#root, pattern))
          // Exclude matching is a pure string comparison with no filesystem
          // lookups, so unlike include patterns, literal patterns must also
          // match case-insensitively on case-insensitive platforms.
          .map((pattern) => createMatcher(pattern, { nocaseMagicOnly: false }));
        this.#isExcluded = (value) =>
          matchers.some((matcher) => matcher.match(value));
        this.#results.setup(this.#root, this.#isExcluded);
      } else {
        this.#exclude = exclude;
      }
    }
    let patterns: string[];
    if (typeof pattern === 'object') {
      validateStrings(pattern);
      patterns = pattern;
    } else {
      validateStrings([pattern]);
      patterns = [pattern as string];
    }
    this.matchers = patterns.map((pattern) => createMatcher(pattern));
    this.#patterns = this.matchers.flatMap((matcher) =>
      matcher.set.map(
        (pattern, i) =>
          new Pattern(
            pattern,
            matcher.globParts[i],
            new Set<number>().add(0),
            new Set(),
          ),
      ),
    );
  }

  async #isDirectory(
    path: string,
    stat: StatEntry,
    pattern: Pattern,
  ): Promise<boolean> {
    if (stat?.isDirectory()) {
      return true;
    }
    if (!stat?.isSymbolicLink()) {
      return false;
    }
    if (this.#followSymlinks) {
      return !!(await this.#cache.followStat(path))?.isDirectory();
    }
    return pattern.hasSeenSymlinks;
  }
  async #nextRealpaths(
    path: string,
    isDirectory: boolean,
    pattern: Pattern,
  ): Promise<Set<string | Buffer>> {
    if (!this.#followSymlinks || !isDirectory) {
      return pattern.realpaths;
    }
    const real = await this.#cache.realpath(path);
    if (real === null) {
      return pattern.realpaths;
    }
    const realpaths = new Set(pattern.realpaths);
    realpaths.add(real);
    return realpaths;
  }
  async #isCyclic(
    path: string,
    isDirectory: boolean,
    pattern: Pattern,
  ): Promise<boolean> {
    if (!this.#followSymlinks || !isDirectory) {
      return false;
    }
    const real = await this.#cache.realpath(path);
    return real !== null && pattern.realpaths.has(real);
  }
  async #addSubpattern(path: string, pattern: Pattern): Promise<void> {
    if (this.#isExcluded(path)) {
      return;
    }
    const fullpath = resolve(this.#root, path);

    // If path is a directory, add trailing slash and test patterns again.
    if (
      this.#isExcluded(`${fullpath}/`) &&
      (await this.#cache.stat(fullpath))?.isDirectory()
    ) {
      return;
    }

    if (this.#exclude) {
      if (this.#withFileTypes) {
        const stat = await this.#cache.stat(fullpath);
        if (stat !== null) {
          if (this.#exclude(stat)) {
            return;
          }
        }
      } else if (this.#exclude(path)) {
        return;
      }
    }
    if (!this.#subpatterns.has(path)) {
      this.#subpatterns.set(path, [pattern]);
    } else {
      this.#subpatterns.get(path)?.push(pattern);
    }
  }
  async *glob(): AsyncGenerator<string | Dirent | null> {
    this.#queue.push({ path: '.', patterns: this.#patterns });
    while (this.#queue.length > 0) {
      const item = this.#queue.pop() as QueueItem;
      for (let i = 0; i < item.patterns.length; i++) {
        yield* this.#iterateSubpatterns(item.path, item.patterns[i]);
      }
      this.#subpatterns.forEach((patterns, path) =>
        this.#queue.push({ path, patterns }),
      );
      this.#subpatterns.clear();
    }
  }
  async *#iterateSubpatterns(
    path: string,
    pattern: Pattern,
  ): AsyncGenerator<string | Dirent | null> {
    const seen = this.#cache.add(path, pattern);
    if (seen) {
      return;
    }
    const fullpath = resolve(this.#root, path);
    const stat = await this.#cache.stat(fullpath);
    const last = pattern.last;
    const isDirectory = await this.#isDirectory(fullpath, stat, pattern);
    const isLast = pattern.isLast(isDirectory);
    const isFirst = pattern.isFirst();

    if (this.#isExcluded(fullpath)) {
      return;
    }
    if (isFirst && pattern.at(0) === '') {
      // Absolute path, go to root
      await this.#addSubpattern('/', pattern.child(new Set<number>().add(1)));
      return;
    }
    if (isFirst && pattern.at(0) === '..') {
      // Start with .., go to parent
      await this.#addSubpattern('../', pattern.child(new Set<number>().add(1)));
      return;
    }
    if (isFirst && pattern.at(0) === '.') {
      // Start with ., proceed
      await this.#addSubpattern('.', pattern.child(new Set<number>().add(1)));
      return;
    }

    const final = pattern.at(-1);
    if (isLast && typeof final === 'string') {
      // Add result if it exists
      const p = final;
      const stat = await this.#cache.stat(join(fullpath, p));
      if (stat && (p || isDirectory)) {
        const result = join(path, p);
        if (!this.#results.has(result)) {
          if (this.#results.add(result)) {
            yield this.#withFileTypes ? stat : result;
          }
        }
      }
      if (pattern.indexes.size === 1 && pattern.indexes.has(last)) {
        return;
      }
    } else if (
      isLast &&
      final === GLOBSTAR &&
      (path !== '.' || pattern.at(0) === '.' || (last === 0 && stat))
    ) {
      // If pattern ends with **, add to results
      // if path is ".", add it only if pattern starts with "." or pattern is exactly "**"
      if (!this.#results.has(path)) {
        if (this.#results.add(path)) {
          yield this.#withFileTypes ? stat : path;
        }
      }
    }

    if (
      !isDirectory ||
      (await this.#isCyclic(fullpath, isDirectory, pattern))
    ) {
      return;
    }

    const nextRealpaths = await this.#nextRealpaths(
      fullpath,
      isDirectory,
      pattern,
    );

    let children: Dirent[];
    const firstPattern =
      pattern.indexes.size === 1 &&
      pattern.at(pattern.indexes.values().next().value as number);
    if (typeof firstPattern === 'string') {
      const stat = await this.#cache.stat(join(fullpath, firstPattern));
      if (stat) {
        stat.name = firstPattern;
        children = [stat];
      } else {
        return;
      }
    } else {
      children = await this.#cache.readdir(fullpath);
    }

    for (let i = 0; i < children.length; i++) {
      const entry = children[i];
      const entryPath = join(path, entry.name);
      const entryFullpath = join(fullpath, entry.name);
      this.#cache.addToStatCache(entryFullpath, entry);
      const entryIsDirectory =
        entry.isDirectory() ||
        (this.#followSymlinks &&
          entry.isSymbolicLink() &&
          !!(await this.#cache.followStat(entryFullpath))?.isDirectory());

      const subPatterns = new Set<number>();
      const nSymlinks = new Set<number>();
      for (const index of pattern.indexes) {
        // For each child, check potential patterns
        const current = pattern.at(index);
        const nextIndex = index + 1;
        const next = pattern.at(nextIndex);
        const fromSymlink =
          !this.#followSymlinks && pattern.symlinks.has(index);

        if (current === GLOBSTAR) {
          const isDot = entry.name[0] === '.';
          const nextMatches = pattern.test(nextIndex, entry.name);

          let nextNonGlobIndex = nextIndex;
          while (pattern.at(nextNonGlobIndex) === GLOBSTAR) {
            nextNonGlobIndex++;
          }

          const matchesDot =
            isDot && pattern.test(nextNonGlobIndex, entry.name);

          if (
            (isDot && !matchesDot) ||
            (this.#exclude &&
              this.#exclude(this.#withFileTypes ? entry : entry.name))
          ) {
            continue;
          }
          if (!fromSymlink && entryIsDirectory) {
            // If directory, add ** to its potential patterns
            subPatterns.add(index);
          } else if (!fromSymlink && index === last) {
            // If ** is last, add to results
            if (!this.#results.has(entryPath) && this.#results.add(entryPath)) {
              yield this.#withFileTypes ? entry : entryPath;
            }
          }

          // Any pattern after ** is also a potential pattern
          // so we can already test it here
          if (nextMatches && nextIndex === last && !isLast) {
            // If next pattern is the last one, add to results
            if (!this.#results.has(entryPath) && this.#results.add(entryPath)) {
              yield this.#withFileTypes ? entry : entryPath;
            }
          } else if (nextMatches && entryIsDirectory) {
            // Pattern matched, meaning two patterns forward
            // are also potential patterns
            // e.g **/b/c when entry is a/b - add c to potential patterns
            subPatterns.add(index + 2);
          }
          if (
            (nextMatches || pattern.at(0) === '.') &&
            entryIsDirectory &&
            !fromSymlink
          ) {
            // If pattern after ** matches, or pattern starts with "."
            // and entry is a directory, add to potential patterns
            subPatterns.add(nextIndex);
          }

          if (!this.#followSymlinks && entry.isSymbolicLink()) {
            nSymlinks.add(index);
          }

          if (next === '..' && entryIsDirectory) {
            // In case pattern is "**/..",
            // both parent and current directory should be added to the queue
            // if this is the last pattern, add to results instead
            const parent = join(path, '..');
            if (nextIndex < last) {
              if (
                !this.#subpatterns.has(path) &&
                !this.#cache.seen(path, pattern, nextIndex + 1)
              ) {
                this.#subpatterns.set(path, [
                  pattern.child(new Set<number>().add(nextIndex + 1)),
                ]);
              }
              if (
                !this.#subpatterns.has(parent) &&
                !this.#cache.seen(parent, pattern, nextIndex + 1)
              ) {
                this.#subpatterns.set(parent, [
                  pattern.child(new Set<number>().add(nextIndex + 1)),
                ]);
              }
            } else {
              if (!this.#cache.seen(path, pattern, nextIndex)) {
                this.#cache.add(
                  path,
                  pattern.child(new Set<number>().add(nextIndex)),
                );
                if (!this.#results.has(path)) {
                  if (this.#results.add(path)) {
                    yield this.#withFileTypes
                      ? await this.#cache.stat(fullpath)
                      : path;
                  }
                }
              }
              if (
                !this.#cache.seen(path, pattern, nextIndex) ||
                !this.#cache.seen(parent, pattern, nextIndex)
              ) {
                this.#cache.add(
                  parent,
                  pattern.child(new Set<number>().add(nextIndex)),
                );
                if (!this.#results.has(parent)) {
                  if (this.#results.add(parent)) {
                    yield this.#withFileTypes
                      ? await this.#cache.stat(join(this.#root, parent))
                      : parent;
                  }
                }
              }
            }
          }
        }
        if (typeof current === 'string') {
          if (pattern.test(index, entry.name) && index !== last) {
            // If current pattern matches entry name
            // the next pattern is a potential pattern
            subPatterns.add(nextIndex);
          } else if (current === '.' && pattern.test(nextIndex, entry.name)) {
            // If current pattern is ".", proceed to test next pattern
            if (nextIndex === last) {
              if (!this.#results.has(entryPath)) {
                if (this.#results.add(entryPath)) {
                  yield this.#withFileTypes ? entry : entryPath;
                }
              }
            } else {
              subPatterns.add(nextIndex + 1);
            }
          }
        }
        if (typeof current === 'object' && pattern.test(index, entry.name)) {
          // If current pattern is a regex that matches entry name (e.g *.js)
          // add next pattern to potential patterns, or to results if it's the last pattern
          if (index === last) {
            if (!this.#results.has(entryPath)) {
              if (this.#results.add(entryPath)) {
                yield this.#withFileTypes ? entry : entryPath;
              }
            }
          } else if (entryIsDirectory) {
            subPatterns.add(nextIndex);
          }
        }
      }
      if (subPatterns.size > 0) {
        // If there are potential patterns, add to queue
        await this.#addSubpattern(
          entryPath,
          pattern.child(subPatterns, nSymlinks, nextRealpaths),
        );
      }
    }
  }
}
