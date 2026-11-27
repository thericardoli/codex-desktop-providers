// Exercise the actual patched method bodies without launching Electron or
// authenticating. No proprietary fixtures are stored in this repository.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { extractFile } from "@electron/asar";
import { parse } from "acorn";
import { full } from "acorn-walk";
import { MANIFEST_PATH } from "../dist/patch/constants.js";
import * as runtime from "../dist/runtime/index.js";
import { hostFixture } from "./host-fixture.mjs";

const { values } = parseArgs({ options: { asar: { type: "string" } } });
if (!values.asar)
  throw new Error("Expected --asar PATH to a patched disposable archive");
const archive = values.asar;
const version = JSON.parse(extractFile(archive, "package.json")).version;
const manifest = JSON.parse(extractFile(archive, MANIFEST_PATH));
const sources = Object.keys(manifest.inputs)
  .filter((path) => path.startsWith("webview/"))
  .map((path) => extractFile(archive, path).toString());
const methods = [];
let extensionDispatchers = 0;
for (const shared of sources)
  full(
    parse(shared, { ecmaVersion: "latest", sourceType: "module" }),
    (node) => {
      if (node.type !== "MethodDefinition") return;
      const source = shared.slice(node.start, node.end);
      if (
        node.key.name === "sendAppServerExtensionRequest" &&
        source.includes(
          "AppServerRequestClient is missing a message dispatcher",
        )
      )
        extensionDispatchers++;
      if (
        source.includes("__codexDesktopProviders.") &&
        [
          "sendRequest",
          "sendAppServerExtensionRequest",
          "prewarmThreadStart",
          "setDefaultModelConfig",
        ].includes(node.key.name)
      )
        methods.push(source);
    },
  );
