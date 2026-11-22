// VERIFIED: Declarations for dependencies that ship none; each states only the members this package uses.
// mime-db and mime-types are dev dependencies: scripts/mime-table.ts and test/mime.test.ts read them.
declare module 'mime-db' {
  const db: Record<string, { extensions?: string[] }>;
  export default db;
}
declare module 'mime-types' {
  const mimeTypes: { lookup(path: string): string | false };
  export default mimeTypes;
}
declare module 'events/events.js' {
  const EventEmitter: unknown;
  export default EventEmitter;
}
declare module 'path-browserify' {
  const posix: unknown;
  export default posix;
}
