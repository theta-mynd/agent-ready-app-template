import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	envFileValue,
	parseDotenv,
	parsePort,
	pickUnsetEnvFileValues,
	readEnvFile,
	resolvePort
} from '../e2e/env-file.js';

const tempDirs: string[] = [];

function createTempEnvFile(content: string): string {
	const dir = mkdtempSync(join(tmpdir(), 'desktop-local-env-file-'));
	tempDirs.push(dir);
	const filePath = join(dir, '.env');
	writeFileSync(filePath, content, 'utf8');
	return filePath;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe('parseDotenv', () => {
	it('handles BOM, CRLF, comments, export prefix, and malformed lines', () => {
		const content = [
			'\uFEFF# top comment',
			'',
			'DESKTOP_LOCAL_DEV_PORT=5180',
			'export DESKTOP_LOCAL_E2E_PORT=4190',
			'\texport\tDESKTOP_LOCAL_E2E_MOCK_PORT = 4191',
			'export_dir=./data',
			'NO_EQUALS_LINE',
			'=missing_key',
			'BAD KEY=ignored'
		].join('\r\n');

		const parsed = parseDotenv(content);
		expect(parsed.get('DESKTOP_LOCAL_DEV_PORT')).toBe('5180');
		expect(parsed.get('DESKTOP_LOCAL_E2E_PORT')).toBe('4190');
		expect(parsed.get('DESKTOP_LOCAL_E2E_MOCK_PORT')).toBe('4191');
		expect(parsed.get('export_dir')).toBe('./data');
		expect(parsed.size).toBe(4);
	});

	it('handles quoted values, inline comments, and duplicate keys', () => {
		const content = [
			'DOUBLE="value # with hash" # trailing comment',
			"SINGLE='literal # and \\n stay' # trailing comment",
			'ESCAPED="line1\\n\\"quoted\\"\\\\end"',
			'UNQUOTED_HASH=abc#def',
			'UNQUOTED_COMMENT=abc # inline comment',
			'UNQUOTED_TAB=abc\t# tab inline comment',
			'ONLY_COMMENT=# just a comment',
			'EMPTY_UNQUOTED=',
			'EMPTY_DOUBLE=""',
			"EMPTY_SINGLE=''",
			'DUP=first',
			'DUP=second'
		].join('\n');

		const parsed = parseDotenv(content);
		expect(parsed.get('DOUBLE')).toBe('value # with hash');
		expect(parsed.get('SINGLE')).toBe('literal # and \\n stay');
		expect(parsed.get('ESCAPED')).toBe('line1\n"quoted"\\end');
		expect(parsed.get('UNQUOTED_HASH')).toBe('abc#def');
		expect(parsed.get('UNQUOTED_COMMENT')).toBe('abc');
		expect(parsed.get('UNQUOTED_TAB')).toBe('abc');
		expect(parsed.get('ONLY_COMMENT')).toBe('');
		expect(parsed.get('EMPTY_UNQUOTED')).toBe('');
		expect(parsed.get('EMPTY_DOUBLE')).toBe('');
		expect(parsed.get('EMPTY_SINGLE')).toBe('');
		expect(parsed.get('DUP')).toBe('second');
	});
});

describe('readEnvFile and envFileValue', () => {
	it('reads values from a dotenv file and returns empty/undefined when missing', () => {
		const envPath = createTempEnvFile('DESKTOP_LOCAL_DEV_PORT=15296\n');
		expect(readEnvFile(envPath).get('DESKTOP_LOCAL_DEV_PORT')).toBe('15296');
		expect(envFileValue('DESKTOP_LOCAL_DEV_PORT', envPath)).toBe('15296');
		expect(envFileValue('MISSING_KEY', envPath)).toBeUndefined();

		const missingPath = join(tmpdir(), 'desktop-local-does-not-exist-99999.env');
		expect(readEnvFile(missingPath).size).toBe(0);
		expect(envFileValue('DESKTOP_LOCAL_DEV_PORT', missingPath)).toBeUndefined();
	});
});

describe('parsePort and resolvePort', () => {
	it('validates port bounds and rejects non-numeric values', () => {
		expect(parsePort(undefined, 'PORT')).toBeUndefined();
		expect(parsePort('   ', 'PORT')).toBeUndefined();
		expect(parsePort('5174', 'PORT')).toBe(5174);
		expect(() => parsePort('0', 'PORT')).toThrow(/1-65535/);
		expect(() => parsePort('65536', 'PORT')).toThrow(/1-65535/);
		expect(() => parsePort('abc', 'PORT')).toThrow(/1-65535/);
		expect(() => parsePort('5174.5', 'PORT')).toThrow(/1-65535/);
	});

	it('prefers process env over .env and falls back to default', () => {
		const envPath = createTempEnvFile(
			'DESKTOP_LOCAL_DEV_PORT=15296\nDESKTOP_LOCAL_E2E_PORT=14496\n'
		);

		expect(resolvePort('DESKTOP_LOCAL_DEV_PORT', 5174, {}, envPath)).toBe(15296);
		expect(
			resolvePort('DESKTOP_LOCAL_DEV_PORT', 5174, { DESKTOP_LOCAL_DEV_PORT: '16000' }, envPath)
		).toBe(16000);
		expect(resolvePort('DESKTOP_LOCAL_E2E_MOCK_PORT', 4176, {}, envPath)).toBe(4176);
	});

	it('throws when .env contains an invalid port and process env is unset', () => {
		const envPath = createTempEnvFile('DESKTOP_LOCAL_DEV_PORT=not-a-port\n');
		expect(() => resolvePort('DESKTOP_LOCAL_DEV_PORT', 5174, {}, envPath)).toThrow(
			/DESKTOP_LOCAL_DEV_PORT in apps\/desktop-local\/\.env must be a TCP port/
		);
	});
});

describe('pickUnsetEnvFileValues', () => {
	it('forwards unset dev variables from .env without overriding process env', () => {
		const envPath = createTempEnvFile(
			[
				'DESKTOP_LOCAL_DATA_DIR=./.local-dev-data',
				'DESKTOP_LOCAL_DEV_EMAIL=custom@example.com',
				'DESKTOP_LOCAL_DEV_PASSWORD=custom-pass',
				'DESKTOP_LOCAL_PETSTORE_API_URL=http://127.0.0.1:18090/api/v3',
				'DESKTOP_LOCAL_PETSTORE_PORT=18090',
				'UNRELATED_KEY=ignored'
			].join('\n')
		);

		const keys = [
			'DESKTOP_LOCAL_DATA_DIR',
			'DESKTOP_LOCAL_DEV_EMAIL',
			'DESKTOP_LOCAL_DEV_PASSWORD',
			'DESKTOP_LOCAL_PETSTORE_API_URL',
			'DESKTOP_LOCAL_PETSTORE_PORT'
		] as const;

		const forwarded = pickUnsetEnvFileValues(
			keys,
			{
				DESKTOP_LOCAL_DATA_DIR: './from-shell',
				DESKTOP_LOCAL_DEV_PASSWORD: ''
			},
			envPath
		);

		expect(forwarded).toEqual({
			DESKTOP_LOCAL_DEV_EMAIL: 'custom@example.com',
			DESKTOP_LOCAL_PETSTORE_API_URL: 'http://127.0.0.1:18090/api/v3',
			DESKTOP_LOCAL_PETSTORE_PORT: '18090'
		});
	});
});
