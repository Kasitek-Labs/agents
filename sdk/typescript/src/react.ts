/**
 * Optional React bindings over the headless embedded client (AGT-30).
 *
 * `InteractionHost` subscribes to the session stream, renders pending
 * interaction requests through a renderer registry (built-ins plus host
 * custom renderers), and commits responses under revision control. A
 * missing renderer renders a notice and preserves the pending request —
 * it never responds on the user's behalf.
 */
import { createElement, useEffect, useId, useState, type ReactElement, type ReactNode } from "react";
import {
  BUILTIN_COMPONENT_VERSIONS,
  validateComponentProps,
  type ComponentDescriptorInput,
  type EmbeddedBrowserClient,
} from "./browser.js";

export interface InteractionLike {
  id: string;
  kind: string;
  prompt?: string | null;
  revision: number;
  schemaSnapshot?: {
    fields?: Array<{ name: string; type?: string; required?: boolean; options?: string[] }>;
    component?: ComponentDescriptorInput;
  };
}

export type InteractionRenderer = (props: {
  interaction: InteractionLike;
  submit: (response: Record<string, unknown>) => void | Promise<void>;
}) => ReactNode;

export class RendererRegistry {
  private readonly renderers = new Map<string, InteractionRenderer>();

  register(name: string, version: number, renderer: InteractionRenderer): this {
    this.renderers.set(`${name}@${version}`, renderer);
    return this;
  }

  resolve(name: string, version: number): InteractionRenderer | undefined {
    return this.renderers.get(`${name}@${version}`);
  }
}

export function createRendererRegistry(): RendererRegistry {
  return new RendererRegistry();
}

/** Shared choice schema used by both pickers: `{ choice: string }`. */
export function validateChoiceResponse(
  response: Record<string, unknown>,
  options?: readonly string[],
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const choice = response.choice;
  if (typeof choice !== "string" || !choice) errors.push("Choose an option before submitting.");
  else if (options && options.length > 0 && !options.includes(choice)) errors.push("That choice is not one of the available options.");
  return { valid: errors.length === 0, errors };
}

export function validateFormValues(
  fields: Array<{ name: string; required?: boolean }>,
  values: Record<string, string>,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const field of fields) {
    if (field.required && !values[field.name]?.trim()) {
      errors.push(`${field.name} is required`);
    }
  }
  return { valid: errors.length === 0, errors };
}

export interface SingleSelectInputProps {
  label: string;
  options: Array<{ value: string; label: string }>;
  initialValue?: string;
  submitLabel?: string;
  onSubmit: (response: { choice: string }) => void | Promise<void>;
}

export function SingleSelectInput(props: SingleSelectInputProps): ReactElement {
  const fieldId = useId();
  const [value, setValue] = useState(props.initialValue ?? "");
  const [errors, setErrors] = useState<string[]>([]);
  const optionValues = props.options.map((option) => option.value);
  return createElement(
    "div",
    null,
    createElement("label", { htmlFor: fieldId }, props.label),
    createElement(
      "select",
      {
        id: fieldId,
        value,
        onChange: (event: { target: { value: string } }) => setValue(event.target.value),
      },
      createElement("option", { value: "" }, "Choose…"),
      props.options.map((option) =>
        createElement("option", { key: option.value, value: option.value }, option.label),
      ),
    ),
    createElement(
      "button",
      {
        type: "button",
        onClick: () => {
          const check = validateChoiceResponse({ choice: value }, optionValues);
          setErrors(check.errors);
          if (check.valid) void props.onSubmit({ choice: value });
        },
      },
      props.submitLabel ?? "Submit",
    ),
    errors.length > 0
      ? createElement(
          "div",
          { role: "alert" },
          errors.map((error) => createElement("p", { key: error }, error)),
        )
      : null,
  );
}

export interface TechnicianPickerInputProps {
  label?: string;
  technicians: Array<{ id: string; label: string }>;
  initialValue?: string;
  onSubmit: (response: { choice: string }) => void | Promise<void>;
}

/** Technician picker returning the same `{ choice }` schema as single-select. */
export function TechnicianPickerInput(props: TechnicianPickerInputProps): ReactElement {
  return createElement(SingleSelectInput, {
    label: props.label ?? "Technician",
    options: props.technicians.map((technician) => ({ value: technician.id, label: technician.label })),
    initialValue: props.initialValue,
    onSubmit: props.onSubmit,
  });
}

