/**
 * The one definition of the local management credential format: 32 random bytes
 * encoded as unpadded base64url (43 characters). The server, the token file reader
 * and the MCP client all validate against this module so their rules cannot drift.
 */
export const LOCAL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

const BEARER_PATTERN = /^Bearer ([A-Za-z0-9_-]{43})$/u;

export function isLocalToken(value) {
    return typeof value === 'string' && LOCAL_TOKEN_PATTERN.test(value);
}

/** Return the credential carried by an Authorization header, or null when it is absent or malformed. */
export function bearerToken(header) {
    const match = BEARER_PATTERN.exec(header ?? '');
    return match ? match[1] : null;
}
