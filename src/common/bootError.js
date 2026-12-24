// Copyright (C) 2017-2026 HomeBot Cinema
// Why did the app fail to start: does the person have to sign in again, or can the server not be reached?

const SIGN_IN = 'sign-in';
const UNREACHABLE = 'unreachable';
const PROBE_TIMEOUT = 8000;

// An expired login at the gateway in front of the site rarely arrives as a 401: it redirects the API call to its
// sign-in page on another origin, and fetch() reports that exactly like a dead network. So ask once more without
// following redirects. Never throws.
async function classifyBootError(error, fetchImpl = (typeof fetch === 'function' ? fetch : null)) {
    if (error && error.status === 401) return SIGN_IN;
    if (error && error.status) return UNREACHABLE;
    try {
        const res = await fetchImpl('/api/me', {
            redirect: 'manual',
            credentials: 'same-origin',
            cache: 'no-store',
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(PROBE_TIMEOUT) : undefined
        });
        return res.type === 'opaqueredirect' || res.status === 401 ? SIGN_IN : UNREACHABLE;
    } catch (_) {
        return UNREACHABLE;
    }
}

module.exports = { classifyBootError, SIGN_IN, UNREACHABLE };