export interface FormInputProps {
  fields: Array<{ name: string; type?: string; required?: boolean }>;
  initialValues?: Record<string, string>;
  submitLabel?: string;
  onSubmit: (values: Record<string, string>) => void | Promise<void>;
}

export function FormInput(props: FormInputProps): ReactElement {
  const valuesId = useId();
  const [values, setValues] = useState<Record<string, string>>(props.initialValues ?? {});
  const [errors, setErrors] = useState<string[]>([]);
  return createElement(
    "form",
    {
      onSubmit: (event: { preventDefault: () => void }) => {
        event.preventDefault();
        const check = validateFormValues(props.fields, values);
        setErrors(check.errors);
        if (check.valid) void props.onSubmit({ ...values });
      },
    },
    props.fields.map((field) => {
      const id = `${valuesId}-${field.name}`;
      return createElement(
        "div",
        { key: field.name },
        createElement("label", { htmlFor: id }, field.name),
        createElement("input", {
          id,
          name: field.name,
          type: field.type === "number" ? "number" : "text",
          required: field.required === true,
          value: values[field.name] ?? "",
          onChange: (event: { target: { value: string } }) =>
            setValues((current) => ({ ...current, [field.name]: event.target.value })),
        }),
      );
    }),
    createElement("button", { type: "submit" }, props.submitLabel ?? "Submit"),
    errors.length > 0
      ? createElement(
          "div",
          { role: "alert" },
          errors.map((error) => createElement("p", { key: error }, error)),
        )
      : null,
  );
}

export function TableView(props: {
  caption?: string;
  columns: string[];
  rows: Array<Array<string | number>>;
}): ReactElement {
  return createElement(
    "table",
    null,
    props.caption ? createElement("caption", null, props.caption) : null,
    createElement(
      "thead",
      null,
      createElement(
        "tr",
        null,
        props.columns.map((column) => createElement("th", { key: column, scope: "col" }, column)),
      ),
    ),
    createElement(
      "tbody",
      null,
      props.rows.map((row, rowIndex) =>
        createElement(
          "tr",
          { key: rowIndex },
          row.map((cell, cellIndex) => createElement("td", { key: cellIndex }, String(cell))),
        ),
      ),
    ),
  );
}

export function ChartView(props: {
  label: string;
  points: Array<{ label: string; value: number }>;
}): ReactElement {
  const max = Math.max(1, ...props.points.map((point) => point.value));
  return createElement(
    "div",
    { role: "img", "aria-label": props.label },
    createElement("p", null, props.label),
    props.points.map((point) =>
      createElement(
        "div",
        { key: point.label },
        createElement("span", null, `${point.label}: ${point.value} `),
        createElement("span", {
          style: { display: "inline-block", height: "1em", width: `${Math.round((point.value / max) * 100)}%`, background: "currentColor" },
        }),
      ),
    ),
  );
}

export function ConfirmationInput(props: {
  prompt: string;
  onSubmit: (response: { decision: "approved" | "rejected" }) => void | Promise<void>;
}): ReactElement {
  return createElement(
    "div",
    null,
    createElement("p", null, props.prompt),
    createElement(
      "button",
      { type: "button", onClick: () => void props.onSubmit({ decision: "approved" }) },
      "Approve",
    ),
    createElement(
      "button",
      { type: "button", onClick: () => void props.onSubmit({ decision: "rejected" }) },
      "Reject",
    ),
  );
}

export function MissingRendererNotice(props: { name: string; version: number }): ReactElement {
  return createElement(
    "p",
    { role: "status" },
    `No renderer registered for ${props.name} v${props.version}. The request stays pending until a renderer is available.`,
  );
}

function interactionComponent(interaction: InteractionLike): ComponentDescriptorInput | undefined {
  return interaction.schemaSnapshot?.component;
}

