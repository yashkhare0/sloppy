import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// CLI subprocesses inherit the test catalog rather than publishing fixtures to the user's dashboard.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sloppy-test-catalog-'));
process.env.SLOPPY_HOME = directory;
process.on('exit', () => fs.rmSync(directory, { recursive: true, force: true }));
