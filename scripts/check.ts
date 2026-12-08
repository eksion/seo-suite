import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
for (const f of ['LICENSE','README.md','NOTICE.md','AGENTS.md','SECURITY.md','CONTRIBUTING.md']) {
  if (!existsSync(f)) throw new Error(`Missing ${f}`);
}
const files = execFileSync('git',['ls-files','--cached','--others','--exclude-standard','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
for (const f of files) {
  if (/(^|\/)(\.env(\..*)?|secrets\.enc|key)$/.test(f) || /^\.github\/workflows\/.*\.ya?ml$/i.test(f)) throw new Error(`Unexpected file: ${f}`);
  if (existsSync(f) && readFileSync(f).includes(['seo-suite','internal'].join('-'))) throw new Error(`Private repo reference: ${f}`);
}
