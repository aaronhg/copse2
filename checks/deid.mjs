// This repo is public and copse2 is developed against games that are not. Refuses anything SHAPED like a leak in
// the files git tracks or would add, and in the messages of commits that are not on the main branch yet.
//
// Only shapes live here. A list of the actual names to look for would itself be the leak, so there is none: a name
// that looks like it came from a codebase is reported unless this repo defines it or a person has reviewed it into
// .de-id.json. That does not replace reading the diff: a plain lower-case word gives nothing away by its shape.
//
//   node checks/deid.mjs            (part of `npm run check`)
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
const reviewed = JSON.parse(readFileSync(new URL('../.de-id.json', import.meta.url), 'utf8'));
const HOSTS = /(^|\.)(github\.com|githubusercontent\.com|npmjs\.(com|org)|eslint\.org|nodejs\.org|mozilla\.org|chromedevtools\.github\.io|claude\.ai|anthropic\.com|cocos\.com|pixijs\.com|example\.(com|org)|example|test|invalid|localhost)$/;

const RULES = [
  ['home directory path', /(?:\/Users|\/home)\/(?!you\b|name\b|username\b|runner\b)[\w.-]+|[A-Z]:\\Users\\[\w.-]+/g],
  ['private network address', /\b(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g],
  ['credential', /\b(?:gh[posu]_|github_pat_|sk-|xox[baprs]-|AKIA|AIza)[\w-]{10,}/g],
  ['email address', /\b[\w.%+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi, (m) => m === 'noreply@anthropic.com' || /^git@github\.com$/.test(m)],
  ['host', /https?:\/\/([\w.-]+\.[a-z]{2,})/gi, (m) => HOSTS.test(m.replace(/^https?:\/\//, ''))],
  ['encoded state in a url', /[#?&][\w]+=[A-Za-z0-9+/_-]{80,}/g],
  ['project number', /\bgc_?\d{4}\b/gi],
  ['CJK text (this repo is written in English)', /[\u3040-\u30ff\u4e00-\u9fff]{2,}/g],
];
const NAMES = [
  /\b(?:[A-Z][a-z]{2,}){2,}\b/g,
  /\b[A-Z][A-Za-z0-9]*(?:Mediator|Proxy|Command|Ctrl|Controller|View|Panel|Manager|Service)\b/g,
];

const files = [...new Set(git('ls-files', '-co', '--exclude-standard').split('\n'))].filter((f) => f && existsSync(new URL(`../${f}`, import.meta.url)) && !/^package-lock\.json$|\.(png|jpe?g|gif|ico|woff2?)$/.test(f));
const text = new Map(files.map((f) => [f, readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')]));
const own = new Set([...reviewed.safe, ...reviewed.public]);
for (const [f, s] of text) if (/\.m?js$/.test(f)) for (const m of s.matchAll(/(?:\b(?:const|let|var|function|class)\s+|@typedef[^\n]*\}\s+)([A-Za-z_$][\w$]*)|^\s*(?:export\s+)?([A-Za-z_$][\w$]*)\s*[:(]/gm)) own.add(m[1] || m[2]);

// With no origin/main (a new repo, or one that has never been pushed) every commit is still to be published: read them all.
const base = (() => { try { git('rev-parse', '--verify', '-q', 'origin/main'); return 'origin/main'; } catch { return null; } })();
const messages = (() => { try { return git('log', '--format=%h%n%B%x00', base ? `${base}..HEAD` : 'HEAD').split('\0').map((m) => m.trim()).filter(Boolean); } catch { return []; } })();   // no commit at all yet
for (const m of messages) { const [hash, ...body] = m.split('\n'); text.set(`commit ${hash}`, body.join('\n')); }

const found = [];
for (const [where, s] of text) {
  s.split('\n').forEach((line, i) => {
    const at = where.startsWith('commit ') ? where : `${where}:${i + 1}`;
    for (const [what, re, ok] of RULES) for (const m of line.matchAll(re)) if (!ok || !ok(m[0])) found.push(`${at}  ${what}: ${m[0].slice(0, 60)}`);
    if (where === '.de-id.json') return;
    for (const re of NAMES) for (const m of line.matchAll(re)) if (!own.has(m[0])) found.push(`${at}  name from another codebase? ${m[0]}`);
  });
}
for (const f of git('ls-files', '-ci', '--exclude-standard').split('\n').filter(Boolean)) found.push(`${f}  is git-ignored but tracked — ignored files are where this machine keeps game-specific data`);

if (found.length) {
  console.error(`${[...new Set(found)].join('\n')}\n\nde-id: ${new Set(found).size} candidate(s). Read each in its place. From a client's code, product or machine → replace it with a neutral\nequivalent (keep measured numbers, they are the evidence). Really ours, or public → add the name to .de-id.json, HOSTS here for a host.`);
  process.exit(1);
}
console.log(`de-id: clean — ${files.length} files, ${messages.length} commit message(s)${base ? ` since ${base}` : ' (all of them: there is no origin/main)'}`);
