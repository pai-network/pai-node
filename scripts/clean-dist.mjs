// Empties dist/ before a package build, so that a file left there by an older build cannot ship.
import { rmSync } from 'node:fs';

rmSync(new URL('../dist', import.meta.url), { recursive: true, force: true });
