import {
	createCipheriv,
	createDecipheriv,
	createHash,
	hkdfSync,
	randomBytes,
	timingSafeEqual
} from 'node:crypto';
import type { Cookies } from '@sveltejs/kit';
import type { ServerConfig } from './env.js';

export const PASSKEY_PAGE_PATH = '/account/passkey';
export const PASSKEY_CALLBACK_PATH = '/account/passkey/callback';
export const PASSKEY_ADMIN_SCOPE = 'aws.cognito.signin.user.admin';

export const PASSKEY_STATE_COOKIE_MAX_AGE_SECONDS = 300;
export const PASSKEY_TOKEN_COOKIE_MAX_AGE_SECONDS = 600;
export const PASSKEY_ENROLL_COOKIE_MAX_AGE_SECONDS = 600;

export const PASSKEY_MAX_RESULTS_PER_PAGE = 20;
export const PASSKEY_MAX_LIST_PAGES = 5;

/**
 * Conservative byte ceiling for the serialized `name=value` of a single passkey cookie so browsers
 * never silently drop an oversized encrypted token cookie (RFC 6265 guarantees >= 4096 bytes per
 * cookie including attributes).
 */
export const MAX_PASSKEY_COOKIE_PAIR_BYTES = 3_800;

const COGNITO_HTTP_TIMEOUT_MS = 8_000;
const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
const MAX_CREDENTIAL_ID_LENGTH = 512;

const HKDF_SALT = Buffer.from('arat-cognito-passkey-v1', 'utf8');
const COOKIE_VERSION = 'v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

const PURPOSE_STATE = 'passkey-state';
const PURPOSE_TOKEN = 'passkey-token';
const PURPOSE_ENROLL = 'passkey-enroll';

const BASE_COOKIE_NAMES = {
	state: 'arat_passkey_state',
	token: 'arat_passkey_token',
	enroll: 'arat_passkey_enroll'
} as const;

type PasskeyCookieKind = keyof typeof BASE_COOKIE_NAMES;

export type PasskeyNoticeCode = 'sub_mismatch' | 'auth_failed' | 'session_expired' | 'rate_limited';

export type PasskeyEnrollResult = 'success' | 'invalid_session' | 'application_error' | 'failed';

export interface PasskeyCredentialSummary {
	credentialId: string;
	friendlyCredentialName: string;
	authenticatorAttachment: 'platform' | 'cross-platform' | null;
	authenticatorTransports: string[];
	createdAt: string | null;
}

export type CognitoPasskeyErrorKind =
	'reauth_required' | 'not_found' | 'rate_limited' | 'unavailable';

export class CognitoPasskeyApiError extends Error {
	readonly kind: CognitoPasskeyErrorKind;
	readonly cognitoErrorType: string | null;

	constructor(kind: CognitoPasskeyErrorKind, cognitoErrorType: string | null = null) {
		super(`Cognito passkey operation failed (${kind})`);
		this.name = 'CognitoPasskeyApiError';
		this.kind = kind;
		this.cognitoErrorType = cognitoErrorType;
	}
}

export interface PasskeyStatePayload {
	state: string;
	codeVerifier: string;
	userId: string;
	sub: string;
	exp: number;
}

export interface PasskeyTokenPayload {
	accessToken: string;
	userId: string;
	sub: string;
	exp: number;
}

interface PasskeyEnrollPayload {
	nonce: string;
	userId: string;
	sub: string;
	exp: number;
}

export type PasskeyRateLimitBucket = 'read' | 'write';

const RATE_LIMIT_RULES: Record<PasskeyRateLimitBucket, { limit: number; windowMs: number }> = {
	read: { limit: 30, windowMs: 60_000 },
	write: { limit: 10, windowMs: 60_000 }
};

const MAX_TRACKED_RATE_LIMIT_KEYS = 10_000;

/**
 * Process-local sliding-window per-user rate limiter.
 *
 * Across multi-instance deployments (Lambda Web Functions / ECS Fargate) limits are enforced per
 * instance rather than globally; this matches the app's existing per-instance posture.
 */
