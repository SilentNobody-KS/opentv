// Uncompressed totals, including split chunks. See desktop/README.md for
// measurements and how to review a deliberate baseline change.
const limits = {
  entryJs: 1_140_000, entryCss: 255_000, mainStartup: 210_000, mainJs: 510_000,
  serverEntry: 1_270_000, serverStartup: 3_680_000, serverChunks: 15_450_000,
  // Preserve the previous application budget plus one pinned resolver per target, including notices.
  dmg: 236_000_000, zip: 230_000_000, nsis: 204_000_000, appImage: 243_000_000, asar: 1_850_000,
  sidecarMs: 5000, healthyMs: 6000, homeMs: 9000,
  sidecarMiB: 250, canvasSidecarMiB: 384, rendererMiB: 512,
};

function checkBudgets(label, measurements, budgets = limits) {
  console.log(JSON.stringify({ label, ...measurements }));
  for (const [name, value] of Object.entries(measurements)) {
    const limit = budgets[name];
    if (!limit || !Number.isFinite(value) || value <= 0 || value > limit) {
      throw new Error(`${label} ${name}: expected 0 < ${value} <= ${limit}`);
    }
    if (value > limit * 0.8 && /Ms$|MiB$/.test(name)) {
      console.warn(`::warning::${label} ${name} is near its budget (${value}/${limit})`);
    }
  }
}

module.exports = { checkBudgets, limits };
