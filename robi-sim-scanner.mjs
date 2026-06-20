import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ACTION_ID = "60d4f077fa92404044b5bced2fb9bae349df93a1dc";
const ACTION_URL = "https://www.robi.com.bd/en/sim-services";
const DEFAULT_TARGET = "01701072251";
const DEFAULT_OUTPUT = "robi_numbers.csv";

function getArg(name, fallback) {
  const exact = `--${name}`;
  const prefix = `${exact}=`;
  const index = process.argv.indexOf(exact);
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1];
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function digits(value) {
  return String(value || "").replace(/\D/g, "");
}

function toLocalNumber(value) {
  const cleaned = digits(value);
  if (cleaned.startsWith("880")) return `0${cleaned.slice(3)}`;
  if (cleaned.startsWith("88")) return cleaned.slice(2);
  return cleaned;
}

function toE164(value) {
  const local = toLocalNumber(value);
  if (local.startsWith("0")) return `88${local}`;
  return local.startsWith("88") ? local : `88${local}`;
}

function suffixMatchLength(left, right) {
  const a = digits(left);
  const b = digits(right);
  let count = 0;
  while (count < a.length && count < b.length && a[a.length - 1 - count] === b[b.length - 1 - count]) {
    count += 1;
  }
  return count;
}

function positionalMatches(left, right) {
  const a = digits(left);
  const b = digits(right);
  let count = 0;
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] === b[index]) count += 1;
  }
  return count;
}

function longestCommonSubstringLength(left, right) {
  const a = digits(left);
  const b = digits(right);
  const previous = Array(b.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = b.length; j >= 1; j -= 1) {
      previous[j] = a[i - 1] === b[j - 1] ? previous[j - 1] + 1 : 0;
      best = Math.max(best, previous[j]);
    }
  }
  return best;
}

function scoreNumber(localNumber, targetNumber) {
  const target = toLocalNumber(targetNumber);
  const local = toLocalNumber(localNumber);
  const targetSubscriber = target.slice(3);
  const localSubscriber = local.slice(3);
  const suffix = suffixMatchLength(local, target);
  const subscriberSuffix = suffixMatchLength(localSubscriber, targetSubscriber);
  const subscriberMatches = positionalMatches(localSubscriber, targetSubscriber);
  const fullMatches = positionalMatches(local, target);
  const commonRun = longestCommonSubstringLength(local, target);
  const score =
    suffix * 10000 +
    subscriberSuffix * 5000 +
    subscriberMatches * 250 +
    commonRun * 100 +
    fullMatches * 25;

  return {
    score,
    suffix,
    subscriberSuffix,
    subscriberMatches,
    fullMatches,
    commonRun,
  };
}