export class PasskeyRateLimiter {
	private readonly entries = new Map<string, number[]>();
	private readonly rules: Record<PasskeyRateLimitBucket, { limit: number; windowMs: number }>;
	private readonly maxKeys: number;

	constructor(
		rules: Record<PasskeyRateLimitBucket, { limit: number; windowMs: number }> = RATE_LIMIT_RULES,
		maxKeys = MAX_TRACKED_RATE_LIMIT_KEYS
	) {
		this.rules = rules;
		this.maxKeys = maxKeys;
	}

	consume(userId: string, bucket: PasskeyRateLimitBucket, nowMs = Date.now()): boolean {
		const normalized = userId.trim();
		if (!normalized) {
			return false;
		}
		const rule = this.rules[bucket];
		const key = `${bucket}:${normalized}`;
		const cutoff = nowMs - rule.windowMs;
		const existing = this.entries.get(key);
		const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

		if (recent.length >= rule.limit) {
			this.entries.set(key, recent);
			return false;
		}

		if (!existing && this.entries.size >= this.maxKeys) {
			this.prune(nowMs);
		}
		if (!existing && this.entries.size >= this.maxKeys) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey !== undefined) {
				this.entries.delete(oldestKey);
			}
		}

		recent.push(nowMs);
		this.entries.set(key, recent);
		return true;
	}

	reset(): void {
		this.entries.clear();
	}

	private prune(nowMs: number): void {
		for (const [key, timestamps] of this.entries) {
			const bucket: PasskeyRateLimitBucket = key.startsWith('write:') ? 'write' : 'read';
			const cutoff = nowMs - this.rules[bucket].windowMs;
			const kept = timestamps.filter((ts) => ts > cutoff);
			if (kept.length === 0) {
				this.entries.delete(key);
			} else {
				this.entries.set(key, kept);
			}
		}
	}
}

export const defaultPasskeyRateLimiter = new PasskeyRateLimiter();

export function isValidAwsRegion(region: string | undefined): boolean {
	return typeof region === 'string' && AWS_REGION_PATTERN.test(region.trim());
}

/**
 * Returns true only when Cognito is configured with a valid AWS region AND the infrastructure
 * explicitly sets `COGNITO_PASSKEY_MANAGEMENT_ENABLED=true`.
 */
export function isPasskeyManagementEnabled(config: ServerConfig): boolean {
	return Boolean(
		config.cognitoConfigured &&
			config.cognitoPasskeyManagementEnabled &&
			config.cognitoClientId &&
			config.cognitoClientSecret &&
			config.cognitoDomain &&
			isValidAwsRegion(config.cognitoRegion) &&
			config.cognitoUserPoolId
	);
}

export function shouldUseSecurePasskeyCookies(config: ServerConfig): boolean {
	return config.betterAuthUrl.startsWith('https://');
}

export function getPasskeyCookieName(kind: PasskeyCookieKind, config: ServerConfig): string {
	const prefix = shouldUseSecurePasskeyCookies(config) ? '__Secure-' : '';
	return `${prefix}${BASE_COOKIE_NAMES[kind]}`;
}

export function getPasskeyCookieOptions(config: ServerConfig, maxAge: number) {
	return {
		path: PASSKEY_PAGE_PATH,
		httpOnly: true,
		sameSite: 'lax' as const,
		secure: shouldUseSecurePasskeyCookies(config),
		maxAge
	};
}

