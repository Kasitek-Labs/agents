import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToString } from "react-dom/server";
import {
  ChartView,
  ConfirmationInput,
  FormInput,
  InteractionHost,
  MissingRendererNotice,
  RendererRegistry,
  SingleSelectInput,
  TableView,
  TechnicianPickerInput,
  resolveInteractionRenderer,
  validateChoiceResponse,
  validateFormValues,
} from "../dist/react.js";
import { createBrowserClient, validateComponentProps } from "../dist/browser.js";

const h = React.createElement;

test("single-select renders labelled options and validates the shared choice schema", () => {
  const html = renderToString(
    h(SingleSelectInput, {
      label: "Assign to",
      options: [
        { value: "ada", label: "Ada" },
        { value: "ben", label: "Ben" },
      ],
      onSubmit: () => {},
    }),
  );
  assert.match(html, /<label for="[^"]+">Assign to<\/label>/);
  assert.match(html, /<option value="ada">Ada<\/option>/);
  assert.match(html, /<option value="ben">Ben<\/option>/);
  assert.equal(validateChoiceResponse({ choice: "ada" }, ["ada", "ben"]).valid, true);
  assert.equal(validateChoiceResponse({}, ["ada"]).valid, false);
  assert.equal(validateChoiceResponse({ choice: "mallory" }, ["ada"]).valid, false);
});

test("technician picker returns the same choice schema as single-select", () => {
  const html = renderToString(
    h(TechnicianPickerInput, {
      technicians: [
        { id: "tech-1", label: "Tech One" },
        { id: "tech-2", label: "Tech Two" },
      ],
      onSubmit: () => {},
    }),
  );
  assert.match(html, /<option value="tech-1">Tech One<\/option>/);
  assert.match(html, /<option value="tech-2">Tech Two<\/option>/);
  // Same response validator accepts technician ids identically to select values.
  assert.equal(validateChoiceResponse({ choice: "tech-2" }, ["tech-1", "tech-2"]).valid, true);
});

test("form, table, chart and confirmation render accessible structure", () => {
  const form = renderToString(
    h(FormInput, {
      fields: [{ name: "title", required: true }],
      onSubmit: () => {},
    }),
  );
  assert.match(form, /<label for="[^"]+">title<\/label>/);
  assert.deepEqual(validateFormValues([{ name: "title", required: true }], {}).valid, false);
  assert.deepEqual(validateFormValues([{ name: "title", required: true }], { title: "x" }).valid, true);

  const table = renderToString(h(TableView, { columns: ["Job", "State"], rows: [["42", "open"]] }));
  assert.match(table, /<th[^>]*scope="col"[^>]*>Job<\/th>/);
  assert.match(table, /<td>42<\/td>/);

  const chart = renderToString(h(ChartView, { label: "Jobs by state", points: [{ label: "open", value: 3 }] }));
  assert.match(chart, /role="img"/);
  assert.match(chart, /aria-label="Jobs by state"/);

  const confirmation = renderToString(h(ConfirmationInput, { prompt: "Approve?", onSubmit: () => {} }));
  assert.match(confirmation, /Approve/);
  assert.match(confirmation, /Reject/);
});

test("missing renderer preserves the pending task with a notice", () => {
  const html = renderToString(h(MissingRendererNotice, { name: "fancy-widget", version: 2 }));
  assert.match(html, /No renderer registered for fancy-widget v2/);
  assert.match(html, /stays pending/);
});

test("InteractionHost renders builtins, falls back safely, and honours custom renderers", () => {
  const client = createBrowserClient({ baseUrl: "https://agents.example.test", token: "scoped" });
  const selection = {
    id: "i1",
    kind: "selection",
    revision: 1,
    prompt: "Pick one",
    schemaSnapshot: {
      fields: [{ name: "choice", required: true }],
      component: {
        name: "selection",
        version: 1,
        props: { options: [{ value: "a", label: "A" }] },
      },
    },
  };
  const html = renderToString(h(InteractionHost, { client, sessionId: "s1", initialInteraction: selection }));
  assert.match(html, /<option value="a">A<\/option>/);
  assert.match(html, /Pick one/);

  const unknown = {
    ...selection,
    id: "i2",
    schemaSnapshot: {
      fields: [{ name: "choice", required: true }],
      component: { name: "mystery-widget", version: 1, custom: true },
    },
  };
  const missing = renderToString(h(InteractionHost, { client, sessionId: "s1", initialInteraction: unknown }));
  assert.match(missing, /stays pending/);

  const registry = new RendererRegistry().register("mystery-widget", 1, () =>
    h("p", null, "custom renderer here"),
  );
  const custom = renderToString(
    h(InteractionHost, { client, sessionId: "s1", registry, initialInteraction: unknown }),
  );
  assert.match(custom, /custom renderer here/);
  assert.equal(resolveInteractionRenderer(unknown, registry) !== null, true);
});

test("component props validation mirrors the server rules", () => {
  assert.equal(validateComponentProps({ name: "selection", version: 1 }).valid, true);
  assert.equal(validateComponentProps({ name: "selection", version: 99 }).valid, false);
  assert.equal(validateComponentProps({ name: "nope-widget", version: 1 }).valid, false);
  assert.equal(validateComponentProps({ name: "nope-widget", version: 1, custom: true }).valid, true);
  assert.equal(
    validateComponentProps({ name: "selection", version: 1, props: { onClick: "x" } }).valid,
    false,
  );
  assert.equal(
    validateComponentProps({ name: "technician-picker", version: 1, props: { technicians: [{ label: "No id" }] } }).valid,
    false,
  );
});
