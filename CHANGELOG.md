# Changelog

## 0.3.0

- `defuss-vfs/browser` mounts the same API in browsers. A volume root names an origin-private file system (OPFS) namespace and opens in a dedicated worker; memory volumes work in any context. The README lists the [browser differences](README.md#use-it-in-a-browser).
- The sources are TypeScript. The package ships a pkgroll build in `dist/` with ES modules and CommonJS for both entries, each with declarations. Running the sources directly needs `--conditions=vfs-source`.
- The example service ships as `dist/examples/serve.mjs`.
- `vfs.file(path).type` reads a precomputed table from mime-types 3.0.2 over mime-db 1.54.0, so neither package is a runtime dependency any more. The minified browser bundle shrank from 367 KB to 254 KB.
- The browser host adds the runtime dependencies buffer 6.0.3, events 3.3.0 and path-browserify 1.0.1.
- `@types/node` 24.10.1 or later is an optional peer dependency, because the declarations use the `node:fs` types.
- Volume headers stay at format 2.

The runtimes and browsers this release was tested on are listed in [compatibility](docs/COMPATIBILITY.md).

## 0.2.0

See the [release measurements](docs/V0.2.0.md) and the [v0.1 volume upgrade](README.md#upgrading-v01-volumes).