function serializeExpiredCookie(name: string, secure: boolean): string {
	const parts = [`${name}=`, `Path=${PASSKEY_PAGE_PATH}`, 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'];
	if (secure) {
		parts.push('Secure');
	}
	return parts.join('; ');
}

/** Builds `Set-Cookie` headers that expire every passkey-management cookie (used by `POST /logout`). */
export function buildClearPasskeyCookieHeaders(config: ServerConfig): string[] {
	const secure = shouldUseSecurePasskeyCookies(config);
	return (['state', 'token', 'enroll'] as const).map((kind) =>
		serializeExpiredCookie(getPasskeyCookieName(kind, config), secure)
	);
}

export function clearPasskeyCookie(
	cookies: Pick<Cookies, 'delete'>,
	kind: PasskeyCookieKind,
	config: ServerConfig
): void {
	cookies.delete(getPasskeyCookieName(kind, config), {
		path: PASSKEY_PAGE_PATH,
		httpOnly: true,
		sameSite: 'lax',
		secure: shouldUseSecurePasskeyCookies(config)
	});
}

export function clearAllPasskeyCookies(
	cookies: Pick<Cookies, 'delete'>,
	config: ServerConfig
): void {
	for (const kind of ['state', 'token', 'enroll'] as const) {
		clearPasskeyCookie(cookies, kind, config);
	}
}

function derivePurposeKey(secret: string, purpose: string): Buffer {
	const derived = hkdfSync(
		'sha256',
		Buffer.from(secret, 'utf8'),
		HKDF_SALT,
		Buffer.from(purpose, 'utf8'),
		32
	);
	return Buffer.from(derived);
}

function encryptCookiePayload(payload: object, secret: string, purpose: string): string {
	const key = derivePurposeKey(secret, purpose);
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	cipher.setAAD(Buffer.from(purpose, 'utf8'));
	const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	const tag = cipher.getAuthTag();
	return [
		COOKIE_VERSION,
		iv.toString('base64url'),
		tag.toString('base64url'),
		ciphertext.toString('base64url')
	].join('.');
}

function decryptCookiePayload<T>(
	raw: string | undefined,
	secret: string,
	purpose: string
): T | null {
	if (!raw || typeof raw !== 'string') {
		return null;
	}
	const parts = raw.split('.');
	if (parts.length !== 4 || parts[0] !== COOKIE_VERSION) {
		return null;
	}
	try {
		const iv = Buffer.from(parts[1], 'base64url');
		const tag = Buffer.from(parts[2], 'base64url');
		const ciphertext = Buffer.from(parts[3], 'base64url');
		if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES || ciphertext.length === 0) {
			return null;
		}
		const key = derivePurposeKey(secret, purpose);
		const decipher = createDecipheriv('aes-256-gcm', key, iv);
		decipher.setAAD(Buffer.from(purpose, 'utf8'));
		decipher.setAuthTag(tag);
		const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
			'utf8'
		);
		const parsed: unknown = JSON.parse(plaintext);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return null;
		}
		return parsed as T;
	} catch {
		return null;
	}
}

function constantTimeEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a, 'utf8');
	const bufB = Buffer.from(b, 'utf8');
	if (bufA.length !== bufB.length) {
		return false;
	}
	return timingSafeEqual(bufA, bufB);
}

export function startPasskeyAuthorization(
	config: ServerConfig,
	userId: string,
	cognitoSub: string,
	options: { forceLogin?: boolean; nowSec?: number } = {}
): { authorizeUrl: string; stateCookieValue: string; maxAge: number } {
	if (!isPasskeyManagementEnabled(config) || !config.cognitoDomain || !config.cognitoClientId) {
		throw new Error('Cognito passkey management is not configured.');
	}
	const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
	const state = randomBytes(32).toString('base64url');
	const codeVerifier = randomBytes(32).toString('base64url');
	const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
	const redirectUri = new URL(PASSKEY_CALLBACK_PATH, config.appUrl).toString();

	const url = new URL(`https://${config.cognitoDomain.trim()}/oauth2/authorize`);
	url.searchParams.set('response_type', 'code');
	url.searchParams.set('client_id', config.cognitoClientId);
	url.searchParams.set('redirect_uri', redirectUri);
	url.searchParams.set('scope', PASSKEY_ADMIN_SCOPE);
	url.searchParams.set('state', state);
	url.searchParams.set('code_challenge', codeChallenge);
	url.searchParams.set('code_challenge_method', 'S256');
	if (options.forceLogin) {
		url.searchParams.set('prompt', 'login');
	}

	const payload: PasskeyStatePayload = {
		state,
		codeVerifier,
		userId,
		sub: cognitoSub,
		exp: nowSec + PASSKEY_STATE_COOKIE_MAX_AGE_SECONDS
	};

	return {
		authorizeUrl: url.toString(),
		stateCookieValue: encryptCookiePayload(payload, config.betterAuthSecret, PURPOSE_STATE),
		maxAge: PASSKEY_STATE_COOKIE_MAX_AGE_SECONDS
	};
}

