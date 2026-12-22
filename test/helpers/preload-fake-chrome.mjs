// `node --import` preload: gives a copse2 CLI process the fake Chrome, so its whole lifetime (start → exit) can
// be timed without a browser. COPSE_FAKE is the makeFakeChrome config as JSON.
import { makeFakeChrome, usePuppeteerFake } from './fake-chrome.mjs';
await usePuppeteerFake(makeFakeChrome(JSON.parse(process.env.COPSE_FAKE || '{}')));
