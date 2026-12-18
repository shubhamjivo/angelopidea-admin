// One pageant edition's contestants from a spreadsheet: the edition (created if it is missing),
// each contestant (an existing one is reused) and her entry in the edition, with her portrait.
//
//   npm run migrate:edition -- miss-earth-2025 --dry-run
//   npm run migrate:edition -- miss-earth-2025
//
// The Status column is a result (Winner, 1st Runner-Up, Top 20, a special award); leave it empty
// for a roster that has none yet.
//
// The data and the pictures travel separately:
//   data      scripts/migrate/data/editions/<edition>.csv       (in git: arrives with `git pull`)
//   pictures  public/uploads/editions/<edition>/<file>.jpg       (git-ignored: copied to the server by hand)
// The CSV columns are: Country, Contestant Name, Age, Status, Image Link ("images/<file>.jpg").
// Pictures are registered by path only (see lib/media.mjs); run `npm run migrate:media` afterwards
// so the Media Library learns their sizes.
//
// Safe to re-run: an entry for the same contestant in the same edition is updated, not doubled,
// and nothing an editor already filled on a contestant is overwritten.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadStrapi } from './lib/app.mjs';
import { createMediaRegistry } from './lib/media.mjs';
import { createSlugRegistry, slugify } from './lib/slug.mjs';
import { integer, text } from './lib/upsert.mjs';

const UID = {
  pageant: 'api::pageant.pageant',
  edition: 'api::edition.edition',
  contestant: 'api::contestant.contestant',
  entry: 'api::edition-entry.edition-entry',
  country: 'api::country.country',
};

/** Sheet spellings that differ from the CMS country names (both sides compared without accents or case). */
const COUNTRY_ALIASES = {
  'czech republic': ['czechia'],
  czechia: ['czech republic'],
  usa: ['united states', 'united states of america'],
  'united states': ['united states of america', 'usa'],
  'united states of america': ['united states', 'usa'],
  'great britain': ['united kingdom'],
  korea: ['south korea'],
  'south korea': ['korea'],
  'ivory coast': ['cote d ivoire', 'cote divoire'],
  'cote d ivoire': ['ivory coast'],
  'dr congo': ['democratic republic of the congo'],
  'democratic republic of the congo': ['dr congo'],
  turkey: ['turkiye'],
  turkiye: ['turkey'],
  'cabo verde': ['cape verde'],
  'north macedonia': ['macedonia'],
  'northern marianas': ['northern mariana islands'],
  reunion: ['reunion island'],
  'slovak republic': ['slovakia'],
  'us virgin islands': ['united states virgin islands'],
  'u s virgin islands': ['united states virgin islands'],
  'the bahamas': ['bahamas'],
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'dry-run': { type: 'boolean', default: false } },
});
const dryRun = values['dry-run'];
const key = positionals[0];
const match = /^(.+)-(\d{4})$/.exec(key ?? '');
if (!match) throw new Error('Name the edition like its data file: npm run migrate:edition -- miss-earth-2025');
const [, pageantSlug, yearText] = match;
const year = Number(yearText);

const dataFile = new URL(`./data/editions/${key}.csv`, import.meta.url);
const mediaDir = `editions/${key}`;
const pictureDir = path.resolve('public/uploads', mediaDir);
const rows = parseCsv(fs.readFileSync(dataFile, 'utf8'));

const strapi = await loadStrapi();
const stats = { rows: rows.length, contestantsCreated: 0, contestantsReused: 0, entriesCreated: 0, entriesUpdated: 0, failed: 0 };
const problems = [];
try {
  const media = await createMediaRegistry(strapi, { dryRun });

  const [pageant] = await strapi.documents(UID.pageant).findMany({ filters: { slug: { $eqi: pageantSlug } }, status: 'draft', limit: 1 });
  if (!pageant) throw new Error(`No pageant with the slug "${pageantSlug}" in the CMS.`);
  const edition = await findOrCreateEdition(pageant);

  const countries = await strapi.db.query(UID.country).findMany({ select: ['documentId', 'name'] });
  const countryByName = new Map(countries.map((country) => [plain(country.name), country]));
  const findCountry = (name) => {
    const wanted = plain(name);
    for (const candidate of [wanted, ...(COUNTRY_ALIASES[wanted] ?? [])]) {
      if (countryByName.has(candidate)) return countryByName.get(candidate);
    }
    return null;
  };

  const contestantSlugs = createSlugRegistry(
    (await strapi.db.query(UID.contestant).findMany({ select: ['slug'] })).map((row) => row.slug).filter(Boolean),
  );

  for (const [index, row] of rows.entries()) {
    const name = text(row['Contestant Name']);
    const countryName = text(row.Country);
    try {
      if (!name) throw new Error('no contestant name');
      const country = countryName ? findCountry(countryName) : null;
      if (countryName && !country) problems.push(`${name}: country "${countryName}" is not in the CMS; filed without a country`);

      const fileName = path.basename(String(row['Image Link'] ?? '').trim());
      if (fileName && !fs.existsSync(path.join(pictureDir, fileName))) {
        problems.push(`${name}: picture ${fileName} is not in public/uploads/${mediaDir}/ yet`);
      }
      const label = `${name} · ${edition.name}`.slice(0, 255);
      const portrait = fileName ? await media.ensureFile(mediaDir, fileName, { alternativeText: label }) : null;
      const age = integer(row.Age);
      const status = text(row.Status);

      const contestant = await findOrCreateContestant({ name, country, portrait, age, slugs: contestantSlugs });
      await saveEntry({
        edition,
        contestant,
        data: {
          label,
          representing: country?.documentId ?? null,
          portrait: portrait?.id ?? null,
          order: index + 1,
          ...(status ? { placement: placementOf(status, edition.name), placementLabel: status } : {}),
        },
      });
    } catch (error) {
      stats.failed += 1;
      const detail = error?.details?.errors?.map((item) => `${item.path?.join('.')}: ${item.message}`).join('; ');
      problems.push(`${name ?? `row ${index + 2}`}: ${error.message}${detail ? ` (${detail})` : ''}`);
    }
  }

  console.log(JSON.stringify({ mode: dryRun ? 'dry-run' : 'write', edition: edition.name, ...stats, media: media.stats }, null, 2));
  if (problems.length) console.log(`\nCheck these (${problems.length}):\n  ${problems.join('\n  ')}`);
} finally {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  await strapi.destroy().catch((error) => console.warn(`Strapi shutdown: ${error.message}`));
}
process.exit(0);