function csvEscape(value) {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function loadSeen(outputPath) {
  if (!existsSync(outputPath)) return new Set();
  const content = await readFile(outputPath, "utf8");
  const lines = content.trim().split(/\r?\n/).slice(1);
  return new Set(lines.map((line) => line.split(",")[2]).filter(Boolean));
}

function isLockedFileError(error) {
  return ["EBUSY", "EPERM", "EACCES"].includes(error?.code);
}

function makeFallbackOutputPath(outputPath) {
  const extension = extname(outputPath) || ".csv";
  const name = basename(outputPath, extension);
  const folder = dirname(outputPath);
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return join(folder, `${name}_${stamp}${extension}`);
}

async function ensureCsv(outputPath) {
  if (existsSync(outputPath)) return;
  await appendFile(
    outputPath,
    [
      "discoveredAt",
      "requestId",
      "numberE164",
      "localNumber",
      "score",
      "suffixMatch",
      "subscriberSuffixMatch",
      "subscriberPositionMatches",
      "fullPositionMatches",
      "longestCommonRun",
      "responseCreatedAt",
      "responseAvailable",
      "inputMsisdn",
    ].join(",") + "\n",
  );
}

async function prepareCsv(preferredOutputPath) {
  try {
    await ensureCsv(preferredOutputPath);
    return {
      outputPath: preferredOutputPath,
      seen: await loadSeen(preferredOutputPath),
    };
  } catch (error) {
    if (!isLockedFileError(error)) throw error;
    const outputPath = makeFallbackOutputPath(preferredOutputPath);
    console.warn(`Dataset file is locked: ${preferredOutputPath}`);
    console.warn(`Writing this run to: ${outputPath}`);
    await ensureCsv(outputPath);
    return { outputPath, seen: new Set() };
  }
}

async function appendRows(outputPath, rows) {
  try {
    await appendFile(outputPath, `${rows.join("\n")}\n`);
    return outputPath;
  } catch (error) {
    if (!isLockedFileError(error)) throw error;
    const fallbackOutputPath = makeFallbackOutputPath(outputPath);
    console.warn(`Dataset file became locked: ${outputPath}`);
    console.warn(`Continuing this run in: ${fallbackOutputPath}`);
    await ensureCsv(fallbackOutputPath);
    await appendFile(fallbackOutputPath, `${rows.join("\n")}\n`);
    return fallbackOutputPath;
  }
}

function parseActionResponse(text) {
  const line = text
    .split(/\r?\n/)
    .find((item) => item.startsWith("1:") && item.includes("freeMsisdnList"));
  if (!line) {
    throw new Error(`Could not find freeMsisdnList in response: ${text.slice(0, 300)}`);
  }
  return JSON.parse(line.slice(2));
}

async function fetchNumbers({ msisdn = null, simCategory = "PREPAID" } = {}) {
  const requestBody = { msisdn, brand: "ROBI", simCategory };
  const actionPayload = JSON.stringify([
    "/free-msisdn/get-msisdn-list",
    {
      method: "POST",
      body: JSON.stringify(requestBody),
    },
  ]);

  const response = await fetch(ACTION_URL, {
    method: "POST",
    headers: {
      "next-action": ACTION_ID,
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
    },
    body: actionPayload,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Robi request failed with HTTP ${response.status}: ${text.slice(0, 300)}`);
  }

  return parseActionResponse(text);
}

function printResult(result, target) {
  const parts = [
    result.localNumber,
    `score=${result.score}`,
    `suffix=${result.suffix}`,
    `subscriber-pos=${result.subscriberMatches}/8`,
    `common-run=${result.commonRun}`,
  ];
  if (result.localNumber.endsWith(toLocalNumber(target).slice(-3))) {
    parts.push("LAST-3-MATCH");
  }
  console.log(parts.join(" | "));
}

async function main() {
  const target = toLocalNumber(getArg("target", DEFAULT_TARGET));
  let outputPath = getArg("output", DEFAULT_OUTPUT);
  const maxRefresh = Number(getArg("max-refresh", "200"));
  const delayMs = Number(getArg("delay-ms", "1500"));
  const minSuffix = Number(getArg("min-suffix", "3"));
  const storeMinSuffix = Number(getArg("store-min-suffix", "2"));
  const stopSuffix = Number(getArg("stop-suffix", "8"));
  const keepGoing = hasFlag("keep-going");
  const inputMsisdnArg = getArg("msisdn", "");
  const inputMsisdn = inputMsisdnArg ? toE164(inputMsisdnArg) : null;

  const preparedCsv = await prepareCsv(outputPath);
  outputPath = preparedCsv.outputPath;
  const seen = preparedCsv.seen;
  const bestByNumber = new Map();

  console.log(`Target: ${target}`);
  console.log(`Minimum useful suffix: last ${minSuffix} digit(s) (${target.slice(-minSuffix)})`);
  console.log(`CSV store rule: suffix must be >= ${storeMinSuffix}`);
  console.log(`Early stop suffix: last ${stopSuffix} digit(s) (${target.slice(-stopSuffix)})`);
  console.log(`Saving dataset: ${outputPath}`);
  console.log(`Refresh limit: ${maxRefresh}, delay: ${delayMs}ms`);
  if (inputMsisdn) console.log(`Query msisdn: ${inputMsisdn}`);
  console.log("");

  for (let round = 1; round <= maxRefresh; round += 1) {
    const response = await fetchNumbers({ msisdn: inputMsisdn });
    const numbers = response.available && inputMsisdn ? [inputMsisdn] : response.freeMsisdnList || [];
    const discoveredAt = new Date().toISOString();
    const newRows = [];

    for (const numberE164 of numbers) {
      const localNumber = toLocalNumber(numberE164);
      const ranking = scoreNumber(localNumber, target);
      const result = { numberE164, localNumber, ...ranking };
      const shouldStore = ranking.suffix >= storeMinSuffix;
      if (shouldStore) {
        const previous = bestByNumber.get(numberE164);
        if (!previous || result.score > previous.score) bestByNumber.set(numberE164, result);
      }

      if (shouldStore && !seen.has(numberE164)) {
        seen.add(numberE164);
        newRows.push(
          [
            discoveredAt,
            response.requestId,
            numberE164,
            localNumber,
            ranking.score,
            ranking.suffix,
            ranking.subscriberSuffix,
            ranking.subscriberMatches,
            ranking.fullMatches,
            ranking.commonRun,
            response.responseCreateAt,
            response.available,
            inputMsisdn || "",
          ]
            .map(csvEscape)
            .join(","),
        );
      }
    }

    if (newRows.length) outputPath = await appendRows(outputPath, newRows);

    const best = [...bestByNumber.values()].sort((left, right) => right.score - left.score);
    const roundBest = numbers
      .map((numberE164) => ({ numberE164, localNumber: toLocalNumber(numberE164), ...scoreNumber(numberE164, target) }))
      .sort((left, right) => right.score - left.score)[0];

    process.stdout.write(`Round ${round}: ${numbers.map(toLocalNumber).join(", ")}`);
    if (roundBest) process.stdout.write(` | best: ${roundBest.localNumber} suffix=${roundBest.suffix}`);
    process.stdout.write("\n");

    const match = best.find((item) => item.suffix >= stopSuffix);
    if (match && !keepGoing) {
      console.log("\nFound an early-stop suffix match:");
      printResult(match, target);
      console.log("\nTop saved candidates:");
      for (const result of best.slice(0, 10)) printResult(result, target);
      return;
    }

    if (round < maxRefresh) await delay(delayMs);
  }

  console.log("\nScan finished. Top saved candidates:");
  const best = [...bestByNumber.values()].sort((left, right) => right.score - left.score);
  for (const result of best.slice(0, 20)) printResult(result, target);
  if (!best.length) {
    console.log(`No candidates were saved because none reached suffix >= ${storeMinSuffix}.`);
  }
  const useful = best.find((item) => item.suffix >= minSuffix);
  if (useful) {
    console.log(`\nBest useful match found: ${useful.localNumber} (last ${useful.suffix} digit(s) match)`);
  } else {
    console.log(`\nNo last-${minSuffix} match found yet. Increase --max-refresh and run again.`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