export function readAndVerifyPasskeyStateCookie(
	rawCookie: string | undefined,
	expectedState: string,
	expectedUserId: string,
	expectedSub: string,
	config: ServerConfig,
	nowSec = Math.floor(Date.now() / 1000)
): PasskeyStatePayload | null {
	if (!expectedState) {
		return null;
	}
	const payload = decryptCookiePayload<PasskeyStatePayload>(
		rawCookie,
		config.betterAuthSecret,
		PURPOSE_STATE
	);
	if (!payload) {
		return null;
	}
	if (
		typeof payload.state !== 'string' ||
		typeof payload.codeVerifier !== 'string' ||
		typeof payload.userId !== 'string' ||
		typeof payload.sub !== 'string' ||
		typeof payload.exp !== 'number' ||
		!Number.isFinite(payload.exp) ||
		payload.exp <= nowSec
	) {
		return null;
	}
	if (
		!constantTimeEquals(payload.state, expectedState) ||
		!constantTimeEquals(payload.userId, expectedUserId) ||
		!constantTimeEquals(payload.sub, expectedSub)
	) {
		return null;
	}
	return payload;
}

export function sealPasskeyTokenCookie(
	accessToken: string,
	tokenExpSec: number,
	userId: string,
	cognitoSub: string,
	config: ServerConfig,
	nowSec = Math.floor(Date.now() / 1000)
): { cookieValue: string; maxAge: number } | null {
	const remaining = Math.floor(tokenExpSec - nowSec);
	if (remaining <= 0) {
		return null;
	}
	const maxAge = Math.min(PASSKEY_TOKEN_COOKIE_MAX_AGE_SECONDS, remaining);
	const payload: PasskeyTokenPayload = {
		accessToken,
		userId,
		sub: cognitoSub,
		exp: nowSec + maxAge
	};
	const cookieValue = encryptCookiePayload(payload, config.betterAuthSecret, PURPOSE_TOKEN);
	const cookiePairBytes =
		Buffer.byteLength(getPasskeyCookieName('token', config), 'utf8') +
		1 +
		Buffer.byteLength(cookieValue, 'utf8');
	if (cookiePairBytes > MAX_PASSKEY_COOKIE_PAIR_BYTES) {
		console.warn(
			`[passkey] Refusing to store passkey token cookie (${cookiePairBytes} bytes exceeds ${MAX_PASSKEY_COOKIE_PAIR_BYTES}-byte limit).`
		);
		return null;
	}
	return {
		cookieValue,
		maxAge
	};
}

export function readPasskeyTokenCookie(
	rawCookie: string | undefined,
	expectedUserId: string,
	expectedSub: string,
	config: ServerConfig,
	nowSec = Math.floor(Date.now() / 1000)
): PasskeyTokenPayload | null {
	const payload = decryptCookiePayload<PasskeyTokenPayload>(
		rawCookie,
		config.betterAuthSecret,
		PURPOSE_TOKEN
	);
	if (!payload) {
		return null;
	}
	if (
		typeof payload.accessToken !== 'string' ||
		payload.accessToken.length === 0 ||
		typeof payload.userId !== 'string' ||
		typeof payload.sub !== 'string' ||
		typeof payload.exp !== 'number' ||
		!Number.isFinite(payload.exp) ||
		payload.exp <= nowSec
	) {
		return null;
	}
	if (
		!constantTimeEquals(payload.userId, expectedUserId) ||
		!constantTimeEquals(payload.sub, expectedSub)
	) {
		return null;
	}
	return payload;
}

