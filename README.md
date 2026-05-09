# Import Map Generator

A generic, robust import map generator for standards-oriented, bundle-less projects.

## Why?

Tools like JSPM are excellent for generating import maps, but they can sometimes be rigid when dealing with:
-   Local directory resolutions that don't match standard conventions.
-   `package.json` exports of non-code assets (e.g., CSS, images, JSON) that need to be exposed.
-   complex fallback logic when a package cannot be automatically resolved by name.

This utility wraps `@jspm/generator` with a multi-strategy resolution layer:
1.  **Name-based Installation**: Tries to install the package by its name using JSPM.
2.  **Relative Path Installation**: If name-based fails, tries to map the relative path to the package.
3.  **Manual Fallback**: If both fail, it inspects `package.json` for `exports`/`main` fields or looks for standard index files (`index.js`, `index.mjs`) to create a manual mapping.

## Usage

### CLI

```bash
# Run with defaults (looks for node_modules in current dir, outputs to importmap.importmap)
node scripts/import-map-generator/cli.ts

# Specify concurrency
node scripts/import-map-generator/cli.ts --concurrency 20

# Include devDependencies
node scripts/import-map-generator/cli.ts --dev
```

### Library

```typescript
import { ImportMapGenerator } from './index.js';

const generator = new ImportMapGenerator({
  rootDir: process.cwd(),
  mapFile: 'importmap.importmap',
  includeDev: false,
});

await generator.generate();
```
