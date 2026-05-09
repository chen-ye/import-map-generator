import { program } from 'commander';
import { ImportMapGenerator } from './index.ts';

program
  .argument('[rootDir]', 'directory containing the node_modules for the project', '.')
  .option('--dev', 'Include devDependencies for the root package')
  .option('-j, --concurrency <number>', 'Number of concurrent installations', '10');

program.parse();

const [rootDir] = program.processedArgs;
const options = program.opts();

async function main() {
  const generator = new ImportMapGenerator({
    rootDir: rootDir,
    includeDev: options.dev,
    concurrency: parseInt(options.concurrency, 10),
  });

  await generator.generate();
}

main().catch((err) => {
  console.error('Failed to generate import map:', err);
  process.exit(1);
});
