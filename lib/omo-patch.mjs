// EmberCode: patch for the pinned oh-my-opencode-slim 3.0.10 TUI chunk.
// Adds AI preset creation (benchmark search, model choice, preview, name last),
// preset import/export and the unavailable-model warning. Pure string edits:
// the cached chunk is replaced only when it still matches the 3.0.10 original.

export const OMO_TUI_CHUNK_FILE = "tui-impl-khw5nt9s.js"
export const OMO_TUI_CHUNK_SHA256 = "5fbe8f1f41362910b6bd4896c15bd88384f3967e224835eadc2d5b5a9d4bd178"
export const OMO_PATCH_MARKER = "embercodeCreateNewPreset"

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
    "export {" + "\n" +
    "  runSetup" + "\n" +
    "};",
    "// EmberCode: AI preset creation, benchmark search, import/export, unavailable model check." + "\n" +
    "var EMBER_SLIM_ROLES = [\"orchestrator\", \"oracle\", \"explorer\", \"designer\", \"fixer\", \"observer\"];" + "\n" +
    "async function embercodeMissingModels(run, presetName) {" + "\n" +
    "  try {" + "\n" +
    "    let preset = getEditablePreset(run.directory, presetName);" + "\n" +
    "    let agents = preset && preset.agents && typeof preset.agents === \"object\" ? preset.agents : {};" + "\n" +
    "    let refs = [];" + "\n" +
    "    for (let info of Object.values(agents)) {" + "\n" +
    "      let value = info && info.model;" + "\n" +
    "      if (typeof value === \"string\") refs.push(value);" + "\n" +
    "      else if (Array.isArray(value) && value.length > 0) {" + "\n" +
    "        let first = value[0];" + "\n" +
    "        if (typeof first === \"string\") refs.push(first);" + "\n" +
    "        else if (first && typeof first.id === \"string\") refs.push(first.id);" + "\n" +
    "      }" + "\n" +
    "    }" + "\n" +
    "    if (refs.length === 0)" + "\n" +
    "      return [];" + "\n" +
    "    let available = new Set((await fetchModelOptions(run)).map((option) => option.value));" + "\n" +
    "    if (available.size === 0)" + "\n" +
    "      return [];" + "\n" +
    "    return [...new Set(refs.filter((ref) => !available.has(ref)))];" + "\n" +
    "  } catch {" + "\n" +
    "    return [];" + "\n" +
    "  }" + "\n" +
    "}" + "\n" +
    "async function embercodeRunPresetAiCli(run, model) {" + "\n" +
    "  let cp = await import(\"node:child_process\");" + "\n" +
    "  let pathm = await import(\"node:path\");" + "\n" +
    "  let osmod = await import(\"node:os\");" + "\n" +
    "  let root = process.env.EMBERCODE_APP_ROOT || process.env.EMBERCODE_ROOT || pathm.join(osmod.homedir(), \".local\", \"share\", \"embercode\");" + "\n" +
    "  let script = pathm.join(root, \"lib\", \"preset-ai.mjs\");" + "\n" +
    "  let code = \"import(\" + JSON.stringify(\"file://\" + script) + \").then(async (m) => { const r = await m.runPres" + "etAi({ model: process.argv[1] }); process.stdout.write(JSON.stringify(r) + \\\"\\\\n\\\"); }).catch((e) => { process" + ".stderr.write(String(e)); process.exit(1) })\";" + "\n" +
    "  return await new Promise((resolve) => {" + "\n" +
    "    cp.execFile(process.env.EMBERCODE_NODE || \"node\", [\"--input-type=module\", \"-e\", code, model], {" + "\n" +
    "      env: process.env," + "\n" +
    "      timeout: 180000," + "\n" +
    "      maxBuffer: 8388608" + "\n" +
    "    }, (err, stdout) => {" + "\n" +
    "      if (err)" + "\n" +
    "        return resolve({ ok: false, error: String(err.message || err) });" + "\n" +
    "      let line = String(stdout || \"\").trim().split(\"\\n\").reverse().find((entry) => entry.trim().startsWith(\"{\"" + "));" + "\n" +
    "      try {" + "\n" +
    "        resolve(JSON.parse(line));" + "\n" +
    "      } catch {" + "\n" +
    "        resolve({ ok: false, error: \"invalid AI reply\" });" + "\n" +
    "      }" + "\n" +
    "    });" + "\n" +
    "  });" + "\n" +
    "}" + "\n" +
    "async function embercodePreviewPreset(run, result, model) {" + "\n" +
    "  let names = {};" + "\n" +
    "  for (let entry of result.models || [])" + "\n" +
    "    names[entry.id] = entry.name || entry.id;" + "\n" +
    "  if (result.rationale)" + "\n" +
    "    toast(run.ctx, \"info\", \"AI preset proposal\", String(result.rationale).slice(0, 400));" + "\n" +
    "  for (;; ) {" + "\n" +
    "    let options = [];" + "\n" +
    "    for (let role of EMBER_SLIM_ROLES) {" + "\n" +
    "      let entry = result.roles && result.roles[role];" + "\n" +
    "      if (!entry)" + "\n" +
    "        continue;" + "\n" +
    "      let id = String(entry.model || \"\").replace(/^opencode\\//, \"\");" + "\n" +
    "      let why = result.reasons && result.reasons[role] || \"\";" + "\n" +
    "      if (!why && Array.isArray(result.usedFallback) && result.usedFallback.includes(role))" + "\n" +
    "        why = \"Fallback choice (no AI suggestion)\";" + "\n" +
    "      options.push({" + "\n" +
    "        title: `${role}: ${names[id] || id}${entry.variant ? ` (${entry.variant})` : \"\"}`," + "\n" +
    "        value: wrapUserChoice(role)," + "\n" +
    "        description: why" + "\n" +
    "      });" + "\n" +
    "    }" + "\n" +
    "    options.push({ title: \"Apply\", value: \"apply\", description: \"Save this preset with a name you choose\"" + " }, { title: \"Edit before saving\", value: \"edit\", description: \"Open the manual editor starting from thi" + "s proposal\" }, { title: \"Regenerate\", value: \"regen\", description: \"Ask the AI again\" }, BACK_OPTION);" + "\n" +
    "    let choice = await run.dialog.select({" + "\n" +
    "      title: `AI preset preview (model: ${model || result.model || \"?\"})`," + "\n" +
    "      placeholder: \"Choose an action\"," + "\n" +
    "      options" + "\n" +
    "    });" + "\n" +
    "    if (choice === void 0 || choice === ACTION_BACK)" + "\n" +
    "      return \"cancelled\";" + "\n" +
    "    if (choice === \"apply\" || choice === \"edit\" || choice === \"regen\")" + "\n" +
    "      return choice;" + "\n" +
    "    if (typeof choice === \"string\") {" + "\n" +
    "      let role = unwrapUserChoice(choice), entry = result.roles && result.roles[role] || {};" + "\n" +
    "      let sources = Array.isArray(result.sources) && result.sources.length > 0 ? ` Sources: ${result.sources.sli" + "ce(0, 3).join(\", \")}` : \"\";" + "\n" +
    "      toast(run.ctx, \"info\", role, `${entry.model || \"\"}${entry.variant ? ` (${entry.variant})` : \"\"}${(result" + ".reasons && result.reasons[role]) ? ` — ${result.reasons[role]}` : \"\"}${sources}`.slice(0, 400));" + "\n" +
    "    }" + "\n" +
    "  }" + "\n" +
    "}" + "\n" +
    "async function embercodePromptPresetName(run, title) {" + "\n" +
    "  for (;; ) {" + "\n" +
    "    let value = await run.dialog.prompt({" + "\n" +
    "      title," + "\n" +
    "      placeholder: \"preset-name\"" + "\n" +
    "    });" + "\n" +
    "    if (value === void 0)" + "\n" +
    "      return;" + "\n" +
    "    let name = value.trim(), invalid = validateNewPresetName(name);" + "\n" +
    "    if (invalid) {" + "\n" +
    "      if (!name)" + "\n" +
    "        return;" + "\n" +
    "      toast(run.ctx, \"warning\", \"Invalid name\", invalid);" + "\n" +
    "      continue;" + "\n" +
    "    }" + "\n" +
    "    let allPresets = getAllConfiguredPresets(run.directory);" + "\n" +
    "    if (Object.hasOwn(allPresets, name)) {" + "\n" +
    "      if (getPresetSource(run.directory, name) === \"project\") {" + "\n" +
    "        toast(run.ctx, \"warning\", \"Preset already exists\", `A preset named \"${name}\" is already defined in pro" + "ject config (.opencode) and cannot be overwritten here.`);" + "\n" +
    "        continue;" + "\n" +
    "      }" + "\n" +
    "      if (await run.dialog.confirm({" + "\n" +
    "        title: \"Preset exists\"," + "\n" +
    "        message: `A preset named \"${name}\" already exists. Overwrite it?`" + "\n" +
    "      }) !== true)" + "\n" +
    "        continue;" + "\n" +
    "    }" + "\n" +
    "    return name;" + "\n" +
    "  }" + "\n" +
    "}" + "\n" +
    "async function embercodeCreatePresetWithAi(run, presetName) {" + "\n" +
    "  let options = await fetchModelOptions(run);" + "\n" +
    "  if (options.length === 0) {" + "\n" +
    "    toast(run.ctx, \"warning\", \"No models available\", \"Falling back to manual creation.\");" + "\n" +
    "    if (presetName)" + "\n" +
    "      return \"failed\";" + "\n" +
    "    return await createAndEditPreset(run) === \"dismiss\" ? \"dismiss\" : \"created\";" + "\n" +
    "  }" + "\n" +
    "  let choice = await run.dialog.select({" + "\n" +
    "    title: presetName ? `Regenerate preset \"${presetName}\" — choose the model` : \"Create preset with AI — choose the" + " model\"," + "\n" +
    "    placeholder: \"Search model\"," + "\n" +
    "    options: options.map((option) => ({" + "\n" +
    "      title: option.title," + "\n" +
    "      value: wrapUserChoice(option.value)," + "\n" +
    "      description: option.description" + "\n" +
    "    }))" + "\n" +
    "  });" + "\n" +
    "  if (choice === void 0)" + "\n" +
    "    return \"cancelled\";" + "\n" +
    "  let model = unwrapUserChoice(choice);" + "\n" +
    "  toast(run.ctx, \"info\", \"AI at work\", `Searching benchmarks online and asking ${model} for a proposal...`);" + "\n" +
    "  let result = await embercodeRunPresetAiCli(run, model);" + "\n" +
    "  if (!result || result.ok !== true || !result.roles || Object.keys(result.roles).length === 0) {" + "\n" +
    "    toast(run.ctx, \"warning\", \"AI unavailable\", `Falling back to manual creation. ${result && result.error ||" + " \"\"}`.trim());" + "\n" +
    "    if (presetName)" + "\n" +
    "      return \"failed\";" + "\n" +
    "    return await createAndEditPreset(run) === \"dismiss\" ? \"dismiss\" : \"created\";" + "\n" +
    "  }" + "\n" +
    "  let action = await embercodePreviewPreset(run, result, model);" + "\n" +
    "  if (action === \"cancelled\")" + "\n" +
    "    return \"cancelled\";" + "\n" +
    "  if (action === \"regen\")" + "\n" +
    "    return await embercodeCreatePresetWithAi(run, presetName);" + "\n" +
    "  if (action === \"edit\") {" + "\n" +
    "    let name = presetName || await embercodePromptPresetName(run, \"Preset name\");" + "\n" +
    "    if (!name)" + "\n" +
    "      return \"cancelled\";" + "\n" +
    "    let edited = await editPresetWorkingCopy(run, name, { agents: structuredClone(result.roles) });" + "\n" +
    "    return edited === \"dismiss\" ? \"dismiss\" : \"created\";" + "\n" +
    "  }" + "\n" +
    "  if (action === \"apply\") {" + "\n" +
    "    let name = presetName || await embercodePromptPresetName(run, \"Last step: name the preset\");" + "\n" +
    "    if (!name)" + "\n" +
    "      return \"cancelled\";" + "\n" +
    "    let saved = await savePreset(run, name, { agents: structuredClone(result.roles) }, false);" + "\n" +
    "    if (!saved.ok) {" + "\n" +
    "      toast(run.ctx, \"warning\", \"Save failed\", \"Could not write the preset.\");" + "\n" +
    "      return \"failed\";" + "\n" +
    "    }" + "\n" +
    "    if (!presetName)" + "\n" +
    "      toast(run.ctx, \"success\", \"Preset created\", `\"${name}\" is ready.`);" + "\n" +
    "    return \"created\";" + "\n" +
    "  }" + "\n" +
    "  return \"cancelled\";" + "\n" +
    "}" + "\n" +
    "async function embercodeCreateNewPreset(run) {" + "\n" +
    "  let mode = await run.dialog.select({" + "\n" +
    "    title: \"Create new preset\"," + "\n" +
    "    placeholder: \"How do you want to create it?\"," + "\n" +
    "    options: [" + "\n" +
    "      { title: \"Let the AI do it\", value: \"ai\", description: \"Choose the model: it searches benchmarks online and pr" + "oposes the preset\" }," + "\n" +
    "      { title: \"Create it manually\", value: \"manual\", description: \"Choose the name and agents yourself\" }" + "\n" +
    "    ]" + "\n" +
    "  });" + "\n" +
    "  if (mode === void 0)" + "\n" +
    "    return \"cancelled\";" + "\n" +
    "  if (mode === \"manual\")" + "\n" +
    "    return await createAndEditPreset(run);" + "\n" +
    "  return await embercodeCreatePresetWithAi(run);" + "\n" +
    "}" + "\n" +
    "async function embercodeExportPresets(run, names, allPresets) {" + "\n" +
    "  let fsmod = await import(\"node:fs\");" + "\n" +
    "  let osmod = await import(\"node:os\");" + "\n" +
    "  let pathm = await import(\"node:path\");" + "\n" +
    "  let def = pathm.join(osmod.homedir(), \"embercode-presets.json\");" + "\n" +
    "  let input = await run.dialog.prompt({" + "\n" +
    "    title: \"Export presets — file path\"," + "\n" +
    "    value: def," + "\n" +
    "    placeholder: def" + "\n" +
    "  });" + "\n" +
    "  if (input === void 0)" + "\n" +
    "    return;" + "\n" +
    "  let file = String(input).trim() || def;" + "\n" +
    "  if (file.startsWith(\"~/\"))" + "\n" +
    "    file = pathm.join(osmod.homedir(), file.slice(2));" + "\n" +
    "  let data = {};" + "\n" +
    "  for (let name of names) {" + "\n" +
    "    if (!isPrototypeSensitiveName(name))" + "\n" +
    "      data[name] = getEditablePreset(run.directory, name);" + "\n" +
    "  }" + "\n" +
    "  try {" + "\n" +
    "    fsmod.writeFileSync(file, JSON.stringify({ embercodePresets: 1, presets: data }, null, 2) + \"\\n\");" + "\n" +
    "    toast(run.ctx, \"success\", \"Presets exported\", file);" + "\n" +
    "  } catch (err) {" + "\n" +
    "    toast(run.ctx, \"warning\", \"Export failed\", String(err));" + "\n" +
    "  }" + "\n" +
    "}" + "\n" +
    "async function embercodeImportPresets(run) {" + "\n" +
    "  let fsmod = await import(\"node:fs\");" + "\n" +
    "  let osmod = await import(\"node:os\");" + "\n" +
    "  let pathm = await import(\"node:path\");" + "\n" +
    "  let def = pathm.join(osmod.homedir(), \"embercode-presets.json\");" + "\n" +
    "  let input = await run.dialog.prompt({" + "\n" +
    "    title: \"Import presets — file path\"," + "\n" +
    "    value: def," + "\n" +
    "    placeholder: def" + "\n" +
    "  });" + "\n" +
    "  if (input === void 0)" + "\n" +
    "    return;" + "\n" +
    "  let file = String(input).trim() || def;" + "\n" +
    "  if (file.startsWith(\"~/\"))" + "\n" +
    "    file = pathm.join(osmod.homedir(), file.slice(2));" + "\n" +
    "  let parsed;" + "\n" +
    "  try {" + "\n" +
    "    parsed = JSON.parse(fsmod.readFileSync(file, \"utf8\"));" + "\n" +
    "  } catch (err) {" + "\n" +
    "    toast(run.ctx, \"warning\", \"Import failed\", String(err));" + "\n" +
    "    return;" + "\n" +
    "  }" + "\n" +
    "  let source = parsed && typeof parsed === \"object\" && parsed.presets && typeof parsed.presets === \"object\" ? " + "parsed.presets : parsed;" + "\n" +
    "  if (!source || typeof source !== \"object\" || Array.isArray(source)) {" + "\n" +
    "    toast(run.ctx, \"warning\", \"Import failed\", \"The file does not contain valid presets.\");" + "\n" +
    "    return;" + "\n" +
    "  }" + "\n" +
    "  let imported = [];" + "\n" +
    "  for (let [name, preset] of Object.entries(source)) {" + "\n" +
    "    if (typeof name !== \"string\" || !name.trim() || isPrototypeSensitiveName(name) || name.startsWith(\"__omo_\"" + "))" + "\n" +
    "      continue;" + "\n" +
    "    if (!preset || typeof preset !== \"object\" || Array.isArray(preset))" + "\n" +
    "      continue;" + "\n" +
    "    if (getPresetSource(run.directory, name) === \"project\") {" + "\n" +
    "      toast(run.ctx, \"warning\", \"Project preset\", `\"${name}\" skipped: defined in the project (read-onl" + "y).`);" + "\n" +
    "      continue;" + "\n" +
    "    }" + "\n" +
    "    try {" + "\n" +
    "      if (writePreset(run.directory, name, normalizePreset(preset)))" + "\n" +
    "        imported.push(name);" + "\n" +
    "    } catch {}" + "\n" +
    "  }" + "\n" +
    "  if (imported.length === 0) {" + "\n" +
    "    toast(run.ctx, \"warning\", \"Import failed\", \"No presets imported.\");" + "\n" +
    "    return;" + "\n" +
    "  }" + "\n" +
    "  try {" + "\n" +
    "    await run.ctx.onConfigChanged?.();" + "\n" +
    "  } catch {}" + "\n" +
    "  toast(run.ctx, \"success\", \"Presets imported\", imported.join(\", \"));" + "\n" +
    "}" + "\n" +
    "" + "\n" +
    "export {" + "\n" +
    "  runSetup" + "\n" +
    "};"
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
