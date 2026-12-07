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
      flavor: typeof it.description === 'string' ? it.description : undefined,
    },
  });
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
    lastLogin: profile.last_login_timestamp ?? null,
    talents: normTalents(specs),
    professions: normProfessions(professions),
    gear,
    avatar: asset('avatar'),
    render: asset('main-raw') ?? asset('main'),
    _guild: profile.guild ? { id: profile.guild.id, name: profile.guild.name } : undefined,
  });
}

// ---------- 직접 추가한 길드원 ----------
// 블리자드의 길드원 목록(roster)은 며칠씩 늦게 갱신될 때가 있어, 새로 가입한 길드원이 빠질 수 있습니다.
// config.json 의 extraMembers 에 적은 캐릭터는 목록에 없어도 프로필을 직접 받아 함께 보여 줍니다.
//   "extraMembers": ["이름-성"]            등급을 모를 때
//   "extraMembers": { "이름-성": 4 }        등급 번호(0이 길드장)까지 지정할 때
function extraEntries() {
  const x = config.extraMembers;
  if (!x) return [];
  const list = Array.isArray(x) ? x.map((s) => [s, null]) : Object.entries(x);
  return list
    .map(([s, rank]) => ({ slug: slugify(s), rank: Number.isInteger(rank) ? rank : null }))
    .filter((e) => e.slug);
}

async function fetchExtra(e, guild, prevBySlug) {
  let m;
  try {
    m = await fetchCharacter({ character: { slug: e.slug }, rank: e.rank });
  } catch (err) {
    console.warn(`  ! 직접 추가 ${e.slug}: ${err.message}`);
    const old = prevBySlug.get(e.slug);
    return old ? { ...old, rank: e.rank ?? old.rank, stale: true } : null;   // 일시적인 오류면 지난번 정보를 유지
  }
  if (m.private) {
    console.warn(`  ! 직접 추가 ${e.slug}: 프로필을 찾지 못했습니다. 철자, 10레벨 이상인지, 가입 후 한 번 로그아웃했는지 확인하세요.`);
    return null;
  }
  const g = m._guild;
  const ours = !g || (g.id != null && guild?.id != null && g.id === guild.id) ||
    (g.name && String(g.name).toLowerCase() === String(guild?.name || config.guildName || '').toLowerCase());
  if (!ours) {
    console.warn(`  ! 직접 추가 ${e.slug}: 프로필에 다른 길드(${g.name})로 나와 넣지 않았습니다.`);
    return null;
  }
  console.log(`  + 직접 추가 ${e.slug} (${m.level}레벨)`);
  return m;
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
  const rosterSlugs = new Set(entries.map((e) => memberSlug(e.character || {})));
  console.log(`블리자드 길드원 목록 ${entries.length}명 확인 — 캐릭터 정보를 받는 중…`);
  if (prev && !prev.sample) {
    const fresh = [...rosterSlugs].filter((s) => !prevBySlug.has(s));
    console.log(fresh.length ? `  목록에 새로 보인 길드원: ${fresh.join(', ')}` : '  목록에 새로 보인 길드원 없음');
  }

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

  const extras = extraEntries().filter((e) => {
    if (!rosterSlugs.has(e.slug)) return true;
    console.log(`  - ${e.slug}: 이제 블리자드 길드원 목록에 나옵니다. config.json 의 extraMembers 에서 지워도 됩니다.`);
    return false;
  });
  if (extras.length) {
    const added = (await pool(extras, CONCURRENCY, (e) => fetchExtra(e, info, prevBySlug))).filter(Boolean);
    members.push(...added);
  }
  for (const m of members) delete m._guild;

  // 아이템 레벨은 더 이상 쓰지 않습니다. 예전 버전이 남긴 값과 캐시를 정리합니다.
  for (const m of members) { delete m.ilvl; delete m.ilvlKnown; delete m.ilvlTotal; delete m.ilvlApi; }
  delete cache.ilvl;
  delete cache.ilvlMissed;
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
    `완료: ${members.length}명 (직접 추가 ${members.length - entries.length}명, 비공개 ${priv}명, 실패 ${failed}명), 새 변화 ${newEvents.length}건, ` +
      `아이콘 조회 ${iconFetches}건, API 호출 ${stats.calls}회 (재시도 ${stats.retries}), ${((Date.now() - started) / 1000).toFixed(1)}초`
  );
}

main().catch((err) => {
  console.error('수집 실패:', err.message);
  process.exit(1);
});
