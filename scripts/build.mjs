import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const distDir = path.join(rootDir, "dist");

const PUBLIC_FILES = ["index.html", "styles.css"];
const PUBLIC_DIRS = ["js"];

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

for (const fileName of PUBLIC_FILES) {
  const srcPath = path.join(rootDir, fileName);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing required public file: ${fileName}`);
  }
  fs.copyFileSync(srcPath, path.join(distDir, fileName));
}

for (const dirName of PUBLIC_DIRS) {
  const srcDir = path.join(rootDir, dirName);
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Missing required public directory: ${dirName}`);
  }
  fs.cpSync(srcDir, path.join(distDir, dirName), { recursive: true });
}

console.log(`Built clean frontend output in ${distDir}`);
