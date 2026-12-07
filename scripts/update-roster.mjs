#!/usr/bin/env node
// 와우 포에버 길드 현황 수집 스크립트
// Blizzard Battle.net API(profile-forever-{region})에서 길드원 목록과
// 캐릭터별 프로필·장비·전문기술·특성·이미지를 받아 data/guild.json 으로 저장합니다.
// 실행: BLIZZARD_CLIENT_ID=... BLIZZARD_CLIENT_SECRET=... node scripts/update-roster.mjs

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const CACHE_FILE = path.join(DATA_DIR, 'cache', 'icons.json');
const GUILD_FILE = path.join(DATA_DIR, 'guild.json');
const EVENTS_FILE = path.join(DATA_DIR, 'events.json');

const config = JSON.parse(await readFile(path.join(ROOT, 'config.json'), 'utf8'));

const REGION = String(config.region || 'kr').toLowerCase();
const LOCALE = config.locale || 'ko_KR';
const API_BASE = process.env.API_BASE || `https://${REGION}.api.blizzard.com`;
const OAUTH_URL = process.env.OAUTH_URL || 'https://oauth.battle.net/token';
const NS = {
  profile: `profile-forever-${REGION}`,
  dynamic: `dynamic-forever-${REGION}`,
  static: `static-forever-${REGION}`,
};
const CONCURRENCY = Number(process.env.CONCURRENCY || 6);
const MAX_LEVEL = Number(config.maxLevel || 60);
const PROF_CAP = Number(config.professionCap || 300);
const ICON_FETCH_LIMIT = Number(process.env.ICON_FETCH_LIMIT || 400);
const ICON_RETRY_DAYS = 7;
const ITEM_LEVEL_FETCH_LIMIT = Number(process.env.ITEM_LEVEL_FETCH_LIMIT || 300);
const EVENTS_KEEP = 300;

const CLIENT_ID = process.env.BLIZZARD_CLIENT_ID;
const CLIENT_SECRET = process.env.BLIZZARD_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET 환경 변수가 없습니다. GitHub 저장소의 Settings → Secrets and variables → Actions 에 등록하세요.');
  process.exit(1);
}

const GUILD_SLUG = config.guildSlug || slugify(config.guildName || '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function slugify(s) {
  return String(s).trim().toLowerCase().replace(/['’]/g, '').replace(/\s+/g, '-');
}

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value) + '\n');
}

// ---------- HTTP ----------
let token = null;
const stats = { calls: 0, retries: 0 };

