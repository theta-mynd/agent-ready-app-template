import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENV_FILE_PATH = fileURLToPath(new URL('../.env', import.meta.url));

function stripExportPrefix(line: string): string {
	if (!line.startsWith('export')) {
		return line;
	}
	const after = line.slice('export'.length);
	if (after.length === 0 || (after[0] !== ' ' && after[0] !== '\t')) {
		return line;
	}
	return after.trimStart();
}

function parseQuotedValue(raw: string, quote: '"' | "'"): string {
	let result = '';
	for (let i = 1; i < raw.length; i++) {
		const ch = raw[i];
		if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
			const next = raw[i + 1];
			switch (next) {
				case '"':
					result += '"';
					i++;
					continue;
				case '\\':
					result += '\\';
					i++;
					continue;
				case 'n':
					result += '\n';
					i++;
					continue;
				case 'r':
					result += '\r';
					i++;
					continue;
				case 't':
					result += '\t';
					i++;
					continue;
				default:
					result += ch;
					continue;
			}
		}
		if (ch === quote) {
			return result;
		}
		result += ch;
	}
	// Unclosed quote: fall back to the raw value with trailing whitespace stripped.
	return raw.trimEnd();
}

function parseUnquotedValue(raw: string): string {
	let end = raw.length;
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] === '#' && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
			end = i;
			break;
		}
	}
	return raw.slice(0, end).trimEnd();
}

/**
 * Parses `.env` content into a key-value map. Supports blank lines, `#` comments, optional
 * `export ` prefixes, LF/CRLF endings, single- and double-quoted values (preserving `#` inside
 * quotes), and inline `#` comments on unquoted values when preceded by whitespace or at start.
 * Later duplicate keys overwrite earlier ones.
 */
export function parseDotenv(content: string): Map<string, string> {
	const entries = new Map<string, string>();
	const normalized = content.startsWith('\uFEFF') ? content.slice(1) : content;

	for (const rawLine of normalized.split(/\r?\n/)) {
		const trimmed = rawLine.trimStart();
		if (!trimmed || trimmed.startsWith('#')) {
			continue;
		}

		const rest = stripExportPrefix(trimmed);
		const eqIndex = rest.indexOf('=');
		if (eqIndex <= 0) {
			continue;
		}

		const key = rest.slice(0, eqIndex).trim();
		if (!key || /\s/.test(key)) {
			continue;
		}

		const rawValue = rest.slice(eqIndex + 1).trimStart();
		let value: string;
		if (rawValue.startsWith('"')) {
			value = parseQuotedValue(rawValue, '"');
		} else if (rawValue.startsWith("'")) {
			value = parseQuotedValue(rawValue, "'");
		} else {
			value = parseUnquotedValue(rawValue);
		}

		entries.set(key, value);
	}

	return entries;
}

/**
 * Reads and parses `apps/desktop-local/.env` (or `envFilePath` when provided).
 * Returns an empty map if the file does not exist.
 */
export function readEnvFile(envFilePath: string = ENV_FILE_PATH): Map<string, string> {
	if (!existsSync(envFilePath)) {
		return new Map();
	}
	return parseDotenv(readFileSync(envFilePath, 'utf8'));
}

/**
 * The value of `name` in `apps/desktop-local/.env` (or `envFilePath` when provided).
 * Package scripts do not inherit `.env`, so Vite, Playwright, and `scripts/dev.ts` read it.
 */
export function envFileValue(
	name: string,
	envFilePath: string = ENV_FILE_PATH
): string | undefined {
	return readEnvFile(envFilePath).get(name);
}

/**
 * Parses a TCP port (1-65535) from `raw`, returning `undefined` when unset or blank and throwing
 * on invalid values.
 */
export function parsePort(raw: string | undefined, source: string): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return undefined;
	}
	const port = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	if (!(port >= 1 && port <= 65535)) {
		throw new Error(`${source} must be a TCP port (1-65535), got ${JSON.stringify(trimmed)}`);
	}
	return port;
}

/**
 * Resolves a port from `processEnv[name]` first, then `apps/desktop-local/.env`, then `defaultPort`.
 */
export function resolvePort(
	name: string,
	defaultPort: number,
	processEnv: Record<string, string | undefined> = process.env,
	envFilePath: string = ENV_FILE_PATH
): number {
	return (
		parsePort(processEnv[name], name) ??
		parsePort(envFileValue(name, envFilePath), `${name} in apps/desktop-local/.env`) ??
		defaultPort
	);
}

/**
 * Collects values for `keys` from `apps/desktop-local/.env` only when unset in `processEnv`.
 */
export function pickUnsetEnvFileValues(
	keys: readonly string[],
	processEnv: Record<string, string | undefined> = process.env,
	envFilePath: string = ENV_FILE_PATH
): Record<string, string> {
	const dotenvValues = readEnvFile(envFilePath);
	const result: Record<string, string> = {};
	for (const key of keys) {
		if (processEnv[key] === undefined) {
			const value = dotenvValues.get(key);
			if (value !== undefined) {
				result[key] = value;
			}
		}
	}
	return result;
}
