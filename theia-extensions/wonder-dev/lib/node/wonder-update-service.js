/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
var __asyncValues = (this && this.__asyncValues) || function (o) {
    if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
    var m = o[Symbol.asyncIterator], i;
    return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function () { return this; }, i);
    function verb(n) { i[n] = o[n] && function (v) { return new Promise(function (resolve, reject) { v = o[n](v), settle(resolve, reject, v.done, v.value); }); }; }
    function settle(resolve, reject, d, v) { Promise.resolve(v).then(function(v) { resolve({ value: v, done: d }); }, reject); }
};
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { WONDER_APP_VERSION, WONDER_UPDATE_MANIFEST_URL } from '../common/wonder-protocol.js';
const MANIFEST_TIMEOUT_MS = 10000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const CACHE_DIR = path.join(os.homedir(), '.cache', 'wonder-dev');
const UPDATE_LOG_FILE = path.join(CACHE_DIR, 'update.log');
/** Strip a leading `v` and build metadata; keep prerelease tag for comparison. */
export function normalizeVersion(version) {
    return version.trim().replace(/^v/i, '').split('+')[0];
}
/** Numeric semver comparison; prereleases sort before the matching release. */
export function compareVersions(a, b) {
    var _a, _b;
    const parse = (value) => {
        const normalized = normalizeVersion(value);
        const [corePart, prerelease] = normalized.split('-', 2);
        const core = corePart.split('.').map(part => {
            const parsed = Number.parseInt(part, 10);
            return Number.isFinite(parsed) ? parsed : 0;
        });
        while (core.length < 3) {
            core.push(0);
        }
        return { core, prerelease };
    };
    const left = parse(a);
    const right = parse(b);
    for (let index = 0; index < Math.max(left.core.length, right.core.length); index++) {
        const diff = ((_a = left.core[index]) !== null && _a !== void 0 ? _a : 0) - ((_b = right.core[index]) !== null && _b !== void 0 ? _b : 0);
        if (diff !== 0) {
            return diff < 0 ? -1 : 1;
        }
    }
    if (left.prerelease === right.prerelease) {
        return 0;
    }
    if (!left.prerelease) {
        return 1;
    }
    if (!right.prerelease) {
        return -1;
    }
    return left.prerelease < right.prerelease ? -1 : 1;
}
function readPackageVersion() {
    const candidates = [
        path.resolve(import.meta.dirname, '../..', 'package.json'),
        path.resolve(import.meta.dirname, '../../..', 'package.json')
    ];
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
            if (typeof parsed.version === 'string' && parsed.version.trim()) {
                return normalizeVersion(parsed.version);
            }
        }
        catch (_a) {
            // Try the next candidate.
        }
    }
    return undefined;
}
export function currentAppVersion() {
    var _a;
    return (_a = readPackageVersion()) !== null && _a !== void 0 ? _a : WONDER_APP_VERSION;
}
/**
 * Detect how this process was installed. Packaged builds run from an AppImage
 * (`APPIMAGE` is set by the runtime) or from an unpacked Electron directory next to
 * `resources/app.asar`; development runs from `node_modules/electron/dist` and cannot
 * replace itself.
 */
