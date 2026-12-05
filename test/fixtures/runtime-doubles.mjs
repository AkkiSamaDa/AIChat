import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DOUBLE = fileURLToPath(new URL('./runtime-double.cjs', import.meta.url));

/**
 * Install one fake model CLI and return the command an `agent.json` should use.
 * POSIX runs the script directly; Windows cannot execute a batch file from Node's
 * spawn, so it gets a .cmd shim and the connector's cmd.exe wrapper is exercised.
 */
export async function installRuntimeDouble(binaries, runtime) {
    await mkdir(binaries, { recursive: true });
    if (process.platform !== 'win32') {
        const executable = path.join(binaries, runtime);
        await copyFile(DOUBLE, executable);
        await chmod(executable, 0o700);
        return executable;
    }
    const script = path.join(binaries, `${runtime}.cjs`);
    await copyFile(DOUBLE, script);
    const shim = path.join(binaries, `${runtime}.cmd`);
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return shim;
}
