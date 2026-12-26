#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../plugins/local-model-info/package.json"));
const { parse: parseYaml } = require("yaml");
const jsonc = require("jsonc-parser");

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finitePositive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function finiteNonnegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function modelSpec(raw) {
  if (!isRecord(raw)) return {};
  const model = {};
  if (typeof raw.name === "string" && raw.name.trim()) model.name = raw.name.trim();
  if (typeof raw.modelID === "string" && raw.modelID.trim()) model.modelID = raw.modelID.trim();

  const context = finitePositive(raw.context_length);
  const output = finitePositive(raw.max_output_tokens);
  if (context !== undefined || output !== undefined) {
    model.limit = {
      ...(context !== undefined ? { context } : {}),
      ...(output !== undefined ? { output } : {}),
    };
  }

  if (isRecord(raw.capabilities)) {
    const capabilities = {};
    if (typeof raw.capabilities.tools === "boolean") capabilities.tools = raw.capabilities.tools;
    if (Array.isArray(raw.capabilities.input)) capabilities.input = raw.capabilities.input.filter((item) => typeof item === "string");
    if (Array.isArray(raw.capabilities.output)) capabilities.output = raw.capabilities.output.filter((item) => typeof item === "string");
    if (Object.keys(capabilities).length) model.capabilities = capabilities;
  }

  if (isRecord(raw.studio_cost)) {
    const input = finiteNonnegative(raw.studio_cost.input);
    const outputCost = finiteNonnegative(raw.studio_cost.output);
    if (input !== undefined || outputCost !== undefined) {
      model.cost = {
        ...(input !== undefined ? { input } : {}),
        ...(outputCost !== undefined ? { output: outputCost } : {}),
      };
    }
  }
  return model;
}

function envReference(value) {
  if (typeof value !== "string") return undefined;
  const match = /^(?:\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?)$/.exec(value.trim());
  return match ? `{env:${match[1] ?? match[2]}}` : undefined;
}

function configuredKey(settings) {
  return typeof settings.apiKey === "string" && settings.apiKey.trim() ? settings.apiKey : undefined;
}

async function writePrivateKey(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(file), 0o700).catch(() => {});
  await fs.writeFile(file, value, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(file, 0o600);
}

async function saveConfig(target, original, next) {
  const errors = [];
  const edits = jsonc.modify(original, ["providers"], next, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
  });
  const updated = jsonc.applyEdits(original, edits);
  const parsed = jsonc.parse(updated, errors, { allowTrailingComma: true });
  if (errors.length || !isRecord(parsed) || !isRecord(parsed.providers)) {
    throw new Error("The updated OpenCode config did not pass JSONC validation; no config was written.");
  }

  const folder = path.dirname(target);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.chmod(folder, 0o700).catch(() => {});
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(folder, "backups");
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  await fs.chmod(backupDir, 0o700).catch(() => {});
  if (original) {
    await fs.writeFile(path.join(backupDir, `${path.basename(target)}.${stamp}.bak`), original, { mode: 0o600 });
  }

  const temp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temp, updated, { encoding: "utf8", mode: 0o600, flag: "wx" });
  const currentMode = await fs.stat(target).then((stat) => stat.mode & 0o777).catch(() => 0o600);
  await fs.chmod(temp, currentMode & 0o077 ? currentMode & 0o700 : currentMode);
  await fs.rename(temp, target);
  return { updated, backup: original ? path.join(backupDir, `${path.basename(target)}.${stamp}.bak`) : null };
}

