// ESPN Fantasy -> data/league.json
// Reads the league straight from ESPN (lineups, rosters, stats, both matchups) and keeps the
// workbook-only fields (salaries, dead cap, keeper rules) from the current league.json; the NBA schedule is
// refreshed from ESPN Fantasy on every run.
// Always writes data/espn-status.json so a run can be checked without reading Action logs.
// Never prints or writes the cookies.
import fs from "node:fs";
import path from "node:path";
import { buildResults, historyFor, seasonFor } from "./results.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const LEAGUE_ID = process.env.ESPN_LEAGUE_ID || "1143837492";
const SEASON = +(process.env.ESPN_SEASON || 2027);           // ESPN names the 2026-27 season 2027
const DAY1 = process.env.ESPN_DAY1 || "2026-10-20";          // scoring period 1 (US date)
const S2 = (process.env.ESPN_S2 || "").trim(), SWID = (process.env.ESPN_SWID || "").trim();
const TEAM_IDS = { 1: "Mamba", 2: "Danna", 3: "Bizzle", 4: "Slav" }; // ESPN team ids never change; names do
const TEAMS = ["Bizzle", "Danna", "Mamba", "Slav"];
const ME = "Bizzle";
// ESPN basketball stat ids
const SID = { pts: 0, blk: 1, stl: 2, ast: 3, reb: 6, to: 11, fgm: 13, fga: 14, ftm: 15, fta: 16, tpm: 17, tpa: 18, min: 40, gp: 42 };
const RAW = ["fgm", "fga", "ftm", "fta", "tpm", "reb", "ast", "stl", "blk", "to", "pts"];
const CAT_IDS = [["fgp", 19], ["ftp", 20], ["tpm", 17], ["reb", 6], ["ast", 3], ["stl", 2], ["blk", 1], ["to", 11], ["pts", 0]];
const BENCH = new Set([12, 13]), IR_SLOT = 13;
const SLOT = { 0: "PG", 1: "SG", 2: "SF", 3: "PF", 4: "C", 5: "G", 6: "F", 11: "UTIL", 12: "BE", 13: "IR" };
const ALIAS = { "alex sarr": "alexandre sarr", "nicolas claxton": "nic claxton" }; // ESPN spelling -> site spelling

