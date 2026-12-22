// Adds an add-on's npm packages, Expo plugins and blocked permissions to the build folder's copies of
// package.json and app.json (sync.sh has just written both afresh).
// Usage: node scripts/apply-addon.mjs <addon.json> <build folder>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [source, build] = process.argv.slice(2);
if (!source || !build) {
  console.error("usage: apply-addon.mjs <addon.json> <build folder>");
  process.exit(2);
}
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
const { dependencies = {}, plugins = [], blockedPermissions = [] } = read(source);

const pkgPath = join(build, "package.json");
const pkg = read(pkgPath);
Object.assign(pkg.dependencies, dependencies);
write(pkgPath, pkg);

const appPath = join(build, "app.json");
const app = read(appPath);
app.expo.plugins.push(...plugins);
app.expo.android.blockedPermissions.push(...blockedPermissions);
write(appPath, app);