export function sealPasskeyEnrollPendingCookie(
	userId: string,
	cognitoSub: string,
	config: ServerConfig,
	nowSec = Math.floor(Date.now() / 1000)
): string {
	const payload: PasskeyEnrollPayload = {
		nonce: randomBytes(16).toString('base64url'),
		userId,
		sub: cognitoSub,
		exp: nowSec + PASSKEY_ENROLL_COOKIE_MAX_AGE_SECONDS
	};
	return encryptCookiePayload(payload, config.betterAuthSecret, PURPOSE_ENROLL);
}

export function verifyPasskeyEnrollPendingCookie(
	rawCookie: string | undefined,
	expectedUserId: string,
	expectedSub: string,
	config: ServerConfig,
	nowSec = Math.floor(Date.now() / 1000)
): boolean {
	const payload = decryptCookiePayload<PasskeyEnrollPayload>(
		rawCookie,
		config.betterAuthSecret,
		PURPOSE_ENROLL
	);
	if (!payload) {
		return false;
	}
	if (
		typeof payload.nonce !== 'string' ||
		payload.nonce.length === 0 ||
		typeof payload.userId !== 'string' ||
		typeof payload.sub !== 'string' ||
		typeof payload.exp !== 'number' ||
		!Number.isFinite(payload.exp) ||
		payload.exp <= nowSec
	) {
		return false;
	}
	return (
		constantTimeEquals(payload.userId, expectedUserId) &&
		constantTimeEquals(payload.sub, expectedSub)
	);
}

export function buildCognitoPasskeyAddUrl(config: ServerConfig): string {
	if (!isPasskeyManagementEnabled(config) || !config.cognitoDomain || !config.cognitoClientId) {
		throw new Error('Cognito passkey management is not configured.');
	}
	const redirectUri = new URL(PASSKEY_PAGE_PATH, config.appUrl).toString();
	const url = new URL(`https://${config.cognitoDomain.trim()}/passkeys/add`);
	url.searchParams.set('client_id', config.cognitoClientId);
	url.searchParams.set('redirect_uri', redirectUri);
	return url.toString();
}

export function parsePasskeyEnrollmentResult(url: URL): PasskeyEnrollResult | null {
	const values = url.searchParams.getAll('result');
	if (values.length === 0) {
		return null;
	}
	if (values.length > 1) {
		return 'failed';
	}
	const raw = values[0];
	if (raw === 'success') return 'success';
	if (raw === 'invalid_session') return 'invalid_session';
	if (raw === 'application_error') return 'application_error';
	return 'failed';
}

export function parsePasskeyNotice(url: URL): PasskeyNoticeCode | null {
	const values = url.searchParams.getAll('notice');
	if (values.length !== 1) {
		return null;
	}
	switch (values[0]) {
		case 'sub_mismatch':
		case 'auth_failed':
		case 'session_expired':
		case 'rate_limited':
			return values[0];
		default:
			return null;
	}
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
	const segments = token.split('.');
	if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
		return null;
	}
	try {
		const decoded = Buffer.from(segments[1], 'base64url').toString('utf8');
		const parsed: unknown = JSON.parse(decoded);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return null;
		}
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

export type AccessTokenValidationResult =
	| { ok: true; exp: number }
	| { ok: false; reason: 'invalid_token' | 'sub_mismatch' | 'missing_scope' | 'expired' };

/**
 * Validates Cognito access token claims directly per OIDC Core §3.1.3.7 (the token comes directly
 * from Cognito's token endpoint over TLS with client authentication and PKCE).
 */
