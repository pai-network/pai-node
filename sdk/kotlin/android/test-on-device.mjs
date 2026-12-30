#!/usr/bin/env node
// Runs the SDK's tests on a connected Android phone or a running emulator,
// against a real node and relay on this computer.
//
//   npm run build && node sdk/tools/bench.mjs -- node sdk/kotlin/android/test-on-device.mjs {PAI_BENCH_FILE} [name of a test class ...]
//
// Without a settings file ("-" in its place) the interoperability tests are
// skipped. With more than one device, ANDROID_SERIAL says which.
//
// Gradle's own connectedAndroidTest is not used: it could hand the bench's
// token over only on a command line, which everybody on this computer and
// every app on some phones can read. Here it goes through a file of the test
// app. The test app is removed at the end, and its data with it.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = resolve(fileURLToPath(new URL('..', import.meta.url)));
const [settingsFile, ...classes] = process.argv.slice(2);
if (!settingsFile) {
  console.error('Usage: test-on-device.mjs <settings file of the bench, or -> [test class ...]');
  process.exit(2);
}
const settings = settingsFile === '-' ? undefined : JSON.parse(readFileSync(settingsFile, 'utf8'));
const APP = 'net.painetwork.device.test';
const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
const env = { ...process.env, PATH: [sdk && join(sdk, 'platform-tools'), process.env.PATH].filter(Boolean).join(delimiter) };

function run(program, args, options = {}) {
  const done = spawnSync(program, args, { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (done.error) throw done.error;
  if (done.status !== 0 && !options.mayFail) throw new Error(`${program} ${args[0]} failed (${done.status}): ${done.stderr ?? ''}${done.stdout ?? ''}`);
  return done.stdout ?? '';
}
const adb = (...args) => run('adb', args);

const gradle = process.env.PAI_GRADLE ?? join(project, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
run(gradle, ['-q', '--console=plain', ':pai-device-android:assembleDebugAndroidTest'], { cwd: project, stdio: 'inherit' });

const ports = settings ? [settings.PAI_BENCH_URL, ...settings.PAI_RELAY_DEV_MAP.split(',').map((entry) => entry.slice(entry.indexOf('=') + 1))].map((url) => new URL(url).port) : [];
let output = '';
try {
  adb('install', '-r', '-t', join(project, 'android', 'build', 'outputs', 'apk', 'androidTest', 'debug', 'pai-device-android-debug-androidTest.apk'));
  // The phone's own loopback address leads to this computer, for these ports only.
  for (const port of ports) adb('reverse', `tcp:${port}`, `tcp:${port}`);
  if (settings) run('adb', ['shell', `run-as ${APP} sh -c 'mkdir -p files && umask 077 && cat > files/bench.json'`], { input: JSON.stringify(settings) });
  const only = classes.length ? ['-e', 'class', classes.map((name) => `net.painetwork.device.${name}`).join(',')] : [];
  output = adb('shell', 'am', 'instrument', '-w', '-r', ...only, ...(settings ? ['-e', 'requireInterop', '1'] : []), `${APP}/net.painetwork.device.BenchRunner`);
} finally {
  for (const port of ports) run('adb', ['reverse', '--remove', `tcp:${port}`], { mayFail: true });
  run('adb', ['uninstall', APP], { mayFail: true });
}

// What `am instrument -r` prints for each test: its class and name, and 0 (passed), -3 or -4 (skipped), -1 or -2 (failed).
const counts = { passed: 0, skipped: 0, failed: 0 };
for (const part of output.split(/^INSTRUMENTATION_STATUS_CODE: /m).reduce((all, text, i, parts) => (i ? [...all, { code: Number.parseInt(text, 10), text: parts[i - 1] }] : all), [])) {
  if (part.code === 1) continue; // it begins
  const field = (name) => part.text.match(new RegExp(`^INSTRUMENTATION_STATUS: ${name}=([\\s\\S]*?)(?=^INSTRUMENTATION_STATUS|(?![\\s\\S]))`, 'm'))?.[1].trim();
  const result = part.code === 0 ? 'passed' : part.code < -2 ? 'skipped' : 'failed';
  counts[result]++;
  if (result !== 'passed') console.log(`${result}: ${field('class')}.${field('test')}${result === 'failed' ? `\n${field('stack') ?? ''}` : ''}`);
}
console.log(`On the device: ${counts.passed} passed, ${counts.skipped} skipped, ${counts.failed} failed.`);
// The last line of a run that was not cut off, by a crash for example.
const finished = /^INSTRUMENTATION_CODE: -1/m.test(output) && !/shortMsg=|Process crashed/.test(output);
if (!finished) console.error(output.slice(-3000));
process.exit(finished && counts.failed === 0 && counts.passed > 0 ? 0 : 1);
