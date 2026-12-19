import { error, fail, redirect } from '@sveltejs/kit';
import { getAuth, resolveSignedInCognitoSubject } from '#lib/server/auth.js';
import {
	buildCognitoPasskeyAddUrl,
	CognitoPasskeyApiError,
	clearPasskeyCookie,
	defaultPasskeyRateLimiter,
	deleteCognitoPasskeyVerified,
	getPasskeyCookieName,
	getPasskeyCookieOptions,
	isPasskeyManagementEnabled,
	listCognitoPasskeys,
	PASSKEY_ENROLL_COOKIE_MAX_AGE_SECONDS,
	type PasskeyCredentialSummary,
	type PasskeyEnrollResult,
	type PasskeyNoticeCode,
	parsePasskeyEnrollmentResult,
	parsePasskeyNotice,
	readPasskeyTokenCookie,
	sealPasskeyEnrollPendingCookie,
	startPasskeyAuthorization,
	verifyPasskeyEnrollPendingCookie
} from '#lib/server/cognito-passkey.js';
import { getServerConfig } from '#lib/server/env.js';
import type { Actions, PageServerLoad } from './$types';

export type PasskeyLoadError = 'rate_limited' | 'unavailable';
export type PasskeyActionError =
	'reauth_required' | 'rate_limited' | 'invalid_credential' | 'not_found' | 'unavailable';
export type PasskeyActionSuccess = 'deleted' | 'already_deleted';

async function requireCognitoPasskeyContext(locals: App.Locals, headers: Headers) {
	const config = getServerConfig();
	if (!locals.user || !isPasskeyManagementEnabled(config)) {
		error(404, 'Not Found');
	}

	const auth = await getAuth();
	const cognitoSub = await resolveSignedInCognitoSubject(auth, headers, locals.user.id);
	if (!cognitoSub) {
		error(404, 'Not Found');
	}

	return { config, user: locals.user, cognitoSub };
}

export const load: PageServerLoad = async ({ locals, request, cookies, url, setHeaders }) => {
	setHeaders({ 'cache-control': 'no-store' });

	const { config, user, cognitoSub } = await requireCognitoPasskeyContext(locals, request.headers);

	let enrollResult: PasskeyEnrollResult | null = null;
	const rawEnrollResult = parsePasskeyEnrollmentResult(url);
	if (rawEnrollResult !== null) {
		const rawEnrollCookie = cookies.get(getPasskeyCookieName('enroll', config));
		clearPasskeyCookie(cookies, 'enroll', config);
		if (verifyPasskeyEnrollPendingCookie(rawEnrollCookie, user.id, cognitoSub, config)) {
			enrollResult = rawEnrollResult;
		}
	}

	let notice: PasskeyNoticeCode | null = parsePasskeyNotice(url);

	const rawTokenCookie = cookies.get(getPasskeyCookieName('token', config));
	const tokenPayload = readPasskeyTokenCookie(rawTokenCookie, user.id, cognitoSub, config);
	if (rawTokenCookie && !tokenPayload) {
		clearPasskeyCookie(cookies, 'token', config);
	}

	if (!tokenPayload) {
		return {
			authorized: false,
			credentials: [] as PasskeyCredentialSummary[],
			enrollResult,
			notice,
			loadError: null as PasskeyLoadError | null
		};
	}

	try {
		const credentials = await listCognitoPasskeys(tokenPayload.accessToken, user.id, config);
		return {
			authorized: true,
			credentials,
			enrollResult,
			notice,
			loadError: null as PasskeyLoadError | null
		};
	} catch (err) {
		if (err instanceof CognitoPasskeyApiError) {
			if (err.kind === 'reauth_required') {
				clearPasskeyCookie(cookies, 'token', config);
				notice = 'session_expired';
				return {
					authorized: false,
					credentials: [] as PasskeyCredentialSummary[],
					enrollResult,
					notice,
					loadError: null as PasskeyLoadError | null
				};
			}
			if (err.kind === 'rate_limited') {
				return {
					authorized: true,
					credentials: [] as PasskeyCredentialSummary[],
					enrollResult,
					notice,
					loadError: 'rate_limited' as PasskeyLoadError
				};
			}
		}
		return {
			authorized: true,
			credentials: [] as PasskeyCredentialSummary[],
			enrollResult,
			notice,
			loadError: 'unavailable' as PasskeyLoadError
		};
	}
};