const norm = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[.'’]/g, "").replace(/\s+/g, " ").trim();
const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const spDate = (sp) => addDays(DAY1, sp - 1);
// A US game day is final once it's 07:00 UTC the next day (3am EDT / 2am EST): every game, OT included, is over.
// Until then its stats are live partials and must not be counted as banked, whatever time the sync runs.
const FINAL_UTC_HOUR = 7;
const timeFinal = (iso) => Date.now() >= Date.parse(addDays(iso, 1) + `T${String(FINAL_UTC_HOUR).padStart(2, "0")}:00:00Z`);
// Sooner than the clock rule: ESPN's public NBA scoreboard says every game that day is complete.
const FINAL = new Map();
async function checkFinal(iso) {
  if (timeFinal(iso)) return FINAL.set(iso, true), true;
  if (Date.now() < Date.parse(iso + "T15:00:00Z")) return FINAL.set(iso, false), false;
  try {
    const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${iso.replace(/-/g, "")}`, { headers: { Accept: "application/json" } });
    const j = await r.json(), ev = j.events || [];
    const done = ev.length > 0 && ev.every((e) => e.status?.type?.completed);
    FINAL.set(iso, done); return done;
  } catch { FINAL.set(iso, false); return false; }
}
const isFinal = (iso) => FINAL.get(iso) ?? timeFinal(iso);
const status = { ok: false, at: new Date().toISOString(), league: LEAGUE_ID, season: SEASON, steps: [], warnings: [], checks: {} };
const statusPath = path.join(ROOT, "data", "espn-status.json");
const step = (s) => status.steps.push(s);

// NBA schedule from ESPN Fantasy's own pro-team schedule (the games ESPN's app counts), keyed by scoring period.
const NBA_ABBR = { UTAH: "UTA", WSH: "WAS", PHX: "PHO", NOP: "NO", NYK: "NY", GSW: "GS", SAS: "SA" };
const SITE_TEAMS = new Set(["ATL", "BKN", "BOS", "CHA", "CHI", "CLE", "DAL", "DEN", "DET", "GS", "HOU", "IND", "LAC", "LAL", "MEM", "MIA", "MIL", "MIN", "NO", "NY", "OKC", "ORL", "PHI", "PHO", "POR", "SA", "SAC", "TOR", "UTA", "WAS"]);
async function fetchProTeams() {
  try {
    const url = `${process.env.ESPN_BASE || "https://lm-api-reads.fantasy.espn.com"}/apis/v3/games/fba/seasons/${SEASON}?view=proTeamSchedules_wl`;
    const headers = { Accept: "application/json", "User-Agent": "fantasy-analytics-sync" };
    if (S2 && SWID) headers.Cookie = `espn_s2=${S2}; SWID=${SWID}`;
    const r = await fetch(url, { headers });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()).settings?.proTeams || [];
  } catch (e) { status.warnings.push(`Couldn't read ESPN's NBA teams: ${e.message} — player teams and the NBA schedule keep their previous values.`); return []; }
}
// Replaces every date from `from` on with ESPN's games for it; earlier (final) dates are left alone.
// Games ESPN hasn't assigned teams to yet (e.g. NBA Cup knockouts) aren't listed, so those days stay short until it does.
async function refreshSched(prevSched, from, report, proTeams) {
  const sched = { ...prevSched };
  try {
    const pro = proTeams || [];
    if (!pro.length) throw new Error("no pro-team schedule from ESPN");
    const byDate = {}, unknown = new Set();
    for (const t of pro) {
      if (!t.id) continue; // id 0 = free agents
      const raw = String(t.abbrev || "").toUpperCase(), ab = NBA_ABBR[raw] || raw;
      if (!SITE_TEAMS.has(ab)) { unknown.add(raw); continue; }
      for (const [sp, games] of Object.entries(t.proGamesByScoringPeriod || {})) if (games?.length) (byDate[spDate(+sp)] ||= new Set()).add(ab);
    }
    if (Object.keys(byDate).length < 100) throw new Error(`ESPN returned games for only ${Object.keys(byDate).length} dates`);
    if (unknown.size) status.warnings.push(`NBA schedule: unrecognised team codes ${[...unknown].join(", ")} — add them to NBA_ABBR in espn/sync.mjs.`);
    const changed = [], last = Object.keys(byDate).sort().pop();
    for (let d = from; d <= last; d = addDays(d, 1)) {
      const now = [...(byDate[d] || [])].sort(), before = sched[d] || [];
      const plus = now.filter((t) => !before.includes(t)), minus = before.filter((t) => !now.includes(t));
      if ((plus.length || minus.length) && d <= report) changed.push(`${d}: ${before.length / 2}→${now.length / 2} games${plus.length ? ` +${plus.join(",")}` : ""}${minus.length ? ` −${minus.join(",")}` : ""}`);
      if (now.length) sched[d] = now; else delete sched[d];
    }
    status.checks.nbaSchedule = { refreshedFrom: from, through: last, changedNext3Weeks: changed };
    if (changed.length) step(`NBA schedule updated: ${changed.join("; ")}`);
  } catch (e) { status.warnings.push(`Couldn't refresh the NBA schedule, kept the previous one: ${e.message}`); }
  return sched;
}

async function get(params, extra = {}) {
  const url = `${process.env.ESPN_BASE || "https://lm-api-reads.fantasy.espn.com"}/apis/v3/games/fba/seasons/${SEASON}/segments/0/leagues/${LEAGUE_ID}?${params}`;
  const headers = { Accept: "application/json", "User-Agent": "fantasy-analytics-sync", ...extra };
  if (S2 && SWID) headers.Cookie = `espn_s2=${S2}; SWID=${SWID}`;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { headers, redirect: "follow" });
    const txt = await r.text();
    if (r.ok) { try { return JSON.parse(txt); } catch { throw new Error(`ESPN sent non-JSON (${txt.slice(0, 80).replace(/\s+/g, " ")}) — usually means the cookies were rejected`); } }
    if (r.status === 401 || r.status === 403) throw new Error(`ESPN refused access (HTTP ${r.status}). The ESPN_S2 / ESPN_SWID secrets are missing, wrong or expired.`);
    if (i === 2) throw new Error(`ESPN HTTP ${r.status}`);
    await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
  }
}
const statLine = (st) => { const o = {}; for (const k of RAW) o[k] = +(st?.[SID[k]] || 0); return o; };

