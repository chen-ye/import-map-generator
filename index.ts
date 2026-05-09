import { pathToFileURL } from 'node:url';
import { Generator, type PackageConfig } from '@jspm/generator';
import fs from 'node:fs';
import { access, constants, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pLimit from 'p-limit';

export interface ImportMap {
  imports?: Record<string, string>;
  scopes?: Record<string, Record<string, string>>;
}

export interface GeneratorOptions {
  rootDir: string;
  mapFile?: string;
  includeDev?: boolean;
  manualOverrides?: ImportMap;
  concurrency?: number;
}

export class ImportMapGenerator {
  private rootDir: string;
  private mapFile: string;
  private includeDev: boolean;
  private manualOverrides: ImportMap;
  private concurrency: number;
  private limit: ReturnType<typeof pLimit>;

  private generator: Generator;
  private visited = new Set<string>();
  private manualMappings: Record<string, string> = {};
  private rootNodeModules: string;

  constructor(options: GeneratorOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.mapFile = options.mapFile || 'importmap.importmap';
    this.includeDev = options.includeDev || false;
    this.manualOverrides = options.manualOverrides || {};
    this.concurrency = options.concurrency || 10;
    this.limit = pLimit(this.concurrency);

    this.rootNodeModules = path.resolve(this.rootDir, 'node_modules');

    const filename = path.resolve(this.rootDir, this.mapFile);

    this.generator = new Generator({
      mapUrl: pathToFileURL(filename).href,
      baseUrl: pathToFileURL(this.rootDir).href,
      defaultProvider: 'nodemodules',
      env: ['production', 'browser', 'module'],
      inputMap: this.manualOverrides,
    });
  }

  /**
   * Non-blocking check to keep the event loop moving.
   */
  private async exists(filePath: string): Promise<boolean> {
    try {
      await access(filePath, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolves an entry point from a package's exports or main field.
   */
  private resolveEntryPoint(depPkg: PackageConfig): string | null {
    let entryPoint: string | null = null;
    if (depPkg.exports) {
      const exports = depPkg.exports;
      if (typeof exports === 'string') {
        entryPoint = exports;
      } else if (typeof exports === 'object' && exports !== null && !Array.isArray(exports)) {
        const exportsObj = exports as Record<string, unknown>;
        const rootExport = exportsObj['.'] ?? exports;
        if (typeof rootExport === 'string') {
          entryPoint = rootExport;
        } else if (typeof rootExport === 'object' && rootExport !== null && !Array.isArray(rootExport)) {
          const rootExportObj = rootExport as Record<string, unknown>;
          const resolved = rootExportObj.browser ?? rootExportObj.import ?? rootExportObj.default;
          if (typeof resolved === 'string') entryPoint = resolved;
        }
      }
    }
    if (!entryPoint && depPkg.main) entryPoint = depPkg.main;
    return entryPoint?.startsWith('./') ? entryPoint.substring(2) : entryPoint || null;
  }

  /**
   * Optimized installPackage
   */
  public async installPackage(depName: string, searchPaths: string[] = []): Promise<void> {
    // Sync check is vital here to prevent queueing the same dep multiple times
    if (this.visited.has(depName)) return;
    this.visited.add(depName);

    // Check all candidate paths in parallel and return the first one found
    const candidates = [
      ...searchPaths.map((p) => path.join(p, 'node_modules', depName)),
      path.join(this.rootDir, 'node_modules', depName),
      path.join(this.rootNodeModules, depName),
    ];

    // Check existence in parallel
    const checks = await Promise.all(candidates.map((p) => this.exists(p)));
    const foundPath = candidates.find((_, i) => checks[i]);

    if (!foundPath) {
      console.warn(`Skipping ${depName} (not found in any search path)`);
      return;
    }

    // Always ensure a directory mapping for all dependencies (logical path)
    let mapPath = path.relative(this.rootDir, foundPath);
    if (!mapPath.startsWith('.')) mapPath = './' + mapPath;

    // We can set this immediately - useful for standardizing imports to folders
    this.manualMappings[depName + '/'] = `${mapPath}/`;

    // Attempt 1: Install by name
    try {
      await this.generator.install({ target: depName, subpaths: true });
      return;
    } catch (e) {
      console.debug(
        `Install by name for package ${depName} ({${mapPath}}) failed, falling back to path mapping.`
      );
    }

    // Attempt 2: Install by explicit relative path
    try {
      await this.generator.install({ target: mapPath, subpaths: true });
      return;
    } catch (e) {
      console.debug(
        `Install by path for package ${depName} ({${mapPath}}) failed, falling back to manual mapping.`
      );
    }

    // Attempt 3: Manual Fallback
    console.warn(`Fallback: Manual mapping for ${depName} at ${foundPath}`);
    const pkgRoot = foundPath;
    const depPackageJsonPath = path.join(pkgRoot, 'package.json');

    // Try resolving entry point via package.json
    if (await this.exists(depPackageJsonPath)) {
      try {
        const depPkg = JSON.parse(await readFile(depPackageJsonPath, 'utf-8')) as PackageConfig;
        const entryPoint = this.resolveEntryPoint(depPkg);
        if (entryPoint) {
          this.manualMappings[depName] = `${mapPath}/${entryPoint}`;
        }

        // Recurse for transitive dependencies
        const transitiveDeps = Object.keys(depPkg.dependencies || {});
        if (transitiveDeps.length > 0) {
          await Promise.all(transitiveDeps.map((sub) => this.limit(() => this.installPackage(sub, [pkgRoot]))));
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`Failed to read package.json for ${depName}: ${message}`);
      }
    }

    // Last resort: Look for standard index files if no mapping established yet
    if (!this.manualMappings[depName]) {
      if (await this.exists(path.join(pkgRoot, 'index.js'))) {
        this.manualMappings[depName] = `${mapPath}/index.js`;
      } else if (await this.exists(path.join(pkgRoot, 'index.mjs'))) {
        this.manualMappings[depName] = `${mapPath}/index.mjs`;
      }
    }
  }

  private sortImportMap(map: ImportMap): ImportMap {
    const sorted: ImportMap = {};
    if (map.imports) {
      sorted.imports = {};
      for (const key of Object.keys(map.imports).sort()) sorted.imports[key] = map.imports[key];
    }
    if (map.scopes) {
      sorted.scopes = {};
      for (const scope of Object.keys(map.scopes).sort()) {
        sorted.scopes[scope] = {};
        for (const key of Object.keys(map.scopes[scope]).sort()) sorted.scopes[scope][key] = map.scopes[scope][key];
      }
    }
    return sorted;
  }

  public async generate(): Promise<void> {
    // Read package.json to identify dependencies
    const packageJsonPath = path.join(this.rootDir, 'package.json');
    let rootDependencies: string[] = [];

    if (await this.exists(packageJsonPath)) {
      const pkg = JSON.parse(await readFile(packageJsonPath, 'utf-8')) as PackageConfig;
      rootDependencies = [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.peerDependencies || {})];

      if (this.includeDev) {
        rootDependencies.push(...Object.keys(pkg.devDependencies || {}));
      }
    } else {
      console.warn(`No package.json found at ${packageJsonPath}, generating empty map.`);
    }

    if (rootDependencies.length > 0) {
      console.log(`Generating importmap for ${rootDependencies.length} root dependencies...`);
      await Promise.all(rootDependencies.map((dep) => this.limit(() => this.installPackage(dep))));
    }

    const map = this.generator.getMap() as unknown as ImportMap;

    // Merge manual mappings from fallback logic
    if (Object.keys(this.manualMappings).length > 0) {
      console.log('Merging manual mappings:', this.manualMappings);
      const imports = map.imports || (map.imports = {});
      Object.assign(imports, this.manualMappings);
    }

    // Re-merge validated overrides to ensure precedence
    if (this.manualOverrides.imports) {
        const imports = map.imports || (map.imports = {});
        Object.assign(imports, this.manualOverrides.imports);
    }
    if (this.manualOverrides.scopes) {
        const scopes = map.scopes || (map.scopes = {});
        for (const [scope, mappings] of Object.entries(this.manualOverrides.scopes)) {
            scopes[scope] = Object.assign(scopes[scope] || {}, mappings);
        }
    }

    const sortedMap = this.sortImportMap(map);
    const outputPath = path.resolve(this.rootDir, this.mapFile);

    console.log(`Writing [${outputPath}]`);
    await writeFile(outputPath, JSON.stringify(sortedMap, null, 4));
  }
}
