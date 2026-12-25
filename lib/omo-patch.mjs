// EmberCode: patch for the pinned oh-my-opencode-slim 3.0.10 TUI chunk.
// Adds AI preset creation (benchmark search, model choice, preview, name last),
// preset import/export and the unavailable-model warning. Pure string edits:
// the cached chunk is replaced only when it still matches the 3.0.10 original.

export const OMO_TUI_CHUNK_FILE = "tui-impl-khw5nt9s.js"
export const OMO_TUI_CHUNK_SHA256 = "5fbe8f1f41362910b6bd4896c15bd88384f3967e224835eadc2d5b5a9d4bd178"
export const OMO_PATCH_MARKER = "embercodeCreateNewPreset"

const EMBER_EXPORT_ANCHOR = "export {\n  runSetup\n};"
const EMBER_CODE = [
  "// EmberCode: AI preset creation, benchmark search, import/export, unavailable model check.",
  "var EMBER_SLIM_ROLES = [\"orchestrator\", \"oracle\", \"explorer\", \"designer\", \"fixer\", \"observer\"];",
  "async function embercodeMissingModels(run, presetName) {",
  "  try {",
  "    let preset = getEditablePreset(run.directory, presetName);",
  "    let agents = preset && preset.agents && typeof preset.agents === \"object\" ? preset.agents : {};",
  "    let refs = [];",
  "    for (let info of Object.values(agents)) {",
  "      let value = info && info.model;",
  "      if (typeof value === \"string\") refs.push(value);",
  "      else if (Array.isArray(value) && value.length > 0) {",
  "        let first = value[0];",
  "        if (typeof first === \"string\") refs.push(first);",
  "        else if (first && typeof first.id === \"string\") refs.push(first.id);",
  "      }",
  "    }",
  "    if (refs.length === 0)",
  "      return [];",
  "    let available = new Set((await fetchModelOptions(run)).map((option) => option.value));",
  "    if (available.size === 0)",
  "      return [];",
  "    return [...new Set(refs.filter((ref) => !available.has(ref)))];",
  "  } catch {",
  "    return [];",
  "  }",
  "}",
  "async function embercodeRunPresetAiCli(run, model) {",
  "  let cp = await import(\"node:child_process\");",
  "  let pathm = await import(\"node:path\");",
  "  let osmod = await import(\"node:os\");",
  "  let root = process.env.EMBERCODE_APP_ROOT || process.env.EMBERCODE_ROOT || pathm.join(osmod.homedir(), \".local\", \"share\", \"embercode\");",
  "  let script = pathm.join(root, \"lib\", \"preset-ai.mjs\");",
  "  let code = \"import(\" + JSON.stringify(\"file://\" + script) + \").then(async (m) => { const arg = process.argv[1]; const r = arg === \\\"__list__\\\" ? await m.listPresetModels() : await m.runPresetAi({ model: arg }); process.stdout.write(JSON.stringify(r) + \\\"\\\\n\\\"); }).catch((e) => { process.stderr.write(String(e)); process.exit(1) })\";",
  "  return await new Promise((resolve) => {",
  "    cp.execFile(process.env.EMBERCODE_NODE || \"node\", [\"--input-type=module\", \"-e\", code, model], {",
  "      env: process.env,",
  "      timeout: 180000,",
  "      maxBuffer: 8388608",
  "    }, (err, stdout) => {",
  "      if (err)",
  "        return resolve({ ok: false, error: String(err.message || err) });",
  "      let line = String(stdout || \"\").trim().split(\"\\n\").reverse().find((entry) => entry.trim().startsWith(\"{\"));",
  "      try {",
  "        resolve(JSON.parse(line));",
  "      } catch {",
  "        resolve({ ok: false, error: \"invalid AI reply\" });",
  "      }",
  "    });",
  "  });",
  "}",
  "function embercodeNormalizeModelId(value) {",
  "  if (Array.isArray(value))",
  "    value = value[0];",
  "  if (typeof value === \"string\")",
  "    return value.replace(/^opencode\\//, \"\");",
  "  if (value && typeof value.id === \"string\")",
  "    return value.id.replace(/^opencode\\//, \"\");",
  "  return \"\";",
  "}",
  "function embercodeCurrentRoleModel(run, presetName, role) {",
  "  try {",
  "    if (!presetName)",
  "      return \"\";",
  "    let preset = getEditablePreset(run.directory, presetName);",
  "    let agents = preset && preset.agents && typeof preset.agents === \"object\" ? preset.agents : {};",
  "    return embercodeNormalizeModelId(agents[role] && agents[role].model);",
  "  } catch {",
  "    return \"\";",
  "  }",
  "}",
  "async function embercodeListModels(run) {",
  "  let result = await embercodeRunPresetAiCli(run, \"__list__\");",
  "  let list = result && result.ok === true && Array.isArray(result.models) ? result.models : [];",
  "  if (list.length === 0) {",
  "    try {",
  "      let fallback = await fetchModelOptions(run);",
  "      list = fallback.map((option) => ({",
  "        id: String(option.value || \"\").replace(/^opencode\\//, \"\"),",
  "        name: option.title || option.value || \"\",",
  "        description: option.description || \"\",",
  "        context: 0,",
  "        reasoning: false",
  "      })).filter((entry) => entry.id);",
  "    } catch {",
  "      list = [];",
  "    }",
  "  }",
  "  return list;",
  "}",
  "function embercodeModelOption(entry, currentId) {",
  "  let id = String(entry.id || \"\").replace(/^opencode\\//, \"\");",
  "  if (!id)",
  "    return null;",
  "  let name = entry.name || id;",
  "  let bits = [];",
  "  if (name !== id)",
  "    bits.push(id);",
  "  if (entry.context)",
  "    bits.push(`${Math.round(entry.context / 1000)}k context`);",
  "  if (entry.reasoning)",
  "    bits.push(\"reasoning\");",
  "  return {",
  "    title: name,",
  "    value: wrapUserChoice(`opencode/${id}`),",
  "    description: bits.join(\" | \") || \"free model\",",
  "    wrap: true,",
  "    truncateTitle: false,",
  "    ...(currentId && currentId.replace(/^opencode\\//, \"\") === id ? { current: true } : {})",
  "  };",
  "}",
  "async function embercodePickAgentModel(run, role, currentModel, modelList) {",
  "  let options = modelList.map((entry) => embercodeModelOption(entry, currentModel)).filter(Boolean);",
  "  if (options.length === 0) {",
  "    toast(run.ctx, \"warning\", \"No models available\", \"Could not retrieve the model list.\");",
  "    return;",
  "  }",
  "  let current = currentModel ? (String(currentModel).startsWith(\"opencode/\") ? currentModel : `opencode/${currentModel}`) : \"\";",
  "  let choice = await run.dialog.select({",
  "    size: \"xlarge\",",
  "    title: `Choose model for ${role}`,",
  "    placeholder: \"Search models (Up/Down move, Enter select, Esc back)\",",
  "    options,",
  "    ...(current ? { current: wrapUserChoice(current) } : {})",
  "  });",
  "  if (choice === void 0)",
  "    return;",
  "  return unwrapUserChoice(choice);",
  "}",
  "async function embercodePreviewPreset(run, result, model, presetName) {",
  "  let names = {};",
  "  for (let entry of result.models || [])",
  "    names[entry.id] = entry.name || entry.id;",
  "  let modelList = await embercodeListModels(run);",
  "  for (let entry of modelList)",
  "    if (entry && entry.id)",
  "      names[entry.id] = entry.name || entry.id;",
  "  if (result.rationale)",
  "    toast(run.ctx, \"info\", \"AI preset proposal\", String(result.rationale).slice(0, 400));",
  "  for (;; ) {",
  "    let options = [];",
  "    for (let role of EMBER_SLIM_ROLES) {",
  "      let entry = result.roles && result.roles[role];",
  "      if (!entry)",
  "        continue;",
  "      let id = String(entry.model || \"\").replace(/^opencode\\//, \"\");",
  "      let why = result.reasons && result.reasons[role] || \"\";",
  "      if (!why && Array.isArray(result.usedFallback) && result.usedFallback.includes(role))",
  "        why = \"Fallback choice (no AI suggestion)\";",
  "      let currentId = embercodeCurrentRoleModel(run, presetName, role);",
  "      let currentText = `Current: ${currentId ? names[currentId] || currentId : \"none\"}`;",
  "      let selectedText = `Selected: ${names[id] || id}`;",
  "      let parts = [currentText, selectedText, why].filter(Boolean);",
  "      options.push({",
  "        title: `${role}: ${names[id] || id}${entry.variant ? ` (${entry.variant})` : \"\"}`,",
  "        value: wrapUserChoice(role),",
  "        description: parts.join(\" | \"),",
  "        wrap: true,",
  "        truncateTitle: false",
  "      });",
  "    }",
  "    options.push(",
  "      { title: \"Apply\", value: \"apply\", description: \"Save this preset with a name you choose\" },",
  "      { title: \"Edit before saving\", value: \"edit\", description: \"Open the manual editor starting from this proposal\" },",
  "      { title: \"Regenerate\", value: \"regen\", description: \"Ask the AI again\" },",
  "      { title: \"Back\", value: ACTION_BACK, description: \"Return without saving\" }",
  "    );",
  "    let choice = await run.dialog.select({",
  "      size: \"xlarge\",",
  "      title: `AI preset preview (generator: ${model || result.model || \"?\"}) - select an agent to change its model`,",
  "      placeholder: \"Select an agent model or an action (Up/Down move, Enter select, Esc back)\",",
  "      options",
  "    });",
  "    if (choice === void 0 || choice === ACTION_BACK)",
  "      return \"cancelled\";",
  "    if (choice === \"apply\" || choice === \"edit\" || choice === \"regen\")",
  "      return choice;",
  "    if (typeof choice === \"string\") {",
  "      let role = unwrapUserChoice(choice);",
  "      let entry = result.roles && result.roles[role] || {};",
  "      let picked = await embercodePickAgentModel(run, role, entry.model || \"\", modelList);",
  "      if (picked === void 0)",
  "        continue;",
  "      if (picked) {",
  "        let pickedId = String(picked).replace(/^opencode\\//, \"\");",
  "        let nextEntry = { model: `opencode/${pickedId}` };",
  "        if (entry.variant)",
  "          nextEntry.variant = entry.variant;",
  "        result.roles[role] = nextEntry;",
  "        if (result.reasons && typeof result.reasons === \"object\")",
  "          delete result.reasons[role];",
  "        if (Array.isArray(result.usedFallback))",
  "          result.usedFallback = result.usedFallback.filter((name) => name !== role);",
  "      }",
  "    }",
  "  }",
  "}",
  "async function embercodePromptPresetName(run, title) {",
  "  for (;; ) {",
  "    let value = await run.dialog.prompt({",
  "      title,",
  "      placeholder: \"preset-name\"",
  "    });",
  "    if (value === void 0)",
  "      return;",
  "    let name = value.trim(), invalid = validateNewPresetName(name);",
  "    if (invalid) {",
  "      if (!name)",
  "        return;",
  "      toast(run.ctx, \"warning\", \"Invalid name\", invalid);",
  "      continue;",
  "    }",
  "    let allPresets = getAllConfiguredPresets(run.directory);",
  "    if (Object.hasOwn(allPresets, name)) {",
  "      if (getPresetSource(run.directory, name) === \"project\") {",
  "        toast(run.ctx, \"warning\", \"Preset already exists\", `A preset named \"${name}\" is already defined in project config (.opencode) and cannot be overwritten here.`);",
  "        continue;",
  "      }",
  "      if (await run.dialog.confirm({",
  "        title: \"Preset exists\",",
  "        message: `A preset named \"${name}\" already exists. Overwrite it?`",
  "      }) !== true)",
  "        continue;",
  "    }",
  "    return name;",
  "  }",
  "}",
  "async function embercodeCreatePresetWithAi(run, presetName) {",
  "  let modelList = await embercodeListModels(run);",
  "  if (modelList.length === 0) {",
  "    toast(run.ctx, \"warning\", \"No models available\", \"Falling back to manual creation.\");",
  "    if (presetName)",
  "      return \"failed\";",
  "    return await createAndEditPreset(run) === \"dismiss\" ? \"dismiss\" : \"created\";",
  "  }",
  "  let ids = modelList.map((entry) => String(entry.id || \"\").replace(/^opencode\\//, \"\"));",
  "  let preferredId = [\"muse-ember-1.1-free\", \"deepseek-v4.1-flash-free\"].find((id) => ids.includes(id)) || ids[0];",
  "  let options = modelList.map((entry) => embercodeModelOption(entry, \"\")).filter(Boolean);",
  "  let choice = await run.dialog.select({",
  "    size: \"xlarge\",",
  "    title: presetName ? `Regenerate preset \"${presetName}\" - choose the generator model` : \"Create preset with AI - choose the generator model\",",
  "    placeholder: \"Search models (Up/Down move, Enter select, Esc back)\",",
  "    current: wrapUserChoice(`opencode/${preferredId}`),",
  "    options",
  "  });",
  "  if (choice === void 0)",
  "    return \"cancelled\";",
  "  let model = unwrapUserChoice(choice);",
  "  toast(run.ctx, \"info\", \"AI at work\", `Searching benchmarks online and asking ${model} for a proposal...`);",
  "  let result = await embercodeRunPresetAiCli(run, model);",
  "  if (!result || result.ok !== true || !result.roles || Object.keys(result.roles).length === 0) {",
  "    toast(run.ctx, \"warning\", \"AI unavailable\", `Falling back to manual creation. ${result && result.error || \"\"}`.trim());",
  "    if (presetName)",
  "      return \"failed\";",
  "    return await createAndEditPreset(run) === \"dismiss\" ? \"dismiss\" : \"created\";",
  "  }",
  "  let action = await embercodePreviewPreset(run, result, result.model || model, presetName);",
  "  if (action === \"cancelled\")",
  "    return \"cancelled\";",
  "  if (action === \"regen\")",
  "    return await embercodeCreatePresetWithAi(run, presetName);",
  "  if (action === \"edit\") {",
  "    let name = presetName || await embercodePromptPresetName(run, \"Preset name\");",
  "    if (!name)",
  "      return \"cancelled\";",
  "    let edited = await editPresetWorkingCopy(run, name, { agents: structuredClone(result.roles) });",
  "    return edited === \"dismiss\" ? \"dismiss\" : \"created\";",
  "  }",
  "  if (action === \"apply\") {",
  "    let name = presetName || await embercodePromptPresetName(run, \"Last step: name the preset\");",
  "    if (!name)",
  "      return \"cancelled\";",
  "    let saved = await savePreset(run, name, { agents: structuredClone(result.roles) }, false);",
  "    if (!saved.ok) {",
  "      toast(run.ctx, \"warning\", \"Save failed\", \"Could not write the preset.\");",
  "      return \"failed\";",
  "    }",
  "    if (!presetName)",
  "      toast(run.ctx, \"success\", \"Preset created\", `\"${name}\" is ready.`);",
  "    return \"created\";",
  "  }",
  "  return \"cancelled\";",
  "}",
  "async function embercodeCreateNewPreset(run) {",
  "  let mode = await run.dialog.select({",
  "    title: \"Create new preset\",",
  "    placeholder: \"How do you want to create it?\",",
  "    options: [",
  "      { title: \"Let the AI do it\", value: \"ai\", description: \"Choose the model: it searches benchmarks online and proposes the preset\" },",
  "      { title: \"Create it manually\", value: \"manual\", description: \"Choose the name and agents yourself\" }",
  "    ]",
  "  });",
  "  if (mode === void 0)",
  "    return \"cancelled\";",
  "  if (mode === \"manual\")",
  "    return await createAndEditPreset(run);",
  "  return await embercodeCreatePresetWithAi(run);",
  "}",
  "async function embercodeExportPresets(run, names, allPresets) {",
  "  let fsmod = await import(\"node:fs\");",
  "  let osmod = await import(\"node:os\");",
  "  let pathm = await import(\"node:path\");",
  "  let def = pathm.join(osmod.homedir(), \"embercode-presets.json\");",
  "  let input = await run.dialog.prompt({",
  "    title: \"Export presets \u2014 file path\",",
  "    value: def,",
  "    placeholder: def",
  "  });",
  "  if (input === void 0)",
  "    return;",
  "  let file = String(input).trim() || def;",
  "  if (file.startsWith(\"~/\"))",
  "    file = pathm.join(osmod.homedir(), file.slice(2));",
  "  let data = {};",
  "  for (let name of names) {",
  "    if (!isPrototypeSensitiveName(name))",
  "      data[name] = getEditablePreset(run.directory, name);",
  "  }",
  "  try {",
  "    fsmod.writeFileSync(file, JSON.stringify({ embercodePresets: 1, presets: data }, null, 2) + \"\\n\");",
  "    toast(run.ctx, \"success\", \"Presets exported\", file);",
  "  } catch (err) {",
  "    toast(run.ctx, \"warning\", \"Export failed\", String(err));",
  "  }",
  "}",
  "async function embercodeImportPresets(run) {",
  "  let fsmod = await import(\"node:fs\");",
  "  let osmod = await import(\"node:os\");",
  "  let pathm = await import(\"node:path\");",
  "  let def = pathm.join(osmod.homedir(), \"embercode-presets.json\");",
  "  let input = await run.dialog.prompt({",
  "    title: \"Import presets \u2014 file path\",",
  "    value: def,",
  "    placeholder: def",
  "  });",
  "  if (input === void 0)",
  "    return;",
  "  let file = String(input).trim() || def;",
  "  if (file.startsWith(\"~/\"))",
  "    file = pathm.join(osmod.homedir(), file.slice(2));",
  "  let parsed;",
  "  try {",
  "    parsed = JSON.parse(fsmod.readFileSync(file, \"utf8\"));",
  "  } catch (err) {",
  "    toast(run.ctx, \"warning\", \"Import failed\", String(err));",
  "    return;",
  "  }",
  "  let source = parsed && typeof parsed === \"object\" && parsed.presets && typeof parsed.presets === \"object\" ? parsed.presets : parsed;",
  "  if (!source || typeof source !== \"object\" || Array.isArray(source)) {",
  "    toast(run.ctx, \"warning\", \"Import failed\", \"The file does not contain valid presets.\");",
  "    return;",
  "  }",
  "  let imported = [];",
  "  for (let [name, preset] of Object.entries(source)) {",
  "    if (typeof name !== \"string\" || !name.trim() || isPrototypeSensitiveName(name) || name.startsWith(\"__omo_\"))",
  "      continue;",
  "    if (!preset || typeof preset !== \"object\" || Array.isArray(preset))",
  "      continue;",
  "    if (getPresetSource(run.directory, name) === \"project\") {",
  "      toast(run.ctx, \"warning\", \"Project preset\", `\"${name}\" skipped: defined in the project (read-only).`);",
  "      continue;",
  "    }",
  "    try {",
  "      if (writePreset(run.directory, name, normalizePreset(preset)))",
  "        imported.push(name);",
  "    } catch {}",
  "  }",
  "  if (imported.length === 0) {",
  "    toast(run.ctx, \"warning\", \"Import failed\", \"No presets imported.\");",
  "    return;",
  "  }",
  "  try {",
  "    await run.ctx.onConfigChanged?.();",
  "  } catch {}",
  "  toast(run.ctx, \"success\", \"Presets imported\", imported.join(\", \"));",
  "}",
  ""
].join("\n")

