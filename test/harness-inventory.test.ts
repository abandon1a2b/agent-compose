import assert from "node:assert/strict";
import test from "node:test";
import { buildHarnessInventory } from "../examples/harness-inventory.ts";
import { loadConfig } from "../src/config/index.ts";
import { Interactions } from "../src/interactions.ts";
import { getCurrentTime } from "../src/tools/current-time.ts";

function inventory(allowedKinds: string[], formsRequireTask = false) {
  const config = loadConfig(
    new URL("../configs/runtime.yaml", import.meta.url),
    new URL("../configs/applications/chat.yaml", import.meta.url),
    {},
  );
  const interaction = { ...config.runtime.interaction, allowedKinds, formsRequireTask };
  return buildHarnessInventory(
    config.application, { ...config.runtime, interaction }, config.version, [],
    new Interactions(interaction), [getCurrentTime],
  );
}

test("the inventory describes disabled built-ins without adding runtime scenes", () => {
  const result = inventory([]);
  const form = result.prompts.find(({ id }) => id === "interaction.form");
  assert.equal(form?.enabled, false);
  assert.match(form.text, /fieldIds/);
  const renderer = result.tools.find(({ id }) => id === "render_interaction");
  assert.deepEqual(renderer?.variants.map(({ loading, scenes }) => ({ loading, scenes })), [
    { loading: "reference", scenes: [] },
  ]);
  const properties = renderer?.variants[0].definition.parameters.properties;
  assert.deepEqual(Object.keys(properties as object).filter((name) => name.startsWith("field")), ["fields", "fieldIds"]);
  assert.match(JSON.stringify(properties), /optionsKey/);
  for (const name of ["select_tools", "get_task", "update_draft", "start_task", "resume_task", "calculate"])
    assert.equal(result.tools.find(({ id }) => id === name)?.variants[0].loading, "reference");
  assert.equal(result.tools.find(({ id }) => id === "get_current_time")?.variants[0].loading, "initial");
});

test("task-only forms are described as unavailable without a task preset", () => {
  const result = inventory(["form"], true);
  assert.equal(result.prompts.find(({ id }) => id === "interaction.form")?.enabled, false);
  assert.equal(result.prompts.some(({ id }) => id === "interaction.rules"), false);
  assert.deepEqual(result.tools.find(({ id }) => id === "render_interaction")?.variants.map(({ loading }) => loading),
    ["reference"]);
});

test("a partially enabled renderer keeps its active schema and offers the complete definition", () => {
  const result = inventory(["question"]);
  const renderer = result.tools.find(({ id }) => id === "render_interaction")!;
  assert.deepEqual(renderer.variants.map(({ loading }) => loading), ["initial", "reference"]);
  const kinds = renderer.variants.map(({ definition }) =>
    (definition.parameters.properties as { kind: { enum: string[] } }).kind.enum);
  assert.deepEqual(kinds, [["question"], ["question", "form", "confirmation"]]);
  assert.equal(result.prompts.find(({ id }) => id === "interaction.form")?.enabled, false);
  assert.doesNotMatch(result.prompts.find(({ id }) => id === "workflow.chat")!.text, /savedDraftPatch/);
});