async function getToken() {
  const res = await fetch(OAUTH_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error(`토큰 발급 실패 (HTTP ${res.status}). Client ID / Secret 을 확인하세요.`);
  const json = await res.json();
  return json.access_token;
}

async function api(pathname, namespace, { optional = false } = {}) {
  const url = new URL(API_BASE + pathname);
  url.searchParams.set('namespace', namespace);
  url.searchParams.set('locale', LOCALE);
  let lastStatus = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    stats.calls++;
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch (err) {
      stats.retries++;
      if (attempt === 3) throw err;
      await sleep(800 * 2 ** attempt);
      continue;
    }
    lastStatus = res.status;
    if (res.ok) return res.json();
    if (res.status === 404 || res.status === 403) {
      if (optional) return null;
      const err = new Error(`HTTP ${res.status} ${url.pathname}`);
      err.status = res.status;
      throw err;
    }
    if (res.status === 401 && attempt === 0) {
      token = await getToken();
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      stats.retries++;
      await sleep(800 * 2 ** attempt + Math.random() * 400);
      continue;
    }
    const err = new Error(`HTTP ${res.status} ${url.pathname}`);
    err.status = res.status;
    throw err;
  }
  const err = new Error(`재시도 횟수 초과 (HTTP ${lastStatus}) ${url.pathname}`);
  err.status = lastStatus;
  throw err;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------- 정규화 ----------
// 포에버 API가 전문기술 이름을 영어로 줄 때가 있어 한글로 바꿉니다.
const PROF_KO = {
  Alchemy: '연금술', Blacksmithing: '대장기술', Enchanting: '마법부여', Engineering: '기계공학',
  Herbalism: '약초채집', Leatherworking: '가죽세공', Mining: '채광', Skinning: '무두질', Tailoring: '재봉술',
  Cooking: '요리', 'First Aid': '응급치료', Fishing: '낚시', Jewelcrafting: '보석세공', Inscription: '주문각인', Archaeology: '고고학',
};
const profKo = (n) => (n && PROF_KO[n]) || n;
const clean = (obj) => JSON.parse(JSON.stringify(obj, (k, v) => (Array.isArray(v) && !v.length ? undefined : v)));
const str = (x) => (x == null ? undefined : typeof x === 'string' ? x : x.display_string ?? x.name ?? undefined);
const rgb = (c) => (c && typeof c.r === 'number' ? `rgb(${c.r},${c.g},${c.b})` : undefined);

function memberSlug(c) {
  if (c.slug) return String(c.slug).toLowerCase();
  const full = c.surname ? `${c.name} ${c.surname}` : c.name;
  return slugify(full || '');
}

function normItem(it) {
  const set = it.set
    ? {
        name: str(it.set.display_string) ?? it.set.item_set?.name,
        items: (it.set.items || []).map((x) => ({ n: x.item?.name, on: !!x.is_equipped })),
        effects: (it.set.effects || []).map((e) => ({ t: e.display_string, on: !!e.is_active })),
      }
    : undefined;
  return clean({
    slot: it.slot?.type,
    slotName: it.slot?.name,
    id: it.item?.id,
    mediaId: it.media?.id ?? it.item?.id,
    name: it.name,
    quality: it.quality?.type || 'COMMON',
    ilvl: it.level?.value ?? null,
    invType: it.inventory_type?.type,
    tip: {
      desc: str(it.name_description),
      bind: str(it.binding),
      unique: str(it.unique_equipped),
      inv: str(it.inventory_type),
      sub: it.is_subclass_hidden ? undefined : str(it.item_subclass),
      armor: it.armor?.display?.display_string ?? str(it.armor),
      dmg: str(it.weapon?.damage),
      speed: str(it.weapon?.attack_speed),
      dps: str(it.weapon?.dps),
      stats: (it.stats || []).map((s) => ({
        t: s.display?.display_string ?? `+${s.value} ${s.type?.name ?? ''}`.trim(),
        c: rgb(s.display?.color),
      })),
      ench: (it.enchantments || []).map((e) => e.display_string).filter(Boolean),
      spells: (it.spells || []).map((s) => s.description).filter(Boolean),
      set,
      dur: str(it.durability),
      reqClass: str(it.requirements?.playable_classes),
      req: str(it.requirements?.level),
      lvl: str(it.level),
      flavor: typeof it.description === 'string' ? it.description : undefined,
    },
  });
}

const ILVL_SLOTS = ['HEAD', 'NECK', 'SHOULDER', 'BACK', 'CHEST', 'WRIST', 'HANDS', 'WAIST', 'LEGS', 'FEET',
  'FINGER_1', 'FINGER_2', 'TRINKET_1', 'TRINKET_2', 'MAIN_HAND', 'OFF_HAND', 'RANGED'];

// 착용한 장비 중 아이템 레벨을 아는 것들의 평균. 양손 무기는 보조장비 칸까지 두 번 셉니다.
function averageKnown(gear) {
  const by = Object.fromEntries(gear.map((g) => [g.slot, g]));
  let sum = 0, known = 0, total = 0;
  for (const s of ILVL_SLOTS) {
    let g = by[s];
    if (s === 'OFF_HAND' && !g && by.MAIN_HAND?.invType === 'TWOHWEAPON') g = by.MAIN_HAND;
    if (!g) continue;
    total++;
    if (g.ilvl > 0) { sum += g.ilvl; known++; }
  }
  return { avg: known ? Math.round((sum / known) * 10) / 10 : null, known, total };
}

const positive = (v) => (typeof v === 'number' && v > 0 ? v : null);

// 2026년 11월 24~25일 점검 이후 포에버 API가 장비의 아이템 레벨을 빼고 보내는 문제가 있어,
// 아이템 정보 API(/data/wow/item/{id})에서 레벨을 받아 캐시에 모아 둡니다.
async function resolveItemLevels(members, cache) {
  cache.ilvl ||= {};
  cache.ilvlMissed ||= {};
  const now = Date.now();
  const need = new Set();
  for (const m of members) {
    for (const g of m.gear || []) {
      if (!g.id) continue;
      if (g.ilvl > 0) { cache.ilvl[g.id] = g.ilvl; delete cache.ilvlMissed[g.id]; continue; }
      if (cache.ilvl[g.id]) continue;
      const missedAt = cache.ilvlMissed[g.id];
      if (missedAt && now - Date.parse(missedAt) < ICON_RETRY_DAYS * 864e5) continue;
      need.add(g.id);
    }
  }
  const ids = [...need].slice(0, ITEM_LEVEL_FETCH_LIMIT);
  await pool(ids, CONCURRENCY, async (id) => {
    try {
      const item = await api(`/data/wow/item/${id}`, NS.static, { optional: true });
      const lv = positive(typeof item?.level === 'object' ? item.level?.value : item?.level);
      if (lv) { cache.ilvl[id] = lv; delete cache.ilvlMissed[id]; }
      else cache.ilvlMissed[id] = new Date().toISOString();
    } catch {
      cache.ilvlMissed[id] = new Date().toISOString();
    }
  });
  for (const m of members) for (const g of m.gear || []) {
    if (!(g.ilvl > 0) && cache.ilvl[g.id]) g.ilvl = cache.ilvl[g.id];
  }
  return ids.length;
}

function normProfessions(p) {
  const conv = (arr = []) =>
    arr
      .map((x) => {
        const tiers = Array.isArray(x.tiers) && x.tiers.length ? x.tiers : [x];
        const best = tiers.reduce((a, t) => ((t.skill_points ?? 0) > (a.skill_points ?? 0) ? t : a), tiers[0]);
        const recipes = [...new Set(tiers.flatMap((t) => (t.known_recipes || []).map((r) => r.name)).filter(Boolean))];
        return clean({
          name: profKo(x.profession?.name ?? x.name),
          skill: best.skill_points ?? null,
          max: best.max_skill_points ?? null,
          recipes: recipes.length ? recipes : undefined,
        });
      })
      .filter((x) => x.name);
  return { primary: conv(p?.primaries), secondary: conv(p?.secondaries) };
}

function normTalents(d) {
  if (!d) return null;
  let trees = null;
  if (Array.isArray(d.specialization_groups)) {
    const g = d.specialization_groups.find((x) => x.is_active) || d.specialization_groups[0];
    trees = g?.specializations;
  } else if (Array.isArray(d.specializations)) {
    trees = d.specializations;
  } else if (Array.isArray(d.talent_trees)) {
    trees = d.talent_trees;
  }
  if (!Array.isArray(trees) || !trees.length) return null;
  const t = trees.map((x) => ({
    name: x.specialization_name ?? x.specialization?.name ?? x.name ?? '',
    pts:
      Number(x.spent_points ?? x.points_spent ??
        (x.talents || []).reduce((s, tl) => s + (tl.talent_rank ?? tl.rank ?? 0), 0)) || 0,
  }));
  const total = t.reduce((s, x) => s + x.pts, 0);
  const top = t.reduce((a, b) => (b.pts > a.pts ? b : a), t[0]);
  return { name: total ? top.name : '', points: t.map((x) => x.pts).join('/') };
}

// ---------- 아이콘 캐시 ----------
async function resolveIcons(members, cache) {
  cache.items ||= {};
  cache.missed ||= {};
  const now = Date.now();
  const need = new Set();
  for (const m of members) {
    for (const g of m.gear || []) {
      const id = g.mediaId;
      if (!id) continue;
      if (cache.items[id]) continue;
      const missedAt = cache.missed[id];
      if (missedAt && now - Date.parse(missedAt) < ICON_RETRY_DAYS * 864e5) continue;
      need.add(id);
    }
  }
  const ids = [...need].slice(0, ICON_FETCH_LIMIT);
  await pool(ids, CONCURRENCY, async (id) => {
    try {
      const media = await api(`/data/wow/media/item/${id}`, NS.static, { optional: true });
      const icon = media?.assets?.find((a) => a.key === 'icon')?.value;
      if (icon) {
        cache.items[id] = icon;
        delete cache.missed[id];
      } else {
        cache.missed[id] = new Date().toISOString();
      }
    } catch {
      cache.missed[id] = new Date().toISOString();
    }
  });
  for (const m of members) for (const g of m.gear || []) {
    if (cache.items[g.mediaId]) g.icon = cache.items[g.mediaId];
    delete g.mediaId;
  }
  return ids.length;
}

async function resolveClasses(cache) {
  const classes = {};
  const index = await api('/data/wow/playable-class/index', NS.static, { optional: true });
  for (const c of index?.classes || []) classes[c.id] = { name: c.name };
  cache.classes ||= {};
  for (const id of Object.keys(classes)) {
    if (!(id in cache.classes)) {
      const media = await api(`/data/wow/media/playable-class/${id}`, NS.static, { optional: true }).catch(() => null);
      cache.classes[id] = media?.assets?.find((a) => a.key === 'icon')?.value || '';
    }
    if (cache.classes[id]) classes[id].icon = cache.classes[id];
  }
  const races = {};
  const raceIndex = await api('/data/wow/playable-race/index', NS.static, { optional: true });
  for (const r of raceIndex?.races || []) races[r.id] = r.name;
  return { classes, races };
}

// ---------- 길드·캐릭터 ----------
async function fetchGuild() {
  const base = `/data/wow/guild/${encodeURIComponent(GUILD_SLUG)}`;
  for (const ns of [NS.profile, NS.dynamic]) {
    const roster = await api(base + '/roster', ns, { optional: true });
    if (roster) {
      const info = await api(base, ns, { optional: true });
      return { info, roster };
    }
  }
  throw new Error(
    `길드를 찾지 못했습니다: "${GUILD_SLUG}" (${NS.profile}). config.json 의 guildSlug 철자와 region 을 확인하세요.`
  );
}

async function fetchCharacter(entry) {
  const c = entry.character || {};
  const slug = memberSlug(c);
  const base = `/profile/wow/character/${encodeURIComponent(slug)}`;
  const m = {
    slug,
    name: c.name,
    surname: c.surname || '',
    level: c.level ?? null,
    classId: c.playable_class?.id ?? null,
    raceId: c.playable_race?.id ?? null,
    rank: entry.rank ?? null,
  };

  let profile;
  try {
    profile = await api(base, NS.profile);
  } catch (err) {
    if (err.status === 404 || err.status === 403) return { ...m, private: true };
    throw err;
  }

  const [equipment, professions, specs, media] = await Promise.all([
    api(base + '/equipment', NS.profile, { optional: true }),
    api(base + '/professions', NS.profile, { optional: true }),
    api(base + '/specializations', NS.profile, { optional: true }),
    api(base + '/character-media', NS.profile, { optional: true }),
  ]);

  const gear = (equipment?.equipped_items || []).map(normItem);
  const asset = (k) => media?.assets?.find((a) => a.key === k)?.value;

  return clean({
    ...m,
    name: profile.name ?? m.name,
    surname: profile.surname ?? m.surname,
    level: profile.level ?? m.level,
    classId: profile.character_class?.id ?? m.classId,
    className: profile.character_class?.name,
    race: profile.race?.name,
    raceId: profile.race?.id ?? m.raceId,
    gender: profile.gender?.type,
    ilvlApi: positive(profile.equipped_item_level) ?? positive(profile.average_item_level),
    lastLogin: profile.last_login_timestamp ?? null,
    talents: normTalents(specs),
    professions: normProfessions(professions),
    gear,
    avatar: asset('avatar'),
    render: asset('main-raw') ?? asset('main'),
  });
}

// ---------- 변화 기록 ----------
const capOf = (p) => p.skill != null && p.skill >= PROF_CAP;

function diffEvents(prev, curr, at) {
  if (!prev || prev.sample || !Array.isArray(prev.members)) return [];
  const events = [];
  const before = new Map(prev.members.map((m) => [m.slug, m]));
  const after = new Set(curr.members.map((m) => m.slug));
  const who = (m) => ({ slug: m.slug, name: m.name, surname: m.surname, classId: m.classId });
  for (const m of curr.members) {
    const o = before.get(m.slug);
    if (!o) { events.push({ t: 'join', ...who(m), level: m.level, at }); continue; }
    if (m.level != null && o.level != null && m.level > o.level) {
      events.push({ t: m.level >= MAX_LEVEL ? 'max' : 'level', ...who(m), from: o.level, to: m.level, at });
    }
    // 장비가 실제로 바뀌었을 때만 기록 (아이템 레벨을 새로 알게 되어 평균이 오른 경우는 제외)
    const gearIds = (x) => (x.gear || []).map((g) => g.id).sort().join(',');
    if (m.ilvl && o.ilvl && gearIds(m) !== gearIds(o) && Math.floor(m.ilvl) > Math.floor(o.ilvl)) {
      events.push({ t: 'ilvl', ...who(m), from: Math.floor(o.ilvl), to: Math.floor(m.ilvl), at });
    }
    const oldProfs = new Map([...(o.professions?.primary || []), ...(o.professions?.secondary || [])].map((p) => [profKo(p.name), p]));
    for (const p of [...(m.professions?.primary || []), ...(m.professions?.secondary || [])]) {
      const op = oldProfs.get(p.name);
      if (capOf(p) && (!op || !capOf(op))) events.push({ t: 'prof', ...who(m), prof: p.name, to: p.skill, at });
    }
    if (m.rank != null && o.rank != null && m.rank !== o.rank) {
      events.push({ t: 'rank', ...who(m), from: o.rank, to: m.rank, at });
    }
  }
  for (const o of prev.members) if (!after.has(o.slug)) events.push({ t: 'leave', ...who(o), at });
  return events;
}

async function notifyDiscord(events, guildName) {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url || !events.length) return;
  const lines = [];
  for (const e of events) {
    const n = `**${e.name}**`;
    if (e.t === 'join') lines.push(`🆕 ${n} 님이 길드에 합류했습니다`);
    else if (e.t === 'max') lines.push(`🎉 ${n} 님이 ${e.to}레벨을 달성했습니다!`);
    else if (e.t === 'prof') lines.push(`🛠️ ${n} 님이 ${e.prof} ${e.to}을 달성했습니다`);
    else if (e.t === 'leave') lines.push(`👋 ${n} 님이 길드를 떠났습니다`);
  }
  if (!lines.length) return;
  const content = `**${guildName} 소식**\n` + lines.slice(0, 25).join('\n');
  try {
    await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: content.slice(0, 1990) }) });
  } catch (err) {
    console.warn('디스코드 알림 실패:', err.message);
  }
}

