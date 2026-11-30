// Downloads FPL data and writes the small fpl/data.json the FPL Scout page reads.
// Run by .github/workflows/fpl-data.yml (FPL's API can't be read straight from a browser).
import { writeFileSync } from 'node:fs';
import { slimFplData } from '../fpl/slim.js';

const get = async url => {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (FPL Scout data job)' } });
      if (r.ok) return r.json();
      console.error(url, r.status);
    } catch (e) { console.error(url, e.message); }
    await new Promise(r => setTimeout(r, 3000 * (i + 1)));
  }
  throw new Error('Failed to fetch ' + url);
};

const bootstrap = await get('https://fantasy.premierleague.com/api/bootstrap-static/');
const fixtures = await get('https://fantasy.premierleague.com/api/fixtures/');
const data = slimFplData(bootstrap, fixtures);
writeFileSync(new URL('../fpl/data.json', import.meta.url), JSON.stringify(data));
console.log(`Wrote ${data.players.length} players, ${data.fixtures.length} fixtures`);
