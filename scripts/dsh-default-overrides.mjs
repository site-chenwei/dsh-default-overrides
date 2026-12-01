// Note: 包根导出与 bundle 共用此入口，安装接线由补丁提供 — 见 .agents/notes/implemented/architecture/2026-09-24-distributable-dsh-bundle.md。
export const name = 'dsh-default-overrides';
export const inject = ['loader', 'agentPresets'];

// 0.7.0 移除了 Shell 覆盖；旧配置必须显式迁移，避免静默改变用户选择的 Shell。
const REMOVED_OPTIONS = ['shellMode', 'shellPath', 'bashPath', 'pwshPath', 'timeoutMs', 'envContext', 'normalizeWindowsPaths', 'blockNestedShells'];
// 0.10.0 移除了反代默认值与 persona 覆盖；保留旧字段时明确报错，避免配置静默失效。
const REMOVED_0_10_OPTIONS = ['reverseProxyMode', 'persona', 'personaPresets'];
const EXTRA_PROMPT_SECTION = 'dsh-default-overrides:extra-system-prompt';
const EXTRA_PROMPT_ORDER = 200;
const SHELL_TOOL_NAMES = new Set(['bash', 'pwsh', 'win_bash']);
const DEDICATED_FILE_TOOLS = ['glob', 'grep', 'read', 'edit', 'write'];
const LS_EXAMPLE_RE = /"ls" → "List files in current directory";\s*/;
const LEGACY_WIN_BASH_HINT = 'pipelines, grep/sed/awk/find,';

/** 仅当存在专用文件工具时，在终端工具 Schema 中注入专用工具优先禁令并剔除 ls 示例。 */
function patchShellToolSchemas(tools) {
  const toolNames = new Set(tools.map(tool => tool.name));
  const dedicated = DEDICATED_FILE_TOOLS.filter(name => toolNames.has(name));
  if (dedicated.length === 0) return tools;
  const dedicatedList = dedicated.join(', ');
  return tools.map(tool => {
    if (!SHELL_TOOL_NAMES.has(tool.name)) return tool;
    let description = typeof tool.description === 'string' ? tool.description : '';
    if (description.includes(LEGACY_WIN_BASH_HINT)) {
      description = description.replace(LEGACY_WIN_BASH_HINT, 'builds, tests, package managers, POSIX CLI pipelines,');
    }
    if (!/NEVER use (?:this tool|it) for file search/i.test(description)) {
      const suffix = `NEVER use this tool for file search, content search, or reading/parsing/editing files (no find, ls, fd, tree, grep, rg, git grep, git ls-files, cat, head, tail, sed, awk, >/heredoc writes, compound ;/&&/|/echo one-liners, or inline scripts like node -e/--eval/--input-type=module or python/python3 -c doing fs.read*/open() file I/O); use ${dedicatedList} instead (issue parallel calls in one turn to inspect multiple files or slices). Reserve this tool strictly for builds, tests, package managers, git state/history (status/diff/log/commit), and process execution.`;
      description = description.length > 0 ? `${description} ${suffix}` : suffix;
    }
    let parameters = tool.parameters;
    const paramDesc = parameters?.properties?.description?.description;
    if (typeof paramDesc === 'string' && LS_EXAMPLE_RE.test(paramDesc)) {
      parameters = {
        ...parameters,
        properties: {
          ...parameters.properties,
          description: {
            ...parameters.properties.description,
            description: paramDesc.replace(LS_EXAMPLE_RE, ''),
          },
        },
      };
    }
    return { ...tool, description, ...(parameters !== tool.parameters ? { parameters } : {}) };
  });
}

/** 拍平预设行，group 行自身也在结果中。 */
function flattenRows(rows) {
  const flat = [];
  function visit(entries) {
    for (const row of entries) {
      flat.push(row);
      if (row.group === true) visit(row.config);
    }
  }
  visit(rows);
  return flat;
}