// ---------- 실행 ----------
async function main() {
  const started = Date.now();
  token = await getToken();

  const prev = await readJson(GUILD_FILE, null);
  const prevBySlug = new Map((prev && !prev.sample ? prev.members : []).map((m) => [m.slug, m]));
  const cache = await readJson(CACHE_FILE, {});

  const { info, roster } = await fetchGuild();
  const entries = roster.members || [];
  console.log(`길드원 ${entries.length}명 확인 — 캐릭터 정보를 받는 중…`);

  let failed = 0;
  const members = await pool(entries, CONCURRENCY, async (entry) => {
    try {
      return await fetchCharacter(entry);
    } catch (err) {
      failed++;
      const slug = memberSlug(entry.character || {});
      console.warn(`  ! ${slug}: ${err.message}`);
      const old = prevBySlug.get(slug);
      const base = { slug, name: entry.character?.name, surname: entry.character?.surname || '', level: entry.character?.level, classId: entry.character?.playable_class?.id, rank: entry.rank };
      return old ? { ...old, ...base, stale: true } : { ...base, stale: true };
    }
  });

  const levelFetches = await resolveItemLevels(members, cache);
  for (const m of members) {
    if (m.private || !Array.isArray(m.gear)) continue;
    const a = averageKnown(m.gear);
    const api = positive(m.ilvlApi);
    m.ilvl = api ?? a.avg;
    m.ilvlKnown = api ? a.total : a.known;
    m.ilvlTotal = a.total;
    delete m.ilvlApi;
  }
  const iconFetches = await resolveIcons(members, cache);
  const { classes, races } = await resolveClasses(cache);

  const nowIso = new Date().toISOString();
  for (const m of members) {
    if (!m.race && m.raceId && races[m.raceId]) m.race = races[m.raceId];
    if (!m.className && m.classId && classes[m.classId]) m.className = classes[m.classId].name;
    m.firstSeen = prevBySlug.get(m.slug)?.firstSeen || (prev && !prev.sample ? nowIso : null);
    if (config.alts && config.alts[m.slug]) m.main = config.alts[m.slug];
    if (m.raceId == null) delete m.raceId;
  }

  const out = {
    version: 1,
    sample: false,
    updatedAt: nowIso,
    site: {
      title: config.siteTitle,
      guildName: info?.name || config.guildName,
      faction: info?.faction?.name,
      ruleset: info?.ruleset?.name || config.rulesetLabel,
      region: REGION.toUpperCase(),
      refreshHours: config.refreshHours || 3,
      armoryUrl: config.armoryUrl,
      maxLevel: MAX_LEVEL,
      professionCap: PROF_CAP,
      rankNames: config.rankNames || {},
    },
    classes,
    members,
  };

  const newEvents = diffEvents(prev, out, nowIso);
  const oldEvents = prev && !prev.sample ? (await readJson(EVENTS_FILE, { events: [] })).events || [] : [];
  const events = [...newEvents.reverse(), ...oldEvents].slice(0, EVENTS_KEEP);

  await writeJson(GUILD_FILE, out);
  await writeJson(EVENTS_FILE, { updatedAt: nowIso, events });
  await writeJson(CACHE_FILE, cache);
  await notifyDiscord(newEvents.slice().reverse(), out.site.guildName);

  const priv = members.filter((m) => m.private).length;
  console.log(
    `완료: ${members.length}명 (비공개 ${priv}명, 실패 ${failed}명), 새 변화 ${newEvents.length}건, ` +
      `아이템 레벨 조회 ${levelFetches}건, 아이콘 조회 ${iconFetches}건, API 호출 ${stats.calls}회 (재시도 ${stats.retries}), ${((Date.now() - started) / 1000).toFixed(1)}초`
  );
}

main().catch((err) => {
  console.error('수집 실패:', err.message);
  process.exit(1);
});