export const actions: Actions = {
	authorize: async ({ locals, request, cookies }) => {
		const { config, user, cognitoSub } = await requireCognitoPasskeyContext(
			locals,
			request.headers
		);
		if (!defaultPasskeyRateLimiter.consume(user.id, 'write')) {
			return fail(429, { actionError: 'rate_limited' as PasskeyActionError });
		}
		const { authorizeUrl, stateCookieValue, maxAge } = startPasskeyAuthorization(
			config,
			user.id,
			cognitoSub,
			{ forceLogin: false }
		);
		cookies.set(
			getPasskeyCookieName('state', config),
			stateCookieValue,
			getPasskeyCookieOptions(config, maxAge)
		);
		redirect(303, authorizeUrl, { external: [`https://${config.cognitoDomain}`] });
	},

	reauthorize: async ({ locals, request, cookies }) => {
		const { config, user, cognitoSub } = await requireCognitoPasskeyContext(
			locals,
			request.headers
		);
		if (!defaultPasskeyRateLimiter.consume(user.id, 'write')) {
			return fail(429, { actionError: 'rate_limited' as PasskeyActionError });
		}
		const { authorizeUrl, stateCookieValue, maxAge } = startPasskeyAuthorization(
			config,
			user.id,
			cognitoSub,
			{ forceLogin: true }
		);
		cookies.set(
			getPasskeyCookieName('state', config),
			stateCookieValue,
			getPasskeyCookieOptions(config, maxAge)
		);
		redirect(303, authorizeUrl, { external: [`https://${config.cognitoDomain}`] });
	},

	enroll: async ({ locals, request, cookies }) => {
		const { config, user, cognitoSub } = await requireCognitoPasskeyContext(
			locals,
			request.headers
		);
		const tokenPayload = readPasskeyTokenCookie(
			cookies.get(getPasskeyCookieName('token', config)),
			user.id,
			cognitoSub,
			config
		);
		if (!tokenPayload) {
			clearPasskeyCookie(cookies, 'token', config);
			return fail(401, { actionError: 'reauth_required' as PasskeyActionError });
		}
		if (!defaultPasskeyRateLimiter.consume(user.id, 'write')) {
			return fail(429, { actionError: 'rate_limited' as PasskeyActionError });
		}
		const pendingValue = sealPasskeyEnrollPendingCookie(user.id, cognitoSub, config);
		cookies.set(
			getPasskeyCookieName('enroll', config),
			pendingValue,
			getPasskeyCookieOptions(config, PASSKEY_ENROLL_COOKIE_MAX_AGE_SECONDS)
		);
		redirect(303, buildCognitoPasskeyAddUrl(config), {
			external: [`https://${config.cognitoDomain}`]
		});
	},

	delete: async ({ locals, request, cookies }) => {
		const { config, user, cognitoSub } = await requireCognitoPasskeyContext(
			locals,
			request.headers
		);
		const tokenPayload = readPasskeyTokenCookie(
			cookies.get(getPasskeyCookieName('token', config)),
			user.id,
			cognitoSub,
			config
		);
		if (!tokenPayload) {
			clearPasskeyCookie(cookies, 'token', config);
			return fail(401, { actionError: 'reauth_required' as PasskeyActionError });
		}

		const formData = await request.formData();
		const credentialId = String(formData.get('credentialId') ?? '').trim();
		if (!credentialId) {
			return fail(400, { actionError: 'invalid_credential' as PasskeyActionError });
		}

		try {
			const outcome = await deleteCognitoPasskeyVerified(
				tokenPayload.accessToken,
				credentialId,
				user.id,
				config
			);
			if (outcome === 'not_found') {
				return fail(404, { actionError: 'not_found' as PasskeyActionError });
			}
			return { actionSuccess: outcome as PasskeyActionSuccess };
		} catch (err) {
			if (err instanceof CognitoPasskeyApiError) {
				if (err.kind === 'reauth_required') {
					clearPasskeyCookie(cookies, 'token', config);
					return fail(401, { actionError: 'reauth_required' as PasskeyActionError });
				}
				if (err.kind === 'rate_limited') {
					return fail(429, { actionError: 'rate_limited' as PasskeyActionError });
				}
			}
			return fail(502, { actionError: 'unavailable' as PasskeyActionError });
		}
	}
};