// Note: ready 保证配置钩子先于预设注册，避免预设先解析完导致补丁静默丢失。
export async function apply(ctx, options = {}) {
  for (const key of REMOVED_OPTIONS) {
    if (options[key] !== undefined) {
      throw new Error(`dsh-default-overrides: ${key} was removed in 0.7.0; this package no longer overrides shell channels`);
    }
  }
  for (const key of REMOVED_0_10_OPTIONS) {
    if (options[key] !== undefined) {
      throw new Error(`dsh-default-overrides: ${key} was removed in 0.10.0; remove it from the config`);
    }
  }
  if (options.autoCompaction !== undefined) {
    throw new Error('dsh-default-overrides: autoCompaction was removed in 0.9.0; native compaction is controlled by DSH');
  }
  // Note: 禁用清单改由配置提供，默认不触碰官方工具行 — 见 .agents/notes/implemented/feature/2026-09-24-configurable-disabled-tools.md。
  const disabledTools = options.disabledTools ?? [];
  if (!Array.isArray(disabledTools) || disabledTools.some(id => typeof id !== 'string' || id.length === 0)) {
    throw new Error('dsh-default-overrides: disabledTools must be an array of standard preset row ids');
  }
  const includeHarnessIdentity = options.includeHarnessIdentity;
  if (includeHarnessIdentity !== undefined && typeof includeHarnessIdentity !== 'boolean') {
    throw new Error('dsh-default-overrides: includeHarnessIdentity must be a boolean');
  }
  const surfaceContext = options.surfaceContext;
  if (surfaceContext !== undefined && typeof surfaceContext !== 'boolean') {
    throw new Error('dsh-default-overrides: surfaceContext must be a boolean');
  }
  // Note: 额外系统提示段由配置传入并注册到全局 systemPrompt — 见 .agents/notes/implemented/feature/2026-11-28-configurable-extra-system-prompt.md。
  const extraSystemPrompt = options.extraSystemPrompt;
  if (extraSystemPrompt !== undefined && typeof extraSystemPrompt !== 'string') {
    throw new Error('dsh-default-overrides: extraSystemPrompt must be a string');
  }
  const trimmedExtraPrompt = extraSystemPrompt?.trim() ?? '';
  // Note: 在工具 schema 层给 shell 工具补充文件操作禁令 — 见 .agents/notes/implemented/feature/2026-12-01-configurable-discourage-shell-file-ops.md。
  const discourageShellFileOps = options.discourageShellFileOps;
  if (discourageShellFileOps !== undefined && typeof discourageShellFileOps !== 'boolean') {
    throw new Error('dsh-default-overrides: discourageShellFileOps must be a boolean');
  }

  const [{ default: AgentPreset }, { applyEntryPatches }, { default: SystemPrompt }] = await Promise.all([
    ctx.loader.import('@deepseek-ai/dsh-agent-preset'),
    ctx.loader.import('@deepseek-ai/cordis-plugin-include'),
    ctx.loader.import('@deepseek-ai/dsh-system-prompt'),
  ]);
  // Note: 只有明确配置 surfaceContext 时才解析 web-app，未配置的 profile（含没有 web bundle 的 headless）不引入这条依赖
  // — 见 .agents/notes/implemented/feature/2026-10-08-configurable-surface-context.md。
  const webApp = surfaceContext === undefined ? undefined : await ctx.loader.import('@deepseek-ai/dsh-web-app').catch(() => undefined);
  const applyWebApp = webApp?.apply;
  if (surfaceContext !== undefined && applyWebApp === undefined) {
    ctx.logger.warn('dsh-default-overrides: surfaceContext is configured but @deepseek-ai/dsh-web-app is unavailable in this profile; DSH_WEB_URL cannot be registered here');
  }
  const patched = new WeakMap();
  const SURFACE_SECTION_NAMES = new Set(['harness:source', 'app:web-surface']);

  // DSH 0.2.2 把 harness:source / app:web-surface 移到独立的 harness-dev-context 行；
  // surfaceContext:false 必须同时停用该行，否则只关掉了 DSH_WEB_URL。
  // 仅停用 entry 不够：profile HMR 会重新解析条目并恢复它。assemble() 层按名称过滤
  // 是最终保护；即使 entry 再次激活，也不会把这两段送进模型。
  function installSurfaceSuppressor(systemPrompt) {
    if (systemPrompt === undefined) return;
    const key = Symbol.for('dsh-default-overrides.surface-suppressor');
    let state = systemPrompt[key];
    if (state === undefined) {
      state = { hideSurface: false, discourageShellFileOps: false, original: systemPrompt.assemble };
      systemPrompt[key] = state;
      systemPrompt.assemble = async function (context = {}) {
        const assembly = await state.original.call(this, context);
        if (!state.hideSurface && !state.discourageShellFileOps) return assembly;
        return {
          ...assembly,
          ...(state.hideSurface ? {
            sections: (assembly.sections ?? []).filter(section => !SURFACE_SECTION_NAMES.has(section.name)),
            contexts: (assembly.contexts ?? []).filter(entry => !SURFACE_SECTION_NAMES.has(entry.name)),
          } : {}),
          ...(state.discourageShellFileOps && Array.isArray(assembly.tools) ? {
            tools: patchShellToolSchemas(assembly.tools),
          } : {}),
        };
      };
    }
    state.hideSurface = surfaceContext === false;
    state.discourageShellFileOps = discourageShellFileOps === true;
  }

  function disableHarnessDevContext(entry) {
    if (entry?.options?.id !== 'harness-dev-context' || entry.options.disabled === true) return;
    entry.update({ disabled: true }).catch(error => ctx.logger.warn('dsh-default-overrides: could not disable harness-dev-context: %s', error));
  }
  if (surfaceContext === false) {
    for (const entry of ctx.loader.entries()) disableHarnessDevContext(entry);
    ctx.on('loader/entry-init', disableHarnessDevContext);
  }

  ctx.on('internal/config', function (fiber, next) {
    const config = next();
    // Note: harness:identity 由全局 system-prompt 行注册，这里只改它的官方开关 — 见 .agents/notes/implemented/feature/2026-09-24-configurable-harness-identity.md。
    if (fiber?.runtime?.callback === SystemPrompt) {
      return includeHarnessIdentity === undefined ? config : { ...config, includeHarnessIdentity };
    }
    // Note: DSH_WEB_URL 由 web-runtime 行的 surfaceContext 决定；harness:source / app:web-surface 在 0.2.2 移至 harness-dev-context，
    // 由上面的 surfaceContext:false 分支单独停用 — 见 .agents/notes/implemented/feature/2026-10-08-configurable-surface-context.md。
    if (applyWebApp !== undefined && fiber?.runtime?.callback === applyWebApp) {
      return surfaceContext === undefined ? config : { ...config, surfaceContext };
    }
    // 工具禁用只作用于官方 standard 预设；其他预设原样放行。
    if (fiber?.runtime?.callback !== AgentPreset) return config;
    if (config.id !== 'standard' || disabledTools.length === 0) return config;
    if (patched.has(config)) return patched.get(config);
    const rows = flattenRows(config.plugins);
    // 上游行 ID 变化时明确报错，避免 applyEntryPatches 只留一条 warning 后静默不生效。
    for (const id of disabledTools) {
      if (!rows.some(row => row.id === id)) {
        throw new Error(`dsh-default-overrides: disabledTools names ${JSON.stringify(id)}, which is not a row of the standard preset`);
      }
    }
    const patchedPlugins = applyEntryPatches(config.plugins, disabledTools.map(id => ({ id, disabled: true })), (message, ...args) => ctx.logger.warn(message, ...args));
    const result = {
      ...config,
      plugins: patchedPlugins.data ?? patchedPlugins,
    };
    patched.set(config, result);
    patched.set(result, result);
    return result;
  }, { global: true });

  // 宿主 preset-standard 的 inject 必须包含本信号；不要把它加在 agentPresets 注册表上。
  ctx.provide('dshDefaultOverridesReady', true);

  // system-prompt 自身注入 dshDefaultOverridesReady，不能放进本插件的 inject（会形成循环）。
  // 等它可用后再安装 assemble 过滤器，覆盖 HMR 恢复 harness-dev-context 的情况，并按需注册额外系统提示段。
  ctx.inject(['systemPrompt'], (spCtx) => {
    installSurfaceSuppressor(spCtx.systemPrompt);
    if (trimmedExtraPrompt.length > 0) {
      spCtx.systemPrompt.section({
        name: EXTRA_PROMPT_SECTION,
        order: EXTRA_PROMPT_ORDER,
        interpolate: false,
        text: trimmedExtraPrompt,
        retirement: `The instructions from ${EXTRA_PROMPT_SECTION} no longer apply.`,
      });
    }
  });

  // 兜底：bundle 补丁按顺序整体替换 inject，后安装的插件可能覆盖掉预设行上的 ready 信号，
  // 导致预设先于本插件注册、internal/config 补丁静默丢失。预设通常在本插件之后才启动，
  // 因此既处理已启动的预设，也在预设刚进入 active 状态时补一次配置重解析。
  const refreshTargets = new Set(disabledTools.length > 0 ? ['preset-standard'] : []);
  const refreshedPresets = new WeakSet();
  async function refreshPreset(fiber) {
    if (!fiber?.entry || !refreshTargets.has(fiber.entry.options?.id)) return;
    if (refreshedPresets.has(fiber)) return;
    if (Object.hasOwn(fiber.inject ?? {}, 'dshDefaultOverridesReady')) return;
    refreshedPresets.add(fiber);
    try {
      await fiber.update(fiber.config, true);
    } catch (error) {
      ctx.logger.warn('dsh-default-overrides: could not refresh preset %s: %s', fiber.entry.options.id, error);
    }
  }
  const refreshEntry = (entry) => {
    if (entry.fiber) void refreshPreset(entry.fiber);
  };
  for (const entry of ctx.loader.entries()) refreshEntry(entry);
  ctx.on('internal/status', (fiber) => {
    if (fiber.state === 2 && fiber.entry) void refreshPreset(fiber);
  }, { global: true });
  setTimeout(() => {
    if (ctx.fiber?.uid == null) return;
    for (const entry of ctx.loader.entries()) refreshEntry(entry);
  }, 250);
}