export function validateCognitoPasskeyAccessToken(
	accessToken: string,
	expectedSub: string,
	config: ServerConfig,
	nowSec = Math.floor(Date.now() / 1000)
): AccessTokenValidationResult {
	if (
		!config.cognitoClientId ||
		!config.cognitoRegion ||
		!config.cognitoUserPoolId ||
		!isValidAwsRegion(config.cognitoRegion)
	) {
		return { ok: false, reason: 'invalid_token' };
	}
	const claims = decodeJwtPayload(accessToken);
	if (!claims) {
		return { ok: false, reason: 'invalid_token' };
	}

	const expectedIss = `https://cognito-idp.${config.cognitoRegion.trim()}.amazonaws.com/${config.cognitoUserPoolId.trim()}`;
	if (
		claims.token_use !== 'access' ||
		claims.client_id !== config.cognitoClientId ||
		claims.iss !== expectedIss ||
		typeof claims.exp !== 'number' ||
		!Number.isFinite(claims.exp)
	) {
		return { ok: false, reason: 'invalid_token' };
	}

	if (claims.exp <= nowSec) {
		return { ok: false, reason: 'expired' };
	}

	const scopes =
		typeof claims.scope === 'string' ? claims.scope.trim().split(/\s+/).filter(Boolean) : [];
	if (!scopes.includes(PASSKEY_ADMIN_SCOPE)) {
		return { ok: false, reason: 'missing_scope' };
	}

	if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
		return { ok: false, reason: 'invalid_token' };
	}
	if (!constantTimeEquals(claims.sub, expectedSub)) {
		return { ok: false, reason: 'sub_mismatch' };
	}

	return { ok: true, exp: claims.exp };
}

