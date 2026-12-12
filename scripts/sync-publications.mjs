#!/usr/bin/env node
/**
 * sync-publications.mjs
 *
 * Pulls the PI's publication list from public bibliographic sources and
 * merges anything missing into src/data/publications.json.
 *
 *   ORCID public API     -> the source of truth for which works are yours
 *   OpenAlex (by ORCID)  -> works, DOIs, venues, author positions
 *   PubMed E-utilities   -> author lists, abstracts, months, PMCIDs (when a PMID exists)
 *
 * Google Scholar is deliberately not used: it has no API and blocks/forbids
 * automated scraping. OpenAlex covers the same works via your ORCID.
 *
 * Author disambiguation: nothing is ever looked up by author name. A new work
 * is "confirmed" when it appears in your ORCID record; works that only
 * OpenAlex attributes to you (its matching is algorithmic and can be wrong)
 * are listed separately and only added with --include-unconfirmed. PubMed
 * records are fetched by PMID and discarded if their title does not match.
 *
 * Usage:
 *   node scripts/sync-publications.mjs              # summary report only, nothing written
 *   node scripts/sync-publications.mjs --dry-run    # list every change --write would make, field by field
 *   node scripts/sync-publications.mjs --write      # add new publications to the JSON
 *   node scripts/sync-publications.mjs --fill       # also fill empty fields on existing entries
 *   node scripts/sync-publications.mjs --write --fill
 *
 * Options:
 *   --orcid <id>      ORCID to sync (default: CONFIG.orcid)
 *   --since <year>    ignore works published before this year
 *   --file <path>     publications file to update (default: src/data/publications.json)
 *   --write           write changes (otherwise nothing is written)
 *   --dry-run         list every change that would be made to the file (every field of
 *                     each new entry, old -> new value of each changed field), then exit
 *                     without writing. Combine with --fill / --include-unconfirmed to
 *                     preview exactly those runs. Overrides --write.
 *   --fill            fill missing doi/pmid/pmcid/volume/issue/pages/month/abstract on existing entries
 *   --include-unconfirmed
 *                     also add works OpenAlex attributes to you that are not in your ORCID record
 *
 * Environment (optional):
 *   OPENALEX_MAILTO   email for OpenAlex's "polite pool" (faster, more reliable)
 *   NCBI_API_KEY      raises the PubMed rate limit from 3 to 10 requests/second
 *
 * To permanently skip a work the tool keeps suggesting, add its DOI (or exact
 * title, if it has no DOI) to scripts/publications-ignore.json.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const CONFIG = {
  orcid: '0000-0002-7999-4399',
  // OpenAlex work types worth listing on the site.
  includeTypes: new Set([
    'article', 'review', 'conference-paper', 'editorial', 'letter',
    'data-paper', 'book-chapter',
  ]),
  // DOI prefixes of preprint servers and data/software repositories.
  excludeDoiPrefixes: [
    '10.1101/',   // bioRxiv / medRxiv
    '10.48550/',  // arXiv
    '10.5281/',   // Zenodo
    '10.6084/',   // Figshare
    '10.7287/',   // PeerJ Preprints
    '10.21203/',  // Research Square
    '10.20944/',  // Preprints.org
    '10.31219/',  // OSF Preprints
    '10.2196/preprints.', // JMIR Preprints
  ],
  // ORCID work types that are never listed on the site.
  excludeOrcidTypes: new Set(['preprint', 'data-set', 'software', 'other',
    'working-paper', 'supervised-student-publication', 'lecture-speech']),
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBS_PATH = path.join(ROOT, 'src/data/publications.json');
const IGNORE_PATH = path.join(ROOT, 'scripts/publications-ignore.json');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const NAME_PARTICLES = new Set(['de', 'da', 'di', 'du', 'del', 'della', 'der', 'den',
  'van', 'von', 'la', 'le', 'dos', 'das', 'st.', 'bin', 'ibn']);
const FILLABLE = ['doi', 'pmid', 'pmcid', 'volume', 'issue', 'pages', 'month', 'abstract'];

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const args = {
    orcid: CONFIG.orcid, since: 0, write: false, dryRun: false, fill: false, includeUnconfirmed: false, file: PUBS_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write') args.write = true;
    else if (a === '--fill') args.fill = true;
    else if (a === '--include-unconfirmed') args.includeUnconfirmed = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--orcid') args.orcid = argv[++i];
    else if (a === '--since') args.since = Number(argv[++i]);
    else if (a === '--file') args.file = path.resolve(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/sync-publications.mjs [--write | --dry-run] [--fill] [--include-unconfirmed] [--orcid ID] [--since YEAR] [--file PATH]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  args.orcid = args.orcid.replace(/^https?:\/\/orcid\.org\//, '');
  return args;
}

// ---------------------------------------------------------------- helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(url, tries = 3) {
  for (let i = 1; ; i++) {
    const res = await fetch(url, { headers: { 'User-Agent': 'publication-sync-script' } });
    if (res.ok) return res.json();
    if (i >= tries || (res.status < 500 && res.status !== 429)) {
      throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
    }
    await sleep(1000 * i);
  }
}

async function getText(url, tries = 3) {
  for (let i = 1; ; i++) {
    const res = await fetch(url, { headers: { 'User-Agent': 'publication-sync-script' } });
    if (res.ok) return res.text();
    if (i >= tries || (res.status < 500 && res.status !== 429)) {
      throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
    }
    await sleep(1000 * i);
  }
}

const normDoi = (d) => (d || '').toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '').trim();

const normTitle = (t) => (t || '')
  .normalize('NFKD')
  .replace(/<[^>]+>/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '');

/**
 * True when two titles name the same work. Tolerates subtitles, punctuation,
 * casing and small wording differences between databases.
 */
