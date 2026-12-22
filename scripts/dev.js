'use strict';

const { spawn } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const webpackBin = path.join(rootDir, 'node_modules', '.bin', 'webpack');

const children = [];

function spawnChild(command, args) {
    const child = spawn(command, args, {
        cwd: rootDir,
        stdio: 'inherit',
        env: process.env,
    });
    children.push(child);
    return child;
}

function shutdown(exitCode) {
    for (const child of children) {
        if (!child.killed) {
            child.kill('SIGTERM');
        }
    }
    process.exit(exitCode);
}

const apiServer = spawnChild(process.execPath, ['server.js', '--api-only']);
const webpackServer = spawnChild(webpackBin, ['serve', '--mode', 'development']);

apiServer.on('exit', (code) => shutdown(code ?? 0));
webpackServer.on('exit', (code) => shutdown(code ?? 0));

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