async function main() {
  // NBA team + positions for every player straight from ESPN, so mid-season trades/signings and players
  // missing from the preseason list (REF.players) still get the right schedule and show up as free agents.
  const proTeams = await fetchProTeams(), proAbbr = {};
  for (const t of proTeams) if (t.id) { const raw = String(t.abbrev || "").toUpperCase(); proAbbr[t.id] = NBA_ABBR[raw] || raw; }
  const pro = {}, POS = ["PG", "SG", "SF", "PF", "C"];
  const addPro = (key, name, pl) => { const t = proAbbr[pl.proTeamId]; if (!t || !SITE_TEAMS.has(t)) return;
    const p = POS.filter((_, i) => (pl.eligibleSlots || []).includes(i)).join("/") || POS[(pl.defaultPositionId || 0) - 1] || "";
    pro[key] = { n: name, t, p }; };
  if (!S2 || !SWID) throw new Error("ESPN_S2 / ESPN_SWID secrets are not set in GitHub → Settings → Secrets and variables → Actions.");
  const prev = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "league.json"), "utf8"));

  const L = await get("view=mTeam&view=mRoster&view=mSettings&view=mStatus&view=mMatchupScore&view=mScoreboard");
  step("league read");
  const teamName = (t) => t.name || `${t.location || ""} ${t.nickname || ""}`.trim();
  const idToKey = {};
  for (const t of L.teams || []) { const k = TEAM_IDS[t.id]; if (k) idToKey[t.id] = k; }
  status.checks.teamNames = Object.fromEntries((L.teams || []).filter((t) => TEAM_IDS[t.id]).map((t) => [TEAM_IDS[t.id], teamName(t).trim()]));
  status.checks.espnTeams = (L.teams || []).map((t) => `${t.id}:${teamName(t)}`);
  if (Object.keys(idToKey).length !== 4) throw new Error(`Couldn't match all 4 ESPN team names: ${status.checks.espnTeams.join(", ")}`);

  const curSP = +(L.scoringPeriodId || L.status?.currentScoringPeriod || 1);
  const latestSP = +(L.status?.latestScoringPeriod || curSP);
  const curMP = +(L.status?.currentMatchupPeriod || 1);
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const REFW = JSON.parse(html.match(/const REF=(\{.*?\});\n/s)[1]).weeks || [];
  const spOf = (iso) => Math.round((Date.parse(iso + "T00:00:00Z") - Date.parse(DAY1 + "T00:00:00Z")) / 864e5) + 1;
  const mps = {}; for (const w of REFW) mps[String(w.w)] = Array.from({ length: w.days }, (_, i) => spOf(w.start) + i);
  status.checks.period = { currentScoringPeriod: curSP, latestScoringPeriod: latestSP, currentMatchupPeriod: curMP, mp1: mps["1"], today: spDate(curSP) };
  const mpFirstDate = (mp) => spDate((mps[String(mp)] || [1])[0]);
  const mpDays = (mp) => (mps[String(mp)] || []);

  // ----- rosters: ESPN's next-day roster, so adds/drops made after today's lock (or claims that clear overnight) show straight away -----
  try {
    const N = await get(`view=mRoster&scoringPeriodId=${latestSP + 1}`);
    const nt = new Map((N.teams || []).map((t) => [t.id, t]));
    if ((L.teams || []).every((t) => nt.get(t.id)?.roster?.entries?.length)) { for (const t of L.teams) t.roster = nt.get(t.id).roster; step(`rosters read for scoring period ${latestSP + 1}`); }
    else status.warnings.push(`Next-day rosters (period ${latestSP + 1}) incomplete, using today's.`);
  } catch (e) { status.warnings.push(`Couldn't read next-day rosters, using today's: ${e.message}`); }

  // ----- rosters, with salaries carried from the current league.json -----
  const prevBy = new Map();
  for (const t of TEAMS) for (const p of prev.teams?.[t] || []) prevBy.set(p.id ? `id:${p.id}` : norm(p.n), { ...p, team: t }), prevBy.set(norm(p.n), { ...p, team: t });
  const seen = new Set(), teams = {}, espn = {}, added = [], moved = [], movedP = [];
  for (const t of L.teams) {
    const key = idToKey[t.id]; teams[key] = [];
    for (const e of t.roster?.entries || []) {
      const pl = e.playerPoolEntry?.player || {}, id = e.playerId || pl.id, en = pl.fullName || "?";
      const nk = ALIAS[norm(en)] || norm(en);
      const old = prevBy.get(`id:${id}`) || prevBy.get(nk);
      const n = old ? old.n : en;
      const salary = old ? old.salary : 5;
      if (!old) added.push(`${key}: ${en} ($5 FA)`); else if (old.team !== key) { moved.push(`${en}: ${old.team} → ${key} ($${salary})`); movedP.push({ n, salary, from: old.team, to: key }); }
      const st = e.lineupSlotId === IR_SLOT ? "ir" : (pl.injuryStatus === "OUT" ? "out" : "active");
      teams[key].push({ n, salary, status: st, id, inj: pl.injuryStatus && pl.injuryStatus !== "ACTIVE" ? pl.injuryStatus : undefined });
      seen.add(norm(n));
      const tot = (pl.stats || []).find((s) => s.seasonId === SEASON && s.statSourceId === 0 && s.statSplitTypeId === 0);
      const gp = +(tot?.stats?.[SID.gp] || 0);
      if (gp > 0) { const line = statLine(tot.stats), o = { gp, min: +(tot.stats[SID.min] || 0) / gp, tpa: +(tot.stats[SID.tpa] || 0) / gp }; for (const k of RAW) o[k] = line[k] / gp; espn[norm(n)] = o; }
      addPro(norm(n), n, pl);
    }
  }
  // ----- injuries for every player the site shows: ESPN's own status, not the preseason list -----
  const injuries = {}, siteName = (en) => { const nk = ALIAS[norm(en)] || norm(en); return nk; };
  for (const t of L.teams) for (const e of t.roster?.entries || []) { const pl = e.playerPoolEntry?.player || {}; if (pl.injuryStatus && pl.injuryStatus !== "ACTIVE") injuries[siteName(pl.fullName)] = pl.injuryStatus; }
  let poolN = 0;
  try {
    const P = await get("view=kona_player_info", { "X-Fantasy-Filter": JSON.stringify({ players: { limit: 750, sortPercOwned: { sortPriority: 1, sortAsc: false }, filterStatsForTopScoringPeriodIds: { value: 2, additionalValue: ["002027", "102027"] } } }) });
    let poolStats = 0;
    for (const x of P.players || []) {
      const pl = x.player || {}; poolN++; const key = siteName(pl.fullName);
      if (pl.injuryStatus && pl.injuryStatus !== "ACTIVE") injuries[key] = pl.injuryStatus;
      // real season stats for free agents too, so the site rates them on games played, not just preseason projections
      const tot = (pl.stats || []).find((st) => st.seasonId === SEASON && st.statSourceId === 0 && st.statSplitTypeId === 0);
      const gp = +(tot?.stats?.[SID.gp] || 0);
      if (!pro[key]) addPro(key, pl.fullName, pl);
      if (gp > 0 && !espn[key]) { const line = statLine(tot.stats), o = { gp, min: +(tot.stats[SID.min] || 0) / gp, tpa: +(tot.stats[SID.tpa] || 0) / gp }; for (const k of RAW) o[k] = line[k] / gp;
        if (Math.abs(2 * o.fgm + o.tpm + o.ftm - o.pts) < 0.01) { espn[key] = o; poolStats++; } }
    }
    status.checks.poolStats = poolStats;
  } catch (e) { status.warnings.push("Couldn't read ESPN's player pool for free-agent injuries: " + e.message); }
  status.checks.injuries = { poolPlayers: poolN, flagged: Object.keys(injuries).length, sample: Object.entries(injuries).slice(0, 12) };
  if (poolN < 200) status.warnings.push(`ESPN player pool only returned ${poolN} players — free-agent injury tags may be incomplete.`);

  // dropped = on a roster last sync, on no roster now. Salary stays as dead cap this season.
  const dead = { ...(prev.dead || {}) }, dropped = {}; for (const t of TEAMS) { dead[t] = +(dead[t] || 0); dropped[t] = [...(prev.dropped?.[t] || [])]; }
  const gone = [];
  for (const t of TEAMS) for (const p of prev.teams?.[t] || []) if (!seen.has(norm(p.n))) gone.push({ t, p });
  if (gone.length > 4) { status.warnings.push(`${gone.length} players vanished in one sync — looks like a name mismatch, not real drops. Dead cap NOT applied: ${gone.map((g) => g.p.n).join(", ")}`); }
  else for (const { t, p } of gone) { dead[t] += +p.salary || 0; if (!dropped[t].includes(norm(p.n))) dropped[t].push(norm(p.n)); }
  // ----- trades: players who changed teams this sync, grouped by the two teams involved. Salaries travel as-is. -----
  const trades = [...(prev.trades || [])];
  const tPairs = new Map();
  for (const m of movedP) { const k = [m.from, m.to].sort().join("|"); if (!tPairs.has(k)) tPairs.set(k, []); tPairs.get(k).push(m); }
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Australia/Melbourne" });
  const payroll = (t) => (teams[t] || []).reduce((s, p) => s + (+p.salary || 0), 0) + (dead[t] || 0);
  for (const [k, ms] of tPairs) {
    const [a, b] = k.split("|");
    const sends = { [a]: ms.filter((m) => m.from === a).map(({ n, salary }) => ({ n, salary })), [b]: ms.filter((m) => m.from === b).map(({ n, salary }) => ({ n, salary })) };
    const sig = `${today}|${k}|${ms.map((m) => m.n).sort().join(",")}`;
    if (trades.some((t) => t.sig === sig)) continue;
    trades.push({ sig, date: today, teams: [a, b], sends, capAfter: { [a]: payroll(a), [b]: payroll(b) } });
    if (!sends[a].length || !sends[b].length) status.warnings.push(`One-way player move logged as a trade (${a} ↔ ${b}) — check ESPN.`);
  }
  status.checks.trades = trades.length;
  status.checks.rosterChanges = { added, moved, dropped: gone.map((g) => `${g.t}: ${g.p.n} ($${g.p.salary} dead)`) };

  // ----- stat sanity: 2*FGM + 3PM + FTM must equal PTS for every player -----
  const bad = Object.entries(espn).filter(([, a]) => Math.abs(2 * a.fgm + a.tpm + a.ftm - a.pts) > 0.01).map(([k]) => k);
  status.checks.espnPlayers = Object.keys(espn).length;
  if (bad.length) throw new Error(`Stat ids look wrong (points don't add up) for: ${bad.slice(0, 5).join(", ")}`);

  // ----- matchups: pairings + live lineup totals from day-by-day ESPN rosters -----
  // ESPN only moves to the next matchup period overnight (it can sit on a finished week for most of a day).
  // Once every night of ESPN's current week is final, the site moves on to the next week straight away.
  for (const sp of mpDays(curMP)) if (sp <= latestSP + 1) await checkFinal(spDate(sp));
  const curDone = mpDays(curMP).length > 0 && mpDays(curMP).every((sp) => sp <= latestSP && isFinal(spDate(sp)));
  const liveMP = curDone && mpDays(curMP + 1).length ? curMP + 1 : curMP;
  status.checks.liveWeek = { espn: curMP, site: liveMP };
  const sched = (L.schedule || []).filter((m) => m.matchupPeriodId === liveMP);
  const pairs = sched.map((m) => [idToKey[m.home?.teamId], idToKey[m.away?.teamId]]).filter((p) => p[0] && p[1]);
  const myPair = pairs.find((p) => p.includes(ME));
  if (!myPair) throw new Error(`No ${ME} matchup found in matchup period ${liveMP}`);
  const opp = myPair[0] === ME ? myPair[1] : myPair[0];

  // This week, plus last week again so ESPN's stat corrections reach the finished week.
  const fetchMPs = [liveMP - 1, liveMP].filter((mp) => mp >= 1 && mpDays(mp).length);
  for (const mp of fetchMPs) for (const sp of mpDays(mp)) if (sp <= latestSP + 1 && !FINAL.has(spDate(sp))) await checkFinal(spDate(sp));
  status.checks.finalBy = Object.fromEntries([...FINAL].map(([d, f]) => [d, f ? (timeFinal(d) ? "clock" : "scoreboard") : "not yet"]));
  const current = {}, days = {};
  for (const t of TEAMS) { current[t] = {}; for (const k of RAW) current[t][k] = 0; }
  const curDays = new Set(mpDays(liveMP));
  for (const sp of fetchMPs.flatMap(mpDays).filter((s) => s <= latestSP && s < curSP + 1 && isFinal(spDate(s)))) {
    const D = await get(`view=mRoster&scoringPeriodId=${sp}`);
    const date = spDate(sp); days[date] = {};
    for (const t of D.teams || []) {
      const key = idToKey[t.id]; if (!key) continue; days[date][key] = [];
      for (const e of t.roster?.entries || []) {
        const pl = e.playerPoolEntry?.player || {};
        const s = (pl.stats || []).find((x) => x.statSourceId === 0 && x.scoringPeriodId === sp && x.statSplitTypeId === 5) ||
                  (pl.stats || []).find((x) => x.statSourceId === 0 && x.scoringPeriodId === sp);
        if (!s || !s.stats || !(+(s.stats[SID.min] || 0) > 0 || +(s.stats[SID.fga] || 0) > 0 || +(s.stats[SID.pts] || 0) > 0)) continue;
        const line = statLine(s.stats), on = !BENCH.has(e.lineupSlotId);
        const nk = ALIAS[norm(pl.fullName)] || norm(pl.fullName);
        days[date][key].push([prevBy.get(nk)?.n || pl.fullName, SLOT[e.lineupSlotId] || String(e.lineupSlotId), ...RAW.map((k) => line[k])]);
        if (on && curDays.has(sp)) for (const k of RAW) current[key][k] += line[k];
      }
    }
  }
  step(`daily lineups read: ${Object.keys(days).join(", ") || "none yet"}`);
  // Keep every earlier night: the Recap tab and the season table are built from them.
  const allDays = { ...(prev.days || {}), ...days };
  const curDates = new Set(mpDays(liveMP).map(spDate));
  // Count games from the first day that isn't final yet (today's live games stay in the projection).
  let fromD = mpFirstDate(liveMP); while (isFinal(fromD) && spOf(fromD) <= latestSP) fromD = addDays(fromD, 1);
  status.checks.finalDays = Object.keys(days).filter((d) => curDates.has(d));
  const espnMPs = [...new Set((L.schedule || []).map((m) => m.matchupPeriodId))].length, regWeeks = REFW.filter((w) => w.w <= 18).length;
  status.checks.matchupPeriods = { espn: espnMPs, siteRegularSeason: regWeeks };
  if (espnMPs && espnMPs < regWeeks) status.warnings.push(`ESPN has ${espnMPs} matchup periods but the site has ${regWeeks} regular-season weeks — check week boundaries.`);
  // ESPN's current matchup period must be the site week that contains today (a count match alone missed a 14-day week 7).
  const siteWeekToday = Object.keys(mps).find((w) => mps[w].includes(curSP));
  status.checks.weekBoundaries = { today: spDate(curSP), espnMatchupPeriod: curMP, siteWeek: siteWeekToday ? +siteWeekToday : null };
  if (+siteWeekToday !== curMP) status.warnings.push(`Week dates differ from ESPN: today (${spDate(curSP)}) is ESPN matchup ${curMP} but site week ${siteWeekToday || "none"} — fix REF.weeks in index.html.`);
  // cross-check our lineup sums against ESPN's own matchup scoreboard
  const espnScore = {};
  for (const m of sched) for (const side of ["home", "away"]) {
    const key = idToKey[m[side]?.teamId], sb = m[side]?.cumulativeScore?.scoreByStat;
    if (key && sb) espnScore[key] = Object.fromEntries(CAT_IDS.map(([k, id]) => [k, sb[id]?.score ?? null]));
  }
  const mism = [];
  for (const t of TEAMS) {
    const e = espnScore[t]; if (!e || !Object.values(e).some((v) => v)) continue; const c = current[t];
    for (const k of ["tpm", "reb", "ast", "stl", "blk", "to", "pts"]) if (e[k] != null && Math.abs(e[k] - c[k]) > 0.01) mism.push(`${t} ${k}: ESPN ${e[k]} v summed ${c[k]}`);
    if (e.fgp != null && c.fga && Math.abs(e.fgp - c.fgm / c.fga) > 0.0006) mism.push(`${t} FG%: ESPN ${e.fgp} v summed ${(c.fgm / c.fga).toFixed(4)}`);
  }
  status.checks.liveTotals = current; status.checks.espnScoreboard = espnScore;
  const liveNow = Date.now() >= Date.parse(fromD + "T15:00:00Z"); // earliest US tip-offs; ESPN's scoreboard includes live games
  status.checks.scoreboardCompared = !liveNow;
  // ESPN's scoreboard often lags a night behind its box scores; that's not a data problem
  const lastDay = Object.keys(days).filter((d) => curDates.has(d)).sort().pop(), lag = mism.length && lastDay && TEAMS.every((t) => { const e = espnScore[t]; if (!e) return true;
    const rows = (days[lastDay][t] || []).filter((r) => r[1] !== "BE" && r[1] !== "IR"), pts = rows.reduce((s, r) => s + r[r.length - 1], 0); return Math.abs(e.pts - (current[t].pts - pts)) < 0.01; });
  status.checks.scoreboardLagging = !!lag;
  if (mism.length && !liveNow && !lag) status.warnings.push(`Lineup sums disagree with ESPN's scoreboard: ${mism.join("; ")}`);

  // ----- results for every finished week, all four teams -----
  // ESPN's result is used once ESPN has decided the matchup; before that, the summed lineups (provisional).
  const resWeeks = [];
  for (let mp = 1; mp <= liveMP; mp++) {
    const dates = mpDays(mp).map(spDate);
    if (!dates.length || !dates.every((d) => isFinal(d) && allDays[d])) continue;
    const ms = (L.schedule || []).filter((m) => m.matchupPeriodId === mp), official = {};
    const pairsMP = ms.map((m) => [idToKey[m.home?.teamId], idToKey[m.away?.teamId]]).filter((p) => p[0] && p[1]);
    for (const m of ms) {
      const h = idToKey[m.home?.teamId], a = idToKey[m.away?.teamId], sb = m.home?.cumulativeScore?.scoreByStat;
      if (h && a && sb && m.winner && m.winner !== "UNDECIDED") official[`${h}|${a}`] = CAT_IDS.map(([, id]) => ({ WIN: "W", LOSS: "L", TIE: "T" })[sb[id]?.result] || "");
    }
    resWeeks.push({ w: mp, dates, pairs: pairsMP, official });
  }
  const built = buildResults(allDays, resWeeks);
  const results = [...(prev.results || []).filter((r) => !built.results.some((x) => x.week === r.week)), ...built.results].sort((a, b) => a.week - b.week);
  status.warnings.push(...built.warnings);
  const history = historyFor(results, ME), season = seasonFor(history);
  status.checks.results = results.map((r) => `wk ${r.week}: ` + r.matchups.map((m) => `${m.home} ${m.score.join("-")} ${m.away} (${m.src})`).join(", "));

  // ----- full schedule (every matchup period) for the playoff odds -----
  const fixtures = (L.schedule || []).map((m) => ({ week: m.matchupPeriodId, home: idToKey[m.home?.teamId], away: idToKey[m.away?.teamId] })).filter((f) => f.week && f.home && f.away).sort((x, y) => x.week - y.week);
  status.checks.fixtures = fixtures.length;

  // ----- NBA schedule: refresh every remaining date from ESPN Fantasy's pro-team schedule -----
  // The schedule used to be carried forward unchanged, so games the NBA adds later (NBA Cup knockout
  // games and the makeup games around them, postponements) never reached the site.
  const nbaSched = await refreshSched(prev.sched || {}, spDate(curSP), addDays(spDate(curSP), 21), proTeams);
  status.checks.pro = { players: Object.keys(pro).length, freeAgentsWithTeam: Object.keys(pro).filter((k) => !seen.has(k)).length };

  // ----- write -----
  const out = { ...prev, sched: nbaSched, pro: Object.keys(pro).length >= 200 ? pro : (prev.pro || pro), espn, injuries: poolN >= 200 ? injuries : { ...(prev.injuries || {}), ...injuries }, injuriesAt: new Date().toISOString(), dead, dropped, trades, season, history, me: ME, logPair: [ME, opp], logWeek: liveMP, teams,
    days: allDays, results, fixtures, updatedAt: new Date().toISOString(), source: { file: "ESPN Fantasy (auto-sync)", at: new Date().toISOString(), espn: true } };
  out.matchup = { ...(prev.matchup || {}), home: ME, away: opp, week: liveMP, from: fromD, avail: 1, current };
  if (fromD > spDate(mpDays(liveMP).slice(-1)[0] || curSP)) out.matchup.from = null;
  fs.writeFileSync(path.join(ROOT, "data", "league.json"), JSON.stringify(out));
  status.ok = true; status.checks.pairs = pairs; status.checks.from = out.matchup.from;
  step("league.json written");
}

main().catch((e) => { status.ok = false; status.error = String(e && e.message || e); })
  .finally(() => { fs.writeFileSync(statusPath, JSON.stringify(status, null, 1)); console.log(status.ok ? "ESPN sync OK" : "ESPN sync FAILED: " + status.error); if (!status.ok) process.exitCode = 0; });
