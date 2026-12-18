// Copyright (C) 2026 by Posit Software, PBC.

import { ProgressLocation, commands, window } from "vscode";
import { createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import tar from "tar-stream";
import {
  BundleID,
  ConnectAPI,
  ContentDetailsDTO,
  ContentID,
} from "@posit-dev/connect-api";
import { Commands } from "src/constants";
import { connectAPIOptionsFromCredential } from "src/credentials/service";
import { Credential } from "./api/types/credentials";
import {
  allValidContentTypes,
  ConfigurationDetails,
  ContentType,
  isConfigurationError,
} from "./api/types/configurations";
import {
  AllContentRecordTypes,
  isContentRecordError,
} from "./api/types/contentRecords";
import { FileAction } from "./api/types/files";
import { contentTypeFromAppMode } from "./bundler/appMode";
import { Manifest } from "./bundler/types";
import { updateFileList } from "./configFiles/configFiles";
import { CONFIG_SCHEMA_URL } from "./inspect";
import { logger } from "./logging";
import { verifyCertificates } from "./settings";
import { PublisherState } from "./state";
import {
  createDeploymentRecord,
  loadAllConfigurations,
  loadAllDeployments,
  writeConfigToFile,
} from "./toml";
import { getRelPathForConfig, getRelPathForContentRecord } from "./utils/files";
import { newConfigFileNameFromTitle, newDeploymentName } from "./utils/names";
import { getProductType } from "./utils/multiStepHelpers";
import { sameServerURL } from "./utils/url";
import { getExtensionVersion } from "./utils/userAgent";

export function normalizeServerUrl(value: string): string {
  if (!value) {
    return "";
  }
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

/**
 * Ensure a Publisher project folder exists on disk for the active bundle of
 * a Connect content item, and return it.
 *
 * The folder is `<storageDir>/<server>/<guid>__<bundleId>`. An existing folder
 * is returned as-is so local edits survive reopening. Otherwise the bundle is
 * downloaded and prepared in a sibling staging folder which is renamed into
 * place only once complete, so a failure never leaves a half-made project.
 * The project's deployment record targets the existing content, so deploying
 * from the folder updates it. Deploying records the new bundle in the folder it
 * came from, so when the active bundle's folder is missing, the sibling folder
 * whose record produced that bundle is renamed to it, keeping its local files.
 */
export async function prepareConnectContentFolder(
  storageDir: string,
  publisherStateReady: Promise<PublisherState>,
  server: string,
  guid: string,
): Promise<string> {
  const isSafeID = (id: string) => /^[\w-]+$/.test(id);
  if (!isSafeID(guid)) {
    throw new Error(`Invalid content GUID ${guid}`);
  }
  const state = await publisherStateReady;
  const findCredential = () =>
    state.credentials.find((c) => normalizeServerUrl(c.url) === server);
  await state.refreshCredentials();
  let credential = findCredential();
  if (!credential) {
    logger.warn(`No credentials for ${server}. Opening credential flow.`);
    await commands.executeCommand(Commands.HomeView.AddCredential, server);
    await state.refreshCredentials();
    credential = findCredential();
  }
  if (!credential) {
    throw new Error(`No valid credentials available for ${server}`);
  }
  logger.info(`Using credential ${credential.name} (${credential.url})`);

  const api = new ConnectAPI(
    await connectAPIOptionsFromCredential(
      state.credentialsService,
      credential,
      {
        rejectUnauthorized: verifyCertificates(),
      },
    ),
  );
  const { data: content } = await api.contentDetails(ContentID(guid));
  // Connect's own spelling of the GUID, whatever case the caller typed.
  if (!isSafeID(content.guid)) {
    throw new Error(`Invalid content GUID ${content.guid}`);
  }
  if (!content.bundle_id) {
    throw new Error("Content has no active bundle");
  }
  if (!isSafeID(content.bundle_id)) {
    throw new Error(`Invalid bundle ID ${content.bundle_id}`);
  }
  const bundleId = content.bundle_id;

  const serverDir = path.join(
    storageDir,
    new URL(server).host.replace(/[^a-z0-9-]/g, "_"),
  );
  const dir = path.join(serverDir, `${content.guid}__${bundleId}`);
  const dirExists = () =>
    fs.access(dir).then(
      () => true,
      () => false,
    );
  if (await dirExists()) {
    logger.info(`Reusing existing Connect content folder ${dir}`);
    return dir;
  }

  const deployedDir = await findFolderDeployingBundle(
    serverDir,
    content,
    credential,
  );
  if (deployedDir) {
    try {
      await fs.rename(deployedDir, dir);
      logger.info(`Renamed Connect content folder ${deployedDir} to ${dir}`);
      return dir;
    } catch (error) {
      logger.warn(`Unable to rename ${deployedDir} to ${dir}: ${error}`);
      return deployedDir;
    }
  }

  // Downloading and extracting can take a while, and nothing else is visible
  // until the folder opens.
  return window.withProgress(
    {
      location: ProgressLocation.Notification,
      title: "Opening Connect content…",
    },
    async () => {
      await fs.mkdir(serverDir, { recursive: true });
      const stagingDir = await fs.mkdtemp(path.join(serverDir, ".staging-"));
      try {
        const bundle = await api.downloadBundle(
          ContentID(content.guid),
          BundleID(bundleId),
        );
        const files = await extractBundle(bundle, stagingDir);
        await ensureDeploymentRecord(stagingDir, content, credential, files);
        await fs.rename(stagingDir, dir);
      } catch (error) {
        await fs
          .rm(stagingDir, { recursive: true, force: true })
          .catch(() => {});
        // A concurrent open of the same content finished first: reuse its folder.
        if (await dirExists()) {
          logger.info(`Reusing existing Connect content folder ${dir}`);
          return dir;
        }
        throw error;
      }
      logger.info(`Prepared Connect content folder ${dir}`);
      return dir;
    },
  );
}

// A sibling folder of this content whose deployment record says it published
// the content's active bundle.
async function findFolderDeployingBundle(
  serverDir: string,
  content: ContentDetailsDTO,
  credential: Credential,
): Promise<string | undefined> {
  const names = await fs.readdir(serverDir).catch(() => []);
  for (const name of names.filter((n) => n.startsWith(`${content.guid}__`))) {
    const candidate = path.join(serverDir, name);
    const deployments = await loadAllDeployments(".", candidate);
    if (
      deployments.some(
        (d) =>
          targetsContent(d, content, credential) &&
          "bundleId" in d &&
          d.bundleId === content.bundle_id,
      )
    ) {
      return candidate;
    }
  }
  return undefined;
}

function targetsContent(
  record: AllContentRecordTypes,
  content: ContentDetailsDTO,
  credential: Credential,
) {
  return (
    !isContentRecordError(record) &&
    record.id === content.guid &&
    sameServerURL(record.serverUrl, credential.url)
  );
}

// Leave the freshly extracted project with exactly one deployment record, the
// one targeting the content on the credential's server: a bundled matching
// record is kept, otherwise a new one is created (and a configuration if
// needed). Other bundled records would deploy into other content.
async function ensureDeploymentRecord(
  dir: string,
  content: ContentDetailsDTO,
  credential: Credential,
  files: string[],
) {
  const deployments = await loadAllDeployments(".", dir);
  const matching = deployments.find((d) =>
    targetsContent(d, content, credential),
  );
  await Promise.all(
    deployments
      .filter((d) => d !== matching)
      .map((d) => fs.rm(d.deploymentPath)),
  );
  if (matching) {
    return;
  }

  const configs = await loadAllConfigurations(".", dir);
  const validConfigs = configs.filter((c) => !isConfigurationError(c));
  const existingConfigName =
    validConfigs.length === 1 ? validConfigs[0]!.configurationName : undefined;
  const configName =
    existingConfigName ??
    newConfigFileNameFromTitle(
      content.title || content.name,
      configs.map((c) => c.configurationName),
    );
  if (!existingConfigName) {
    await writeConfigToFile(
      configName,
      ".",
      dir,
      await configFromManifest(dir, content, credential, files),
    );
  }

  const record = await createDeploymentRecord({
    saveName: newDeploymentName([]),
    projectDir: ".",
    rootDir: dir,
    serverUrl: credential.url,
    serverType: credential.serverType,
    configName,
    contentId: content.guid,
    clientVersion: getExtensionVersion(),
  });

  // Like a new deployment, keep the generated .posit files in the bundle.
  // Not needed for deploying, so failing to do so is not fatal.
  const generatedFiles = [getRelPathForContentRecord(record.deploymentPath)];
  if (!existingConfigName) {
    generatedFiles.push(getRelPathForConfig(`${configName}.toml`));
  }
  try {
    for (const file of generatedFiles) {
      await updateFileList(configName, file, FileAction.INCLUDE, ".", dir);
    }
  } catch (error) {
    logger.warn(
      `Unable to add ${generatedFiles} to the config files: ${error}`,
    );
  }
}

async function configFromManifest(
  dir: string,
  content: ContentDetailsDTO,
  credential: Credential,
  files: string[],
): Promise<ConfigurationDetails> {
  const manifest: Manifest = JSON.parse(
    await fs.readFile(path.join(dir, "manifest.json"), "utf-8"),
  );
  const { appmode, entrypoint, primary_rmd, primary_html } = manifest.metadata;
  const { python, environment, jupyter, quarto } = manifest;
  const packageManager = python?.package_manager;
  return {
    $schema: CONFIG_SCHEMA_URL,
    productType: getProductType(credential.serverType),
    type:
      allValidContentTypes.find(
        (type) => type === contentTypeFromAppMode(appmode),
      ) ?? ContentType.UNKNOWN,
    entrypoint: entrypoint ?? primary_rmd ?? primary_html ?? files[0],
    title: content.title || content.name,
    hasParameters: manifest.metadata.has_parameters,
    files: files.map((file) => `/${file}`),
    python: python && {
      version: python.version,
      packageFile: packageManager?.package_file ?? "",
      // The forward mapping writes "auto" as a pip manager without allow_uv.
      packageManager:
        packageManager?.name === "pip" && packageManager.allow_uv === undefined
          ? "auto"
          : (packageManager?.name ?? ""),
      requiresPython: environment?.python?.requires,
    },
    r: manifest.platform
      ? {
          version: manifest.platform,
          packageFile: "",
          packageManager: "",
          requiresR: environment?.r?.requires,
        }
      : undefined,
    quarto: quarto && { version: quarto.version, engines: quarto.engines },
    jupyter: jupyter && {
      hideAllInput: jupyter.hide_all_input,
      hideTaggedInput: jupyter.hide_tagged_input,
    },
    integrationRequests: manifest.integration_requests?.map((r) => ({
      guid: r.guid,
      name: r.name,
      description: r.description,
      authType: r.auth_type,
      type: r.type,
      config:
        r.config &&
        Object.fromEntries(
          Object.entries(r.config).map(([key, value]) => [
            key,
            typeof value === "string" ? value : undefined,
          ]),
        ),
    })),
    validate: true,
  };
}

// Entries that are not files or directories are skipped, and `.`/`..`
// segments are dropped so nothing is written outside the target directory.
// A top-level `.vscode` folder (any casing, as on case-insensitive file
// systems) is skipped too: folders share a parent that the user may trust
// once, and bundled tasks or settings would then run unprompted.
// Returns the project files written, relative to targetDir: not the manifest
// or `.posit` folder, which Publisher regenerates. The manifest's own file
// list is not used, since manifests from other tools may not have one.
async function extractBundle(
  bundleBytes: Uint8Array,
  targetDir: string,
): Promise<string[]> {
  const files: string[] = [];
  const extract = tar.extract();
  extract.on("entry", (header, stream, next) => {
    const parts = header.name
      .replace(/\\/g, "/")
      .split("/")
      .filter((part) => part && part !== "." && part !== "..");
    const target = path.join(targetDir, ...parts);
    if (
      parts.length === 0 ||
      parts[0]?.toLowerCase() === ".vscode" ||
      (header.type !== "file" && header.type !== "directory")
    ) {
      stream.resume();
      next();
    } else if (header.type === "directory") {
      stream.resume();
      fs.mkdir(target, { recursive: true }).then(() => next(), next);
    } else {
      if (parts.join("/") !== "manifest.json" && parts[0] !== ".posit") {
        files.push(parts.join("/"));
      }
      fs.mkdir(path.dirname(target), { recursive: true })
        .then(() =>
          pipeline(
            stream,
            createWriteStream(target, {
              mode: (header.mode ?? 0o666) & 0o777,
            }),
          ),
        )
        .then(() => next(), next);
    }
  });

  const looksLikeGzip = bundleBytes[0] === 0x1f && bundleBytes[1] === 0x8b;
  await pipeline(
    Readable.from([Buffer.from(bundleBytes)]),
    looksLikeGzip ? createGunzip() : new PassThrough(),
    extract,
  );
  return files;
}
