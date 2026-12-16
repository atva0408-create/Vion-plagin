// The test runner of the specs, as in the other VION packages. Run a spec with: npx tsx spec/<name>.spec.ts
export const tests: [string, () => Promise<void> | void][] = [];
export function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run]);
}

export async function runTests(): Promise<void> {
  setTimeout(() => {
    console.error('not ok - the specs hang');
    process.exit(1);
  }, 120_000).unref();
  // a test waiting on a promise nothing will resolve lets Node exit quietly with 0: count that as a failure
  let finished = false;
  let current = '';
  process.on('exit', () => {
    if (finished) return;
    console.log(`not ok - ${current} (never finished)`);
    process.exitCode = 1;
  });
  let passed = 0;
  for (const [name, run] of tests) {
    current = name;
    try {
      await run();
      passed++;
      console.log(`ok - ${name}`);
    } catch (error) {
      console.log(`not ok - ${name}`);
      console.log(error);
    }
  }
  finished = true;
  console.log(`${passed}/${tests.length} passed`);
  if (passed !== tests.length) process.exit(1);
}

export const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};