assert.ok(extensionDispatchers <= 1);
const hasExtension = extensionDispatchers === 1;
assert.equal(methods.length, hasExtension ? 4 : 3);
// Locate the prewarm source-label helper structurally; minified names change.
// The explicit trace passed below avoids initializing Electron telemetry.
const traceSources = new Set();
full(
  parse(`class Fixture {${methods.join("\n")}}`, { ecmaVersion: "latest" }),
  (node) => {
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier")
      return;
    const arg = node.arguments[0];
    const value =
      arg?.type === "Literal"
        ? arg.value
        : arg?.type === "TemplateLiteral" && arg.expressions.length === 0
          ? arg.quasis[0].value.cooked
          : undefined;
    if (value === "thread/start") traceSources.add(node.callee.name);
  },
);
assert.equal(traceSources.size, 1);
const PatchedClient = Function(
  "__codexDesktopProviders",
  ...traceSources,
  `return class {${methods.join("\n")}}`,
)(runtime, ...[...traceSources].map(() => () => "test"));
const client = new PatchedClient();
client.hostId = "local";
client.requestClient = client;
client.dispatchMessage = () => {};
const model = "z-ai/glm-5.3-flash";
const calls = [];
client.sendConfigReadRequest = async () => ({
  config: {
    model: "gpt",
    model_catalog_json: "/synthetic/models.json",
    model_providers: {
      openrouter: { name: "OpenRouter", wire_api: "responses" },
    },
    profiles: { glm: { model, model_provider: "openrouter" } },
  },
});
client.enqueueRequest = async (method, params, options) => {
  calls.push({ method, params, options });
  if (method === "model/list")
    return {
      data: [
        { id: "gpt", model: "gpt", hidden: false },
        {
          id: model,
          model,
          displayName: "GLM 5.3 Flash",
          hidden: false,
          supportedReasoningEfforts: ["low", "high", "max"].map(
            (reasoningEffort) => ({
              reasoningEffort,
              description: reasoningEffort,
            }),
          ),
          defaultReasoningEffort: "high",
          inputModalities: ["text"],
        },
      ],
      nextCursor: null,
    };
  if (method === "thread/start")
    return {
      thread: {
        id: `chat-${calls.length}`,
        modelProvider: params.modelProvider ?? "openai",
      },
    };
  return {};
};
const list = await client.sendRequest("model/list", {}, {});
assert.equal(list.data.length, 2);
assert.equal(list.data[0].model, "gpt");
assert.equal(list.data[1].model, model);
assert.equal(list.data[1].id, model);
assert.equal(list.data[1].displayName, "GLM 5.3 Flash (OpenRouter)");
assert.deepEqual(
  list.data[1].supportedReasoningEfforts.map((entry) => entry.reasoningEffort),
  ["low", "high", "max"],
);
await client.sendRequest("thread/start", { model }, {});
assert.equal(calls.at(-1).params.modelProvider, "openrouter");
if (hasExtension) {
  for (const enrolled of [false, true]) {
    const options = { priority: "critical" };
    const started = await client.sendAppServerExtensionRequest(
      "thread/start",
      { request: { model }, daybreakProgramPropagationEnrolled: enrolled },
      options,
    );
    assert.equal(started.thread.modelProvider, "openrouter");
    assert.equal(calls.at(-1).params.modelProvider, "openrouter");
    assert.equal(
      calls.at(-1).params.daybreakProgramPropagationEnrolled,
      enrolled,
    );
    assert.equal(calls.at(-1).options, options);
    const reads = calls.filter((call) => call.method === "thread/read").length;
    await client.sendRequest(
      "turn/start",
      { threadId: started.thread.id, model },
      {},
    );
    assert.equal(calls.at(-1).method, "turn/start");
    assert.equal(
      calls.filter((call) => call.method === "thread/read").length,
      reads,
      "Extension start responses must establish the observed provider",
    );
    await assert.rejects(
      client.sendRequest(
        "turn/start",
        { threadId: started.thread.id, model: "gpt" },
        {},
      ),
      /Start a new chat/,
    );
  }
}
await client.prewarmThreadStart({ model }, { trace: {} });
assert.equal(calls.at(-1).params.modelProvider, "openrouter");
client.defaultTurnConfig = {
  writeModel: async () => {
    throw new Error("Custom model must not overwrite the global default");
  },
};
assert.deepEqual(await client.setDefaultModelConfig(model, "low", null), {
  status: "okOverridden",
});
await client.prewarmThreadStart({ model }, { trace: {} });
assert.equal(calls.at(-1).params.config.model_reasoning_effort, "low");
let filterSource;
let filterName;
let selectorSource;
for (const picker of sources)
  full(
    parse(picker, { ecmaVersion: "latest", sourceType: "module" }),
    (node) => {
      if (
        node.type !== "FunctionDeclaration" &&
        node.type !== "FunctionExpression"
      )
        return;
      const source = picker.slice(node.start, node.end);
      const first = node.body.body[0];
      const call =
        first?.type === "IfStatement"
          ? first.test
          : first?.type === "ReturnStatement"
            ? first.argument
            : undefined;
      if (
        call?.type !== "CallExpression" ||
        call.callee.type !== "MemberExpression" ||
        call.callee.object.type !== "Identifier" ||
        call.callee.object.name !== "__codexDesktopProviders" ||
        call.callee.property.type !== "Identifier"
      )
        return;
      if (call.callee.property.name === "isRegisteredModel") {
        assert.equal(filterSource, undefined);
        filterSource = source;
        filterName = node.id?.name;
      }
      if (call.callee.property.name === "restorePickerEfforts") {
        assert.equal(selectorSource, undefined);
        selectorSource = source;
      }
    },
  );