export async function exchangePasskeyAuthorizationCode(
	code: string,
	codeVerifier: string,
	userId: string,
	config: ServerConfig,
	deps: { fetch?: typeof fetch; rateLimiter?: PasskeyRateLimiter } = {}
): Promise<string> {
	if (
		!isPasskeyManagementEnabled(config) ||
		!config.cognitoDomain ||
		!config.cognitoClientId ||
		!config.cognitoClientSecret
	) {
		throw new CognitoPasskeyApiError('unavailable');
	}
	const limiter = deps.rateLimiter ?? defaultPasskeyRateLimiter;
	if (!limiter.consume(userId, 'write')) {
		throw new CognitoPasskeyApiError('rate_limited');
	}

	const fetchImpl = deps.fetch ?? fetch;
	const tokenUrl = `https://${config.cognitoDomain.trim()}/oauth2/token`;
	const redirectUri = new URL(PASSKEY_CALLBACK_PATH, config.appUrl).toString();
	const basicAuth = Buffer.from(
		`${config.cognitoClientId}:${config.cognitoClientSecret}`,
		'utf8'
	).toString('base64');

	const body = new URLSearchParams({
		grant_type: 'authorization_code',
		code,
		redirect_uri: redirectUri,
		code_verifier: codeVerifier
	});

	let response: Response;
	try {
		response = await fetchImpl(tokenUrl, {
			method: 'POST',
			headers: {
				authorization: `Basic ${basicAuth}`,
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: body.toString(),
			redirect: 'error',
			signal: AbortSignal.timeout(COGNITO_HTTP_TIMEOUT_MS)
		});
	} catch {
		throw new CognitoPasskeyApiError('unavailable');
	}

	if (response.status === 429) {
		throw new CognitoPasskeyApiError('rate_limited');
	}
	if (!response.ok) {
		throw new CognitoPasskeyApiError('unavailable');
	}

	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch {
		throw new CognitoPasskeyApiError('unavailable');
	}

	const accessToken =
		parsed &&
		typeof parsed === 'object' &&
		typeof (parsed as { access_token?: unknown }).access_token === 'string'
			? (parsed as { access_token: string }).access_token.trim()
			: '';
	if (!accessToken) {
		throw new CognitoPasskeyApiError('unavailable');
	}

	// Intentionally ignore `refresh_token` and any `id_token`.
	return accessToken;
}

const REAUTH_ERROR_TYPES = new Set([
	'NotAuthorizedException',
	'UserNotFoundException',
	'UserNotConfirmedException',
	'PasswordResetRequiredException'
]);

const RATE_LIMIT_ERROR_TYPES = new Set(['TooManyRequestsException', 'LimitExceededException']);

export function normalizeCognitoErrorType(raw: string | null | undefined): string | null {
	if (!raw || typeof raw !== 'string') {
		return null;
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		return null;
	}
	const afterHash = trimmed.includes('#') ? trimmed.slice(trimmed.lastIndexOf('#') + 1) : trimmed;
	const beforeColon = afterHash.includes(':')
		? afterHash.slice(0, afterHash.indexOf(':'))
		: afterHash;
	const cleaned = beforeColon.trim();
	return /^[A-Za-z0-9_.-]+$/.test(cleaned) ? cleaned : null;
}

function mapCognitoError(status: number, errorType: string | null): CognitoPasskeyApiError {
	if (errorType && REAUTH_ERROR_TYPES.has(errorType)) {
		return new CognitoPasskeyApiError('reauth_required', errorType);
	}
	if (errorType === 'ResourceNotFoundException') {
		return new CognitoPasskeyApiError('not_found', errorType);
	}
	if (status === 429 || (errorType && RATE_LIMIT_ERROR_TYPES.has(errorType))) {
		return new CognitoPasskeyApiError('rate_limited', errorType);
	}
	return new CognitoPasskeyApiError('unavailable', errorType);
}

type FixedCognitoOperation = 'ListWebAuthnCredentials' | 'DeleteWebAuthnCredential';

async function callCognitoWebAuthnApi(
	operation: FixedCognitoOperation,
	payload: Record<string, unknown>,
	config: ServerConfig,
	fetchImpl: typeof fetch
): Promise<Record<string, unknown>> {
	if (!isValidAwsRegion(config.cognitoRegion)) {
		throw new CognitoPasskeyApiError('unavailable');
	}
	const endpoint = `https://cognito-idp.${config.cognitoRegion?.trim()}.amazonaws.com/`;

	let response: Response;
	try {
		response = await fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				'content-type': 'application/x-amz-json-1.1',
				'x-amz-target': `AWSCognitoIdentityProviderService.${operation}`
			},
			body: JSON.stringify(payload),
			redirect: 'error',
			signal: AbortSignal.timeout(COGNITO_HTTP_TIMEOUT_MS)
		});
	} catch {
		throw new CognitoPasskeyApiError('unavailable');
	}

	let parsedBody: unknown = null;
	try {
		const text = await response.text();
		if (text.trim().length > 0) {
			parsedBody = JSON.parse(text);
		}
	} catch {
		parsedBody = null;
	}

	if (!response.ok) {
		const rawBodyType =
			parsedBody &&
			typeof parsedBody === 'object' &&
			typeof (parsedBody as { __type?: unknown }).__type === 'string'
				? (parsedBody as { __type: string }).__type
				: null;
		const errorType =
			normalizeCognitoErrorType(rawBodyType) ??
			normalizeCognitoErrorType(response.headers.get('x-amzn-errortype'));
		// Never log or forward Cognito's raw `message` field.
		throw mapCognitoError(response.status, errorType);
	}

	if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
		return {};
	}
	return parsedBody as Record<string, unknown>;
}

function parseCognitoCreatedAt(raw: unknown): string | null {
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
		return null;
	}
	const date = new Date(Math.round(raw * 1000));
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeCredential(raw: unknown): PasskeyCredentialSummary | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return null;
	}
	const record = raw as Record<string, unknown>;
	const credentialId = typeof record.CredentialId === 'string' ? record.CredentialId.trim() : '';
	if (!credentialId || credentialId.length > MAX_CREDENTIAL_ID_LENGTH) {
		return null;
	}
	const friendlyCredentialName =
		typeof record.FriendlyCredentialName === 'string' ? record.FriendlyCredentialName.trim() : '';
	const authenticatorAttachment =
		record.AuthenticatorAttachment === 'platform' ||
		record.AuthenticatorAttachment === 'cross-platform'
			? record.AuthenticatorAttachment
			: null;
	const authenticatorTransports = Array.isArray(record.AuthenticatorTransports)
		? record.AuthenticatorTransports.filter(
				(item): item is string => typeof item === 'string' && item.trim().length > 0
			).map((item) => item.trim())
		: [];
	const createdAt = parseCognitoCreatedAt(record.CreatedAt);

	return {
		credentialId,
		friendlyCredentialName,
		authenticatorAttachment,
		authenticatorTransports,
		createdAt
	};
}

