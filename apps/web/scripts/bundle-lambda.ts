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
	realpathSync,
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

// `Bun.Archive` writes ZIP archives from Bun 1.5.0. An older Bun stops at the write below with
// `compress option must be "gzip"`, which does not say what to do.
const MIN_BUN_VERSION = '1.5.0';
if (Bun.semver.order(Bun.version, MIN_BUN_VERSION) < 0) {
	throw new Error(
		`bundle:lambda needs Bun ${MIN_BUN_VERSION} or later to write app.zip (found Bun ${Bun.version}). Update Bun, for example with \`bun upgrade\`.`
	);
}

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

/**
 * Everything under `rootDir`, keyed by its path in the archive. A symbolic link is packaged as the file
 * or directory it points to and an empty directory keeps an entry of its own, as with `zip -r`. Anything
 * that cannot be packaged stops the script, so nothing is left out of the archive without notice.
 */
function collectArchiveEntries(rootDir: string): Record<string, BlobPart> {
	const sources: { archivePath: string; fullPath?: string }[] = [];
	const archivePathOf = (fullPath: string) => relative(rootDir, fullPath).replaceAll('\\', '/');

	const walk = (dir: string, ancestors: readonly string[]): void => {
		const realDir = realpathSync(dir);
		if (ancestors.includes(realDir)) {
			throw new Error(`Cannot package ${dir}: the symbolic link leads back to ${realDir}.`);
		}
		// Skip macOS AppleDouble / extended attribute metadata files.
		const names = readdirSync(dir).filter((name) => !name.startsWith('._'));
		if (names.length === 0 && dir !== rootDir) {
			sources.push({ archivePath: `${archivePathOf(dir)}/` });
		}
		for (const name of names) {
			const fullPath = join(dir, name);
			// `statSync` follows symbolic links, so `stats` describes what a link points to.
			const stats = statSync(fullPath, { throwIfNoEntry: false });
			if (!stats) {
				throw new Error(`Cannot package ${fullPath}: the symbolic link points to nothing.`);
			}
			if (stats.isDirectory()) {
				walk(fullPath, [...ancestors, realDir]);
			} else if (stats.isFile()) {
				sources.push({ archivePath: archivePathOf(fullPath), fullPath });
			} else {
				throw new Error(`Cannot package ${fullPath}: it is not a file or a directory.`);
			}
		}
	};

	walk(rootDir, []);
	sources.sort((a, b) => a.archivePath.localeCompare(b.archivePath));

	const entries: Record<string, BlobPart> = {};
	for (const { archivePath, fullPath } of sources) {
		// An entry whose path ends with `/` and has no content is stored as a directory.
		entries[archivePath] = fullPath ? Bun.file(fullPath) : '';
	}
	return entries;
}

const archiveEntries = collectArchiveEntries(pkgDir);
await Bun.Archive.write(zipPath, archiveEntries, { format: 'zip', compress: 'deflate' });

const sizeMiB = (statSync(zipPath).size / 1024 / 1024).toFixed(2);
console.log(`Packaged ${zipPath} (${sizeMiB} MiB)`);
