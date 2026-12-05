import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

import { isLocalToken } from './local-token-format.mjs';

const TOKEN_FILE_NAME = 'local-token';
const TOKEN_FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
// Localized Windows names are unreliable; these well-known SIDs keep backups and
// administration working after inheritance is removed.
const WINDOWS_PRINCIPALS = ['*S-1-5-18', '*S-1-5-32-544'];

function validateToken(value, source) {
    if (!isLocalToken(value)) {
        throw new Error(`本地管理令牌无效（${source}），应为 43 位 base64url。`);
    }
    return value;
}

/** The current interactive user as a Windows principal name, or null when unknown. */
function windowsOwner() {
    const name = process.env.USERNAME;
    if (!name) {
        return null;
    }
    return process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${name}` : name;
}

/**
 * Restrict the token file to its owner. POSIX has mode bits; Windows has none, so
 * chmod alone would leave the file readable by whoever inherited the directory's
 * ACL. There the ACL is reset to the owner, SYSTEM and the Administrators group;
 * a filesystem without ACL support keeps the file as-is and warns.
 */
function tightenTokenFile(file) {
    try {
        chmodSync(file, TOKEN_FILE_MODE);
    } catch (error) {
        console.warn('AIChat local management token file is not private (%s): %s', file, error.message);
        return;
    }
    const owner = process.platform === 'win32' ? windowsOwner() : null;
    if (!owner) {
        return;
    }
    const args = [file, '/inheritance:r', '/grant:r', `${owner}:F`];
    for (const principal of WINDOWS_PRINCIPALS) {
        args.push('/grant:r', `${principal}:F`);
    }
    try {
        execFileSync('icacls', args, { stdio: 'ignore' });
    } catch (error) {
        console.warn('AIChat local management token file ACL was not tightened (%s): %s', file, error.message);
    }
}

function readExistingToken(file) {
    const existing = lstatSync(file);
    if (existing.isSymbolicLink()) {
        throw new Error(`本地管理令牌文件不能是符号链接：${file}`);
    }
    if (!existing.isFile()) {
        throw new Error(`本地管理令牌路径不是普通文件：${file}`);
    }
    // Repair an overly permissive file; read-only secret mounts keep serving.
    tightenTokenFile(file);
    return validateToken(readFileSync(file, 'utf8').trim(), file);
}

function readOrCreateToken(file) {
    mkdirSync(dirname(file), { recursive: true, mode: DIRECTORY_MODE });
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing) {
        return readExistingToken(file);
    }
    const token = randomBytes(32).toString('base64url');
    try {
        writeFileSync(file, `${token}\n`, { mode: TOKEN_FILE_MODE, flag: 'wx' });
    } catch (error) {
        // Another process may create the file between the check and the write.
        if (error.code !== 'EEXIST') {
            throw error;
        }
        return readExistingToken(file);
    }
    tightenTokenFile(file);
    return token;
}

/**
 * Own the loopback management credential. A default local server creates the token
 * file on first start; non-local deployments must opt in with an explicit token or
 * token file. Returns null when AI administration is not configured, so the web
 * dashboard remains the only management surface.
 */
export function ensureLocalAdmin({ dbPath, env, localHttp }) {
    const explicitToken = env.AI_CHAT_LOCAL_TOKEN;
    const explicitFile = env.AI_CHAT_LOCAL_TOKEN_FILE;
    const explicit = explicitToken !== undefined || explicitFile !== undefined;
    if (!localHttp && !explicit) {
        return null;
    }
    if (explicitToken !== undefined) {
        return { token: validateToken(explicitToken.trim(), 'AI_CHAT_LOCAL_TOKEN'), file: null, explicit };
    }
    const file = explicitFile ?? join(dirname(dbPath), TOKEN_FILE_NAME);
    return { token: readOrCreateToken(file), file, explicit };
}