export async function listCognitoPasskeys(
	accessToken: string,
	userId: string,
	config: ServerConfig,
	deps: { fetch?: typeof fetch; rateLimiter?: PasskeyRateLimiter } = {}
): Promise<PasskeyCredentialSummary[]> {
	const fetchImpl = deps.fetch ?? fetch;
	const limiter = deps.rateLimiter ?? defaultPasskeyRateLimiter;
	const credentials: PasskeyCredentialSummary[] = [];
	const seenIds = new Set<string>();
	let nextToken: string | undefined;

	for (let page = 0; page < PASSKEY_MAX_LIST_PAGES; page += 1) {
		if (!limiter.consume(userId, 'read')) {
			throw new CognitoPasskeyApiError('rate_limited');
		}
		const requestBody: Record<string, unknown> = {
			AccessToken: accessToken,
			MaxResults: PASSKEY_MAX_RESULTS_PER_PAGE
		};
		if (nextToken) {
			requestBody.NextToken = nextToken;
		}
		const response = await callCognitoWebAuthnApi(
			'ListWebAuthnCredentials',
			requestBody,
			config,
			fetchImpl
		);
		const rawCredentials = Array.isArray(response.Credentials) ? response.Credentials : [];
		for (const item of rawCredentials) {
			const normalized = normalizeCredential(item);
			if (normalized && !seenIds.has(normalized.credentialId)) {
				seenIds.add(normalized.credentialId);
				credentials.push(normalized);
			}
		}
		const candidateNext =
			typeof response.NextToken === 'string' && response.NextToken.trim().length > 0
				? response.NextToken.trim()
				: undefined;
		if (!candidateNext) {
			break;
		}
		nextToken = candidateNext;
	}

	return credentials;
}

export type DeletePasskeyOutcome = 'deleted' | 'already_deleted' | 'not_found';

/**
 * Re-lists registered credentials with the same access token and deletes `credentialId` only if it
 * appears in the fresh list. Every outbound Cognito call passes through the per-user rate limiter.
 */
export async function deleteCognitoPasskeyVerified(
	accessToken: string,
	credentialId: string,
	userId: string,
	config: ServerConfig,
	deps: { fetch?: typeof fetch; rateLimiter?: PasskeyRateLimiter } = {}
): Promise<DeletePasskeyOutcome> {
	const trimmedId = credentialId.trim();
	if (!trimmedId || trimmedId.length > MAX_CREDENTIAL_ID_LENGTH) {
		return 'not_found';
	}

	const fetchImpl = deps.fetch ?? fetch;
	const limiter = deps.rateLimiter ?? defaultPasskeyRateLimiter;

	const currentCredentials = await listCognitoPasskeys(accessToken, userId, config, {
		fetch: fetchImpl,
		rateLimiter: limiter
	});
	const exists = currentCredentials.some((item) => item.credentialId === trimmedId);
	if (!exists) {
		return 'not_found';
	}

	if (!limiter.consume(userId, 'write')) {
		throw new CognitoPasskeyApiError('rate_limited');
	}

	try {
		await callCognitoWebAuthnApi(
			'DeleteWebAuthnCredential',
			{
				AccessToken: accessToken,
				CredentialId: trimmedId
			},
			config,
			fetchImpl
		);
		return 'deleted';
	} catch (err) {
		if (err instanceof CognitoPasskeyApiError && err.kind === 'not_found') {
			return 'already_deleted';
		}
		throw err;
	}
}