/** The edition of this pageant in this year; created (and published) when the CMS has none. */
async function findOrCreateEdition(pageant) {
  const [found] = await strapi.documents(UID.edition).findMany({
    filters: { pageant: { documentId: pageant.documentId }, year },
    status: 'draft',
    limit: 1,
  });
  if (found) {
    console.log(`Edition: ${found.name} (already in the CMS)`);
    return found;
  }
  const name = `${pageant.name} ${year}`;
  const slugs = createSlugRegistry((await strapi.db.query(UID.edition).findMany({ select: ['slug'] })).map((row) => row.slug).filter(Boolean));
  const data = { name, slug: slugs.claim(name).slug, pageant: pageant.documentId, year };
  console.log(`Edition: ${name} (new, slug ${data.slug})`);
  if (dryRun) return { documentId: null, ...data };
  return strapi.documents(UID.edition).create({ data, status: 'published' });
}

/**
 * The contestant with this name from this country, when the CMS already has her (one who
 * competed before); otherwise a new, published contestant. An existing contestant only gains
 * a portrait or an age when she had none.
 */
async function findOrCreateContestant({ name, country, portrait, age, slugs }) {
  const lookup = (countryFilter) =>
    strapi.documents(UID.contestant).findMany({
      filters: { name: { $eqi: name }, ...countryFilter },
      populate: { portrait: true, country: true },
      status: 'draft',
      limit: 1,
    });
  // Same name and country; failing that, same name filed without a country (an earlier run that
  // did not recognise the country's spelling), which then gains the country.
  let [found] = await lookup(country ? { country: { documentId: country.documentId } } : {});
  if (!found && country) [found] = await lookup({ country: { id: { $null: true } } });
  if (found) {
    stats.contestantsReused += 1;
    const missing = {
      ...(!found.portrait && portrait ? { portrait: portrait.id } : {}),
      ...(found.age == null && age ? { age } : {}),
      ...(!found.country && country ? { country: country.documentId } : {}),
    };
    if (!dryRun && Object.keys(missing).length) {
      await strapi.documents(UID.contestant).update({ documentId: found.documentId, data: missing });
      await strapi.documents(UID.contestant).publish({ documentId: found.documentId });
    }
    return found;
  }
  stats.contestantsCreated += 1;
  const data = {
    name,
    slug: slugs.claim(name, [country?.name].filter(Boolean)).slug,
    country: country?.documentId ?? null,
    portrait: portrait?.id ?? null,
    age: age ?? null,
  };
  if (dryRun) return { documentId: null, ...data };
  return strapi.documents(UID.contestant).create({ data, status: 'published' });
}

/** Her entry in the edition: updated when it exists, created otherwise. */
async function saveEntry({ edition, contestant, data }) {
  const [found] =
    edition.documentId && contestant.documentId
      ? await strapi.documents(UID.entry).findMany({
          filters: { edition: { documentId: edition.documentId }, contestant: { documentId: contestant.documentId } },
          limit: 1,
        })
      : [];
  if (found) {
    stats.entriesUpdated += 1;
    if (!dryRun) await strapi.documents(UID.entry).update({ documentId: found.documentId, data });
    return;
  }
  stats.entriesCreated += 1;
  if (!dryRun) {
    await strapi.documents(UID.entry).create({
      data: { placement: 'none', ...data, edition: edition.documentId, contestant: contestant.documentId },
    });
  }
}

/**
 * Same grouping as the pageant migration: Winner, runners-up, Top N, anything else a special award.
 * The label is kept as the sheet writes it; only the group is read from it. A sheet may name the
 * winner by the title ("Miss Universe 2024", "Miss Universe 2024 (Winner)"), combine notes
 * ("Debut, Top 30", "3rd Runner-Up, Best National Costume"), or note no placement at all
 * ("Unplaced", "Debut", "Withdrew before arrival").
 */
function placementOf(label, title) {
  const plainLabel = label.trim().toLowerCase();
  if (plainLabel === 'winner' || /\(winner\)/i.test(label) || plainLabel.startsWith(title.toLowerCase())) return 'winner';
  if (/runner[\s-]*up/i.test(label)) return 'runnerUp';
  if (/\btop\s*\d+/i.test(label)) return 'finalist';
  if (/^(unplaced|debut)$/i.test(plainLabel) || /withdr[ae]w/i.test(label)) return 'none';
  return 'special';
}

/** Lower case, accents and punctuation dropped: "Curaçao" and "curacao" match. */
function plain(value) {
  return slugify(value).replaceAll('-', ' ');
}

/** A small CSV reader: quoted fields, doubled quotes and line breaks inside quotes. */
function parseCsv(source) {
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  const input = source.replace(/^﻿/, '');
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      record.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else field += char;
  }
  if (field || record.length) {
    record.push(field);
    records.push(record);
  }
  const [header, ...body] = records.filter((cells) => cells.some((cell) => cell.trim()));
  return body.map((cells) => Object.fromEntries(header.map((name, index) => [name.trim(), cells[index] ?? ''])));
}
