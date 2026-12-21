#!/usr/bin/env node

/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

// Writes the latest.json update manifest uploaded next to a GitHub release.
// The installed IDE fetches:
//   https://github.com/<owner>/<repo>/releases/latest/download/latest.json
//
// Usage:
//   node scripts/write-update-manifest.js \
//     --version 0.3.0 \
//     --appimage dist/Wonder-Dev-0.3.0-x86_64.AppImage \
//     --output dist/latest.json \
//     [--repo Haider328462/wonder-dev] \
//     [--release-url https://github.com/.../releases/tag/v0.3.0] \
//     [--notes "What changed"]

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
    const args = {};
    for (let index = 0; index < argv.length; index++) {
        const token = argv[index];
        if (!token.startsWith('--')) {
            continue;
        }
        const key = token.slice(2);
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith('--')) {
            args[key] = next;
            index++;
        } else {
            args[key] = 'true';
        }
    }
    return args;
}

function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const version = (args.version || require(path.join(__dirname, '..', 'package.json')).version).replace(/^v/i, '');
    const repo = args.repo || 'Haider328462/wonder-dev';
    const appImage = args.appimage;
    if (!appImage) {
        throw new Error('Missing --appimage <path>');
    }
    const assetPath = path.resolve(process.cwd(), appImage);
    const stat = fs.statSync(assetPath);
    const assetName = path.basename(assetPath);
    const arch = args.arch || (assetName.includes('arm64') ? 'arm64' : 'x64');
    const platformKey = args.platform || `linux-${arch}`;
    const tag = args.tag || `v${version}`;
    const releaseUrl = args['release-url'] || `https://github.com/${repo}/releases/tag/${tag}`;
    const assetUrl = args['asset-url'] || `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(assetName)}`;
    const output = path.resolve(process.cwd(), args.output || path.join(path.dirname(assetPath), 'latest.json'));

    const manifest = {
        version,
        publishedAt: args['published-at'] || new Date().toISOString(),
        releaseUrl,
        ...(args.notes ? { releaseNotes: args.notes } : {}),
        assets: {
            [platformKey]: {
                name: assetName,
                url: assetUrl,
                sha256: await sha256File(assetPath),
                size: stat.size
            }
        }
    };
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Wrote ${output}`);
    console.log(JSON.stringify(manifest, null, 2));
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
