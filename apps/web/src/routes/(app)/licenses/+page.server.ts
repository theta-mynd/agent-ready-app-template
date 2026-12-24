import clientLicenses from '#lib/generated/client-licenses.json';
import { getServerConfig } from '#lib/server/env.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = () => {
	const config = getServerConfig();
	return {
		generatedAt: clientLicenses.generatedAt,
		packages: clientLicenses.packages,
		nativeLicensesUrl: config.nativeDeepLinkScheme
			? `${config.nativeDeepLinkScheme}://licenses`
			: null
	};
};