const REPLACEMENTS = [
  [
    "    if (names.length === 0 && !activePreset && sessionState?.status !== \"bound\") {" + "\n" +
    "      if (await createAndEditPreset(run) !== \"created\")" + "\n" +
    "        return;" + "\n" +
    "      continue;" + "\n" +
    "    }",
    "    if (names.length === 0 && !activePreset && sessionState?.status !== \"bound\") {" + "\n" +
    "      if (await embercodeCreateNewPreset(run) !== \"created\")" + "\n" +
    "        return;" + "\n" +
    "      continue;" + "\n" +
    "    }"
  ],
  [
    "    options.push({ title: \"+ Create new preset\", value: ACTION_NEW_PRESET });" + "\n" +
    "    let currentPreset",
    "    options.push({ title: \"+ Create new preset\", value: ACTION_NEW_PRESET }, { title: \"Import presets from fil" + "e\", value: \"__EMBER_IMPORT__\" }, { title: \"Export presets to file\", value: \"__EMBER_EXPORT__\" });" + "\n" +
    "    let currentPreset"
  ],
  [
    "    if (choice === ACTION_NEW_PRESET) {" + "\n" +
    "      if (await createAndEditPreset(run) === \"dismiss\")" + "\n" +
    "        return;" + "\n" +
    "      continue;" + "\n" +
    "    }",
    "    if (choice === ACTION_NEW_PRESET) {" + "\n" +
    "      if (await embercodeCreateNewPreset(run) === \"dismiss\")" + "\n" +
    "        return;" + "\n" +
    "      continue;" + "\n" +
    "    }" + "\n" +
    "    if (choice === \"__EMBER_IMPORT__\") {" + "\n" +
    "      await embercodeImportPresets(run);" + "\n" +
    "      continue;" + "\n" +
    "    }" + "\n" +
    "    if (choice === \"__EMBER_EXPORT__\") {" + "\n" +
    "      await embercodeExportPresets(run, names, allPresets);" + "\n" +
    "      continue;" + "\n" +
    "    }"
  ],
  [
    "async function showPresetActions(run, presetName) {" + "\n" +
    "  for (;; ) {" + "\n" +
    "    let isProject = getPresetSource(run.directory, presetName) === \"project\", options = [" + "\n" +
    "      { title: \"Apply preset\", value: \"apply\" }," + "\n" +
    "      ...isProject ? [] : [" + "\n" +
    "        { title: \"Edit agents\", value: \"edit\" }," + "\n" +
    "        { title: \"Delete preset\", value: \"delete\" }" + "\n" +
    "      ]," + "\n" +
    "      BACK_OPTION" + "\n" +
    "    ], choice = await run.dialog.select({",
    "async function showPresetActions(run, presetName) {" + "\n" +
    "  for (;; ) {" + "\n" +
    "    let isProject = getPresetSource(run.directory, presetName) === \"project\", emberMissing = await embercodeMi" + "ssingModels(run, presetName), options = [" + "\n" +
    "      { title: \"Apply preset\", value: \"apply\" }," + "\n" +
    "      ...isProject ? [] : [" + "\n" +
    "        ...emberMissing.length > 0 ? [{" + "\n" +
    "          title: \"Regenerate with AI\"," + "\n" +
    "          value: \"regenerate-ai\"," + "\n" +
    "          description: `Unavailable models: ${emberMissing.join(\", \")}. Regenerate the preset with AI.`" + "\n" +
    "        }] : []," + "\n" +
    "        { title: \"Edit agents\", value: \"edit\" }," + "\n" +
    "        { title: \"Delete preset\", value: \"delete\" }" + "\n" +
    "      ]," + "\n" +
    "      BACK_OPTION" + "\n" +
    "    ], choice = await run.dialog.select({"
  ],
  [
    "      case \"apply\":" + "\n" +
    "        {" + "\n" +
    "          let target = await chooseApplyTarget(run, presetName, !1);" + "\n" +
    "          if (!target)" + "\n" +
    "            return \"exit\";" + "\n" +
    "          await applyPresetWithMessage(run, presetName, target);" + "\n" +
    "        }" + "\n" +
    "        return \"exit\";",
    "      case \"apply\":" + "\n" +
    "        {" + "\n" +
    "          if (emberMissing.length > 0)" + "\n" +
    "            toast(run.ctx, \"warning\", \"Unavailable models\", `The preset \"${presetName}\" uses unavailable models: ${emberMissing.join(\", \")}. Regenerate it with AI or edit it.`);" + "\n" +
    "          let target = await chooseApplyTarget(run, presetName, !1);" + "\n" +
    "          if (!target)" + "\n" +
    "            return \"exit\";" + "\n" +
    "          await applyPresetWithMessage(run, presetName, target);" + "\n" +
    "        }" + "\n" +
    "        return \"exit\";" + "\n" +
    "      case \"regenerate-ai\": {" + "\n" +
    "        await embercodeCreatePresetWithAi(run, presetName);" + "\n" +
    "        return \"list\";" + "\n" +
    "      }"
  ],
  [
    EMBER_EXPORT_ANCHOR,
    EMBER_CODE + "\n" + EMBER_EXPORT_ANCHOR
  ]
]


/** Returns the patched chunk, or null when the source is not the pinned original. */
export function patchSlimTuiChunk(source) {
  let out = String(source || "")
  if (out.includes(OMO_PATCH_MARKER)) return out
  for (const [from] of REPLACEMENTS) {
    if (!out.includes(from)) return null
  }
  for (const [from, to] of REPLACEMENTS) {
    out = out.replace(from, () => to)
  }
  return out
}