export const builtinRenderers: Record<string, InteractionRenderer> = {
  [`selection@${BUILTIN_COMPONENT_VERSIONS.selection}`]: ({ interaction, submit }) => {
    const props = (interactionComponent(interaction)?.props ?? {}) as {
      label?: string;
      options?: Array<{ value: string; label: string }>;
    };
    return createElement(SingleSelectInput, {
      label: props.label ?? interaction.prompt ?? "Choose one",
      options: props.options ?? [],
      onSubmit: (response: { choice: string }) => submit(response),
    });
  },
  [`technician-picker@${BUILTIN_COMPONENT_VERSIONS["technician-picker"]}`]: ({ interaction, submit }) => {
    const props = (interactionComponent(interaction)?.props ?? {}) as {
      label?: string;
      technicians?: Array<{ id: string; label: string }>;
    };
    return createElement(TechnicianPickerInput, {
      label: props.label,
      technicians: props.technicians ?? [],
      onSubmit: (response: { choice: string }) => submit(response),
    });
  },
  [`form@${BUILTIN_COMPONENT_VERSIONS.form}`]: ({ interaction, submit }) =>
    createElement(FormInput, {
      fields: interaction.schemaSnapshot?.fields ?? [],
      onSubmit: (values: Record<string, string>) => submit(values),
    }),
  [`table@${BUILTIN_COMPONENT_VERSIONS.table}`]: ({ interaction, submit }) => {
    const props = (interactionComponent(interaction)?.props ?? {}) as {
      caption?: string;
      columns?: string[];
      rows?: Array<Array<string | number>>;
    };
    return createElement(
      "div",
      null,
      createElement(TableView, {
        caption: props.caption,
        columns: props.columns ?? [],
        rows: props.rows ?? [],
      }),
      createElement(
        "button",
        { type: "button", onClick: () => void submit({}) },
        "Acknowledge",
      ),
    );
  },
  [`chart@${BUILTIN_COMPONENT_VERSIONS.chart}`]: ({ interaction, submit }) => {
    const props = (interactionComponent(interaction)?.props ?? {}) as {
      label?: string;
      points?: Array<{ label: string; value: number }>;
    };
    return createElement(
      "div",
      null,
      createElement(ChartView, { label: props.label ?? "Chart", points: props.points ?? [] }),
      createElement(
        "button",
        { type: "button", onClick: () => void submit({}) },
        "Acknowledge",
      ),
    );
  },
  [`confirmation@${BUILTIN_COMPONENT_VERSIONS.confirmation}`]: ({ interaction, submit }) =>
    createElement(ConfirmationInput, {
      prompt: interaction.prompt ?? "Please confirm",
      onSubmit: (response: { decision: "approved" | "rejected" }) => submit(response),
    }),
};

export function resolveInteractionRenderer(
  interaction: InteractionLike,
  registry?: RendererRegistry,
): InteractionRenderer | null {
  const component = interactionComponent(interaction);
  if (!component) {
    // Plain field interactions render as a generic form.
    return builtinRenderers[`form@${BUILTIN_COMPONENT_VERSIONS.form}`] ?? null;
  }
  const check = validateComponentProps(component);
  if (!check.valid) return null;
  return (
    registry?.resolve(component.name, component.version) ??
    builtinRenderers[`${component.name}@${component.version}`] ??
    null
  );
}

export interface InteractionHostProps {
  client: EmbeddedBrowserClient;
  sessionId: string;
  registry?: RendererRegistry;
  initialInteraction?: InteractionLike | null;
  onResponded?: (interaction: InteractionLike) => void;
}

export function InteractionHost(props: InteractionHostProps): ReactElement {
  const [pending, setPending] = useState<InteractionLike | null>(props.initialInteraction ?? null);

  useEffect(() => {
    let cancelled = false;
    void props.client
      .listPendingInteractions(props.sessionId)
      .then((list) => {
        if (!cancelled && list.length > 0) setPending(list[0] as unknown as InteractionLike);
      })
      .catch(() => undefined);
    const stream = props.client.streamSessionEvents(props.sessionId, {
      onEvent: (event) => {
        if (event.type !== "interaction.requested") return;
        const payload = ((event.data as any)?.data ?? event.data ?? {}) as { interactionId?: string };
        if (!payload.interactionId) return;
        void props.client
          .getInteraction(payload.interactionId)
          .then((interaction) => {
            if (!cancelled) setPending(interaction as unknown as InteractionLike);
          })
          .catch(() => undefined);
      },
    });
    return () => {
      cancelled = true;
      stream.close();
    };
  }, [props.client, props.sessionId]);

  if (!pending) {
    return createElement("p", { role: "status" }, "No pending requests");
  }
  const component = interactionComponent(pending);
  const renderer = resolveInteractionRenderer(pending, props.registry);
  if (!renderer) {
    return createElement(MissingRendererNotice, {
      name: component?.name ?? "unknown",
      version: component?.version ?? 0,
    });
  }
  const submit = async (response: Record<string, unknown>) => {
    await props.client.respondToInteraction(pending.id, pending.revision, response);
    props.onResponded?.(pending);
    setPending(null);
  };
  return createElement(
    "section",
    { "aria-label": pending.prompt ?? "Interaction request" },
    pending.prompt ? createElement("p", null, pending.prompt) : null,
    renderer({ interaction: pending, submit }),
  );
}
