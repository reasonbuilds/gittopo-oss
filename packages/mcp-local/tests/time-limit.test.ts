import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";

/**
 * Runs the built package in a worker thread, so that a loop that never ends fails the test
 * instead of stopping the test run: a time limit of the test itself cannot stop a loop that
 * keeps its own thread busy. The package test script builds dist before it runs the tests.
 */
const DIST = new URL("../dist/index.js", import.meta.url).href;

/** Long enough for the work below, which takes well under a second, also on a slow machine. */
const TIME_LIMIT_MS = 5_000;

const WORK = `
const { parentPort, workerData } = require("node:worker_threads");
import(workerData.dist).then((m) => {
  const names = Array.from({ length: 3000 }, (_, i) => "name " + i);
  const steps = Object.fromEntries(names.map((name, i) => [String(i + 1), name]));
  const answers = [
    { names },
    { steps },
    { areaTotals: { ownFiles: 1, outsideItems: 0 }, coverageNotices: ["n".repeat(12000)], names },
    { coverageNotices: names, namesNotRead: { ignoredFolders: names }, names },
    { groups: names.slice(0, 300).map((id) => ({ id, files: names.slice(0, 40) })) },
    { text: "x".repeat(20000), names },
  ];
  let sent = 0;
  const many = Array.from({ length: 200000 }, (_, i) => "n" + i);
  sent += m.serializeCompactToolOutput({ many }, {}, 200000).length;
  for (const answer of answers) {
    for (const max of [200, 1000, 10000]) {
      sent += m.serializeCompactToolOutput(answer, {}, max).length;
      const list = Object.keys(answer).find((key) => key !== "areaTotals" && key !== "text");
      sent += m.serializeCompactToolOutput(answer, { list: "/" + list, offset: 7 }, max).length;
    }
  }
  const ir = {
    nodes: names.map((name, i) => ({
      id: "file:src/" + name + ".ts",
      label: name,
      kind: "file",
      lane: "domain",
      filePath: "src/" + name + ".ts",
      exportedSymbols: [],
    })),
  };
  let found = 0;
  for (const query of ["name 1", "ame 29", "nope", "src", "e 2999", "AME"]) {
    found += m.resolveNodeCandidates(ir, query).length;
  }
  parentPort.postMessage({ sent, found });
});
`;

describe("time limit", () => {
  it(
    "shortens answers and looks up names without a loop that runs on",
    async () => {
      const worker = new Worker(WORK, { eval: true, workerData: { dist: DIST } });
      try {
        const result = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ timedOut: true }), TIME_LIMIT_MS);
          worker.once("message", (message) => {
            clearTimeout(timer);
            resolve(message);
          });
          worker.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
        });
        expect(result).not.toEqual({ timedOut: true });
        expect(result).toMatchObject({ found: expect.any(Number), sent: expect.any(Number) });
      } finally {
        await worker.terminate();
      }
    },
    2 * TIME_LIMIT_MS,
  );
});