export function detectInstallTarget() {
    const appImage = process.env.APPIMAGE;
    if (appImage && fs.existsSync(appImage)) {
        return { kind: 'appimage', appImagePath: appImage };
    }
    const execDir = path.dirname(process.execPath);
    if (fs.existsSync(path.join(execDir, 'resources', 'app.asar'))) {
        const launcher = path.join(execDir, 'wonder-dev');
        const binary = path.join(execDir, 'wonder-dev.bin');
        const launcherPath = fs.existsSync(launcher) ? launcher : binary;
        if (fs.existsSync(launcherPath)) {
            return { kind: 'unpacked', installDir: execDir, launcherPath };
        }
    }
    return { kind: 'unsupported' };
}
function platformAssetKey() {
    return `linux-${process.arch}`;
}
function assetFor(manifest) {
    const assets = manifest.assets;
    if (!assets || typeof assets !== 'object') {
        return undefined;
    }
    return assets[platformAssetKey()];
}
function getStream(url, timeoutMs, redirects = MAX_REDIRECTS) {
    return new Promise((resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch (_a) {
            reject(new Error(`Invalid update URL: ${url}`));
            return;
        }
        const client = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : undefined;
        if (!client) {
            reject(new Error(`Unsupported update URL protocol: ${parsed.protocol}`));
            return;
        }
        const request = client.get(parsed, {
            headers: {
                'User-Agent': `Wonder-Dev/${currentAppVersion()}`,
                'Accept': 'application/json, application/octet-stream, */*'
            }
        }, response => {
            var _a;
            const status = (_a = response.statusCode) !== null && _a !== void 0 ? _a : 0;
            if (status >= 300 && status < 400 && response.headers.location) {
                response.resume();
                if (redirects <= 0) {
                    reject(new Error('Too many redirects while downloading the update'));
                    return;
                }
                let next;
                try {
                    next = new URL(response.headers.location, parsed).toString();
                }
                catch (_b) {
                    reject(new Error('Invalid redirect URL while downloading the update'));
                    return;
                }
                getStream(next, timeoutMs, redirects - 1).then(resolve, reject);
                return;
            }
            if (status < 200 || status >= 300) {
                response.resume();
                reject(new Error(`Update server returned HTTP ${status} for ${url}`));
                return;
            }
            resolve({ stream: response, finalUrl: url });
        });
        request.setTimeout(timeoutMs, () => {
            request.destroy(new Error(`Update request timed out after ${Math.round(timeoutMs / 1000)}s`));
        });
        request.on('error', reject);
    });
}
async function fetchManifest(url) {
    var _a, e_1, _b, _c;
    const { stream } = await getStream(url, MANIFEST_TIMEOUT_MS);
    const chunks = [];
    let total = 0;
    try {
        for (var _d = true, stream_1 = __asyncValues(stream), stream_1_1; stream_1_1 = await stream_1.next(), _a = stream_1_1.done, !_a; _d = true) {
            _c = stream_1_1.value;
            _d = false;
            const chunk = _c;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buffer.length;
            if (total > MAX_MANIFEST_BYTES) {
                stream.destroy();
                throw new Error('Update manifest is unexpectedly large');
            }
            chunks.push(buffer);
        }
    }
    catch (e_1_1) { e_1 = { error: e_1_1 }; }
    finally {
        try {
            if (!_d && !_a && (_b = stream_1.return)) await _b.call(stream_1);
        }
        finally { if (e_1) throw e_1.error; }
    }
    let parsed;
    try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    catch (_e) {
        throw new Error('Update manifest is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Update manifest has an unexpected shape');
    }
    const manifest = parsed;
    if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
        throw new Error('Update manifest is missing a version');
    }
    return manifest;
}
async function downloadFile(url, destination, expectedSha256, expectedSize, onProgress) {
    var _a;
    const { stream } = await getStream(url, 60000);
    const headerSize = Number.parseInt(String((_a = stream.headers['content-length']) !== null && _a !== void 0 ? _a : ''), 10);
    const total = Number.isFinite(headerSize) && headerSize > 0 ? headerSize : expectedSize;
    const hash = crypto.createHash('sha256');
    const output = fs.createWriteStream(destination, { mode: 0o755 });
    let received = 0;
    let lastReport = 0;
    await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (error) => {
            if (settled) {
                return;
            }
            settled = true;
            output.destroy();
            stream.destroy();
            reject(error);
        };
        stream.on('data', (chunk) => {
            received += chunk.length;
            hash.update(chunk);
            if (!output.write(chunk)) {
                stream.pause();
                output.once('drain', () => stream.resume());
            }
            const now = Date.now();
            if (now - lastReport >= 250 || (total !== undefined && received >= total)) {
                lastReport = now;
                onProgress(received, total);
            }
        });
        stream.on('error', error => fail(error));
        output.on('error', error => fail(error));
        stream.on('end', () => output.end());
        output.on('finish', () => {
            if (!settled) {
                settled = true;
                resolve();
            }
        });
    });
    const digest = hash.digest('hex');
    if (digest.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
        await fs.promises.rm(destination, { force: true });
        throw new Error(`Update checksum mismatch: expected ${expectedSha256}, got ${digest}`);
    }
    if (expectedSize !== undefined && received !== expectedSize) {
        await fs.promises.rm(destination, { force: true });
        throw new Error(`Update download was incomplete (expected ${expectedSize} bytes, got ${received})`);
    }
    return digest;
}
async function extractAppImage(appImagePath, stagingDir) {
    await fs.promises.mkdir(stagingDir, { recursive: true });
    await fs.promises.chmod(appImagePath, 0o755);
    await new Promise((resolve, reject) => {
        var _a;
        const child = spawn(appImagePath, ['--appimage-extract'], {
            cwd: stagingDir,
            env: Object.assign(Object.assign({}, process.env), { APPIMAGE_EXTRACT_AND_RUN: '1' }),
            stdio: ['ignore', 'ignore', 'pipe']
        });
        let stderr = '';
        (_a = child.stderr) === null || _a === void 0 ? void 0 : _a.on('data', data => {
            stderr = (stderr + String(data)).slice(-4000);
        });
        child.on('error', reject);
        child.on('exit', code => {
            if (code === 0) {
                resolve();
            }
            else {
                reject(new Error(`Could not extract the update AppImage (exit ${code !== null && code !== void 0 ? code : 'unknown'}): ${stderr.trim()}`));
            }
        });
    });
    const extracted = path.join(stagingDir, 'squashfs-root');
    if (!fs.existsSync(path.join(extracted, 'wonder-dev.bin')) && !fs.existsSync(path.join(extracted, 'wonder-dev'))) {
        throw new Error('The update AppImage did not contain a Wonder Dev installation');
    }
    return extracted;
}
function timestamp() {
    const now = new Date();
    const pad = (value, width = 2) => String(value).padStart(width, '0');
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}
const RESTART_HELPER_SCRIPT = `#!/usr/bin/env bash
set -u
LOG="$1"
exec >>"$LOG" 2>&1
echo "[$(date -Is)] update helper started (pid $$, ppid $PPID)"
MODE="$2"
APP_PID="$3"
BACKEND_PID="$4"
shift 4

is_alive() {
  local pid="$1"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/stat" ]; then
    local state
    state=$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null)
    [ "$state" = "Z" ] && return 1
  fi
  return 0
}

sleep 1.2
for PID in "$APP_PID" "$BACKEND_PID"; do
  if is_alive "$PID"; then
    echo "asking process $PID to quit"
    kill -TERM "$PID" 2>/dev/null || true
  fi
done
for _ in $(seq 1 150); do
  ALIVE=0
  for PID in "$APP_PID" "$BACKEND_PID"; do
    if is_alive "$PID"; then ALIVE=1; fi
  done
  if [ "$ALIVE" -eq 0 ]; then break; fi
  sleep 0.1
done
for PID in "$APP_PID" "$BACKEND_PID"; do
  if is_alive "$PID"; then
    echo "process $PID still running; sending SIGKILL"
    kill -KILL "$PID" 2>/dev/null || true
  fi
done
sleep 0.3

launch() {
  local exe="$1"; shift
  echo "launching $exe $*"
  if command -v setsid >/dev/null 2>&1; then
    setsid "$exe" "$@" </dev/null >/dev/null 2>&1 &
  else
    nohup "$exe" "$@" </dev/null >/dev/null 2>&1 &
  fi
}

if [ "$MODE" = "appimage" ]; then
  NEW="$1"; TARGET="$2"; shift 2
  chmod +x "$NEW" 2>/dev/null || true
  if mv -f "$NEW" "$TARGET"; then
    chmod +x "$TARGET" 2>/dev/null || true
    echo "replaced AppImage at $TARGET"
  else
    echo "failed to replace AppImage at $TARGET"
    rm -f "$NEW"
  fi
  launch "$TARGET" "$@"
elif [ "$MODE" = "unpacked" ]; then
  STAGING="$1"; INSTALL_DIR="$2"; BACKUP="$3"; LAUNCHER="$4"; shift 4
  if [ -e "$INSTALL_DIR" ] && ! mv "$INSTALL_DIR" "$BACKUP"; then
    echo "failed to move current install to $BACKUP; aborting update"
    rm -rf "$STAGING"
    launch "$LAUNCHER" "$@"
  else
    if mv "$STAGING" "$INSTALL_DIR"; then
      echo "installed update into $INSTALL_DIR (backup $BACKUP)"
      rmdir "$(dirname "$STAGING")" 2>/dev/null || true
      PARENT="$(dirname "$INSTALL_DIR")"
      BASE="$(basename "$INSTALL_DIR")"
      ls -dt "$PARENT/$BASE.bak."* 2>/dev/null | tail -n +3 | xargs -r rm -rf
      launch "$INSTALL_DIR/$(basename "$LAUNCHER")" "$@"
    else
      echo "failed to move staging into $INSTALL_DIR; restoring backup"
      mv "$BACKUP" "$INSTALL_DIR" 2>/dev/null || true
      launch "$INSTALL_DIR/$(basename "$LAUNCHER")" "$@"
    fi
  fi
else
  echo "unknown update mode: $MODE"
fi
rm -f "$0" 2>/dev/null || true
`;
function appLaunchArgs() {
    var _a;
    const cacheFile = path.join(CACHE_DIR, 'launch.json');
    try {
        const state = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (state.pid === process.ppid && Array.isArray(state.args)) {
            return state.args.filter((arg) => typeof arg === 'string' && arg !== '--no-sandbox');
        }
    }
    catch (_b) {
        // Fall through to /proc parsing.
    }
    try {
        const raw = fs.readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8');
        const parts = raw.split('\0').filter(Boolean);
        if (parts.length <= 1 && ((_a = parts[0]) === null || _a === void 0 ? void 0 : _a.includes(' '))) {
            return parts[0].split(' ').slice(1).filter(arg => arg && arg !== '--no-sandbox');
        }
        return parts.slice(1).filter(arg => arg !== '--no-sandbox');
    }
    catch (_c) {
        return [];
    }
}
function spawnRestartHelper(log, args) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const scriptPath = path.join(CACHE_DIR, `restart-${Date.now()}.sh`);
    fs.writeFileSync(scriptPath, RESTART_HELPER_SCRIPT, { mode: 0o755 });
    // Theia's backend graceful shutdown terminates every descendant of the backend
    // process tree, including detached children. Double-fork through a short-lived
    // shell so the real helper is reparented to init before the app is asked to quit.
    const launcher = 'if command -v setsid >/dev/null 2>&1; then setsid "$@" </dev/null >/dev/null 2>&1 & else nohup "$@" </dev/null >/dev/null 2>&1 & fi';
    const child = spawn('/bin/bash', ['-c', launcher, 'wonder-update-helper', '/bin/bash', scriptPath, UPDATE_LOG_FILE, ...args], {
        detached: true,
        stdio: 'ignore',
        env: Object.assign({}, process.env)
    });
    child.on('error', error => log(`failed to start restart helper: ${error.message}`));
    child.unref();
}
export class WonderUpdateService {
    constructor(log, onProgress) {
        this.log = log;
        this.onProgress = onProgress;
        this.installing = false;
    }
    manifestUrl() {
        return process.env.WONDER_UPDATE_MANIFEST_URL || WONDER_UPDATE_MANIFEST_URL;
    }
    async check() {
        const currentVersion = currentAppVersion();
        const target = detectInstallTarget();
        const checkedAt = Date.now();
        this.onProgress({ phase: 'checking', message: 'Checking for updates…' });
        try {
            const manifest = await fetchManifest(this.manifestUrl());
            const latestVersion = normalizeVersion(manifest.version);
            const asset = assetFor(manifest);
            const updateAvailable = compareVersions(latestVersion, currentVersion) > 0;
            this.log(`update check: current ${currentVersion}, latest ${latestVersion}`);
            return {
                currentVersion,
                latestVersion,
                updateAvailable,
                canInstall: updateAvailable && target.kind !== 'unsupported' && !!(asset === null || asset === void 0 ? void 0 : asset.url),
                releaseUrl: manifest.releaseUrl,
                releaseNotes: manifest.releaseNotes,
                publishedAt: manifest.publishedAt,
                checkedAt
            };
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log(`update check failed: ${message}`);
            return {
                currentVersion,
                latestVersion: null,
                updateAvailable: false,
                canInstall: false,
                checkedAt,
                error: message
            };
        }
    }
    async install(requestedVersion) {
        if (this.installing) {
            throw new Error('A Wonder Dev update is already in progress.');
        }
        const target = detectInstallTarget();
        if (target.kind === 'unsupported') {
            throw new Error('Automatic updates are only available in the installed desktop application.');
        }
        this.installing = true;
        try {
            const manifest = await fetchManifest(this.manifestUrl());
            const latestVersion = normalizeVersion(manifest.version);
            const currentVersion = currentAppVersion();
            if (requestedVersion && compareVersions(normalizeVersion(requestedVersion), latestVersion) !== 0) {
                this.log(`requested update ${requestedVersion} differs from latest ${latestVersion}; installing latest`);
            }
            if (compareVersions(latestVersion, currentVersion) <= 0) {
                throw new Error(`Wonder Dev ${currentVersion} is already the latest version.`);
            }
            const asset = assetFor(manifest);
            if (!(asset === null || asset === void 0 ? void 0 : asset.url)) {
                throw new Error(`Release ${latestVersion} has no download for ${platformAssetKey()}.`);
            }
            if (!asset.sha256) {
                throw new Error(`Release ${latestVersion} is missing a SHA-256 checksum for ${platformAssetKey()}.`);
            }
            const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wonder-dev-update-'));
            const downloadPath = path.join(workDir, 'Wonder-Dev.AppImage');
            try {
                this.onProgress({
                    phase: 'downloading',
                    version: latestVersion,
                    percent: 0,
                    message: `Downloading Wonder Dev ${latestVersion}…`
                });
                await downloadFile(asset.url, downloadPath, asset.sha256, asset.size, (received, total) => {
                    const percent = total ? Math.min(100, Math.round((received / total) * 100)) : undefined;
                    this.onProgress({
                        phase: 'downloading',
                        version: latestVersion,
                        percent,
                        message: percent !== undefined
                            ? `Downloading Wonder Dev ${latestVersion}… ${percent}%`
                            : `Downloading Wonder Dev ${latestVersion}…`
                    });
                });
                this.onProgress({
                    phase: 'verifying',
                    version: latestVersion,
                    message: `Verified Wonder Dev ${latestVersion} download.`
                });
                const appPid = String(process.ppid);
                const backendPid = String(process.pid);
                const launchArgs = appLaunchArgs();
                const stamp = timestamp();
                if (target.kind === 'appimage') {
                    const appImagePath = target.appImagePath;
                    const stagedPath = `${appImagePath}.update-${stamp}`;
                    await fs.promises.copyFile(downloadPath, stagedPath);
                    await fs.promises.chmod(stagedPath, 0o755);
                    this.onProgress({
                        phase: 'installing',
                        version: latestVersion,
                        message: `Installing Wonder Dev ${latestVersion}…`
                    });
                    spawnRestartHelper(this.log, ['appimage', appPid, backendPid, stagedPath, appImagePath, ...launchArgs]);
                }
                else {
                    const installDir = target.installDir;
                    const parent = path.dirname(installDir);
                    const base = path.basename(installDir);
                    const stagingDir = path.join(parent, `.${base}.update-${stamp}`);
                    this.onProgress({
                        phase: 'extracting',
                        version: latestVersion,
                        message: `Extracting Wonder Dev ${latestVersion}…`
                    });
                    const extractedDir = await extractAppImage(downloadPath, stagingDir);
                    const backup = path.join(parent, `${base}.bak.${stamp}`);
                    this.onProgress({
                        phase: 'installing',
                        version: latestVersion,
                        message: `Installing Wonder Dev ${latestVersion}…`
                    });
                    spawnRestartHelper(this.log, [
                        'unpacked',
                        appPid,
                        backendPid,
                        extractedDir,
                        installDir,
                        backup,
                        target.launcherPath,
                        ...launchArgs
                    ]);
                }
                await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
                this.onProgress({
                    phase: 'restarting',
                    version: latestVersion,
                    message: `Restarting into Wonder Dev ${latestVersion}…`
                });
                this.log(`update ${latestVersion} staged; restart helper started`);
                return {
                    version: latestVersion,
                    restarting: true,
                    message: `Wonder Dev ${latestVersion} is installed. Restarting…`
                };
            }
            catch (error) {
                await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
                throw error;
            }
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log(`update install failed: ${message}`);
            this.onProgress({ phase: 'error', message: `Update failed: ${message}` });
            throw error;
        }
        finally {
            this.installing = false;
        }
    }
}
//# sourceMappingURL=wonder-update-service.js.map