assert.ok(filterSource);
const visible = Function(
  "__codexDesktopProviders",
  `return (${filterSource});`,
)(runtime);
const options = {
  additionalAvailableModels: new Set(),
  authMethod: "chatgpt",
  availableModels: new Set(),
  hasConfiguredModelCatalog: true,
  isCustomModelProvider: false,
  useHiddenModels: true,
};
assert.equal(visible({ ...options, model: list.data[0] }), false);
assert.equal(
  visible({
    ...options,
    availableModels: new Set(["gpt"]),
    model: list.data[0],
  }),
  true,
);
assert.equal(visible({ ...options, model: list.data[1] }), true);
assert.ok(selectorSource);
const effortPredicates = new Set();
const effortModules = new Map();
full(parse(`(${selectorSource})`, { ecmaVersion: "latest" }), (node) => {
  if (
    node.type === "LogicalExpression" &&
    node.operator === "&&" &&
    node.left.type === "CallExpression" &&
    node.left.arguments.length === 1 &&
    node.left.arguments[0].type === "Identifier"
  ) {
    const call = node.left.callee;
    const callee =
      call.type === "SequenceExpression" ? call.expressions.at(-1) : call;
    if (callee.type === "Identifier") effortPredicates.add(callee.name);
    else if (
      callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      !callee.computed &&
      callee.property.type === "Identifier"
    ) {
      const helpers = effortModules.get(callee.object.name) ?? {};
      helpers[callee.property.name] = () => true;
      effortModules.set(callee.object.name, helpers);
    }
  }
});
assert.equal(
  effortPredicates.size +
    [...effortModules.values()].reduce(
      (count, helpers) => count + Object.keys(helpers).length,
      0,
    ),
  1,
);
const select = Function(
  "__codexDesktopProviders",
  ...(filterName ? [filterName] : []),
  ...effortPredicates,
  ...effortModules.keys(),
  `return (${selectorSource})`,
)(
  runtime,
  ...(filterName ? [visible] : []),
  ...[...effortPredicates].map(() => () => true),
  ...effortModules.values(),
);
const native = {
  ...list.data[0],
  supportedReasoningEfforts: [
    { reasoningEffort: "low" },
    { reasoningEffort: "high" },
  ],
};
const selection = select({
  ...options,
  availableModels: new Set(["gpt"]),
  models: [native, list.data[1]],
  enabledReasoningEfforts: new Set(["high"]),
  includeUltraReasoningEffort: false,
});
assert.equal(selection.models[1].displayName, "GLM 5.3 Flash (OpenRouter)");
assert.equal(selection.models[1].model, model);
assert.deepEqual(selection.models[0].supportedReasoningEfforts, [
  { reasoningEffort: "high" },
]);
assert.deepEqual(
  selection.models[1].supportedReasoningEfforts.map(
    (entry) => entry.reasoningEffort,
  ),
  ["low", "high", "max"],
);
console.log(
  `PASS ${version}: actual model filter, native entitlement filtering, model listing, direct routing${hasExtension ? ", extension thread starts/first turns" : ""}, prewarm and default selection`,
);

const hostedCalls = [];
const hosted = hostFixture(archive, async (method, params, options, flags) => {
  hostedCalls.push({ method, params, options, flags });
  if (method === "config/read") return client.sendConfigReadRequest();
  return client.enqueueRequest(method, params, options);
});
if (hosted) {
  const listed = await hosted.sendRequest("model/list", {});
  assert.equal(listed.data[1].codexDesktopProvider, "openrouter");
  assert.deepEqual(await hosted.setDefaultModelConfig(model, "low", null), {
    status: "okOverridden",
  });
  const { signal } = new AbortController();
  const started = await hosted.sendAppServerExtensionRequest(
    "thread/start",
    { request: { model }, daybreakProgramPropagationEnrolled: false },
    { requestId: "synthetic-request" },
    signal,
  );
  assert.equal(started.thread.modelProvider, "openrouter");
  assert.equal(hostedCalls.at(-1).params.config.model_reasoning_effort, "low");
  if (hosted.sendRequest.length === 4) {
    assert.equal(hostedCalls.at(-1).flags.signal, signal);
    assert.equal(hostedCalls.at(-1).flags.requestId, "synthetic-request");
  }
  await hosted.sendRequest(
    "turn/start",
    { threadId: started.thread.id, model },
    {},
  );
  await assert.rejects(
    hosted.sendRequest(
      "turn/start",
      { threadId: started.thread.id, model: "gpt" },
      {},
    ),
    /Start a new chat/,
  );
  await hosted.prewarmThreadStart({ model }, {});
  assert.equal(hostedCalls.at(-1).params.modelProvider, "openrouter");
  assert.equal(hostedCalls.at(-1).flags.prewarm, true);
  console.log(
    `PASS ${version}: actual hosted request client, extension starts, first turns, prewarm and global-default protection`,
  );
}
