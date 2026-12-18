// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs/promises";
import * as path from "path";
import picomatch from "picomatch";
import { logger } from "src/logging";

// Supported file extensions for resource scanning
const supportedExtensions = new Set([
  ".md",
  ".rmd",
  ".qmd",
  ".html",
  ".htm",
  ".r",
  ".css",
]);

// Extensions that trigger recursive scanning when discovered as resources
const recursiveExtensions = new Set([".html", ".htm", ".css", ".r"]);

// Markdown image: ![alt](path) with optional title
const markdownImgRe = /!\[.*?\]\((.*?)(?:\s+["'].*?["'])?\)/g;
// Markdown link: [text](path) — filtered to .html/.htm only
const markdownLinkRe = /\[.*?\]\((.*?)(?:\s+["'].*?["'])?\)/g;
// Inline HTML img in markdown: <img src="path" ...>
const htmlImgInMarkdownRe = /<img\s+[^>]*src=["'](.*?)["'][^>]*>/g;
// Quarto include shortcode: {{< include _part.qmd >}}, optionally quoted
const includeShortcodeRe =
  /\{\{<\s*include\s+(?:"([^"]+)"|'([^']+)'|([^\s>]+))\s*>\}\}/g;

// Extensions of included files to scan in turn, since their content is
// rendered as part of the including document
const markdownExtensions = new Set([".md", ".rmd", ".qmd"]);

// HTML resource patterns
const htmlPatterns = [
  /<img\s+[^>]*src=["'](.*?)["'][^>]*>/g,
  /<link\s+[^>]*href=["'](.*?)["'][^>]*>/g,
  /<script\s+[^>]*src=["'](.*?)["'][^>]*>/g,
  /<video\s+[^>]*src=["'](.*?)["'][^>]*>/g,
  /<audio\s+[^>]*src=["'](.*?)["'][^>]*>/g,
  /<source\s+[^>]*src=["'](.*?)["'][^>]*>/g,
];

// CSS url() references
const cssUrlRe = /url\(['"]?([^'")]+)['"]?\)/g;

// R quoted strings
const doubleQuoteRe = /"([^"\n]*)"/g;
const singleQuoteRe = /'([^'\n]*)'/g;

// Fenced code block delimiter: ``` or ~~~ (3 or more), with optional info string
const fenceRe = /^\s*(`{3,}|~{3,})(.*)$/;
// Inline executable code: `r nrow(df)`, `{python} len(df)`
const inlineCodeRe = /`\{?([A-Za-z][\w.+-]*)\}?[ \t]+([^`\n]+)`/g;

// Comment prefix by chunk engine; knitr/Quarto engines mostly use "#"
const defaultCommentPrefix = "#";
const engineCommentPrefixes = new Map([
  ["ojs", "//"],
  ["js", "//"],
  ["javascript", "//"],
  ["ts", "//"],
  ["typescript", "//"],
  ["d3", "//"],
  ["sql", "--"],
]);

/**
 * Discover linked resources (images, CSS, scripts, etc.) referenced from
 * content files. Scans file contents via regex and returns additional
 * paths to include in the deployment bundle.
 *
 * @param baseDir - Absolute path to the project root
 * @param files - Current file list (leading-"/" relative paths)
 * @returns Additional "/"-prefixed relative paths to append
 */
export async function findLinkedResources(
  baseDir: string,
  files: string[],
): Promise<string[]> {
  // Collect all discovered resources keyed by relative path for dedup
  const resourceMap = new Set<string>();
  const visited = new Set<string>();

  for (const file of files) {
    const absPath = path.join(baseDir, file);
    const ext = path.extname(absPath).toLowerCase();

    if (!supportedExtensions.has(ext)) {
      continue;
    }

    await discoverResources(baseDir, absPath, visited, resourceMap);
  }

  // Filter out resources already in the input files list or nested under
  // already-included directories
  const result: string[] = [];
  for (const relPath of resourceMap) {
    const prefixed = relPath.startsWith("/") ? relPath : `/${relPath}`;

    // Skip if already in input files
    if (files.includes(prefixed)) {
      continue;
    }

    // Skip if nested under an already-included directory
    const rootSegment = prefixed.split("/")[1];
    if (rootSegment && files.includes(`/${rootSegment}`)) {
      continue;
    }

    result.push(prefixed);
  }

  return result;
}

async function discoverResources(
  baseDir: string,
  absFilePath: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  const ext = path.extname(absFilePath).toLowerCase();

  let content: string;
  try {
    content = await fs.readFile(absFilePath, "utf-8");
  } catch {
    logger.debug(`[resourceFinder] could not read file: ${absFilePath}`);
    return;
  }

  switch (ext) {
    case ".md":
    case ".rmd":
    case ".qmd":
      // Only .rmd/.qmd chunks are executed, so only those can reference data
      // files at render time. Code blocks in plain .md are just illustration.
      await scanMarkdown(
        baseDir,
        path.dirname(absFilePath),
        content,
        ext !== ".md",
        visited,
        resourceMap,
      );
      break;
    case ".html":
    case ".htm":
      await scanHTML(baseDir, absFilePath, content, visited, resourceMap);
      break;
    case ".css":
      await scanCSS(baseDir, absFilePath, content, visited, resourceMap);
      break;
    case ".r":
      await scanR(baseDir, absFilePath, content, visited, resourceMap);
      break;
  }
}

// `inputDir` is the directory that relative references resolve against: the
// file's own directory, or for an included file, that of the including page.
async function scanMarkdown(
  baseDir: string,
  inputDir: string,
  content: string,
  scanCodeChunks: boolean,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  const lines = content.split("\n");

  let inYAML = false;
  let yamlContent = "";
  let yamlParsed = false;

  // Open fenced code block, if any, and the chunk lines collected so far
  let fence: OpenFence | null = null;
  let chunkLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "---") {
      if (!inYAML && !yamlParsed && i === 0) {
        // Opening --- must be the first line of the file
        inYAML = true;
        continue;
      } else if (inYAML) {
        inYAML = false;
        yamlParsed = true;
        await parseYAMLResourceFiles(
          yamlContent,
          baseDir,
          inputDir,
          visited,
          resourceMap,
        );
        yamlContent = "";
        continue;
      }
    }

    if (inYAML) {
      yamlContent += line + "\n";
      continue;
    }

    if (scanCodeChunks) {
      const fenceMatch = line.match(fenceRe);
      if (fence) {
        if (isClosingFence(fenceMatch, fence)) {
          if (fence.engine !== undefined) {
            await scanCodeStrings(
              chunkLines.join("\n"),
              commentPrefixFor(fence.engine),
              baseDir,
              inputDir,
              visited,
              resourceMap,
            );
          }
          fence = null;
          chunkLines = [];
          continue;
        }
        // A fence with no info string is verbatim text — often an example
        // chunk — so its contents are not code references
        if (fence.engine !== undefined) {
          chunkLines.push(line);
        }
      } else if (fenceMatch) {
        fence = {
          marker: fenceMatch[1]?.[0] ?? "`",
          length: fenceMatch[1]?.length ?? 3,
          engine: chunkEngine(fenceMatch[2] ?? ""),
        };
        continue;
      }

      // Inline executable code, e.g. `r read.csv("data/x.csv")`
      if (!fence) {
        await scanInlineCode(line, baseDir, inputDir, visited, resourceMap);
      }
    }

    // Markdown image references
    const imgMatches = extractMatches(markdownImgRe, line);
    await processMatches(
      imgMatches,
      baseDir,
      inputDir,
      false,
      visited,
      resourceMap,
    );

    // Markdown links — only .html/.htm targets
    const linkMatches = extractMatches(markdownLinkRe, line);
    await processHTMLLinkMatches(
      linkMatches,
      baseDir,
      inputDir,
      visited,
      resourceMap,
    );

    // Inline HTML <img> tags
    const htmlImgMatches = extractMatches(htmlImgInMarkdownRe, line);
    await processMatches(
      htmlImgMatches,
      baseDir,
      inputDir,
      false,
      visited,
      resourceMap,
    );

    // Quarto includes: the included file is needed to render, and so is
    // whatever it references
    await processIncludes(
      line,
      baseDir,
      inputDir,
      scanCodeChunks,
      visited,
      resourceMap,
    );
  }

  // A chunk left unclosed at end of file still references real files
  if (fence && chunkLines.length > 0) {
    await scanCodeStrings(
      chunkLines.join("\n"),
      commentPrefixFor(fence.engine),
      baseDir,
      inputDir,
      visited,
      resourceMap,
    );
  }
}

// ---- Code chunk scanning ----

interface OpenFence {
  marker: string;
  length: number;
  engine: string | undefined;
}

/**
 * Determine the engine of a fenced code block from its info string, e.g.
 * "{r penguins, echo=FALSE}" -> "r", "{python}" -> "python", "r" -> "r".
 * Returns undefined when the block carries no info string (verbatim output).
 */
function chunkEngine(infoString: string): string | undefined {
  let info = infoString.trim();
  if (info.startsWith("{")) {
    info = info.substring(1);
    if (info.endsWith("}")) {
      info = info.substring(0, info.length - 1);
    }
  }
  // First token, up to a space or comma: the engine (or chunk label separator)
  const engine = info.split(/[\s,]/)[0]?.replace(/^\./, "").toLowerCase();
  return engine ? engine : undefined;
}

function commentPrefixFor(engine: string | undefined): string {
  if (engine === undefined) {
    return defaultCommentPrefix;
  }
  return engineCommentPrefixes.get(engine) ?? defaultCommentPrefix;
}

/**
 * A fence closes on a line of the same marker, at least as long as the opening
 * one, with nothing after it. Longer fences can wrap shorter ones, which Quarto
 * documents use to show example chunks.
 */
function isClosingFence(
  fenceMatch: RegExpMatchArray | null,
  fence: OpenFence,
): boolean {
  if (!fenceMatch) {
    return false;
  }
  const marker = fenceMatch[1] ?? "";
  return (
    marker[0] === fence.marker &&
    marker.length >= fence.length &&
    (fenceMatch[2] ?? "").trim() === ""
  );
}

/**
 * Scan inline executable code — `r nrow(df)` in R Markdown, `{r} nrow(df)` or
 * `{python} len(df)` in Quarto — for referenced files.
 */
async function scanInlineCode(
  line: string,
  baseDir: string,
  inputDir: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  inlineCodeRe.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = inlineCodeRe.exec(line)) !== null) {
    const code = match[2];
    if (code) {
      await scanCodeStrings(
        code,
        commentPrefixFor(match[1]?.toLowerCase()),
        baseDir,
        inputDir,
        visited,
        resourceMap,
      );
    }
  }
}

/**
 * Extract quoted string literals from code and keep the ones that resolve to a
 * file in the project. Comments are stripped first so that commented-out paths
 * are not picked up.
 */
async function scanCodeStrings(
  code: string,
  commentPrefix: string,
  baseDir: string,
  inputDir: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  const stripped = code
    .split("\n")
    .map((line) => {
      const commentIdx = line.indexOf(commentPrefix);
      return commentIdx >= 0 ? line.substring(0, commentIdx) : line;
    })
    .join("\n");

  const doubleMatches = extractMatches(doubleQuoteRe, stripped);
  await processMatches(
    doubleMatches,
    baseDir,
    inputDir,
    false,
    visited,
    resourceMap,
  );

  const singleMatches = extractMatches(singleQuoteRe, stripped);
  await processMatches(
    singleMatches,
    baseDir,
    inputDir,
    false,
    visited,
    resourceMap,
  );
}

async function scanHTML(
  baseDir: string,
  absFilePath: string,
  content: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  const inputDir = path.dirname(absFilePath);

  for (const pattern of htmlPatterns) {
    const matches = extractMatches(pattern, content);
    await processMatches(
      matches,
      baseDir,
      inputDir,
      false,
      visited,
      resourceMap,
    );
  }
}

async function scanCSS(
  baseDir: string,
  absFilePath: string,
  content: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  const inputDir = path.dirname(absFilePath);
  const matches = extractMatches(cssUrlRe, content);
  await processMatches(matches, baseDir, inputDir, false, visited, resourceMap);
}

async function scanR(
  baseDir: string,
  absFilePath: string,
  content: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  await scanCodeStrings(
    content,
    defaultCommentPrefix,
    baseDir,
    path.dirname(absFilePath),
    visited,
    resourceMap,
  );
}

// ---- Match processing ----

function extractMatches(regex: RegExp, text: string): string[] {
  const results: string[] = [];
  // Reset lastIndex since we reuse global regexes
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) {
      results.push(match[1]);
    }
  }
  return results;
}

async function processMatches(
  matches: string[],
  baseDir: string,
  inputDir: string,
  explicit: boolean,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  for (const candidate of matches) {
    if (isWebURL(candidate)) {
      continue;
    }

    await addResource(
      baseDir,
      inputDir,
      candidate,
      explicit,
      visited,
      resourceMap,
    );
  }
}

async function processHTMLLinkMatches(
  matches: string[],
  baseDir: string,
  inputDir: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  for (const candidate of matches) {
    if (isWebURL(candidate)) {
      continue;
    }
    const lower = candidate.toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      await addResource(
        baseDir,
        inputDir,
        candidate,
        false,
        visited,
        resourceMap,
      );
    }
  }
}

// Quarto pastes an included file into the including page, so everything the
// included file references, including nested includes, resolves against the
// page's directory, and its code chunks run if the page's do.
async function processIncludes(
  line: string,
  baseDir: string,
  inputDir: string,
  scanCodeChunks: boolean,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  // Collect every target before awaiting: scanning an included file reuses
  // the global regex, which would reset its position within this line.
  // Escaped shortcodes ({{{< include >}}}) and examples in code blocks also
  // match, which is harmless since only files that exist are added.
  const targets = [...line.matchAll(includeShortcodeRe)]
    .map((match) => match[1] ?? match[2] ?? match[3])
    .filter((target): target is string => !!target && !isWebURL(target));

  for (const target of targets) {
    const absPath = await addResource(
      baseDir,
      inputDir,
      target,
      false,
      visited,
      resourceMap,
    );
    if (!absPath) {
      continue;
    }
    if (!markdownExtensions.has(path.extname(absPath).toLowerCase())) {
      continue;
    }
    // A file included from pages in different directories resolves its
    // references differently for each, so track it per including directory
    const visitKey = `include:${inputDir}:${absPath}`;
    if (visited.has(visitKey)) {
      continue;
    }
    visited.add(visitKey);

    let content: string;
    try {
      content = await fs.readFile(absPath, "utf-8");
    } catch {
      logger.debug(`[resourceFinder] could not read included file: ${absPath}`);
      continue;
    }
    await scanMarkdown(
      baseDir,
      inputDir,
      content,
      scanCodeChunks,
      visited,
      resourceMap,
    );
  }
}

// ---- Resource validation and addition ----

// Adds a referenced file to the resource map if it exists inside the project.
// Returns its absolute path, or undefined if it was skipped.
async function addResource(
  baseDir: string,
  inputDir: string,
  relpath: string,
  explicit: boolean,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<string | undefined> {
  logger.debug(`[resourceFinder] found resource, validating: ${relpath}`);

  // Resolve absolute path: leading "/" means relative to baseDir
  let absPath: string;
  if (relpath.startsWith("/")) {
    absPath = path.join(baseDir, relpath);
  } else {
    absPath = path.resolve(inputDir, relpath);
  }

  // Compute path relative to baseDir; anything outside the project directory
  // cannot be bundled, so drop it before touching the disk
  const relToBase = path.relative(baseDir, absPath).replace(/\\/g, "/");
  if (
    relToBase === ".." ||
    relToBase.startsWith("../") ||
    path.isAbsolute(relToBase)
  ) {
    logger.debug(
      `[resourceFinder] resource outside the project directory: ${relpath}`,
    );
    return undefined;
  }

  // Check existence on disk
  let stat: { isFile(): boolean; isDirectory(): boolean };
  try {
    stat = await fs.stat(absPath);
  } catch {
    logger.debug(
      `[resourceFinder] resource does not exist on disk: ${relpath}`,
    );
    return undefined;
  }

  // Only allow directories for explicit resource_files declarations
  if (!explicit && stat.isDirectory()) {
    return undefined;
  }

  // Add to map if not already tracked
  if (!resourceMap.has(relToBase)) {
    logger.debug(`[resourceFinder] including resource: ${relToBase}`);
    resourceMap.add(relToBase);
  }

  // Recursively scan HTML, CSS, and R files
  const ext = path.extname(absPath).toLowerCase();
  if (recursiveExtensions.has(ext) && !visited.has(absPath)) {
    visited.add(absPath);
    await discoverResources(baseDir, absPath, visited, resourceMap);
  }
  return absPath;
}

// ---- YAML resource_files parsing ----

async function parseYAMLResourceFiles(
  yamlContent: string,
  baseDir: string,
  inputDir: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  const lines = yamlContent.split("\n");
  let inResourceFiles = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("resource_files:")) {
      logger.debug(
        "[resourceFinder] found resource_files spec in YAML front matter",
      );
      inResourceFiles = true;
      continue;
    }

    if (inResourceFiles && trimmed.startsWith("-")) {
      let itemPath = trimmed.substring(1).trim();

      // Remove quotes
      if (
        (itemPath.startsWith("'") && itemPath.endsWith("'")) ||
        (itemPath.startsWith('"') && itemPath.endsWith('"'))
      ) {
        itemPath = itemPath.substring(1, itemPath.length - 1);
      }

      if (!itemPath || isWebURL(itemPath)) {
        continue;
      }

      if (itemPath.includes("*")) {
        // Glob pattern: expand matches
        await expandGlob(itemPath, baseDir, inputDir, visited, resourceMap);
      } else {
        // Check if it's a directory
        const fullPath = path.resolve(inputDir, itemPath);
        let isDir = false;
        try {
          const stat = await fs.stat(fullPath);
          isDir = stat.isDirectory();
        } catch {
          // Not found — try as regular file
        }

        if (isDir) {
          await walkDirectory(
            fullPath,
            baseDir,
            inputDir,
            visited,
            resourceMap,
          );
        } else {
          await addResource(
            baseDir,
            inputDir,
            itemPath,
            true,
            visited,
            resourceMap,
          );
        }
      }
    } else if (inResourceFiles && !trimmed.startsWith(" ") && trimmed !== "") {
      // Left the resource_files section
      inResourceFiles = false;
    }
  }
}

// ---- Glob expansion ----

async function expandGlob(
  pattern: string,
  baseDir: string,
  inputDir: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  const isMatch = picomatch(pattern);

  // Walk inputDir to find matching files
  const entries = await walkDirectoryEntries(inputDir);
  for (const relEntry of entries) {
    if (isMatch(relEntry)) {
      await addResource(
        baseDir,
        inputDir,
        relEntry,
        true,
        visited,
        resourceMap,
      );
    }
  }
}

async function walkDirectoryEntries(dir: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(currentDir: string, prefix: string): Promise<void> {
    let entries: Array<{
      name: string;
      isFile(): boolean;
      isDirectory(): boolean;
    }>;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isFile()) {
        results.push(relPath);
      } else if (entry.isDirectory()) {
        await walk(path.join(currentDir, entry.name), relPath);
      }
    }
  }

  await walk(dir, "");
  return results;
}

async function walkDirectory(
  dirPath: string,
  baseDir: string,
  inputDir: string,
  visited: Set<string>,
  resourceMap: Set<string>,
): Promise<void> {
  let entries: Array<{
    name: string;
    isFile(): boolean;
    isDirectory(): boolean;
  }>;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isFile()) {
      const relToInput = path.relative(inputDir, fullPath);
      await addResource(
        baseDir,
        inputDir,
        relToInput,
        true,
        visited,
        resourceMap,
      );
    } else if (entry.isDirectory()) {
      await walkDirectory(fullPath, baseDir, inputDir, visited, resourceMap);
    }
  }
}

function isWebURL(s: string): boolean {
  return (
    s.startsWith("http://") ||
    s.startsWith("https://") ||
    s.startsWith("ftp://") ||
    s.startsWith("data:")
  );
}