function titlesAgree(a, b) {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (!na || !nb) return false;
  if (na === nb || na.startsWith(nb.slice(0, 30)) || nb.startsWith(na.slice(0, 30))) return true;
  const words = (t) => new Set((t || '').normalize('NFKD').toLowerCase()
    .replace(/<[^>]+>/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  const wa = words(a);
  const wb = words(b);
  const shared = [...wa].filter((w) => wb.has(w)).length;
  return shared / (wa.size + wb.size - shared) >= 0.6;
}

const stripTags = (s) => (s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** "A, B, & C" — the format used throughout publications.json. */
function joinAuthors(names) {
  if (names.length <= 1) return names.join('');
  if (names.length === 2) return `${names[0]} & ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, & ${names.at(-1)}`;
}

/** "William G. La Cava" -> "La Cava WG" */
function formatDisplayName(name) {
  const tokens = name.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  if (tokens.length === 1) return tokens[0];
  let suffix = '';
  if (/^(jr\.?|sr\.?|ii|iii|iv)$/i.test(tokens.at(-1))) suffix = ` ${tokens.pop().replace(/\.$/, '')}`;
  let start = tokens.length - 1;
  while (start > 1 && NAME_PARTICLES.has(tokens[start - 1].toLowerCase())) start--;
  const surname = tokens.slice(start).join(' ');
  const initials = tokens.slice(0, start)
    .flatMap((t) => t.split('-'))
    .map((t) => t.replace(/[^\p{L}]/gu, '').charAt(0).toUpperCase())
    .join('');
  return `${surname} ${initials}${suffix}`;
}

function reconstructAbstract(inv) {
  if (!inv) return '';
  const words = [];
  for (const [word, positions] of Object.entries(inv)) {
    for (const p of positions) words[p] = word;
  }
  return words.filter((w) => w !== undefined).join(' ');
}

// ---------------------------------------------------------------- OpenAlex

async function fetchOpenAlexWorks(orcid) {
  const works = [];
  let cursor = '*';
  const mailto = process.env.OPENALEX_MAILTO ? `&mailto=${encodeURIComponent(process.env.OPENALEX_MAILTO)}` : '';
  while (cursor) {
    const url = `https://api.openalex.org/works?filter=author.orcid:${orcid}`
      + `&per-page=200&cursor=${encodeURIComponent(cursor)}${mailto}`;
    const page = await getJSON(url);
    works.push(...page.results);
    cursor = page.meta.next_cursor;
    if (!page.results.length) break;
  }
  return works;
}

async function fetchOpenAlexWork(idType, id) {
  const mailto = process.env.OPENALEX_MAILTO ? `?mailto=${encodeURIComponent(process.env.OPENALEX_MAILTO)}` : '';
  try {
    return await getJSON(`https://api.openalex.org/works/${idType}:${encodeURIComponent(id)}${mailto}`, 2);
  } catch {
    return null;
  }
}

/** PI's position in the author list: by ORCID, else (for ORCID-confirmed works only) by name. */
function findPI(work, orcid, piNames) {
  const auths = work.authorships || [];
  const byOrcid = auths.findIndex((a) => (a.author?.orcid || '').endsWith(orcid));
  if (byOrcid >= 0 || !work._confirmed) return byOrcid;
  return auths.findIndex((a) => piNames.has(nameKey(a.author?.display_name || a.raw_author_name)));
}

/** "Joseph D. Romano" -> "romano j" */
function nameKey(name) {
  const [surname, initials = ''] = formatDisplayName(name || '').split(/ (?=[A-Z]*$)/);
  return `${surname.toLowerCase()} ${initials.charAt(0).toLowerCase()}`;
}

// ---------------------------------------------------------------- ORCID

/** The works in the public ORCID record, as sets of DOIs, PMIDs and titles. */
async function fetchOrcidRecord(orcid) {
  const res = await fetch(`https://pub.orcid.org/v3.0/${orcid}/works`, {
    headers: { Accept: 'application/json', 'User-Agent': 'publication-sync-script' },
  });
  if (!res.ok) throw new Error(`ORCID record for ${orcid}: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const record = { dois: new Set(), pmids: new Set(), titles: new Set(), groups: [] };
  for (const g of data.group || []) {
    const ids = (g['external-ids']?.['external-id'] || []).concat(
      ...(g['work-summary'] || []).map((w) => w['external-ids']?.['external-id'] || []),
    );
    const group = { dois: [], pmids: [], types: new Set(), title: '' };
    for (const id of ids) {
      const v = id['external-id-value'] || '';
      if (id['external-id-type'] === 'doi') group.dois.push(normDoi(v));
      if (id['external-id-type'] === 'pmid') group.pmids.push(v.replace(/\D/g, ''));
    }
    for (const w of g['work-summary'] || []) {
      group.types.add(w.type);
      const t = w.title?.title?.value;
      if (t) { record.titles.add(normTitle(t)); group.title ||= t; }
    }
    group.dois.forEach((d) => record.dois.add(d));
    group.pmids.forEach((p) => record.pmids.add(p));
    record.groups.push(group);
  }
  return record;
}

function inOrcid(work, record) {
  return record.dois.has(normDoi(work.doi))
    || record.pmids.has((work.ids?.pmid || '').replace(/\D/g, ''))
    || record.titles.has(normTitle(work.title));
}

function filterWorks(works, args, ignore) {
  const skipped = [];
  const kept = works.filter((w) => {
    const doi = normDoi(w.doi);
    const why =
      !w.title ? 'no title'
      : !CONFIG.includeTypes.has(w.type) ? `type: ${w.type}`
      : CONFIG.excludeDoiPrefixes.some((p) => doi.startsWith(p)) ? 'preprint/repository DOI'
      : w.is_retracted ? 'retracted'
      : w.publication_year < args.since ? `before ${args.since}`
      : ignore.has(doi) || ignore.has(normTitle(w.title)) ? 'in ignore list'
      : null;
    if (why) skipped.push({ work: w, why });
    return !why;
  });

  // OpenAlex sometimes lists one paper twice (e.g. a PMC record and the journal
  // record). Keep the best record per title: prefer one with a DOI and a PMID.
  const byTitle = new Map();
  const score = (w) => (w.doi ? 2 : 0) + (w.ids?.pmid ? 1 : 0);
  for (const w of kept) {
    const key = normTitle(w.title);
    const prev = byTitle.get(key);
    if (!prev || score(w) > score(prev)) byTitle.set(key, w);
  }
  return { works: [...byTitle.values()], skipped };
}

// ---------------------------------------------------------------- PubMed

async function fetchPubMed(pmids) {
  const out = new Map();
  const key = process.env.NCBI_API_KEY ? `&api_key=${process.env.NCBI_API_KEY}` : '';
  for (let i = 0; i < pmids.length; i += 100) {
    const batch = pmids.slice(i, i + 100);
    const xml = await getText('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi'
      + `?db=pubmed&retmode=xml&tool=publication-sync-script&id=${batch.join(',')}${key}`);
    for (const art of xml.split('<PubmedArticle>').slice(1)) {
      const rec = parsePubMedArticle(art);
      if (rec.pmid) out.set(rec.pmid, rec);
    }
    await sleep(key ? 120 : 400);
  }
  return out;
}

function parsePubMedArticle(xml) {
  const one = (re) => {
    const m = xml.match(re);
    return m ? decodeEntities(stripTags(m[1])) : '';
  };
  const pmid = one(/<PMID[^>]*>(\d+)<\/PMID>/);

  const authors = [];
  const authorList = xml.match(/<AuthorList[^>]*>([\s\S]*?)<\/AuthorList>/)?.[1] || '';
  for (const a of authorList.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/g)) {
    const last = a[1].match(/<LastName>([\s\S]*?)<\/LastName>/)?.[1];
    const init = a[1].match(/<Initials>([\s\S]*?)<\/Initials>/)?.[1] || '';
    const coll = a[1].match(/<CollectiveName>([\s\S]*?)<\/CollectiveName>/)?.[1];
    if (last) authors.push(decodeEntities(`${last} ${init}`.trim()));
    else if (coll) authors.push(decodeEntities(stripTags(coll)));
  }

  const abstractBlock = xml.match(/<Abstract>([\s\S]*?)<\/Abstract>/)?.[1] || '';
  const abstract = [...abstractBlock.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)]
    .map(([, attrs, body]) => {
      const label = attrs.match(/Label="([^"]+)"/)?.[1];
      const text = decodeEntities(stripTags(body));
      if (!label) return text;
      const nice = label.charAt(0) + label.slice(1).toLowerCase();
      return `${nice}: ${text}`;
    })
    .join(' ');

  const pubDate = xml.match(/<PubDate>([\s\S]*?)<\/PubDate>/)?.[1] || '';
  const rawMonth = pubDate.match(/<Month>([^<]+)<\/Month>/)?.[1]
    || pubDate.match(/<MedlineDate>\d{4}\s+([A-Za-z]{3})/)?.[1] || '';
  const month = /^\d+$/.test(rawMonth)
    ? MONTHS[Number(rawMonth) - 1]
    : MONTHS.find((m) => m.startsWith(rawMonth)) || '';

  return {
    pmid,
    title: one(/<ArticleTitle[^>]*>([\s\S]*?)<\/ArticleTitle>/),
    authors,
    abstract,
    month,
    volume: one(/<Volume>([\s\S]*?)<\/Volume>/),
    issue: one(/<Issue>([\s\S]*?)<\/Issue>/),
    pages: one(/<MedlinePgn>([\s\S]*?)<\/MedlinePgn>/),
    pmcid: one(/<ArticleId IdType="pmc">([\s\S]*?)<\/ArticleId>/),
  };
}

// ---------------------------------------------------------------- build entries

/**
 * pm: the PubMed record for the work's PMID, or false when the PMID was
 * rejected (not found, or a different paper), in which case OpenAlex's
 * PMID/PMCID are dropped too.
 */
function toEntry(work, pm, orcid, piNames) {
  const b = work.biblio || {};
  const auths = work.authorships || [];
  const piIdx = findPI(work, orcid, piNames);
  const pmidFromOA = pm === false ? '' : (work.ids?.pmid || '').replace(/\D/g, '');
  const pmcidFromOA = pm !== false && work.ids?.pmcid
    ? `PMC${work.ids.pmcid.match(/(\d+)\/?$/)?.[1] ?? ''}` : '';

  const authors = pm?.authors?.length
    ? pm.authors
    : auths.map((a) => formatDisplayName(a.author?.display_name || a.raw_author_name || ''));

  let pages = '';
  if (b.first_page) pages = b.last_page && b.last_page !== b.first_page ? `${b.first_page}-${b.last_page}` : b.first_page;

  const e = {
    title: stripTags(work.title),
    authors: joinAuthors(authors),
    journal: work.primary_location?.source?.display_name || '',
    volume: b.volume || pm?.volume || '',
    issue: b.issue || pm?.issue || '',
    pages: pages || pm?.pages || '',
    year: work.publication_year,
    month: pm?.month || (work.publication_date ? MONTHS[Number(work.publication_date.slice(5, 7)) - 1] : ''),
    doi: normDoi(work.doi),
    pmid: pm?.pmid || pmidFromOA,
    pmcid: pm?.pmcid || pmcidFromOA,
  };
  if (piIdx === 0) e.fa = true;
  if (piIdx >= 0 && piIdx === auths.length - 1 && auths.length > 1) e.la = true;
  if (piIdx >= 0 && auths[piIdx].is_corresponding) e.ca = true;
  e.abstract = pm?.abstract || reconstructAbstract(work.abstract_inverted_index);

  // Drop empty fields so new entries look like hand-written ones.
  for (const k of Object.keys(e)) if (e[k] === '' || e[k] === 'PMC' || e[k] == null) delete e[k];
  return e;
}

// ---------------------------------------------------------------- matching

function findExisting(pubs, work) {
  const doi = normDoi(work.doi);
  const title = normTitle(work.title);
  const pmid = (work.ids?.pmid || '').replace(/\D/g, '');

  if (doi) {
    const i = pubs.findIndex((p) => normDoi(p.doi) === doi);
    if (i >= 0) return { index: i, by: 'doi' };
  }
  if (pmid) {
    const i = pubs.findIndex((p) => p.pmid && String(p.pmid) === pmid);
    if (i >= 0) return { index: i, by: 'pmid' };
  }
  // Title match, but never against an entry that already has a different DOI:
  // two works with different DOIs are different works (e.g. yearly
  // "Session Introduction" papers with identical titles).
  const i = pubs.findIndex((p) => normTitle(p.title) === title && (!p.doi || !doi || normDoi(p.doi) === doi));
  if (i >= 0) return { index: i, by: 'title' };
  return null;
}

// ---------------------------------------------------------------- main

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const raw = await readFile(args.file, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const pubs = JSON.parse(raw);

  const ignore = new Set();
  if (existsSync(IGNORE_PATH)) {
    for (const item of JSON.parse(await readFile(IGNORE_PATH, 'utf8'))) {
      ignore.add(normDoi(item));
      ignore.add(normTitle(item));
    }
  }

  console.log(`Fetching ORCID record ${args.orcid} ...`);
  const orcidRecord = await fetchOrcidRecord(args.orcid);
  console.log(`  ${orcidRecord.groups.length} works in the ORCID record.`);

  console.log(`Fetching OpenAlex works for ORCID ${args.orcid} ...`);
  const all = await fetchOpenAlexWorks(args.orcid);

  // Works in the ORCID record that OpenAlex has not linked to the ORCID:
  // look them up in OpenAlex by DOI/PMID so they are not missed.
  const unresolved = [];
  for (const g of orcidRecord.groups) {
    if ([...g.types].every((t) => CONFIG.excludeOrcidTypes.has(t))) continue;
    const doi = g.dois.find((d) => !CONFIG.excludeDoiPrefixes.some((p) => d.startsWith(p)));
    const pmid = g.pmids[0];
    if (!doi && !pmid && !g.title) continue;
    const already = all.some((w) => (doi && normDoi(w.doi) === doi)
      || (pmid && (w.ids?.pmid || '').endsWith(`/${pmid}`))
      || normTitle(w.title) === normTitle(g.title));
    if (already) continue;
    const work = (doi && await fetchOpenAlexWork('doi', doi)) || (pmid && await fetchOpenAlexWork('pmid', pmid));
    if (work) all.push(work);
    else unresolved.push(g);
  }

  for (const w of all) w._confirmed = inOrcid(w, orcidRecord);
  // Name forms the PI appears under on works matched by ORCID, used only to
  // locate the PI in the author list of ORCID-confirmed works.
  const piNames = new Set(all.flatMap((w) => (w.authorships || [])
    .filter((a) => (a.author?.orcid || '').endsWith(args.orcid))
    .map((a) => nameKey(a.author.display_name))));

  const { works, skipped } = filterWorks(all, args, ignore);
  console.log(`  ${all.length} works found, ${works.length} kept after filtering (${skipped.length} skipped).`);

  const matched = [];
  const fresh = [];
  for (const w of works) {
    const m = findExisting(pubs, w);
    if (m) matched.push({ work: w, ...m });
    else fresh.push(w);
  }

  // Sanity check: a DOI/PMID match whose titles disagree points to a data error.
  const warnings = [];
  const suspect = new Set();
  for (const m of matched) {
    if (m.by === 'title') continue;
    if (!titlesAgree(pubs[m.index].title, m.work.title)) {
      suspect.add(m.index);
      warnings.push(`  "${pubs[m.index].title}" has ${m.by.toUpperCase()} ${pubs[m.index][m.by]}, `
        + `which OpenAlex says belongs to "${stripTags(m.work.title)}".`);
    }
  }

  const needPubMed = [...fresh.map((w) => w.ids?.pmid), ...(args.fill ? matched.map((m) => m.work.ids?.pmid) : [])]
    .map((p) => (p || '').replace(/\D/g, ''))
    .filter(Boolean);
  let pubmed = new Map();
  if (needPubMed.length) {
    console.log(`Fetching ${needPubMed.length} records from PubMed ...`);
    pubmed = await fetchPubMed([...new Set(needPubMed)]);
  }
  // PubMed record for a work, checked against the work's title. A PMID that
  // PubMed does not return, or that belongs to a different paper, is rejected.
  const pmWarnings = [];
  const pmFor = (w) => {
    const pmid = (w.ids?.pmid || '').replace(/\D/g, '');
    if (!pmid) return undefined;
    const pm = pubmed.get(pmid);
    if (pm && titlesAgree(pm.title, w.title)) return pm;
    pmWarnings.push(pm
      ? `  PMID ${pmid} is "${pm.title}" in PubMed, not "${stripTags(w.title)}". PubMed data not used.`
      : `  PMID ${pmid} (for "${stripTags(w.title)}") was not returned by PubMed. PMID not used.`);
    return false;
  };

  // New publications
  const toNew = (list) => list
    .map((w) => toEntry(w, pmFor(w), args.orcid, piNames))
    .sort((a, b) => b.year - a.year);
  const confirmed = toNew(fresh.filter((w) => w._confirmed));
  const unconfirmed = toNew(fresh.filter((w) => !w._confirmed));
  const newEntries = args.includeUnconfirmed ? [...confirmed, ...unconfirmed].sort((a, b) => b.year - a.year) : confirmed;

  // Fill missing fields on existing entries
  const fills = [];
  if (args.fill) {
    for (const m of matched) {
      if (suspect.has(m.index)) continue;
      const src = toEntry(m.work, pmFor(m.work), args.orcid, piNames);
      const target = pubs[m.index];
      const added = FILLABLE.filter((k) => !target[k] && src[k]);
      if (!added.length) continue;
      for (const k of added) target[k] = src[k];
      fills.push({ title: target.title, fields: added });
    }
  }

  // ---- report
  console.log('');
  const list = (entries, mark) => {
    for (const e of entries) {
      console.log(`  ${mark} [${e.year}] ${e.title}`);
      console.log(`      ${e.journal || '(no venue)'}${e.doi ? ` | doi:${e.doi}` : ''}${e.pmid ? ` | PMID ${e.pmid}` : ''}`);
    }
  };
  if (confirmed.length) {
    console.log(`NEW publications in your ORCID record (${confirmed.length}):`);
    list(confirmed, '+');
  } else {
    console.log('No new publications in your ORCID record.');
  }
  if (unconfirmed.length) {
    console.log(`\nNEW publications NOT in your ORCID record (${unconfirmed.length}): OpenAlex attributes`);
    console.log(`these to you, but its author matching can be wrong. ${args.includeUnconfirmed
      ? 'Adding them (--include-unconfirmed).' : 'Not added unless you pass --include-unconfirmed.'}`);
    console.log('  Add the real ones to your ORCID record; put any that are not yours in the ignore list.');
    list(unconfirmed, args.includeUnconfirmed ? '+' : '?');
  }
  if (unresolved.length) {
    console.log(`\nIn your ORCID record but not found in OpenAlex (${unresolved.length}), add by hand if wanted:`);
    for (const g of unresolved) console.log(`  - ${g.title}${g.dois[0] ? ` | doi:${g.dois[0]}` : ''}`);
  }
  if (pmWarnings.length) {
    console.log('\nWARNING: PubMed records that did not match (OpenAlex linked the wrong PMID?):');
    for (const w of new Set(pmWarnings)) console.log(w);
  }
  if (fills.length) {
    console.log(`\nFILLED fields on existing entries (${fills.length}):`);
    for (const f of fills) console.log(`  ~ ${f.title.slice(0, 70)}: ${f.fields.join(', ')}`);
  }
  if (warnings.length) {
    console.log('\nWARNING: possible data errors in publications.json (left untouched):');
    for (const w of warnings) console.log(w);
  }
  console.log('\nThings to check by hand: "ca" (corresponding author) comes from OpenAlex and is');
  console.log('sometimes wrong or missing; author name formatting for non-PubMed works is best effort.');
  console.log('To stop a work from being suggested, add its DOI or title to scripts/publications-ignore.json.');

  const updated = [...newEntries, ...pubs];
  const output = serialize(updated, eol);

  if (args.dryRun) {
    printChanges(JSON.parse(raw), updated, newEntries.length, raw, output, args.file);
    console.log(`\nDry run: nothing written.${args.write ? ' (--dry-run overrides --write.)' : ''}`);
    return;
  }
  if (!args.write) {
    console.log('\nNothing written. Use --dry-run to see every change in detail, or --write to apply.');
    return;
  }
  if (!newEntries.length && !fills.length) return;

  await writeFile(args.file, output, 'utf8');
  console.log(`\nWrote ${args.file} (${newEntries.length} added, ${fills.length} updated).`);
}

function serialize(pubs, eol) {
  return JSON.stringify(pubs, null, 2).replace(/\n/g, eol) + eol;
}

/**
 * Lists every difference between the file as it is (before) and as --write
 * would leave it (after). Derived from the two versions themselves, not from
 * the sync bookkeeping, so it reports exactly what would be written.
 */
function printChanges(before, after, addedCount, raw, output, file) {
  const show = (v) => JSON.stringify(v);
  console.log(`\n================ CHANGES TO ${file} ================`);

  if (output === raw) {
    console.log('\nNo changes: the file would be left exactly as it is.');
    return;
  }

  for (let i = 0; i < addedCount; i++) {
    console.log(`\nADD new entry ${i + 1} of ${addedCount} (inserted at the top of the file):`);
    for (const [k, v] of Object.entries(after[i])) console.log(`    + ${k}: ${show(v)}`);
  }

  const kept = after.slice(addedCount);
  let modified = 0;
  let fields = 0;
  for (let i = 0; i < before.length; i++) {
    const old = before[i];
    const cur = kept[i];
    const keys = [...new Set([...Object.keys(old), ...Object.keys(cur)])];
    const changed = keys.filter((k) => show(old[k]) !== show(cur[k]));
    if (!changed.length) continue;
    modified++;
    fields += changed.length;
    console.log(`\nMODIFY existing entry ${i + 1}: "${old.title}"`);
    for (const k of changed) {
      if (!(k in old)) console.log(`    + ${k}: ${show(cur[k])}`);
      else if (!(k in cur)) console.log(`    - ${k}: ${show(old[k])}`);
      else console.log(`    ~ ${k}: ${show(old[k])}\n         -> ${show(cur[k])}`);
    }
  }

  const removed = before.length - kept.length;
  console.log(`\nSUMMARY: ${addedCount} entries added, ${modified} entries modified (${fields} fields), `
    + `${removed} removed; the other ${before.length - modified} existing entries are unchanged.`);

  // Anything not listed above would come from re-serializing the JSON
  // (indentation, escaping, line endings). Say so rather than hide it.
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  if (serialize(before, eol) !== raw) {
    console.log('NOTE: writing would also reformat parts of the file (whitespace/escaping) without changing any values.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
