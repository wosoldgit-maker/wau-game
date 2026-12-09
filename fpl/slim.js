// Turns the big FPL API responses into the small data file the app uses.
// Used in the browser (live fallback) and by tools/fpl_fetch.mjs (GitHub Action).

export function slimFplData(bootstrap, fixtures) {
  const events = bootstrap.events.map(e => ({
    id: e.id,
    deadline: e.deadline_time,
    finished: !!e.finished,
    current: !!e.is_current,
    next: !!e.is_next,
  }));
  const teams = bootstrap.teams.map(t => ({ id: t.id, name: t.name, short: t.short_name }));
  const num = v => (v == null || v === '' ? 0 : Number(v) || 0);
  const players = bootstrap.elements.map(p => ({
    id: p.id,
    web: p.web_name,
    first: p.first_name,
    second: p.second_name,
    team: p.team,
    pos: p.element_type, // 1 GK, 2 DEF, 3 MID, 4 FWD
    cost: p.now_cost, // tenths of £m
    form: num(p.form),
    ppg: num(p.points_per_game),
    pts: num(p.total_points),
    mins: num(p.minutes),
    starts: num(p.starts),
    status: p.status, // a available, d doubtful, i injured, s suspended, u unavailable, n not in league
    chance: p.chance_of_playing_next_round, // null = no news
    news: p.news || '',
    ep: num(p.ep_next),
    xgi90: num(p.expected_goal_involvements_per_90),
    xgc90: num(p.expected_goals_conceded_per_90),
    own: num(p.selected_by_percent),
  })).filter(p => p.pos >= 1 && p.pos <= 4);
  const fx = fixtures
    .filter(f => f.event != null) // past ones too: an older screenshot's fixtures tell its clubs
    .map(f => [f.event, f.team_h, f.team_a, f.team_h_difficulty, f.team_a_difficulty]);
  return { updated: new Date().toISOString(), events, teams, players, fixtures: fx };
}