export async function importHermesProviders({
  source = path.join(os.homedir(), ".hermes", "config.yaml"),
  target = path.join(os.homedir(), ".config", "opencode", "opencode.jsonc"),
  secretsDir = path.join(os.homedir(), ".config", "opencode", "secrets"),
  dryRun = false,
} = {}) {
  const rawYaml = await fs.readFile(source, "utf8");
  const hermes = parseYaml(rawYaml);
  if (!isRecord(hermes?.providers)) throw new Error("Hermes config has no providers map.");

  const original = await fs.readFile(target, "utf8").catch((error) => {
    if (error?.code === "ENOENT") return "{\n  \"$schema\": \"https://opencode.ai/config.json\"\n}\n";
    throw error;
  });
  const errors = [];
  const currentConfig = jsonc.parse(original, errors, { allowTrailingComma: true });
  if (errors.length || !isRecord(currentConfig)) throw new Error("OpenCode config is not valid JSONC; no files were changed.");

  const currentProviders = isRecord(currentConfig.providers) ? currentConfig.providers : {};
  const merged = { ...currentProviders };
  let modelCount = 0;
  let keyCount = 0;
  let preservedKeys = 0;
  let discoveredCount = 0;
  const providerIds = Object.keys(hermes.providers);

  for (const id of providerIds) {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id)) throw new Error(`Unsupported provider ID in Hermes config: ${id}`);
    const sourceProvider = hermes.providers[id];
    if (!isRecord(sourceProvider) || typeof sourceProvider.api !== "string" || !sourceProvider.api.trim()) {
      throw new Error(`Provider '${id}' is missing a valid API URL; no config was written.`);
    }

    const existing = isRecord(currentProviders[id]) ? currentProviders[id] : {};
    const existingSettings = isRecord(existing.settings) ? existing.settings : {};
    const sourceModels = isRecord(sourceProvider.models) ? sourceProvider.models : {};
    const importedModels = {};
    for (const [modelId, rawModel] of Object.entries(sourceModels)) {
      importedModels[modelId] = modelSpec(rawModel);
      modelCount++;
    }

    const settings = { ...existingSettings };
    if (typeof settings.baseURL !== "string" || !settings.baseURL.trim()) settings.baseURL = sourceProvider.api;
    if (configuredKey(existingSettings)) {
      preservedKeys++;
    } else if (typeof sourceProvider.api_key === "string" && sourceProvider.api_key) {
      const reference = envReference(sourceProvider.api_key);
      if (reference) {
        settings.apiKey = reference;
      } else if (/^\{file:.+\}$/.test(sourceProvider.api_key.trim())) {
        settings.apiKey = sourceProvider.api_key.trim();
      } else {
        const file = path.join(secretsDir, `hermes-${id}.api-key`);
        if (!dryRun) await writePrivateKey(file, sourceProvider.api_key);
        settings.apiKey = `{file:${file}}`;
        keyCount++;
      }
    }

    const responses = sourceProvider.api_mode === "codex_responses";
    const provider = {
      ...existing,
      name: typeof existing.name === "string" && existing.name.trim()
        ? existing.name
        : (typeof sourceProvider.name === "string" && sourceProvider.name.trim() ? sourceProvider.name : id),
      package: typeof existing.package === "string" && existing.package
        ? existing.package
        : responses
          ? "@opencode/ai/providers/openai-compatible/responses"
          : "@opencode/ai/providers/openai-compatible",
      settings,
      models: { ...importedModels, ...(isRecord(existing.models) ? existing.models : {}) },
    };
    if (sourceProvider.discover_models === true) {
      if (!existing.discovery) provider.discovery = { format: "openai" };
      discoveredCount++;
    }
    merged[id] = provider;
  }

  if (!dryRun) await saveConfig(target, original, merged);
  return {
    providers: providerIds.length,
    models: modelCount,
    credentialFiles: keyCount,
    preservedConfiguredCredentials: preservedKeys,
    discoveryEnabled: discoveredCount,
    target,
    dryRun,
  };
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--dry-run") result.dryRun = true;
    else if (arg === "--source" || arg === "--target" || arg === "--secrets-dir") {
      const value = argv[++index];
      if (!value) throw new Error(`${arg} requires a path.`);
      result[arg === "--source" ? "source" : arg === "--target" ? "target" : "secretsDir"] = path.resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await importHermesProviders(parseArgs(process.argv.slice(2)));
    console.log(`${result.dryRun ? "Would import" : "Imported"} ${result.providers} providers and ${result.models} models; ${result.credentialFiles} private credential files; ${result.preservedConfiguredCredentials} existing credentials preserved; ${result.discoveryEnabled} providers retain model discovery.`);
    if (!result.dryRun) console.log(`OpenCode config updated: ${result.target}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Provider import failed.");
    process.exitCode = 1;
  }
}
