// Record the surface other projects bind to (package exports, public names, driver methods) in checks/surface.json.
// test/consistency.test.js compares against it. Run this only when the change is meant: node checks/surface.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { makeFakeChrome, usePuppeteerFake } from '../test/helpers/fake-chrome.mjs';
import { connect } from '../src/drivers/puppeteer.js';
import { CONTRACT_VERSION } from '../src/capabilities.js';

await usePuppeteerFake(makeFakeChrome({ engineMs: null }));
const cp = await connect('http://game.test/', { engine: 'none' });
const names = async (p) => Object.keys(await import(p)).sort();
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const surface = { contractVersion: CONTRACT_VERSION, exports: Object.keys(pkg.exports).sort(), index: await names('../src/index.js'), harness: await names('../src/harness.js'), sensors: await names('../src/sensors/pixel.js'), driver: Object.keys(cp).sort() };
writeFileSync(new URL('./surface.json', import.meta.url), JSON.stringify(surface, null, 1) + '\n');
console.log('checks/surface.json written');
process.exit(0);
