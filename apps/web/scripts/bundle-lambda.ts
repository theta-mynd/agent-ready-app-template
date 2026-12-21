/**
 * Packages the AWS Lambda Web Functions (`nodejs26.x` ARM64) & `db-job` deployment artifact.
 *
 * Output layout:
 * - `.lambda/package/index.js`     Lambda Web Function entrypoint (`lambda/index.ts`)
 * - `.lambda/package/job.js`       Lambda Event Function `db-job` handler (`lambda/job.ts`)
 * - `.lambda/package/package.json` `{ "type": "module", "private": true }`
 * - `.lambda/package/build/`       `@sveltejs/adapter-node` build output (self-contained ESM)
 * - `.lambda/app.zip`              Uploadable deployment zip for S3 code bucket
 */
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const buildDir = join(root, 'build');
const outDir = join(root, '.lambda');
const pkgDir = join(outDir, 'package');
const zipPath = join(outDir, 'app.zip');

// Verify `build/` was produced by `@sveltejs/adapter-node` (`SVELTEKIT_ADAPTER=node`).
if (!existsSync(join(buildDir, 'handler.js')) || !existsSync(join(buildDir, 'adapter-node.js'))) {
	throw new Error(
		'Expected @sveltejs/adapter-node output in build/ (handler.js and adapter-node.js). Run `bun run build:lambda` first.'
	);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(pkgDir, { recursive: true });

const buildResult = await Bun.build({
	entrypoints: [join(root, 'lambda', 'index.ts'), join(root, 'lambda', 'job.ts')],
	outdir: pkgDir,
	target: 'node',
	format: 'esm',
	naming: '[name].js',
	minify: false
});

if (!buildResult.success) {
	for (const log of buildResult.logs) {
		console.error(log);
	}
	throw new Error('Failed to bundle Lambda entrypoints (lambda/index.ts, lambda/job.ts).');
}

cpSync(buildDir, join(pkgDir, 'build'), {
	recursive: true,
	filter: (src) => !src.endsWith('.map')
});

writeFileSync(
	join(pkgDir, 'package.json'),
	`${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`,
	'utf8'
);

function collectArchiveEntries(rootDir: string): Record<string, ReturnType<typeof Bun.file>> {
	const paths: string[] = [];

	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			// Skip macOS AppleDouble / extended attribute metadata files.
			if (entry.name.startsWith('._')) {
				continue;
			}
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(fullPath);
			} else if (entry.isFile()) {
				paths.push(fullPath);
			}
		}
	};

	walk(rootDir);

	const entries: Record<string, ReturnType<typeof Bun.file>> = {};
	const pairs = paths
		.map((fullPath) => ({
			archivePath: relative(rootDir, fullPath).replaceAll('\\', '/'),
			fullPath
		}))
		.sort((a, b) => a.archivePath.localeCompare(b.archivePath));

	for (const { archivePath, fullPath } of pairs) {
		entries[archivePath] = Bun.file(fullPath);
	}
	return entries;
}

const archiveEntries = collectArchiveEntries(pkgDir);
await Bun.Archive.write(zipPath, archiveEntries, { format: 'zip', compress: 'deflate' });

const sizeMiB = (statSync(zipPath).size / 1024 / 1024).toFixed(2);
console.log(`Packaged ${zipPath} (${sizeMiB} MiB)`);
