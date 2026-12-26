const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fetchCatalog, fetchXlsLinks, fetchCargoCatalog, fetchOtpCatalog } = require('./scraper');

const revisionPath = 'data/caa-revision.json';

async function fetchSnapshot() {
  const [passenger, historyFiles, cargo, otp] = await Promise.all([
    fetchCatalog(),
    fetchXlsLinks(1736),
    fetchCargoCatalog(),
    fetchOtpCatalog(),
  ]);
  const history = historyFiles.slice(0, 1);
  const snapshot = { passenger, history, cargo, otp };
  for (const [source, reports] of Object.entries(snapshot)) {
    if (!reports.length) throw new Error(`CAA catalog is empty: ${source}`);
  }
  return snapshot;
}

function revisionOf(snapshot) {
  const sources = Object.entries(snapshot).map(([source, reports]) => [
    source,
    reports.map(report => JSON.stringify([
      report.ym ?? report.rocYear ?? null,
      report.url ?? report.xlsUrl ?? report.odsUrl,
      report.title ?? null,
      report.updatedAt,
      report.size,
    ])).sort(),
  ]);
  return createHash('sha256').update(JSON.stringify(sources)).digest('hex');
}

async function deployedRevision(siteUrl) {
  const url = new URL(revisionPath, siteUrl.replace(/\/?$/, '/'));
  // Use a different cache key for each check so a recent deployment is visible.
  url.searchParams.set('check', Date.now());
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Failed to read the deployed CAA revision: HTTP ${response.status}`);
  const { revision } = await response.json();
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    throw new Error('Invalid deployed CAA revision');
  }
  return revision;
}

async function check(snapshotPath) {
  const snapshot = await fetchSnapshot();
  const scheduled = process.env.GITHUB_EVENT_NAME === 'schedule';
  const changed = !scheduled || revisionOf(snapshot) !== await deployedRevision(process.env.PAGES_URL);
  if (changed) fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `publish=${changed}\n`);
  console.log(changed ? 'CAA data build requested.' : 'CAA report catalog matches the published site.');
}

async function buildData(snapshotPath) {
  const { syncFromCAA } = require('./sync');
  const { syncAirportHistory, syncAirlineCargo, syncOtp } = require('./sync_tw_extra');
  const { exportStatic } = require('./export_static');
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));

  const passenger = await syncFromCAA({ catalog: snapshot.passenger });
  if (passenger.parsed !== snapshot.passenger.length) {
    console.error('Passenger import issues:', passenger.failed, passenger.warnings, passenger.emptyMonths);
    throw new Error(`Imported ${passenger.parsed} of ${snapshot.passenger.length} passenger reports`);
  }
  console.log(`Imported ${passenger.parsed} passenger reports.`);

  const historyRows = await syncAirportHistory(snapshot.history[0]);
  if (!historyRows) throw new Error('No airport history records imported');
  const cargo = await syncAirlineCargo(98, { targets: snapshot.cargo, strict: true });
  const otp = await syncOtp({ targets: snapshot.otp, strict: true });
  console.log('Imported additional CAA data:', { historyRows, cargo, otp });

  exportStatic();
  fs.writeFileSync(
    path.join(__dirname, '..', 'web', 'public', revisionPath),
    JSON.stringify({ revision: revisionOf(snapshot) }),
  );
}

async function main() {
  const [command, snapshotPath] = process.argv.slice(2);
  if (!snapshotPath) throw new Error('A CAA snapshot path is required');
  if (command === 'check') await check(snapshotPath);
  else if (command === 'build-data') await buildData(snapshotPath);
  else throw new Error('Expected check or build-data');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
