import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const jsonMode = args.has("--json");

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(process.env.PROJECT_ROOT || process.cwd());
const distPath = process.env.DIST_PATH || "dist";
const baselineFilePath = process.env.BASELINE_FILE_PATH || "examples/baseline.html";
const cssPath = path.resolve(projectRoot, distPath, "aneskit.css");
const minPath = path.resolve(projectRoot, distPath, "aneskit.min.css");

function run(cmd) {
  return execSync(cmd, { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function runInherit(cmd) {
  execSync(cmd, { cwd: projectRoot, stdio: "inherit" });
}

function ensureCleanTree() {
  const status = run("git status --porcelain");
  if (status) {
    throw new Error("Working tree is dirty. Release requires a clean tree.");
  }
}

function fileExists(filePath) {
  return fs.existsSync(filePath);
}

function ensureDist() {
  if (!fileExists(cssPath) || !fileExists(minPath)) {
    throw new Error("dist artifacts missing after build.");
  }
}

function tagExists(tag) {
  try {
    run(`git rev-parse -q --verify refs/tags/${tag}`);
    return true;
  } catch {
    return false;
  }
}

if (!dryRun) {
  ensureCleanTree();
}
runInherit("npm run build");

const gateRaw = run(`PROJECT_ROOT="${projectRoot}" DIST_PATH="${distPath}" BASELINE_FILE_PATH="${baselineFilePath}" node "${path.join(scriptDir, "release-gate.mjs")}" --json`);
const gate = JSON.parse(gateRaw);

if (gate.status !== "APPROVED") {
  throw new Error(`Release gate blocked: ${(gate.violations || []).join(" | ")}`);
}

if (gate.classification === "NONE") {
  const result = {
    status: "SKIPPED",
    reason: "No release needed",
    classification: gate.classification,
    version: null,
    baselineTag: gate.baselineTag
  };
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log("No release needed");
  }
  process.exit(0);
}

if (gate.classification === "RISKY") {
  throw new Error("RISKY classification requires manual override. Automated release blocked.");
}

const calcRaw = run(`PROJECT_ROOT="${projectRoot}" node "${path.join(scriptDir, "calc-version.mjs")}" --classification ${gate.classification} --json`);
const calc = JSON.parse(calcRaw);
if (calc.skip || !calc.nextVersion) {
  throw new Error("Version calculation did not produce a releasable next version.");
}

const nextVersion = calc.nextVersion;
const nextTag = `v${nextVersion}`;
if (tagExists(nextTag)) {
  throw new Error(`Tag already exists: ${nextTag}. Refusing to overwrite tags.`);
}

const notesFile = ".release-notes.md";
const metadataFile = ".release-metadata.json";
run(`PROJECT_ROOT="${projectRoot}" node "${path.join(scriptDir, "generate-changelog.mjs")}" --version ${nextVersion} --classification ${gate.classification} --from-tag ${calc.lastTag} --notes-file ${notesFile}${dryRun ? "" : " --apply"}`);

const metadata = {
  version: nextVersion,
  classification: gate.classification,
  timestamp: new Date().toISOString(),
  commit: run("git rev-parse HEAD")
};
fs.writeFileSync(path.resolve(projectRoot, metadataFile), `${JSON.stringify(metadata, null, 2)}\n`);

if (!dryRun) {
  runInherit(`npm version ${nextVersion} --no-git-tag-version`);
  runInherit("npm install --package-lock-only");
  runInherit("npm run build");
  ensureDist();

  run(`git add package.json package-lock.json CHANGELOG.md ${path.posix.join(distPath.replace(/\\/g, "/"), "aneskit.css")} ${path.posix.join(distPath.replace(/\\/g, "/"), "aneskit.min.css")} ${notesFile} ${metadataFile}`);
  const staged = run("git diff --cached --name-only");
  if (!staged) {
    throw new Error("No staged release changes detected.");
  }

  run(`git commit -m "chore(release): ${nextTag}"`);
  run(`git tag -a ${nextTag} -m "Release ${nextTag}"`);
}

const result = {
  status: dryRun ? "DRY_RUN" : "READY",
  classification: gate.classification,
  version: nextVersion,
  tag: nextTag,
  baselineTag: calc.lastTag,
  notesFile,
  metadataFile,
  plannedChanges: [
    `Set package.json version to ${nextVersion}`,
    "Prepend CHANGELOG entry",
    "Rebuild dist artifacts",
    dryRun ? "Skip commit/tag/publish (dry run)" : "Commit and tag release"
  ]
};

if (jsonMode) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  console.log(`Classification: ${result.classification}`);
  console.log(`Next version: ${result.version}`);
  console.log(`Tag: ${result.tag}`);
  console.log("Planned changes:");
  for (const line of result.plannedChanges) {
    console.log(`- ${line}`);
  }
}
