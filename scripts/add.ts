#!/usr/bin/env bun
import { join, resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import {
	applyModuleAdd,
	detectStandardProject,
	formatModuleAddSummary,
	loadModuleCatalog,
	type ModuleCloudProvider,
	parseWithModulesArg,
	planModuleAdd,
	resolveModuleSelection
} from './modules.ts';

export interface ParsedAddArgs {
	modules: string[];
	dir?: string;
	cloud?: ModuleCloudProvider;
	name?: string;
	catalogDir?: string;
	list: boolean;
	force: boolean;
	dryRun: boolean;
	yes: boolean;
	help: boolean;
}

const HELP_TEXT = `Usage: bun run add <module> [options]
   or: bunx github:theta-mynd/agent-ready-app-template add <module> [options]

Add one or more optional modules to an existing Standard architecture project.
Unmatched anchors are never guessed; exact manual edits are printed instead.

Options:
  --dir <path>              Target project directory (default: current working directory)
  --cloud <gcp|aws|azure>   Override detected cloud provider
  --name <slug>             Override detected app slug used for identifier rewriting
  --list                    List available optional modules and exit
  --force                   Overwrite conflicting module-owned files
  --dry-run                 Preview planned changes without modifying files
  -y, --yes                 Skip interactive confirmation prompt
  -h, --help                Show this help message
`;

const VALID_CLOUDS = new Set<string>(['gcp', 'aws', 'azure']);

function requireValue(flag: string, value: string | undefined): string {
	if (!value || value.startsWith('-')) {
		throw new Error(`Missing value for ${flag}. Run with --help for usage.`);
	}
	return value;
}

export function parseAddArgs(argv: string[]): ParsedAddArgs {
	const parsed: ParsedAddArgs = {
		modules: [],
		list: false,
		force: false,
		dryRun: false,
		yes: false,
		help: false
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--') continue;
		if (arg === '-h' || arg === '--help') {
			parsed.help = true;
		} else if (arg === '--list') {
			parsed.list = true;
		} else if (arg === '--force') {
			parsed.force = true;
		} else if (arg === '--dry-run') {
			parsed.dryRun = true;
		} else if (arg === '-y' || arg === '--yes') {
			parsed.yes = true;
		} else if (arg.startsWith('--dir=')) {
			parsed.dir = requireValue('--dir', arg.slice('--dir='.length));
		} else if (arg === '--dir') {
			parsed.dir = requireValue('--dir', argv[++i]);
		} else if (arg.startsWith('--cloud=')) {
			const val = requireValue('--cloud', arg.slice('--cloud='.length)).toLowerCase();
			if (!VALID_CLOUDS.has(val)) throw new Error(`Unsupported --cloud "${val}".`);
			parsed.cloud = val as ModuleCloudProvider;
		} else if (arg === '--cloud') {
			const val = requireValue('--cloud', argv[++i]).toLowerCase();
			if (!VALID_CLOUDS.has(val)) throw new Error(`Unsupported --cloud "${val}".`);
			parsed.cloud = val as ModuleCloudProvider;
		} else if (arg.startsWith('--name=')) {
			parsed.name = requireValue('--name', arg.slice('--name='.length));
		} else if (arg === '--name') {
			parsed.name = requireValue('--name', argv[++i]);
		} else if (arg.startsWith('--catalog=')) {
			parsed.catalogDir = requireValue('--catalog', arg.slice('--catalog='.length));
		} else if (arg === '--catalog') {
			parsed.catalogDir = requireValue('--catalog', argv[++i]);
		} else if (arg.startsWith('-')) {
			throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
		} else {
			parsed.modules.push(...parseWithModulesArg(arg));
		}
	}

	return parsed;
}

export async function runAddCli(argv: string[], templateRoot: string): Promise<number> {
	const parsed = parseAddArgs(argv);
	if (parsed.help) {
		console.log(HELP_TEXT);
		return 0;
	}

	const catalogDir = resolve(parsed.catalogDir ?? join(templateRoot, 'modules'));
	const catalog = loadModuleCatalog(catalogDir);

	if (parsed.list) {
		if (catalog.size === 0) {
			console.log('No optional modules are registered in this template version yet.');
			return 0;
		}
		console.log('Available optional modules (Standard variant):');
		for (const mod of catalog.values()) {
			console.log(
				`  ${mod.id} (${mod.supportedClouds.join(', ')}) — ${mod.monthlyCost}\n    ${mod.description}`
			);
		}
		return 0;
	}

	if (parsed.modules.length === 0) {
		throw new Error('Specify at least one module ID (or pass --list). Run with --help for usage.');
	}

	const projectRoot = resolve(parsed.dir ?? process.cwd());
	const project = detectStandardProject(projectRoot, {
		cloud: parsed.cloud,
		name: parsed.name
	});
	// A dependency that is already installed stays as it is, also with --force: only the modules
	// named on the command line are applied again.
	const selected = resolveModuleSelection(parsed.modules, catalog, project.cloud).filter(
		(module) =>
			parsed.modules.includes(module.id) || !project.installedModules.includes(module.id)
	);

	const pending = new Map<string, string>();
	const plans = selected.map((module) =>
		planModuleAdd({
			module,
			moduleDir: join(catalogDir, module.id),
			projectRoot,
			project,
			force: parsed.force,
			pending
		})
	);

	if (parsed.dryRun) {
		console.log(
			`[DRY RUN] Adding ${selected.map((m) => m.id).join(', ')} to ${projectRoot} (${project.cloud}, ${project.infraLayout} infra):\n`
		);
		for (const plan of plans) {
			const preview = applyModuleAdd(plan, { dryRun: true });
			console.log(formatModuleAddSummary(preview, plan.module));
			console.log('');
		}
		console.log('Dry run complete. No files were modified.');
		return 0;
	}

	if (!parsed.yes) {
		if (!stdin.isTTY || !stdout.isTTY) {
			throw new Error(
				'Refusing to write files in non-interactive mode without --yes (or --dry-run).'
			);
		}
		const rl = createInterface({ input: stdin, output: stdout });
		try {
			const answer = (
				await rl.question(
					`Add module(s) [${selected.map((m) => m.id).join(', ')}] to ${projectRoot}? [y/N]: `
				)
			)
				.trim()
				.toLowerCase();
			if (answer !== 'y' && answer !== 'yes') {
				console.log('Aborted. No files were modified.');
				return 0;
			}
		} finally {
			rl.close();
		}
	}

	let needsManualAction = false;
	for (const plan of plans) {
		const result = applyModuleAdd(plan);
		console.log(formatModuleAddSummary(result, plan.module));
		console.log('');
		if (result.manualEdits.length > 0 || result.conflicts.length > 0) {
			needsManualAction = true;
		}
	}

	return needsManualAction ? 2 : 0;
}

if (import.meta.main) {
	runAddCli(process.argv.slice(2), resolve(import.meta.dir, '..'))
		.then((code) => {
			if (code !== 0) process.exit(code);
		})
		.catch((err: unknown) => {
			console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
			process.exit(1);
		});
}
